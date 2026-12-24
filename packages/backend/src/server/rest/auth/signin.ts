/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	verifyCap,
	verifyHcaptcha,
	verifyRecaptcha,
	verifyTestcaptcha,
	verifyTurnstile,
} from '@/core/captcha/captcha-logic.js';
import { comparePassword } from '@/misc/password.js';
import type * as Misskey from 'misskey-js';
import type * as Redis from 'ioredis';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { Config } from '@/config.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { createSigninInDatabase } from '@/core/account/signin-store.js';
import { countUserSecurityKeysByUserIdFromDatabase } from '@/core/account/user-security-key-store.js';
import type { UserAuthService } from '@/core/account/user-auth-service.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import { fetchLocalUserByUsernameFromDatabase } from '@/core/user/user-store.js';
import type { WebAuthnService } from '@/core/account/webauthn-service.js';
import type { EmailService } from '@/core/email/email-service.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { getIpHash } from '@/misc/get-ip-hash.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiSignin } from '@/models/Signin.js';
import type { MiLocalUser } from '@/models/User.js';
import type { Logger } from '@/logger.js';
import { createLoginNotification } from '../../../core/notification/notification.js';
import type { NotificationDependencies } from '../../../core/notification/notification.js';
import { isApiRateLimited } from '../rate-limit.js';
import type { ErrorBody, ErrorKind } from '../error.js';

export type SigninDependencies = NotificationDependencies & {
	config: Config;
	db: MiDrizzleDatabase;
	meta: MiMeta;
	redis: Redis.Redis;
	httpRequestService: HttpRequestService;
	userAuthService: Pick<UserAuthService, 'twoFactorAuthenticate'>;
	webAuthnService: Pick<
		WebAuthnService,
		| 'initiateAuthentication'
		| 'verifyAuthentication'
		| 'initiateSignInWithPasskeyAuthentication'
		| 'verifySignInWithPasskeyAuthentication'
	>;
	emailService: Pick<EmailService, 'sendEmail'>;
	logger: Pick<Logger, 'debug' | 'error' | 'info' | 'warn'>;
};

type SigninBody = Record<string, unknown> & {
	username?: unknown;
	password?: unknown;
	token?: unknown;
	credential?: unknown;
	context?: unknown;
	code?: unknown;
};

export type SigninRequest = {
	body: SigninBody;
	headers: Headers;
	ip: string;
};

export type SigninFlowResult = {
	status: number;
	body?: Misskey.entities.SigninFlowResponse | ErrorBody;
};

export type SigninErrorResult = {
	status: number;
	body: ErrorBody;
};

export function honoApiSigninError(status: number, id: string): SigninErrorResult {
	let message = 'Invalid param.';
	let code = 'INVALID_PARAM';
	let kind: ErrorKind = 'client';
	if (status === 403) {
		message = 'Authentication failed.';
		code = 'AUTHENTICATION_FAILED';
		kind = 'permission';
	} else if (status === 404) {
		message = 'No such user.';
		code = 'NO_SUCH_USER';
	}

	return {
		status,
		body: {
			error: { message, code, id, kind },
		},
	};
}

export function tooManyAuthenticationFailures(): SigninErrorResult {
	return {
		status: 429,
		body: {
			error: {
				message: 'Too many failed attempts to sign in. Try again later.',
				code: 'TOO_MANY_AUTHENTICATION_FAILURES',
				id: '22d05606-fbcf-421a-a2db-b32610dcfd1b',
				kind: 'client',
			},
		},
	};
}

function headersObject(headers: Headers): Record<string, string> {
	const result: Record<string, string> = {};
	headers.forEach((value, key) => {
		result[key] = value;
	});
	return result;
}

async function isSigninRateLimited(deps: SigninDependencies, ip: string): Promise<boolean> {
	return await isApiRateLimited(
		deps,
		{
			key: 'signin',
			duration: 60 * 60 * 1000,
			max: 10,
			minInterval: 1000,
		},
		getIpHash(ip),
	);
}

