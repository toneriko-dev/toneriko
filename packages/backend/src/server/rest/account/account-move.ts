/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as iContracts } from '@/server/rest/contracts/i.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { toPuny } from '@/misc/to-puny.js';
import { z } from 'zod';
import { fetchOrCreateSystemAccountInDatabase } from '@/core/system-account/system-account-logic.js';
import { assignRoleWithSideEffects, RoleAlreadyAssignedError } from '@/core/role/role-logic.js';
import { listRolesFromDatabase } from '@/core/role/role-store.js';
import { listRoleAssignmentsByUserIdFromDatabase } from '@/core/role/role-assignment-store.js';
import {
	listBlockeeIdsByBlockerIdAndBlockeeIdsFromDatabase,
	listBlockerIdsByBlockeeIdFromDatabase,
} from '@/core/user/blocking-store.js';
import {
	createOrExtendMutingsInDatabase,
	listActiveMutingsByMuteeIdFromDatabase,
	listPermanentMuterIdsByMuteeIdFromDatabase,
} from '@/core/user/muting-store.js';
import {
	createUserListMembershipsInDatabase,
	listUserListMembershipsByUserIdFromDatabase,
} from '@/core/user/user-list-membership-store.js';
import {
	fetchUserByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	lockUserByIdInDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import {
	listAllFollowingsByFollowerIdFromDatabase,
	listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase,
	listLocalFollowerFollowingsByFolloweeIdFromDatabase,
	lockUsersInDatabase,
	recountFollowingsInDatabase,
} from '@/core/user/following-store.js';
import type { DbQueue, RelationshipQueue } from '@/core/queue/queues.js';
import type { DbJobMap, RelationshipJobData, ThinUser } from '@/core/queue/types.js';
import { queueRetentionOptions } from '@/core/queue/const.js';
import { enqueueDbJobInOutbox, reserveDbOutboxJob, runReservedDbOutboxJob } from '@/core/queue/queue-outbox-store.js';
import { genId } from '@/misc/id/gen-id.js';
import * as Acct from '@/misc/acct.js';
import { createLogger } from '@/logger.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { ApiError } from '../error.js';
import {
	addActivityContext,
	enqueueActivityBroadcastInOutbox,
	publishActivityBroadcastAfterCommit,
} from '../../../core/activitypub/notes-ap.js';
import type { NoteApDependencies, RelayDeliverDependencies } from '../../../core/activitypub/notes-ap.js';
import { onMoveAccount } from '../../../core/antenna/antenna-delivery.js';
import {
	enqueueAccountUpdateDeliveryInOutbox,
	publishAccountUpdateDeliveryAfterCommit,
} from '@/core/account/account-update-delivery.js';
import type { AccountUpdateDependencies } from './account-update.js';
import { createRoleAssignedNotification } from '../../../core/notification/notification.js';
import type { NotificationDependencies } from '../../../core/notification/notification.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { packMeDetailed } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { MeDetailedApiResponse } from '../user/user.js';
import { genLocalUserUri } from '../user/following.js';
import type { FollowingDependencies } from '../user/following.js';
import { parseApiParams } from '../validation.js';
import { resolveMoveDestination, resolveUser } from '../activitypub/ap-person.js';
import type { ApPersonDependencies, UpdatePersonDependencies } from '../activitypub/ap-person.js';

const accountMoveLogger = createLogger('account-move', 'yellow');

const MOVE_BATCH_SIZE = 500;

export type AccountMoveDependencies = RolePolicyDependencies &
	FollowingDependencies &
	NotificationDependencies &
	NoteApDependencies &
	RelayDeliverDependencies &
	AccountUpdateDependencies &
	UserPackingDependencies & {
		dbQueue: DbQueue;
		relationshipQueue: RelationshipQueue;
	};

function iMoveNoSuchUserError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such user.',
		code: 'NO_SUCH_USER',
		id: 'fcd2eef9-a9b2-4c4f-8624-038099e90aa5',
	});
}
function iMoveUriNullError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'User ActivityPup URI is null.',
		code: 'URI_NULL',
		id: 'bf326f31-d430-4f97-9933-5d61e4d48a23',
	});
}
export const iMoveParamDef = z.object({
	moveToAccount: z.string(),
});

function getUserUri(config: Pick<Config, 'instance'>, user: MiUser): string | null {
	return user.host != null ? user.uri : genLocalUserUri(config, user.id);
}

