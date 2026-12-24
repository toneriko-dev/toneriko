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
import { listBlockerIdsByBlockeeIdFromDatabase } from '@/core/user/blocking-store.js';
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
	fetchUserByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	lockUserByIdInDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import {
	listAllFollowingsByFollowerIdFromDatabase,
	listLocalFollowerFollowingsByFolloweeIdFromDatabase,
} from '@/core/user/following-store.js';
import type { DbQueue, RelationshipQueue } from '@/core/queue/queues.js';
import type { DbJobMap, RelationshipJobData, ThinUser } from '@/core/queue/types.js';
import { ACCOUNT_MOVE_STAGES, queueRetentionOptions } from '@/core/queue/const.js';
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

/** 途中で止まって再実行しても、相手ごとのジョブ ID が同じなので二重に登録しない。 */
async function enqueueRelationshipJob(
	deps: AccountMoveDependencies,
	jobId: string,
	name: 'follow' | 'unfollow' | 'block',
	rels: { from: ThinUser; to: ThinUser }[],
	opts: { delay?: number } = {},
): Promise<unknown> {
	if (rels.length === 0) {
		return;
	}

	const jobs = rels.map((rel) => ({
		name,
		data: {
			from: { id: rel.from.id },
			to: { id: rel.to.id },
		} satisfies RelationshipJobData,
		opts: {
			jobId: `${jobId}-${name}-${rel.from.id}-${rel.to.id}`,
			...(opts.delay === undefined ? {} : { delay: opts.delay }),
			...queueRetentionOptions(deps.config),
		},
	}));

	return await deps.relationshipQueue.addBulk(jobs);
}

async function copyBlocking(deps: AccountMoveDependencies, jobId: string, src: ThinUser, dst: ThinUser): Promise<void> {
	const [srcBlockerIds, dstBlockerIds] = await Promise.all([
		listBlockerIdsByBlockeeIdFromDatabase(deps.db, src.id),
		listBlockerIdsByBlockeeIdFromDatabase(deps.db, dst.id),
	]);
	const dstBlockerIdSet = new Set(dstBlockerIds);

	const blockJobs: { from: ThinUser; to: ThinUser }[] = [];
	for (const blockerId of srcBlockerIds) {
		if (dstBlockerIdSet.has(blockerId)) {
			continue;
		}
		blockJobs.push({ from: { id: blockerId }, to: { id: dst.id } });
	}
	await enqueueRelationshipJob(deps, jobId, 'block', blockJobs);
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
		if (existingMutingsMuterUserIdSet.has(muting.muterId)) {
			continue;
		}
		newMutings.set(nextId(), {
			muterId: muting.muterId,
			muteeId: dst.id,
			expiresAt: muting.expiresAt,
		});
	}

	await createOrExtendMutingsInDatabase(
		deps.db,
		Array.from(newMutings.entries()).map(([id, value]) => ({ id, ...value })),
	);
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

	const newMemberships = new Map<string, { userId: string; userListId: string; userListUserId: string }>();
	const nextId = (): string => {
		let id: string;
		do {
			id = genId();
		} while (newMemberships.has(id));
		return id;
	};
	for (const membership of oldMemberships) {
		if (existingUserListIdSet.has(membership.userListId)) {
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
}

async function listMovingLocalFollowerIds(deps: AccountMoveDependencies, src: ThinUser): Promise<MiUser['id'][]> {
	const proxy = await fetchOrCreateSystemAccountInDatabase({ db: deps.db, meta: deps.meta, genId }, 'proxy');
	const followings = await listLocalFollowerFollowingsByFolloweeIdFromDatabase(deps.db, src.id, {
		excludeFollowerIds: [proxy.id],
	});
	return followings.map((f) => f.followerId);
}

async function moveFollowers(deps: AccountMoveDependencies, jobId: string, src: ThinUser, dst: MiUser): Promise<void> {
	// 移行先が移行元をフォローしていても、自分自身はフォローさせない。
	const followerIds = (await listMovingLocalFollowerIds(deps, src)).filter((id) => id !== dst.id);
	if (dst.host != null && (await listUserListMembershipsByUserIdFromDatabase(deps.db, src.id)).length > 0) {
		// リストに入ったリモートの利用者の投稿は、プロキシアカウントのフォローで受け取る。
		const proxy = await fetchOrCreateSystemAccountInDatabase({ db: deps.db, meta: deps.meta, genId }, 'proxy');
		followerIds.push(proxy.id);
	}
	await enqueueRelationshipJob(
		deps,
		jobId,
		'follow',
		followerIds.map((id) => ({ from: { id }, to: { id: dst.id } })),
	);
}

/** 移行先のフォロー申請が、移行元の関係をもとに承認されるよう、移行元のフォローはしばらく残す。 */
async function unfollowFromMovedAccount(deps: AccountMoveDependencies, jobId: string, src: ThinUser): Promise<void> {
	const followings = await listAllFollowingsByFollowerIdFromDatabase(deps.db, src.id);
	await enqueueRelationshipJob(
		deps,
		jobId,
		'unfollow',
		followings.map((f) => ({ from: { id: src.id }, to: { id: f.followeeId } })),
		{ delay: process.env['NODE_ENV'] === 'test' ? 10_000 : 1000 * 60 * 60 * 24 },
	);
}

async function adjustFollowingCounts(deps: AccountMoveDependencies, oldAccount: MiUser): Promise<void> {
	const localFollowerIds = await listMovingLocalFollowerIds(deps, oldAccount);
	if (localFollowerIds.length === 0) {
		return;
	}

	await updateUserInDatabase(deps.db, oldAccount.id, { followersCount: 0, followingCount: 0 });
	await decrementUsersFollowingCountInDatabase(deps.db, localFollowerIds, 1);

	const oldFollowings = await listAllFollowingsByFollowerIdFromDatabase(deps.db, oldAccount.id);
	if (oldFollowings.length > 0) {
		await decrementUsersFollowersCountInDatabase(
			deps.db,
			oldFollowings.map((f) => f.followeeId),
			1,
		);
	}

	// この経路はリモートインスタンス統計と PerUserFollowingChart を更新しない。
	// フォロー・フォロワーカウントの実データ更新は上記で完了する。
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
			followUps: await enqueueAccountMoveInOutbox(tx, src, dst),
			update: await enqueueAccountUpdateDeliveryInOutbox(tx, deps.config, src.id),
			move: await enqueueActivityBroadcastInOutbox(tx, {
				user: src,
				activity: addActivityContext(deps.config, renderMove(deps.config, updatedSrc, dst)),
				visibility: 'followers',
				directRecipients: [],
			}),
		};
	});

	deps.publishInternalEvent?.('localUserUpdated', updatedSrc);

	publishAccountUpdateDeliveryAfterCommit(deps, outboxIds.update);
	publishActivityBroadcastAfterCommit(deps, outboxIds.move);
	// リレー配信は fire-and-forget とし、アカウント移行の完了を待たせない。
	const updateAct = renderOnce(async () =>
		addActivityContext(deps.config, renderUpdate(deps.config, await renderPerson(deps, updatedSrc), updatedSrc)),
	);
	void deliverToRelays(deps, { id: updatedSrc.id, host: null }, updateAct).catch(() => {});

	publishAfterCommit(`account move ${src.id}`, async () => await runAccountMoveEagerly(deps, outboxIds.followUps));

	const iObj = await packMeDetailed(deps, updatedSrc, { includeSecrets: true });
	deps.publishMainStream?.(updatedSrc.id, 'meUpdated', iObj);

	return iObj;
}

