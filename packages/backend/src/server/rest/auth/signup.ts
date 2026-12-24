/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import type { MeDetailedApiResponse } from '../user/user.js';
import type * as Redis from 'ioredis';
import {
	verifyCap,
	verifyHcaptcha,
	verifyRecaptcha,
	verifyTurnstile,
	verifyTestcaptcha,
} from '@/core/captcha/captcha-logic.js';
import { toPuny } from '@/misc/to-puny.js';
import { hashPassword } from '@/misc/password.js';
import type { Config } from '@/config.js';
import { isKeywordIncluded } from '@/misc/is-keyword-included.js';
import { fetchMetaFromDatabase } from '@/core/meta/meta-store.js';
import {
	createSignupAccountInDatabase,
	DuplicatedUsernameError,
	RootUserAlreadyAssignedError,
	UsedUsernameError,
} from '@/core/account/signup-store.js';
import { isUsedUsername } from '@/core/account/used-username-store.js';
import {
	consumeRegistrationTicketInDatabase,
	isRegistrationTicketUsableInDatabase,
	linkRegistrationTicketToPendingUserInDatabase,
} from '@/core/invite/registration-ticket-store.js';
import {
	createUserPendingInDatabase,
	deleteUserPendingFromDatabase,
	fetchUserPendingByCodeFromDatabase,
	isUserPendingExpired,
} from '@/core/account/user-pending-store.js';
import {
	countVerifiedUserProfilesByEmailFromDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import { fetchLocalUserByUsernameFromDatabase } from '@/core/user/user-store.js';
import type { EmailService } from '@/core/email/email-service.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';
import { genId } from '@/misc/id/gen-id.js';
import { acquireAdvisoryTransactionLockInDatabase } from '@/misc/db-advisory-lock.js';
import { L_CHARS, secureRndstr } from '@/misc/secure-rndstr.js';
import { generateNativeUserToken } from '@/misc/token.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { InternalEventPublisher } from '../../../core/events.js';
import { enqueueSystemWebhookDeliverJob } from '@/core/queue/system-webhook-queue.js';
import { listSystemWebhooksFromDatabase } from '@/core/webhook/system-webhook-store.js';
import type { SystemWebhookDeliverQueue } from '@/core/queue/queues.js';
import { rateLimitExceededError, signupValidationError } from '../error.js';
import { assertApiRateLimit, isApiRateLimitedForUser } from '../rate-limit.js';
import { completeApiSignin } from './signin.js';
import type { SigninDependencies, SigninFlowResult, SigninRequest } from './signin.js';
import { packUserLite } from '../../../core/user/user-packing.js';
import type { MePackingDependencies } from '../../../core/user/user-packing.js';
import { packMeDetailed } from '../user/user.js';

type SignupBody = {
	'cap-response'?: unknown;
	'hcaptcha-response'?: unknown;
	'g-recaptcha-response'?: unknown;
	'turnstile-response'?: unknown;
	'testcaptcha-response'?: unknown;
	username?: unknown;
	password?: unknown;
	host?: unknown;
	invitationCode?: unknown;
	emailAddress?: unknown;
};

export type SignupResponse = MeDetailedApiResponse & {
	token: string;
};

export type SignupDependencies = {
	config: Config;
	db: MiDrizzleDatabase;
	meta: MiMeta;
	publishInternalEvent?: InternalEventPublisher;
	/** userCreated system webhook の配送に必要。省略時は通知しない。 */
	systemWebhookDeliverQueue?: SystemWebhookDeliverQueue;
};

function validateUsername(username: unknown): asserts username is string {
	if (typeof username !== 'string' || !/^\w{1,20}$/.test(username)) {
		throw signupValidationError('INVALID_USERNAME');
	}
}

function validatePassword(password: unknown): asserts password is string {
	if (typeof password !== 'string' || password.length < 1) {
		throw signupValidationError('INVALID_PASSWORD');
	}
}

function normalizeHost(host: unknown): string | null {
	if (host == null) {
		return null;
	}
	if (typeof host !== 'string') {
		throw signupValidationError('INVALID_HOST');
	}

	const normalized = toPuny(host);
	if (normalized === '') {
		throw signupValidationError('INVALID_HOST');
	}

	return normalized;
}

/** 確認メールの送信の回数。宛先ごとの制限は、同じ相手に何度も送らないため、接続元ごとの制限は、多くの宛先に送らせないためにある。 */
const SIGNUP_EMAIL_LIMIT_PER_ADDRESS = { duration: 60 * 60 * 1000, max: 5 };
const SIGNUP_EMAIL_LIMIT_PER_IP = { duration: 60 * 60 * 1000, max: 20 };
/** user_pending.email と user_profile.email の長さ。 */
const MAX_EMAIL_ADDRESS_LENGTH = 128;

/** テスト環境では、招待コードなしでアカウントを用意できるようにする。 */
function isInvitationRequired(meta: MiMeta): boolean {
	return meta.disableRegistration && process.env['NODE_ENV'] !== 'test';
}

function requireString(value: unknown, errorCode: string): string {
	if (typeof value !== 'string' || value === '') {
		throw signupValidationError(errorCode);
	}
	return value;
}

function assertUsernameAvailableForNonRoot(meta: MiMeta, usernameLower: string): void {
	if (meta.preservedUsernames.map((x) => x.toLowerCase()).includes(usernameLower)) {
		throw signupValidationError('USED_USERNAME');
	}

	if (isKeywordIncluded(usernameLower, meta.prohibitedWordsForNameOfUser)) {
		throw signupValidationError('USED_USERNAME');
	}
}

export async function packSignupUser(
	deps: MePackingDependencies,
	user: MiUser,
	token: string,
	options: { includeUnread?: boolean } = {},
): Promise<SignupResponse> {
	// MeDetailed は交差型なので、展開すると片方の省略可能な項目の型が混ざる。組み立てたものに token だけを足す。
	return Object.assign(await packMeDetailed(deps, user, { ...options, includeSecrets: true }), { token });
}

export async function createLocalSignupAccount(
	deps: SignupDependencies,
	params: {
		username: string;
		passwordHash: string | null;
		host: string | null;
		ignorePreservedUsernames?: boolean;
		rootClaim?: 'auto' | 'required' | 'skip';
		/** アカウントの作成と同じ transaction で行う処理。 */
		onCreated?: (tx: MiDrizzleDatabase, accountId: MiUser['id']) => Promise<void>;
	},
): Promise<{
	account: MiUser;
	token: string;
}> {
	const usernameLower = params.username.toLowerCase();

	if (!params.ignorePreservedUsernames && deps.meta.rootUserId != null) {
		assertUsernameAvailableForNonRoot(deps.meta, usernameLower);
	}

	const token = generateNativeUserToken();
	const keyPair = await genRsaKeyPair();
	const remoteUri = params.host == null ? null : `https://${params.host}/users/${params.username}`;
	const beforeMeta = { ...deps.meta };
	const accountData = {
		id: genId(),
		username: params.username,
		usernameLower,
		host: params.host,
		uri: remoteUri,
		inbox: remoteUri == null ? null : `${remoteUri}/inbox`,
		sharedInbox: params.host == null ? null : `https://${params.host}/inbox`,
		followersUri: remoteUri == null ? null : `${remoteUri}/followers`,
		token,
		passwordHash: params.passwordHash,
		publicKey: keyPair.publicKey,
		privateKey: keyPair.privateKey,
	};
	const createAccount = async (claimRoot: boolean) =>
		await createSignupAccountInDatabase(deps.db, {
			...accountData,
			claimRoot,
			...(params.onCreated == null ? {} : { onCreated: params.onCreated }),
		});
	const handleCreationError = (error: unknown): never => {
		if (error instanceof DuplicatedUsernameError) {
			throw signupValidationError('DUPLICATED_USERNAME');
		}
		if (error instanceof UsedUsernameError) {
			throw signupValidationError('USED_USERNAME');
		}
		throw error;
	};

	const rootClaim = params.rootClaim ?? 'auto';
	const shouldClaimRoot = rootClaim === 'required' || (rootClaim === 'auto' && deps.meta.rootUserId == null);
	let created: Awaited<ReturnType<typeof createAccount>>;
	try {
		created = await createAccount(shouldClaimRoot);
	} catch (error) {
		if (!(error instanceof RootUserAlreadyAssignedError)) {
			handleCreationError(error);
		}
		// rootClaim を明示指定した呼び出し元 (管理者によるアカウント作成) は root 競合を自分で扱う。
		if (rootClaim !== 'auto') {
			throw error;
		}
		// 別のリクエストが先に root を取っていた場合は、通常ユーザーとして作り直す。
		const currentMeta = await fetchMetaFromDatabase(deps.db);
		if (!params.ignorePreservedUsernames) {
			assertUsernameAvailableForNonRoot(currentMeta, usernameLower);
		}
		created = await createAccount(false).catch(handleCreationError);
	}
	const { account, rootClaimed } = created;

	if (rootClaimed) {
		deps.meta.rootUserId = account.id;
		deps.meta.rootUser = null;
		deps.publishInternalEvent?.('metaUpdated', { before: beforeMeta, after: deps.meta });
	}

	// userCreated system webhook はエンキューのみ行い、登録処理の完了を待たせない。
	if (deps.systemWebhookDeliverQueue != null) {
		const queue = deps.systemWebhookDeliverQueue;
		void (async () => {
			const webhooks = await listSystemWebhooksFromDatabase(deps.db, { isActive: true, on: ['userCreated'] });
			if (webhooks.length === 0) {
				return;
			}
			const packed = await packUserLite(deps, account);
			await Promise.all(
				webhooks.map((webhook) => enqueueSystemWebhookDeliverJob(queue, deps.config, webhook, 'userCreated', packed)),
			);
		})().catch(() => {});
	}

	return { account, token };
}

type EmailSignupDependencies = SignupDependencies &
	MePackingDependencies & {
		redis: Redis.Redis;
		emailService: Pick<EmailService, 'sendEmail' | 'validateEmailAddress'>;
	};

/**
 * 登録を確認待ちとして保存し、確認メールを送る。アカウントは確認が済んだときに作る。
 *
 * 登録済みのアドレスかどうかは、そのアドレスに届くメールの文面だけで伝える。
 * 応答と、保存や回数制限の扱いは変えない。
 */
async function requestSignupConfirmation(
	deps: EmailSignupDependencies,
	params: { username: string; password: string; emailAddress: string; invitationCode: string | null; ip: string },
): Promise<void> {
	const { username, emailAddress, invitationCode } = params;

	if (
		emailAddress.length > MAX_EMAIL_ADDRESS_LENGTH ||
		!(await deps.emailService.validateEmailAddress(emailAddress)).available
	) {
		throw signupValidationError('INVALID_EMAIL_ADDRESS');
	}

	if (deps.meta.rootUserId != null) {
		assertUsernameAvailableForNonRoot(deps.meta, username.toLowerCase());
	}
	if ((await fetchLocalUserByUsernameFromDatabase(deps.db, username)) != null) {
		throw signupValidationError('DUPLICATED_USERNAME');
	}
	if (await isUsedUsername(deps.db, username)) {
		throw signupValidationError('USED_USERNAME');
	}

	await assertApiRateLimit(deps, 'signup-email', SIGNUP_EMAIL_LIMIT_PER_IP, params.ip);
	const addressHash = createHash('sha256').update(emailAddress.toLowerCase()).digest('hex');
	if (
		await isApiRateLimitedForUser(deps, { key: 'signup-email-address', ...SIGNUP_EMAIL_LIMIT_PER_ADDRESS }, addressHash)
	) {
		throw rateLimitExceededError();
	}

	const id = genId();
	const code = secureRndstr(32, { chars: L_CHARS });
	const password = await hashPassword(params.password);
	await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		await createUserPendingInDatabase(tx, { id, code, username, email: emailAddress, password });
		if (invitationCode != null && !(await linkRegistrationTicketToPendingUserInDatabase(tx, invitationCode, id))) {
			throw signupValidationError('INVALID_INVITATION_CODE');
		}
	});

	const { url } = deps.config.instance;
	const isRegistered = (await countVerifiedUserProfilesByEmailFromDatabase(deps.db, emailAddress)) !== 0;
	const link = `${url}/signup-complete/${code}`;
	const [subject, html, text] = isRegistered
		? [
				'Signup',
				`A signup with this email address was requested on ${url}, but an account with this address already exists. No new account was created. You can log in with the existing account.<br>If you did not request this, you can ignore this email.`,
				`A signup with this email address was requested on ${url}, but an account with this address already exists. No new account was created. You can log in with the existing account. If you did not request this, you can ignore this email.`,
			]
		: [
				'Signup',
				`To complete signup, please click this link within 30 minutes:<br><a href="${link}">${link}</a>`,
				`To complete signup, please click this link within 30 minutes: ${link}`,
			];

	try {
		await deps.emailService.sendEmail(emailAddress, subject!, html!, text!);
	} catch {
		// 失敗の内容は送信側が記録する。招待コードは未使用のままなので、同じコードでやり直せる。
		await deleteUserPendingFromDatabase(deps.db, id);
		throw signupValidationError('EMAIL_SEND_FAILED');
	}
}

