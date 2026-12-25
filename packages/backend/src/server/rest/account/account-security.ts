/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as iContracts } from '@/server/rest/contracts/i.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { z } from 'zod';
import { hashPassword, comparePassword } from '@/misc/password.js';
import { deleteAccountWithSideEffects } from '@/core/account/delete-account-logic.js';
import type { EmailService } from '@/core/email/email-service.js';
import type { DbQueue, DeliverQueue } from '@/core/queue/queues.js';
import type { UserAuthService } from '@/core/account/user-auth-service.js';
import { fetchUserByIdOrFailFromDatabase, updateUserInDatabase } from '@/core/user/user-store.js';
import {
	fetchUserProfileByUserIdOrFailFromDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import { generateNativeUserToken } from '@/misc/token.js';
import { L_CHARS, secureRndstr } from '@/misc/secure-rndstr.js';
import { omitUndefined } from '@/misc/clone.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiLocalUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { ApiError } from '../error.js';
import type { CredentialEventPublisher, InternalEventPublisher, MainStreamPublisher } from '../../../core/events.js';
import { packMeDetailed } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { MeDetailedApiResponse } from '../user/user.js';
import { parseApiParams } from '../validation.js';

export type AccountSecurityDependencies = UserPackingDependencies & {
	config: Config;
	meta: MiMeta;
	db: MiDrizzleDatabase;
	dbQueue: DbQueue;
	deliverQueue: DeliverQueue;
	userAuthService: Pick<UserAuthService, 'twoFactorAuthenticate'>;
	emailService: Pick<EmailService, 'sendEmail' | 'validateEmailForAccount'>;
	publishInternalEvent?: InternalEventPublisher;
	publishCredentialEvent: CredentialEventPublisher;
	publishMainStream?: MainStreamPublisher;
};

// パスワード誤入力も2FA失敗も利用者の入力ミスなので、明示的なAPIエラーとして返す。
// 生の Error だと 500 INTERNAL_ERROR になり、クライアントが原因を出し分けられず、サーバーログにも残る。
function incorrectPasswordError(id: string): ApiError {
	return new ApiError({ status: 400, message: 'Incorrect password.', code: 'INCORRECT_PASSWORD', id });
}

function twoFactorAuthenticationFailedError(id: string): ApiError {
	return new ApiError({
		status: 400,
		message: 'Two-factor authentication failed.',
		code: 'TWO_FACTOR_AUTHENTICATION_FAILED',
		id,
	});
}

async function assertApiTwoFactorIfEnabled(
	deps: Pick<AccountSecurityDependencies, 'userAuthService'>,
	profile: MiUserProfile,
	token: string | null | undefined,
	errorId: string,
): Promise<void> {
	if (!profile.twoFactorEnabled) {
		return;
	}

	if (token == null) {
		throw twoFactorAuthenticationFailedError(errorId);
	}

	try {
		await deps.userAuthService.twoFactorAuthenticate(profile, token);
	} catch {
		throw twoFactorAuthenticationFailedError(errorId);
	}
}

export const changePasswordParamDef = z.object({
	currentPassword: z.string(),
	newPassword: z.string().min(1),
	token: z.string().nullable().optional(),
});

export async function handleApiIChangePassword(
	deps: AccountSecurityDependencies,
	me: MiLocalUser,
	params: Params<typeof changePasswordParamDef>,
): Promise<void> {
	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, me.id);

	await assertApiTwoFactorIfEnabled(deps, profile, params.token, '540239bb-cf8b-4870-8ca7-3a7f2bf8d0a1');

	const passwordMatched = await comparePassword(params.currentPassword, profile.password!);
	if (!passwordMatched) {
		throw incorrectPasswordError('b31b9d69-a1cc-47d9-a494-750046029bef');
	}

	const hash = await hashPassword(params.newPassword);

	await updateUserProfileInDatabase(deps.db, me.id, {
		password: hash,
	});
}

export const regenerateTokenParamDef = z.object({
	password: z.string(),
});

export async function handleApiIRegenerateToken(
	deps: AccountSecurityDependencies,
	me: MiLocalUser,
	params: Params<typeof regenerateTokenParamDef>,
): Promise<void> {
	const freshUser = await fetchUserByIdOrFailFromDatabase(deps.db, me.id);
	const oldToken = freshUser.token!;

	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, me.id);

	const same = await comparePassword(params.password, profile.password!);
	if (!same) {
		throw incorrectPasswordError('0fef3578-b802-47b5-abb6-38d737baaf03');
	}

	const newToken = generateNativeUserToken();

	await updateUserInDatabase(deps.db, me.id, {
		token: newToken,
	});

	await deps.publishCredentialEvent('userTokenRegenerated', { id: me.id, oldToken, newToken });
	deps.publishMainStream?.(me.id, 'myTokenRegenerated');
}

export const deleteAccountParamDef = z.object({
	password: z.string(),
	token: z.string().nullable().optional(),
});

export async function handleApiIDeleteAccount(
	deps: AccountSecurityDependencies,
	me: MiLocalUser,
	params: Params<typeof deleteAccountParamDef>,
): Promise<void> {
	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, me.id);

	await assertApiTwoFactorIfEnabled(deps, profile, params.token, '05b2bab3-0825-4a3e-a13d-8793701af4de');

	const userDetailed = await fetchUserByIdOrFailFromDatabase(deps.db, me.id);
	if (userDetailed.isDeleted) {
		return;
	}

	const passwordMatched = await comparePassword(params.password, profile.password!);
	if (!passwordMatched) {
		throw incorrectPasswordError('e7a9051d-adf7-454d-bfa7-95b3e5e2f5ac');
	}

	await deleteAccountWithSideEffects(deps, me);
}

export const updateEmailParamDef = z.object({
	password: z.string(),
	email: z.string().nullable().optional(),
	token: z.string().nullable().optional(),
});

export async function handleApiIUpdateEmail(
	deps: AccountSecurityDependencies,
	me: MiLocalUser,
	params: Params<typeof updateEmailParamDef>,
	errors: ContractErrors<(typeof iContracts)['i/update-email']>,
): Promise<MeDetailedApiResponse> {
	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, me.id);

	await assertApiTwoFactorIfEnabled(deps, profile, params.token, '624fde07-67a7-4da7-b27d-086e529666b6');

	const passwordMatched = await comparePassword(params.password, profile.password!);
	if (!passwordMatched) {
		throw errors.incorrectPassword();
	}

	if (params.email != null) {
		const res = await deps.emailService.validateEmailForAccount(params.email);
		if (!res.available) {
			throw errors.unavailable();
		}
	} else if (deps.meta.emailRequiredForSignup) {
		throw errors.emailRequired();
	}

	const code = params.email != null ? secureRndstr(16, { chars: L_CHARS }) : null;

	// 確認コードは、送った先のアドレスだけを確認済みにできる。申し込みが重なっても別のアドレスと組にならないよう、1 回で保存する。
	await updateUserProfileInDatabase(
		deps.db,
		me.id,
		omitUndefined({
			email: params.email,
			emailVerified: false,
			emailVerifyCode: code,
		}),
	);

	const iObj = await packMeDetailed(deps, me, { includeSecrets: true });

	deps.publishMainStream?.(me.id, 'meUpdated', iObj);

	if (params.email != null) {
		const link = `${deps.config.instance.url}/verify-email/${code}`;

		void deps.emailService.sendEmail(
			params.email,
			'Email verification',
			`To verify email, please click this link:<br><a href="${link}">${link}</a>`,
			`To verify email, please click this link: ${link}`,
		);
	}

	return iObj;
}