async function verifyEnabledCaptchas(deps: SigninDependencies, body: Record<string, unknown>): Promise<void> {
	if (process.env['NODE_ENV'] === 'test') {
		return;
	}

	if (deps.meta.enableHcaptcha && deps.meta.hcaptchaSecretKey) {
		await verifyHcaptcha(
			deps.httpRequestService,
			deps.meta.hcaptchaSecretKey,
			body['hcaptcha-response'] as string | null | undefined,
		);
	}

	if (deps.meta.enableCap) {
		if (!deps.meta.capSecretKey || !deps.meta.capSiteKey || !deps.meta.capInstanceUrl) {
			throw new Error('Cap is not configured');
		}
		await verifyCap(
			deps.httpRequestService,
			deps.meta.capSecretKey,
			deps.meta.capSiteKey,
			deps.meta.capInstanceUrl,
			body['cap-response'] as string | null | undefined,
		);
	}

	if (deps.meta.enableRecaptcha && deps.meta.recaptchaSecretKey) {
		await verifyRecaptcha(
			deps.httpRequestService,
			deps.meta.recaptchaSecretKey,
			body['g-recaptcha-response'] as string | null | undefined,
		);
	}

	if (deps.meta.enableTurnstile && deps.meta.turnstileSecretKey) {
		await verifyTurnstile(
			deps.httpRequestService,
			deps.meta.turnstileSecretKey,
			body['turnstile-response'] as string | null | undefined,
		);
	}

	if (deps.meta.enableTestcaptcha) {
		await verifyTestcaptcha(body['testcaptcha-response'] as string | null | undefined);
	}
}

function packSignin(config: Config, src: MiSignin): Record<string, unknown> {
	return {
		id: src.id,
		createdAt: parseId(src.id).date.toISOString(),
		ip: src.ip,
		headers: src.headers,
		success: src.success,
	};
}

async function appendFailedSignin(deps: SigninDependencies, request: SigninRequest, user: MiLocalUser): Promise<void> {
	await createSigninInDatabase(deps.db, {
		id: genId(),
		userId: user.id,
		ip: request.ip,
		headers: headersObject(request.headers),
		success: false,
	});
}

export function completeApiSignin(
	deps: SigninDependencies,
	request: SigninRequest,
	user: MiLocalUser,
): SigninFlowResult {
	trackPromise(
		(async () => {
			try {
				createLoginNotification(deps, user.id);

				const record = await createSigninInDatabase(deps.db, {
					id: genId(),
					userId: user.id,
					ip: request.ip,
					headers: headersObject(request.headers),
					success: true,
				});

				deps.publishMainStream?.(user.id, 'signin', packSignin(deps.config, record));

				const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);
				if (profile.email && profile.emailVerified) {
					await deps.emailService.sendEmail(
						profile.email,
						'New login / ログインがありました',
						'There is a new login. If you do not recognize this login, update the security status of your account, including changing your password. / 新しいログインがありました。このログインに心当たりがない場合は、パスワードを変更するなど、アカウントのセキュリティ状態を更新してください。',
						'There is a new login. If you do not recognize this login, update the security status of your account, including changing your password. / 新しいログインがありました。このログインに心当たりがない場合は、パスワードを変更するなど、アカウントのセキュリティ状態を更新してください。',
					);
				}
			} catch (err) {
				deps.logger.error(err instanceof Error ? err : new Error(String(err)));
			}
		})(),
	);

	return {
		status: 200,
		body: {
			finished: true,
			id: user.id,
			i: user.token!,
		},
	};
}

export async function failApiSignin(
	deps: SigninDependencies,
	request: SigninRequest,
	user: MiLocalUser,
	status: number,
	id: string,
): Promise<SigninErrorResult> {
	await appendFailedSignin(deps, request, user);
	return honoApiSigninError(status, id);
}