/** 確認メールを送ったときは null を返す。 */
export async function signupWithApi(
	deps: EmailSignupDependencies & Pick<SigninDependencies, 'httpRequestService'>,
	body: SignupBody,
	ip: string,
): Promise<SignupResponse | null> {
	const invitationCode = isInvitationRequired(deps.meta)
		? requireString(body.invitationCode, 'INVITATION_REQUIRED')
		: null;
	const emailAddress = deps.meta.emailRequiredForSignup
		? requireString(body.emailAddress, 'EMAIL_REQUIRED_FOR_SIGNUP')
		: null;
	if (emailAddress != null && !deps.meta.enableEmail) {
		throw signupValidationError('EMAIL_NOT_CONFIGURED');
	}
	validateUsername(body.username);
	validatePassword(body.password);
	if (deps.meta.enableCap) {
		if (!deps.meta.capSecretKey || !deps.meta.capSiteKey || !deps.meta.capInstanceUrl) {
			throw signupValidationError('CAPTCHA_REQUIRED');
		}
		try {
			await verifyCap(
				deps.httpRequestService,
				deps.meta.capSecretKey,
				deps.meta.capSiteKey,
				deps.meta.capInstanceUrl,
				body['cap-response'] as string | null | undefined,
			);
		} catch {
			throw signupValidationError('CAPTCHA_FAILED');
		}
	}

	const captchas = [
		{
			enabled: deps.meta.enableHcaptcha,
			secret: deps.meta.hcaptchaSecretKey,
			response: body['hcaptcha-response'],
			verify: verifyHcaptcha,
		},
		{
			enabled: deps.meta.enableRecaptcha,
			secret: deps.meta.recaptchaSecretKey,
			response: body['g-recaptcha-response'],
			verify: verifyRecaptcha,
		},
		{
			enabled: deps.meta.enableTurnstile,
			secret: deps.meta.turnstileSecretKey,
			response: body['turnstile-response'],
			verify: verifyTurnstile,
		},
	];
	for (const captcha of captchas) {
		if (!captcha.enabled) continue;
		if (!captcha.secret) throw signupValidationError('CAPTCHA_REQUIRED');
		try {
			await captcha.verify(
				deps.httpRequestService,
				captcha.secret,
				typeof captcha.response === 'string' ? captcha.response : undefined,
			);
		} catch {
			throw signupValidationError('CAPTCHA_FAILED');
		}
	}
	if (deps.meta.enableTestcaptcha) {
		try {
			await verifyTestcaptcha(
				typeof body['testcaptcha-response'] === 'string' ? body['testcaptcha-response'] : undefined,
			);
		} catch {
			throw signupValidationError('CAPTCHA_FAILED');
		}
	}

	const username = body.username;

	// 使えない招待コードで、鍵の生成やメールの送信まで進まないようにする。使用済みにできるかは、保存するときに確かめる。
	if (invitationCode != null && !(await isRegistrationTicketUsableInDatabase(deps.db, invitationCode))) {
		throw signupValidationError('INVALID_INVITATION_CODE');
	}

	if (emailAddress != null) {
		await requestSignupConfirmation(deps, { username, password: body.password, emailAddress, invitationCode, ip });
		return null;
	}

	const normalizedHost = process.env['NODE_ENV'] === 'test' ? normalizeHost(body.host) : null;

	const hash = await hashPassword(body.password);
	const { account, token } = await createLocalSignupAccount(deps, {
		username,
		host: normalizedHost,
		passwordHash: hash,
		...(invitationCode == null
			? {}
			: {
					onCreated: async (tx, accountId) => {
						if (!(await consumeRegistrationTicketInDatabase(tx, { code: invitationCode }, accountId))) {
							throw signupValidationError('INVALID_INVITATION_CODE');
						}
					},
				}),
	});

	return await packSignupUser(deps, account, token);
}

