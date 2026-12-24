/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as adminContracts } from '@/server/rest/contracts/admin.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { z } from 'zod';
import { deleteAccountWithSideEffects } from '@/core/account/delete-account-logic.js';
import { fetchMetaFromDatabase } from '@/core/meta/meta-store.js';
import { logModerationEventInDatabase } from '@/core/moderation/moderation-log-logic.js';
import type { DbQueue, DeliverQueue } from '@/core/queue/queues.js';
import { RootUserAlreadyAssignedError } from '@/core/account/signup-store.js';
import { fetchOrCreateSystemAccount } from '@/core/system-account/system-account-runtime.js';
import { updateSystemAccountUserInDatabase } from '@/core/system-account/system-account-store.js';
import { fetchUserProfileByEmailFromDatabase } from '@/core/user/user-profile-store.js';
import { fetchUserByIdFromDatabase, fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { misskeyId } from '@/misc/zod-params.js';
import { omitUndefined } from '@/misc/clone.js';
import { descriptionSchema, localUsernameSchema, passwordSchema } from '@/models/User.js';
import type { MiLocalUser } from '@/models/User.js';
import { hashPassword } from '@/misc/password.js';
import { publishAccountUpdateDeliveryAfterCommit } from '@/core/account/account-update-delivery.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { ApiError } from '../error.js';
import { saveAccountAndEnqueueDelivery } from '../account/account-update.js';
import type { AccountUpdateDependencies } from '../account/account-update.js';
import type { Authenticated } from '../auth/auth.js';
import type { InternalEventPublisher } from '../../../core/events.js';
import { userIsAdministrator } from '../../../core/role/role-policy.js';
import { createLocalSignupAccount, packSignupUser } from '../auth/signup.js';
import type { SignupDependencies, SignupResponse } from '../auth/signup.js';
import { packMeDetailed, packUserDetailedNotMe } from '../user/user.js';
import type { MePackingDependencies } from '../../../core/user/user-packing.js';
import type { MeDetailedApiResponse, UserDetailedNotMeApiResponse } from '../user/user.js';
import { parseApiParams } from '../validation.js';

export type AdminAccountsDependencies = MePackingDependencies &
	AccountUpdateDependencies &
	SignupDependencies & {
		dbQueue: DbQueue;
		deliverQueue: DeliverQueue;
		publishInternalEvent?: InternalEventPublisher;
	};

export const adminAccountCreateParamDef = z.object({
	username: localUsernameSchema,
	password: passwordSchema,
	setupPassword: z.string().nullable().optional(),
});

export const adminAccountsFindByEmailParamDef = z.object({
	email: z.string(),
});

export const adminAccountDeleteParamDef = z.object({
	userId: misskeyId(),
});

export const adminUpdateProxyAccountParamDef = z.object({
	description: descriptionSchema.nullable().optional(),
});

function adminAccountCreateAccessDeniedError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'Access denied.',
		code: 'ACCESS_DENIED',
		id: '1fb7cb09-d46a-4fff-b8df-057708cce513',
	});
}

function adminAccountCreateWrongInitialPasswordError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'Initial password is incorrect.',
		code: 'INCORRECT_INITIAL_PASSWORD',
		id: '97147c55-1ae1-4f6f-91d6-e1c3e0e76d62',
	});
}

function adminAccountNoSuchUserError(id: string): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such user.',
		code: 'NO_SUCH_USER',
		id,
	});
}

export async function handleApiAdminAccountsCreate(
	deps: AdminAccountsDependencies,
	auth: Authenticated,
	body: Record<string, unknown>,
): Promise<SignupResponse> {
	const params = parseApiParams(adminAccountCreateParamDef, body);
	const currentMeta = await fetchMetaFromDatabase(deps.db);
	const rootUserId = currentMeta.rootUserId;

	if (rootUserId == null && auth.user == null && auth.token == null) {
		if (deps.config.instance.setupPassword != null) {
			if (params.setupPassword !== deps.config.instance.setupPassword) {
				throw adminAccountCreateWrongInitialPasswordError();
			}
		} else if (params.setupPassword != null && params.setupPassword.trim() !== '') {
			throw adminAccountCreateWrongInitialPasswordError();
		}
	} else if (
		auth.token !== null ||
		// root だけに限ると、後から管理者ロールを付与したアカウントがこのAPIを使えない
		!(await userIsAdministrator({ ...deps, meta: currentMeta }, auth.user))
	) {
		throw adminAccountCreateAccessDeniedError();
	}

	let created: Awaited<ReturnType<typeof createLocalSignupAccount>>;
	try {
		created = await createLocalSignupAccount(deps, {
			username: params.username,
			passwordHash: await hashPassword(params.password),
			host: null,
			ignorePreservedUsernames: true,
			rootClaim: rootUserId == null ? 'required' : 'skip',
		});
	} catch (error) {
		if (error instanceof RootUserAlreadyAssignedError) {
			throw adminAccountCreateAccessDeniedError();
		}
		throw error;
	}

	return await packSignupUser(deps, created.account, created.token, { includeUnread: false });
}

export async function handleApiAdminAccountsFindByEmail(
	deps: AdminAccountsDependencies,
	params: Params<typeof adminAccountsFindByEmailParamDef>,
	errors: ContractErrors<(typeof adminContracts)['admin/accounts/find-by-email']>,
): Promise<UserDetailedNotMeApiResponse> {
	const profile = await fetchUserProfileByEmailFromDatabase(deps.db, params.email);

	if (profile == null) {
		throw errors.userNotFound();
	}

	return await packUserDetailedNotMe(deps, await fetchUserByIdOrFailFromDatabase(deps.db, profile.userId), null, {
		ignoreVisitorVisibility: true,
	});
}

export async function handleApiAdminAccountsDelete(
	deps: AdminAccountsDependencies,
	me: MiLocalUser,
	params: Params<typeof adminAccountDeleteParamDef>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);

	if (user == null) {
		throw adminAccountNoSuchUserError('f26ff6c4-278d-4c07-af5a-224c9d1e53f3');
	}

	await deleteAccountWithSideEffects(deps, user, me);
}

export async function handleApiAdminDeleteAccount(
	deps: AdminAccountsDependencies,
	me: MiLocalUser,
	params: Params<typeof adminAccountDeleteParamDef>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	if (user == null) {
		throw adminAccountNoSuchUserError('7ccf53b8-f359-45a7-b376-5f05a7bdfa93');
	}
	if (user.isDeleted) {
		return;
	}

	await deleteAccountWithSideEffects(deps, user, me);
}

export async function handleApiAdminUpdateProxyAccount(
	deps: AdminAccountsDependencies,
	me: MiLocalUser,
	params: Params<typeof adminUpdateProxyAccountParamDef>,
): Promise<MeDetailedApiResponse> {
	const proxy = await fetchOrCreateSystemAccount(deps.db, deps.config, deps.meta, 'proxy');
	const { after, accountUpdateOutboxId } = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		return await saveAccountAndEnqueueDelivery({ ...deps, db: tx }, proxy.id, async () => {
			await updateSystemAccountUserInDatabase(
				tx,
				omitUndefined({
					userId: proxy.id,
					description: params.description,
				}),
			);
		});
	});
	if (accountUpdateOutboxId != null) publishAccountUpdateDeliveryAfterCommit(deps, accountUpdateOutboxId);

	if (params.description !== undefined) {
		void logModerationEventInDatabase(deps, me, 'updateProxyAccountDescription', {
			before: null,
			after: params.description,
		});
	}

	return await packMeDetailed(deps, after.user, {
		includeSecrets: false,
		includeUnread: false,
	});
}