export async function handleApiSigninFlow(deps: SigninDependencies, request: SigninRequest): Promise<SigninFlowResult> {
	const body = request.body;
	const username = body.username;
	const password = body.password;
	const token = body.token;

	if (await isSigninRateLimited(deps, request.ip)) {
		return tooManyAuthenticationFailures();
	}

	if (typeof username !== 'string') {
		return honoApiSigninError(400, '3d81ceae-475f-4600-b2a8-2bc116157532');
	}

	if (token != null && typeof token !== 'string') {
		return honoApiSigninError(400, '3d81ceae-475f-4600-b2a8-2bc116157532');
	}

	const user = await fetchLocalUserByUsernameFromDatabase(deps.db, username);

	// 削除の処理中のアカウントは、行が残っていても無いものとして扱う。
	if (user == null || user.isDeleted) {
		return honoApiSigninError(404, '6cc579cc-885d-43d8-95c2-b8c7fc963280');
	}

	if (user.isSuspended) {
		return honoApiSigninError(403, 'e03a5f46-d309-4865-9b69-56282d94e1eb');
	}

	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);
	const securityKeysAvailable = await countUserSecurityKeysByUserIdFromDatabase(deps.db, user.id).then(
		(result) => result >= 1,
	);

	if (password == null) {
		if (profile.twoFactorEnabled) {
			return {
				status: 200,
				body: {
					finished: false,
					next: 'password',
				},
			};
		}

		return {
			status: 200,
			body: {
				finished: false,
				next: 'captcha',
			},
		};
	}

	if (typeof password !== 'string') {
		return honoApiSigninError(400, '3d81ceae-475f-4600-b2a8-2bc116157532');
	}

	const same = await comparePassword(password, profile.password!);

	if (!profile.twoFactorEnabled) {
		try {
			await verifyEnabledCaptchas(deps, body);
		} catch {
			return honoApiSigninError(400, '3d81ceae-475f-4600-b2a8-2bc116157532');
		}

		if (same) {
			return completeApiSignin(deps, request, user);
		}

		return await failApiSignin(deps, request, user, 403, '932c904e-9460-45b7-9ce6-7ed33be7eb2c');
	}

	if (token) {
		if (!same) {
			return await failApiSignin(deps, request, user, 403, '932c904e-9460-45b7-9ce6-7ed33be7eb2c');
		}

		try {
			await deps.userAuthService.twoFactorAuthenticate(profile, token);
		} catch {
			return await failApiSignin(deps, request, user, 403, 'cdf1235b-ac71-46d4-a3a6-84ccce48df6f');
		}

		return completeApiSignin(deps, request, user);
	} else if (body.credential) {
		if (!same && !profile.usePasswordLessLogin) {
			return await failApiSignin(deps, request, user, 403, '932c904e-9460-45b7-9ce6-7ed33be7eb2c');
		}

		const authorized = await deps.webAuthnService.verifyAuthentication(
			user.id,
			body.credential as AuthenticationResponseJSON,
		);

		if (authorized) {
			return completeApiSignin(deps, request, user);
		}

		return await failApiSignin(deps, request, user, 403, '93b86c4b-72f9-40eb-9815-798928603d1e');
	} else if (securityKeysAvailable) {
		if (!same && !profile.usePasswordLessLogin) {
			return await failApiSignin(deps, request, user, 403, '932c904e-9460-45b7-9ce6-7ed33be7eb2c');
		}

		const authRequest = await deps.webAuthnService.initiateAuthentication(user.id);

		return {
			status: 200,
			body: {
				finished: false,
				next: 'passkey',
				authRequest,
			},
		};
	}

	if (!same || !profile.twoFactorEnabled) {
		return await failApiSignin(deps, request, user, 403, '932c904e-9460-45b7-9ce6-7ed33be7eb2c');
	}

	return {
		status: 200,
		body: {
			finished: false,
			next: 'totp',
		},
	};
}