/**
 * 引っ越しの後続の処理の予定を、引っ越しの記録と同じ transaction で保存する。
 * 段ごとに 1 行にして、SQL だけで終わる段はキューが止まっていても進め、失敗した段だけを再実行する。
 */
export async function enqueueAccountMoveInOutbox(
	db: MiDrizzleDatabase,
	src: Pick<MiUser, 'id' | 'host'>,
	dst: ThinUser,
): Promise<string[]> {
	const outboxIds: string[] = [];
	for (const stage of ACCOUNT_MOVE_STAGES) {
		// リモートの利用者のフォローは、その利用者のサーバーが解除する。
		if (stage === 'unfollows' && src.host != null) continue;
		outboxIds.push(
			await enqueueDbJobInOutbox(
				db,
				'accountMove',
				{ srcId: src.id, dstId: dst.id, stage },
				{
					attempts: 12,
					backoff: { type: 'exponential', delay: 1000 },
					removeOnComplete: true,
					removeOnFail: false,
				},
			),
		);
	}
	return outboxIds;
}

/** 予定を保存した transaction の確定後に呼ぶ。失敗した段は SQL に残り、ポーリングが DB キューで再実行する。 */
export async function runAccountMoveEagerly(deps: AccountMoveDependencies, outboxIds: string[]): Promise<void> {
	for (const outboxId of outboxIds) {
		try {
			await runAccountMoveStage(
				deps,
				`outbox-${outboxId}`,
				async (task) => await runDbOutboxJobEagerly(deps.db, outboxId, task),
			);
		} catch (error) {
			accountMoveLogger.error(`Failed to eagerly run account move stage ${outboxId}`, { error });
		}
	}
}

/** 1 つの段を、outbox の行の削除と同じ transaction で実行する。`run` は、その transaction で task を呼ぶ。 */
export async function runAccountMoveStage(
	deps: AccountMoveDependencies,
	jobId: string,
	run: (task: (db: MiDrizzleDatabase, data: unknown) => Promise<void>) => Promise<void>,
): Promise<void> {
	// 確定前に知らせると、ほかのプロセスが古い内容をキャッシュに読み直す。
	const effects: (() => void)[] = [];
	await run(async (db, data) => {
		await handleAccountMoveStage(
			{
				...deps,
				db,
				publishInternalEvent: (type, value) => effects.push(() => deps.publishInternalEvent?.(type, value)),
			},
			jobId,
			data as DbJobMap['accountMove'],
			(userId, role) => effects.push(() => createRoleAssignedNotification(deps, userId, role)),
		);
	});
	for (const effect of effects) effect();
}

async function handleAccountMoveStage(
	deps: AccountMoveDependencies,
	jobId: string,
	{ srcId, dstId, stage }: DbJobMap['accountMove'],
	notifyRoleAssigned: RoleAssignedNotifier,
): Promise<void> {
	const [src, dst] = await Promise.all([
		fetchUserByIdFromDatabase(deps.db, srcId),
		fetchUserByIdFromDatabase(deps.db, dstId),
	]);
	if (src == null || dst == null || dst.isDeleted) return;
	switch (stage) {
		case 'mutings':
			return await copyMutings(deps, src, dst);
		case 'roles':
			return await copyRoles(deps, src, dst, notifyRoleAssigned);
		case 'lists':
			return await updateLists(deps, src, dst);
		case 'antennas':
			return await onMoveAccount(deps, src, dst);
		case 'followingCounts':
			return await adjustFollowingCounts(deps, src);
		case 'blockings':
			return await copyBlocking(deps, jobId, src, dst);
		case 'follows':
			return await moveFollowers(deps, jobId, src, dst);
		case 'unfollows':
			return await unfollowFromMovedAccount(deps, jobId, src);
	}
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