async function resolveMoveDestinationUser(deps: AccountMoveDependencies, acct: string): Promise<MiUser> {
	const { username, host } = Acct.parse(acct);
	const normalizedHost = host == null || toPuny(host) === toPuny(deps.config.runtime.host) ? null : toPuny(host);
	// 未知のリモートユーザーは WebFinger で解決する。
	// deps の型に ApPersonDependencies を混ぜると型エイリアスが循環参照になるため、呼び出し時にキャストする
	// (shell の実 deps は両方を満たす)
	return await resolveUser(deps as unknown as ApPersonDependencies, username, normalizedHost).catch(() => {
		throw iMoveNoSuchUserError();
	});
}

function renderMove(config: Pick<Config, 'instance'>, src: { id: MiUser['id'] }, dst: MiUser): Record<string, unknown> {
	const srcUri = genLocalUserUri(config, src.id);
	return {
		id: `${config.instance.url}/moves/${src.id}/${dst.id}`,
		actor: srcUri,
		type: 'Move',
		object: srcUri,
		target: getUserUri(config, dst),
	};
}

/** 後続の処理を再実行しても、同じ相手のジョブは同じ ID になり、キューに残っている間は二重に登録しない。 */
async function enqueueRelationshipJobs(
	deps: Pick<AccountMoveDependencies, 'config' | 'relationshipQueue'>,
	moveJobId: string,
	name: 'follow' | 'unfollow' | 'block',
	rels: { from: ThinUser; to: ThinUser }[],
	opts: { delay?: number } = {},
): Promise<void> {
	const jobs = rels.map(({ from, to }) => ({
		name,
		data: { from: { id: from.id }, to: { id: to.id } } satisfies RelationshipJobData,
		opts: { ...opts, ...queueRetentionOptions(deps.config), jobId: `${moveJobId}-${name}-${from.id}-${to.id}` },
	}));
	for (let start = 0; start < jobs.length; start += MOVE_BATCH_SIZE) {
		await deps.relationshipQueue.addBulk(jobs.slice(start, start + MOVE_BATCH_SIZE));
	}
}

async function copyBlocking(
	deps: AccountMoveDependencies,
	moveJobId: string,
	src: ThinUser,
	dst: ThinUser,
): Promise<void> {
	const dstBlockerIds = new Set(await listBlockerIdsByBlockeeIdFromDatabase(deps.db, dst.id));
	const blockerIds = (await listBlockerIdsByBlockeeIdFromDatabase(deps.db, src.id)).filter(
		(id) => id !== dst.id && !dstBlockerIds.has(id),
	);
	await enqueueRelationshipJobs(
		deps,
		moveJobId,
		'block',
		blockerIds.map((id) => ({ from: { id }, to: dst })),
	);
}

async function copyMutings(deps: AccountMoveDependencies, src: ThinUser, dst: ThinUser): Promise<void> {
	const oldMutings = await listActiveMutingsByMuteeIdFromDatabase(deps.db, src.id, new Date());
	if (oldMutings.length === 0) {
		return;
	}

	const existingMutingsMuterUserIds = await listPermanentMuterIdsByMuteeIdFromDatabase(deps.db, dst.id);
	const existingMutingsMuterUserIdSet = new Set(existingMutingsMuterUserIds);

	const newMutings = new Map<string, { muterId: string; muteeId: string; expiresAt: Date | null }>();
	const nextId = (): string => {
		let id: string;
		do {
			id = genId();
		} while (newMutings.has(id));
		return id;
	};
	for (const muting of oldMutings) {
		if (muting.muterId === dst.id || existingMutingsMuterUserIdSet.has(muting.muterId)) {
			continue;
		}
		newMutings.set(nextId(), {
			muterId: muting.muterId,
			muteeId: dst.id,
			expiresAt: muting.expiresAt,
		});
	}

	const values = Array.from(newMutings.entries()).map(([id, value]) => ({ id, ...value }));
	for (let start = 0; start < values.length; start += MOVE_BATCH_SIZE) {
		const batch = values.slice(start, start + MOVE_BATCH_SIZE);
		await deps.db.transaction(async (transaction) => {
			const tx = transaction as MiDrizzleDatabase;
			await lockUsersInDatabase(tx, [dst.id, ...batch.map((value) => value.muterId)]);
			await createOrExtendMutingsInDatabase(tx, batch);
		});
		// 再実行は保存済みの人を除くので、次の組が失敗しても知らせが残らないように、組ごとに知らせる。
		for (const { muterId, muteeId } of batch) deps.publishInternalEvent?.('mute', { muterId, muteeId });
	}
}