export async function signupPendingWithApi(
	deps: SignupDependencies & SigninDependencies,
	request: SigninRequest,
): Promise<SigninFlowResult> {
	const code = requireString(request.body.code, 'INVALID_CODE');
	const pendingUser = await fetchUserPendingByCodeFromDatabase(deps.db, code);
	if (pendingUser == null) {
		throw signupValidationError('INVALID_CODE');
	}
	if (isUserPendingExpired(pendingUser)) {
		throw signupValidationError('EXPIRED');
	}

	const { account } = await createLocalSignupAccount(deps, {
		username: pendingUser.username,
		passwordHash: pendingUser.password,
		host: null,
		onCreated: async (tx, accountId) => {
			// 確認待ちの削除、アドレスの設定、招待コードの使用を、アカウントの作成と一緒に確定する。
			if (!(await deleteUserPendingFromDatabase(tx, pendingUser.id))) {
				throw signupValidationError('INVALID_CODE');
			}

			await acquireAdvisoryTransactionLockInDatabase(tx, 'signup-email', pendingUser.email.toLowerCase());
			if ((await countVerifiedUserProfilesByEmailFromDatabase(tx, pendingUser.email)) !== 0) {
				throw signupValidationError('USED_EMAIL_ADDRESS');
			}
			await updateUserProfileInDatabase(tx, accountId, {
				email: pendingUser.email,
				emailVerified: true,
				emailVerifyCode: null,
			});

			// 招待コードが別の登録に付け替えられたか、削除されたか、申し込みの後に招待制へ変わったときは、結び付く招待コードが無い。
			const consumed = await consumeRegistrationTicketInDatabase(tx, { pendingUserId: pendingUser.id }, accountId);
			if (!consumed && isInvitationRequired(deps.meta)) {
				throw signupValidationError('INVALID_INVITATION_CODE');
			}
		},
	});

	return await completeApiSignin(deps, request, account as MiLocalUser);
}
