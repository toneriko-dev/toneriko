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
	decrementUsersFollowersCountInDatabase,
	decrementUsersFollowingCountInDatabase,
	fetchUserByIdOrFailFromDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import {
	listAllFollowingsByFollowerIdFromDatabase,
	listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase,
	listLocalFollowerFollowingsByFolloweeIdFromDatabase,
	lockAccountMoveUsersInDatabase,
} from '@/core/user/following-store.js';
import type { BulkJobOptions } from 'bullmq';
import type { DbQueue, RelationshipQueue } from '@/core/queue/queues.js';
import type { DbJobMap, ThinUser } from '@/core/queue/types.js';
import { ACCOUNT_MOVE_STAGES, queueRetentionOptions } from '@/core/queue/const.js';
import type { AccountMoveStage } from '@/core/queue/const.js';
import { enqueueDbJobInOutbox, publishAfterCommit, runDbOutboxJobEagerly } from '@/core/queue/queue-outbox-store.js';
import { genId } from '@/misc/id/gen-id.js';
import * as Acct from '@/misc/acct.js';
import { createLogger } from '@/logger.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiRole } from '@/models/Role.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { ApiError } from '../error.js';
import {
	addActivityContext,
	deliverToRelays,
	enqueueActivityBroadcastInOutbox,
	publishActivityBroadcastAfterCommit,
	renderOnce,
	renderUpdate,
} from '../../../core/activitypub/notes-ap.js';
import type { NoteApDependencies, RelayDeliverDependencies } from '../../../core/activitypub/notes-ap.js';
import { onMoveAccount } from '../../../core/antenna/antenna-delivery.js';
import {
	enqueueAccountUpdateDeliveryInOutbox,
	publishAccountUpdateDeliveryAfterCommit,
} from '@/core/account/account-update-delivery.js';
import { renderPerson } from './account-update.js';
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
import { resolveUser } from '../activitypub/ap-person.js';
import type { ApPersonDependencies } from '../activitypub/ap-person.js';

const accountMoveLogger = createLogger('account-move', 'yellow');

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

/** 1 行の予定と 1 つの INSERT で扱う人数。 */
const ACCOUNT_MOVE_CHUNK_SIZE = 500;

function chunk<T>(items: T[]): T[][] {
	const chunks: T[][] = [];
	for (let start = 0; start < items.length; start += ACCOUNT_MOVE_CHUNK_SIZE) {
		chunks.push(items.slice(start, start + ACCOUNT_MOVE_CHUNK_SIZE));
	}
	return chunks;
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

	for (const values of chunk(Array.from(newMutings.entries()))) {
		await createOrExtendMutingsInDatabase(
			deps.db,
			values.map(([id, value]) => ({ id, ...value })),
		);
	}
	for (const { muterId, muteeId } of newMutings.values()) {
		deps.publishInternalEvent?.('mute', { muterId, muteeId });
	}
}

type RoleAssignedNotifier = (userId: MiUser['id'], role: MiRole) => void;