async function copyRoles(deps: AccountMoveDependencies, src: ThinUser, dst: MiUser): Promise<void> {
	const oldRoleAssignments = await listRoleAssignmentsByUserIdFromDatabase(deps.db, src.id);
	if (oldRoleAssignments.length === 0) {
		return;
	}

	const now = Date.now();
	const activeOldRoleAssignments = oldRoleAssignments.filter((a) => a.expiresAt == null || a.expiresAt.getTime() > now);
	if (activeOldRoleAssignments.length === 0) {
		return;
	}

	const roles = await listRolesFromDatabase(deps.db);
	const roleById = new Map(roles.map((role) => [role.id, role]));
	for (const oldRoleAssignment of activeOldRoleAssignments) {
		const role = roleById.get(oldRoleAssignment.roleId);
		if (role == null) {
			continue;
		}
		if (!role.preserveAssignmentOnMoveAccount) {
			continue;
		}

		try {
			await assignRoleWithSideEffects(
				{
					db: deps.db,
					genId,
					publishInternalEvent: deps.publishInternalEvent,
					notifyRoleAssigned: (userId, _roleId, assignedRole) =>
						createRoleAssignedNotification(deps, userId, assignedRole),
				},
				{
					userId: dst.id,
					roleId: role.id,
					expiresAt: oldRoleAssignment.expiresAt,
				},
			);
		} catch (e) {
			if (e instanceof RoleAlreadyAssignedError) {
				continue;
			}
			throw e;
		}
	}
}

async function updateLists(
	deps: AccountMoveDependencies,
	moveJobId: string,
	src: ThinUser,
	dst: MiUser,
): Promise<void> {
	const oldMemberships = await listUserListMembershipsByUserIdFromDatabase(deps.db, src.id);
	if (oldMemberships.length === 0) {
		return;
	}

	const existingUserListIds = (await listUserListMembershipsByUserIdFromDatabase(deps.db, dst.id)).map(
		(m) => m.userListId,
	);
	const existingUserListIdSet = new Set(existingUserListIds);
	const blockeeIds = new Set(
		await listBlockeeIdsByBlockerIdAndBlockeeIdsFromDatabase(
			deps.db,
			dst.id,
			oldMemberships.map((m) => m.userListUserId),
		),
	);

	const newMemberships = new Map<string, { userId: string; userListId: string; userListUserId: string }>();
	const nextId = (): string => {
		let id: string;
		do {
			id = genId();
		} while (newMemberships.has(id));
		return id;
	};
	for (const membership of oldMemberships) {
		if (existingUserListIdSet.has(membership.userListId) || blockeeIds.has(membership.userListUserId)) {
			continue;
		}
		newMemberships.set(nextId(), {
			userId: dst.id,
			userListId: membership.userListId,
			userListUserId: membership.userListUserId,
		});
	}

	await createUserListMembershipsInDatabase(
		deps.db,
		Array.from(newMemberships.entries()).map(([id, value]) => ({ id, ...value })),
	);

	if (dst.host != null) {
		const proxy = await fetchOrCreateSystemAccountInDatabase({ db: deps.db, meta: deps.meta, genId }, 'proxy');
		await enqueueRelationshipJobs(deps, moveJobId, 'follow', [{ from: { id: proxy.id }, to: { id: dst.id } }]);
	}
}

async function moveFollowers(
	deps: AccountMoveDependencies,
	moveJobId: string,
	src: ThinUser,
	dst: MiUser,
): Promise<void> {
	if (dst.isSuspended) return;
	const proxy = await fetchOrCreateSystemAccountInDatabase({ db: deps.db, meta: deps.meta, genId }, 'proxy');
	const followerIds = (
		await listLocalFollowerFollowingsByFolloweeIdFromDatabase(deps.db, src.id, { excludeFollowerIds: [proxy.id] })
	).map((following) => following.followerId);
	const alreadyFollowing = new Set(
		await listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase(deps.db, dst.id, followerIds),
	);
	await enqueueRelationshipJobs(
		deps,
		moveJobId,
		'follow',
		followerIds.filter((id) => id !== dst.id && !alreadyFollowing.has(id)).map((id) => ({ from: { id }, to: dst })),
	);
}

