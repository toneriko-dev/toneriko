/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as adminContracts } from '@/server/rest/contracts/admin.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { hashPasswordSync } from '@/misc/password.js';
import { z } from 'zod';
import type { Config } from '@/config.js';
import { logModerationEventInDatabase } from '@/core/moderation/moderation-log-logic.js';
import { publishAccountUpdateDeliveryAfterCommit } from '@/core/account/account-update-delivery.js';
import type { DbQueue } from '@/core/queue/queues.js';
import { fetchUserByIdFromDatabase, updateUserInDatabase } from '@/core/user/user-store.js';
import type { UserUpdate } from '@/core/user/user-store.js';
import {
	fetchUserProfileByUserIdOrFailFromDatabase,
	unsetUserMfaInDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';
import { misskeyId } from '@/misc/zod-params.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { ApiError } from '../error.js';
import { saveAccountAndEnqueueDelivery } from '../account/account-update.js';
import type { AccountUpdateDependencies } from '../account/account-update.js';
import { userIsAdministrator } from '../../../core/role/role-policy.js';
import { parseApiParams } from '../validation.js';

export type AdminUserMaintenanceDependencies = {
	config: Config;
	db: MiDrizzleDatabase;
	meta: MiMeta;
};

type AdminProfileImageDependencies = AdminUserMaintenanceDependencies &
	AccountUpdateDependencies & { dbQueue: DbQueue };

export const adminUserMaintenanceParamDef = z.object({
	userId: misskeyId(),
});

export const adminUpdateUserNoteParamDef = z.object({
	userId: misskeyId(),
	text: z.string(),
});

type ResetPasswordResponse = {
	password: string;
};

function accessDeniedError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'Access denied.',
		code: 'ACCESS_DENIED',
		id: 'cda8f8ce-89a6-4f92-8055-33bbe0c1464d',
	});
}

/**
 * パスワードリセットと MFA 解除は対象アカウントの乗っ取りそのものなので、対象が管理者なら
 * 本人以外は一律に弾く (root は常に管理者扱い)。モデレーターからの管理者乗っ取りだけでなく、
 * 管理者どうしの横取りも防ぐ。
 */
async function assertCanTakeOverUser(
	deps: AdminUserMaintenanceDependencies,
	me: MiLocalUser,
	user: MiUser,
): Promise<void> {
	if (me.id !== user.id && (await userIsAdministrator(deps, user))) {
		throw accessDeniedError();
	}
}

export async function handleApiAdminResetPassword(
	deps: AdminUserMaintenanceDependencies,
	me: MiLocalUser,
	params: Params<typeof adminUserMaintenanceParamDef>,
	errors: ContractErrors<(typeof adminContracts)['admin/reset-password']>,
): Promise<ResetPasswordResponse> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	if (user == null) {
		throw errors.noSuchUser();
	}
	await assertCanTakeOverUser(deps, me, user);

	const passwd = secureRndstr(8);
	await updateUserProfileInDatabase(deps.db, user.id, {
		password: hashPasswordSync(passwd),
	});

	await logModerationEventInDatabase(deps, me, 'resetPassword', {
		userId: user.id,
		userUsername: user.username,
		userHost: user.host,
	});

	return { password: passwd };
}

export async function handleApiAdminUnsetMfa(
	deps: AdminUserMaintenanceDependencies,
	me: MiLocalUser,
	params: Params<typeof adminUserMaintenanceParamDef>,
	errors: ContractErrors<(typeof adminContracts)['admin/unset-mfa']>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	if (user == null) {
		throw errors.noSuchUser();
	}
	await assertCanTakeOverUser(deps, me, user);

	await unsetUserMfaInDatabase(deps.db, user.id);
	await logModerationEventInDatabase(deps, me, 'unsetMfa', {
		userId: user.id,
		userUsername: user.username,
		userHost: user.host,
	});
}

/** ローカルの利用者なら、変えた Actor をフォロワーのサーバーにも届ける。 */
async function unsetProfileImage(
	deps: AdminProfileImageDependencies,
	user: Pick<MiUser, 'id' | 'host'>,
	updates: UserUpdate,
): Promise<void> {
	if (user.host != null) {
		await updateUserInDatabase(deps.db, user.id, updates);
		return;
	}
	const { accountUpdateOutboxId } = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		return await saveAccountAndEnqueueDelivery({ ...deps, db: tx }, user.id, async () => {
			await updateUserInDatabase(tx, user.id, updates);
		});
	});
	if (accountUpdateOutboxId != null) publishAccountUpdateDeliveryAfterCommit(deps, accountUpdateOutboxId);
}

export async function handleApiAdminUnsetUserAvatar(
	deps: AdminProfileImageDependencies,
	me: MiLocalUser,
	params: Params<typeof adminUserMaintenanceParamDef>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	if (user == null) {
		throw new Error('user not found');
	}
	if (user.avatarId == null) {
		return;
	}

	await unsetProfileImage(deps, user, { avatarId: null, avatarUrl: null, avatarBlurhash: null });

	await logModerationEventInDatabase(deps, me, 'unsetUserAvatar', {
		userId: user.id,
		userUsername: user.username,
		userHost: user.host,
		fileId: user.avatarId,
	});
}

export async function handleApiAdminUnsetUserBanner(
	deps: AdminProfileImageDependencies,
	me: MiLocalUser,
	params: Params<typeof adminUserMaintenanceParamDef>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	if (user == null) {
		throw new Error('user not found');
	}
	if (user.bannerId == null) {
		return;
	}

	await unsetProfileImage(deps, user, { bannerId: null, bannerUrl: null, bannerBlurhash: null });

	await logModerationEventInDatabase(deps, me, 'unsetUserBanner', {
		userId: user.id,
		userUsername: user.username,
		userHost: user.host,
		fileId: user.bannerId,
	});
}

export async function handleApiAdminUpdateUserNote(
	deps: AdminUserMaintenanceDependencies,
	me: MiLocalUser,
	params: Params<typeof adminUpdateUserNoteParamDef>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	if (user == null) {
		throw new Error('user not found');
	}

	const currentProfile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);
	await updateUserProfileInDatabase(deps.db, user.id, {
		moderationNote: params.text,
	});

	await logModerationEventInDatabase(deps, me, 'updateUserNote', {
		userId: user.id,
		userUsername: user.username,
		userHost: user.host,
		before: currentProfile.moderationNote,
		after: params.text,
	});
}