async function copyRoles(
	deps: AccountMoveDependencies,
	src: ThinUser,
	dst: MiUser,
	notifyRoleAssigned: RoleAssignedNotifier,
): Promise<void> {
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
					notifyRoleAssigned: (userId, _roleId, assignedRole) => notifyRoleAssigned(userId, assignedRole),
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

async function updateLists(deps: AccountMoveDependencies, src: ThinUser, dst: MiUser): Promise<void> {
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

	for (const values of chunk(Array.from(newMemberships.entries()))) {
		await createUserListMembershipsInDatabase(
			deps.db,
			values.map(([id, value]) => ({ id, ...value })),
		);
	}
}

async function adjustFollowingCounts(
	db: MiDrizzleDatabase,
	src: ThinUser,
	followerIds: MiUser['id'][],
	followeeIds: MiUser['id'][],
): Promise<void> {
	await updateUserInDatabase(db, src.id, { followersCount: 0, followingCount: 0 });
	await decrementUsersFollowingCountInDatabase(db, followerIds, 1);
	await decrementUsersFollowersCountInDatabase(db, followeeIds, 1);
}

/** 移行元を移行先が別名として認めていて、移行先に引き継げる状態か。 */
export function acceptsMove(dst: MiUser, srcUri: string): boolean {
	return !dst.isDeleted && !dst.isSuspended && (dst.alsoKnownAs?.some((knownAs) => knownAs.includes(srcUri)) ?? false);
}

/**
 * 引っ越しを保存し、移行元に向いた設定と件数を、同じ transaction で移行先に合わせる。
 * 後から行うと、確定した後に利用者が変えた設定を上書きする。
 * 相手のサーバーへの配送を伴う関係は、対象者だけを決めて予定を保存する。
 */
export async function commitAccountMove(
	deps: AccountMoveDependencies,
	srcId: MiUser['id'],
	dstId: MiUser['id'],
	/** ロックした時点の状態で引っ越しを保存する。false を返すと、何も引き継がない。 */
	save: (db: MiDrizzleDatabase, src: MiUser, dst: MiUser) => Promise<boolean>,
): Promise<string[]> {
	const proxy = await fetchOrCreateSystemAccountInDatabase({ db: deps.db, meta: deps.meta, genId }, 'proxy');
	// 確定前に知らせると、ほかのプロセスが古い内容をキャッシュに読み直す。
	const effects: (() => void)[] = [];
	const outboxIds = await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		const txDeps: AccountMoveDependencies = {
			...deps,
			db,
			publishInternalEvent: (type, value) => effects.push(() => deps.publishInternalEvent?.(type, value)),
		};
		await lockAccountMoveUsersInDatabase(db, srcId, dstId);
		const src = await fetchUserByIdOrFailFromDatabase(db, srcId);
		const dst = await fetchUserByIdOrFailFromDatabase(db, dstId);
		if (!(await save(db, src, dst))) return [];

		const followerIds = (
			await listLocalFollowerFollowingsByFolloweeIdFromDatabase(db, src.id, { excludeFollowerIds: [proxy.id] })
		).map((f) => f.followerId);
		const followeeIds = (await listAllFollowingsByFollowerIdFromDatabase(db, src.id)).map((f) => f.followeeId);
		const blockerIds = await listBlockerIdsByBlockeeIdFromDatabase(db, src.id);

		await copyMutings(txDeps, src, dst);
		await copyRoles(txDeps, src, dst, (userId, role) =>
			effects.push(() => createRoleAssignedNotification(deps, userId, role)),
		);
		await updateLists(txDeps, src, dst);
		await onMoveAccount(txDeps, src, dst);
		// 引っ越し済みの利用者は、既に件数から除かれている。
		if (src.movedToUri == null) await adjustFollowingCounts(db, src, followerIds, followeeIds);

		const followerCandidates = [...followerIds];
		if (dst.host != null && (await listUserListMembershipsByUserIdFromDatabase(db, dst.id)).length > 0) {
			// リストに入ったリモートの利用者の投稿は、プロキシアカウントのフォローで受け取る。
			followerCandidates.push(proxy.id);
		}
		const already = {
			follows: new Set(await listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase(db, dst.id, followerCandidates)),
			blockings: new Set(await listBlockerIdsByBlockeeIdFromDatabase(db, dst.id)),
		};
		const targets: Record<AccountMoveStage, MiUser['id'][]> = {
			blockings: blockerIds.filter((id) => id !== dst.id && !already.blockings.has(id)),
			follows: followerCandidates.filter((id) => id !== dst.id && !already.follows.has(id)),
			// リモートの利用者のフォローは、その利用者のサーバーが解除する。
			unfollows: src.host == null ? followeeIds : [],
		};
		const ids: string[] = [];
		for (const stage of ACCOUNT_MOVE_STAGES) {
			for (const userIds of chunk(targets[stage])) {
				ids.push(
					await enqueueDbJobInOutbox(
						db,
						'accountMove',
						{ srcId: src.id, dstId: dst.id, stage, userIds },
						{ ...accountMoveRetryOptions, removeOnComplete: true, removeOnFail: false },
					),
				);
			}
		}
		return ids;
	});
	for (const effect of effects) effect();
	return outboxIds;
}

const accountMoveRetryOptions = {
	attempts: 12,
	backoff: { type: 'exponential', delay: 1000 },
} satisfies Pick<BulkJobOptions, 'attempts' | 'backoff'>;