/**
 * 引っ越した利用者を、相手の件数から除く。
 * この経路はリモートインスタンス統計と PerUserFollowingChart を更新しない。
 */
async function adjustFollowingCounts(deps: AccountMoveDependencies, src: ThinUser): Promise<void> {
	await updateUserInDatabase(deps.db, src.id, { followersCount: 0, followingCount: 0 });
	const followers = await listLocalFollowerFollowingsByFolloweeIdFromDatabase(deps.db, src.id);
	const followees = await listAllFollowingsByFollowerIdFromDatabase(deps.db, src.id);
	await recountFollowingsInDatabase(deps.db, [
		...followers.map((following) => following.followerId),
		...followees.map((following) => following.followeeId),
	]);
}

async function unfollowFromMovedAccount(deps: AccountMoveDependencies, moveJobId: string, src: MiUser): Promise<void> {
	// リモートの利用者のフォローは、その利用者のサーバーが解除する。
	if (src.host != null) return;
	const followings = await listAllFollowingsByFollowerIdFromDatabase(deps.db, src.id);
	await enqueueRelationshipJobs(
		deps,
		moveJobId,
		'unfollow',
		followings.map((following) => ({ from: src, to: { id: following.followeeId } })),
		// 移行先のフォロー申請が、移行元の関係をもとに承認されるよう、移行元のフォローはしばらく残す。
		{ delay: process.env['NODE_ENV'] === 'test' ? 10_000 : 1000 * 60 * 60 * 24 },
	);
}

/** 引っ越しを保存する transaction の中で呼び、後続の処理を予定する。確定した後に runAccountMove を呼ぶ。 */
export async function enqueueAccountMoveInOutbox(
	db: MiDrizzleDatabase,
	srcId: MiUser['id'],
	movedToUri: string,
	movePreventUris: string[] = [],
): Promise<AccountMoveJob> {
	const data = { srcId, movedToUri, movePreventUris };
	const outboxId = await enqueueDbJobInOutbox(db, 'accountMove', data, {
		attempts: 12,
		backoff: { type: 'exponential', delay: 1000 },
		removeOnComplete: true,
		removeOnFail: false,
	});
	await reserveDbOutboxJob(db, outboxId);
	return { outboxId, data };
}

type AccountMoveJob = { outboxId: string; data: DbJobMap['accountMove'] };

/** 後続の処理をその場で行う。失敗しても引っ越しは保存済みなので例外にせず、残った予定をキューが再実行する。 */
export async function runAccountMove(deps: AccountMoveDependencies, { outboxId, data }: AccountMoveJob): Promise<void> {
	await runReservedDbOutboxJob(
		deps.db,
		outboxId,
		async () => await handleQueueAccountMove(deps, `outbox-${outboxId}`, data),
	);
}

/** 移行元に向いた設定と関係を移行先に引き継ぐ。失敗すると最初からやり直すので、どの処理も繰り返せる。 */
export async function handleQueueAccountMove(
	deps: AccountMoveDependencies,
	moveJobId: string,
	{ srcId, movedToUri, movePreventUris }: DbJobMap['accountMove'],
): Promise<void> {
	const src = await fetchUserByIdFromDatabase(deps.db, srcId);
	// 取り消した引っ越しと、別の移行先に変えた引っ越しは引き継がない。
	if (src == null || src.movedToUri !== movedToUri) return;
	// deps の型に UpdatePersonDependencies を混ぜると型エイリアスが循環参照になるため、呼び出し時にキャストする。
	const destination = await resolveMoveDestination(deps as unknown as UpdatePersonDependencies, src, movePreventUris);
	const dst = destination?.isDeleted ? null : destination;
	// ローカルの利用者の引っ越しは受け付け済みなので、移行先が消えても、移行元の件数とフォローは整理する。
	if (dst == null && src.host != null) return;

	const errors: unknown[] = [];
	const run = async (name: string, task: () => Promise<void>) => {
		// 1 つの失敗で、ほかの引き継ぎを遅らせない。
		try {
			await task();
		} catch (error) {
			accountMoveLogger.error(`${name} failed for ${src.id} -> ${movedToUri}`, { error });
			errors.push(error);
		}
	};
	await run('unfollowFromMovedAccount', async () => await unfollowFromMovedAccount(deps, moveJobId, src));
	if (dst != null) {
		await Promise.all([
			run('copyBlocking', async () => await copyBlocking(deps, moveJobId, src, dst)),
			run('copyMutings', async () => await copyMutings(deps, src, dst)),
			run('copyRoles', async () => await copyRoles(deps, src, dst)),
			run('updateLists', async () => await updateLists(deps, moveJobId, src, dst)),
			run('onMoveAccount', async () => await onMoveAccount(deps, src, dst)),
		]);
	}
	await run('adjustFollowingCounts', async () => await adjustFollowingCounts(deps, src));
	if (dst != null) await run('moveFollowers', async () => await moveFollowers(deps, moveJobId, src, dst));
	if (errors.length > 0) throw new AggregateError(errors, `Account move ${src.id} -> ${movedToUri} is incomplete`);
}