/**
 * 予定した 1 組の対象者を、1 人ずつのジョブにして relationship キューに登録する。
 * 途中で止まって再実行しても、相手ごとのジョブ ID が同じなので二重に登録しない。
 */
export async function handleQueueAccountMove(
	deps: Pick<AccountMoveDependencies, 'config' | 'relationshipQueue'>,
	jobId: string,
	{ srcId, dstId, stage, userIds }: DbJobMap['accountMove'],
): Promise<void> {
	const options = { ...accountMoveRetryOptions, ...queueRetentionOptions(deps.config) };
	await deps.relationshipQueue.addBulk(
		userIds.map((userId) =>
			stage === 'unfollows'
				? {
						name: 'unfollow',
						data: { from: { id: srcId }, to: { id: userId } },
						opts: {
							...options,
							jobId: `${jobId}-${userId}`,
							// 移行先のフォロー申請が、移行元の関係をもとに承認されるよう、移行元のフォローはしばらく残す。
							delay: process.env['NODE_ENV'] === 'test' ? 10_000 : 1000 * 60 * 60 * 24,
						},
					}
				: {
						name: stage === 'follows' ? 'follow' : 'block',
						data: { from: { id: userId }, to: { id: dstId }, movedFromId: srcId },
						opts: { ...options, jobId: `${jobId}-${userId}` },
					},
		),
	);
}

/** 予定を保存した transaction の確定後に呼ぶ。失敗した組は SQL に残り、ポーリングが DB キューで再実行する。 */
export async function runAccountMoveEagerly(deps: AccountMoveDependencies, outboxIds: string[]): Promise<void> {
	for (const outboxId of outboxIds) {
		try {
			await runDbOutboxJobEagerly(
				deps.db,
				outboxId,
				async (_db, data) => await handleQueueAccountMove(deps, `outbox-${outboxId}`, data as DbJobMap['accountMove']),
			);
		} catch (error) {
			accountMoveLogger.error(`Failed to eagerly run account move ${outboxId}`, { error });
		}
	}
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
	const outboxIds = { update: '', move: '' };
	const followUpIds = await commitAccountMove(deps, src.id, dst.id, async (tx, currentSrc, currentDst) => {
		// 同時に届いた要求のうち、先に確定した 1 つだけを受け付ける。
		if (currentSrc.movedToUri) throw errors.alreadyMoved();
		if (currentDst.movedToUri || !acceptsMove(currentDst, genLocalUserUri(deps.config, src.id))) {
			throw errors.destinationAccountForbids();
		}
		await updateUserInDatabase(tx, src.id, {
			alsoKnownAs: alsoKnownAs.join(','),
			movedToUri: dstUri,
			movedAt,
		});
		outboxIds.update = await enqueueAccountUpdateDeliveryInOutbox(tx, deps.config, src.id);
		outboxIds.move = await enqueueActivityBroadcastInOutbox(tx, {
			user: src,
			activity: addActivityContext(deps.config, renderMove(deps.config, updatedSrc, dst)),
			visibility: 'followers',
			directRecipients: [],
		});
		return true;
	});

	deps.publishInternalEvent?.('localUserUpdated', updatedSrc);

	publishAccountUpdateDeliveryAfterCommit(deps, outboxIds.update);
	publishActivityBroadcastAfterCommit(deps, outboxIds.move);
	// リレー配信は fire-and-forget とし、アカウント移行の完了を待たせない。
	const updateAct = renderOnce(async () =>
		addActivityContext(deps.config, renderUpdate(deps.config, await renderPerson(deps, updatedSrc), updatedSrc)),
	);
	void deliverToRelays(deps, { id: updatedSrc.id, host: null }, updateAct).catch(() => {});

	publishAfterCommit(`account move ${src.id}`, async () => await runAccountMoveEagerly(deps, followUpIds));

	const iObj = await packMeDetailed(deps, updatedSrc, { includeSecrets: true });
	deps.publishMainStream?.(updatedSrc.id, 'meUpdated', iObj);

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

	if (moveTo.movedToUri || !acceptsMove(moveTo, genLocalUserUri(deps.config, me.id))) {
		throw errors.destinationAccountForbids();
	}

	return await moveFromLocal(deps, me, moveTo, errors);
}