async function moveFromLocal(
	deps: AccountMoveDependencies,
	src: MiLocalUser,
	dst: MiUser,
	errors: ContractErrors<(typeof iContracts)['i/move']>,
): Promise<MeDetailedApiResponse> {
	const dstUri = getUserUri(deps.config, dst);
	if (dstUri == null) {
		throw iMoveUriNullError();
	}

	const alsoKnownAs = src.alsoKnownAs?.includes(dstUri)
		? src.alsoKnownAs
		: (src.alsoKnownAs?.concat([dstUri]) ?? [dstUri]);
	const movedAt = new Date();
	const updatedSrc: MiLocalUser = { ...src, alsoKnownAs, movedToUri: dstUri, movedAt };
	const outboxIds = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		// 同時に届いた要求のうち、先に確定した 1 つだけを受け付ける。
		if ((await lockUserByIdInDatabase(tx, src.id)).movedToUri) throw errors.alreadyMoved();
		await updateUserInDatabase(tx, src.id, {
			alsoKnownAs: alsoKnownAs.join(','),
			movedToUri: dstUri,
			movedAt,
		});
		return {
			update: await enqueueAccountUpdateDeliveryInOutbox(tx, deps.config, src.id),
			move: await enqueueActivityBroadcastInOutbox(tx, {
				user: src,
				activity: addActivityContext(deps.config, renderMove(deps.config, updatedSrc, dst)),
				visibility: 'followers',
				directRecipients: [],
			}),
			followUp: await enqueueAccountMoveInOutbox(tx, src.id, dstUri),
		};
	});

	deps.publishInternalEvent?.('localUserUpdated', updatedSrc);

	publishAccountUpdateDeliveryAfterCommit(deps, outboxIds.update);
	publishActivityBroadcastAfterCommit(deps, outboxIds.move);
	// リレーには送らない。リレーに送る本文には LD 署名が必要だが、movedTo は本家と同じ context で定義していないので署名できない。
	// Actor の URI だけを送ると、相手が中間キャッシュの古い Actor を取得し、直接届いた引っ越しの記録を消すことがある。

	const iObj = await packMeDetailed(deps, updatedSrc, { includeSecrets: true });
	deps.publishMainStream?.(updatedSrc.id, 'meUpdated', iObj);

	await runAccountMove(deps, outboxIds.followUp);

	return iObj;
}

export async function handleApiIMove(
	deps: AccountMoveDependencies,
	me: MiLocalUser,
	ps: Params<typeof iMoveParamDef>,
	errors: ContractErrors<(typeof iContracts)['i/move']>,
): Promise<MeDetailedApiResponse> {
	if (!ps.moveToAccount) {
		throw errors.noSuchUser();
	}
	if (deps.meta.rootUserId === me.id) {
		throw errors.rootForbidden();
	}
	if (me.movedToUri) {
		throw errors.alreadyMoved();
	}

	let moveTo = await resolveMoveDestinationUser(deps, ps.moveToAccount);
	const destination = await fetchUserByIdOrFailFromDatabase(deps.db, moveTo.id);
	moveTo = destination;

	const fromUrl = genLocalUserUri(deps.config, me.id);
	let allowed = false;
	if (moveTo.alsoKnownAs) {
		for (const knownAs of moveTo.alsoKnownAs) {
			if (knownAs.includes(fromUrl)) {
				allowed = true;
				break;
			}
		}
	}

	if (!allowed || moveTo.movedToUri) {
		throw errors.destinationAccountForbids();
	}

	return await moveFromLocal(deps, me, moveTo, errors);
}
