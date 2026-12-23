/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Params } from '../validation.js';
import { z } from 'zod';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import { commitWithDeliveries } from '@/core/queue/queue-outbox-store.js';
import type { DeliveryEnqueuer } from '@/core/queue/queue-outbox-store.js';
import {
	createBlockingInDatabase,
	deleteBlockingByIdFromDatabase,
	fetchBlockingByBlockerIdAndBlockeeIdFromDatabase,
	listBlockingsByBlockerIdWithPaginationFromDatabase,
} from '@/core/user/blocking-store.js';
import {
	deleteFollowRequestByIdFromDatabase,
	fetchFollowRequestFromDatabase,
} from '@/core/user/follow-request-store.js';
import {
	deleteFollowingAndUpdateUserCountsByIdFromDatabase,
	fetchFollowingByFollowerIdAndFolloweeIdFromDatabase,
	lockFollowingUserPairInDatabase,
} from '@/core/user/following-store.js';
import {
	adjustInstanceFollowersCountInDatabase,
	adjustInstanceFollowingCountInDatabase,
} from '@/core/instance/instance-store.js';
import type { DeliverQueue, UserWebhookDeliverQueue } from '@/core/queue/queues.js';
import { fetchUserByIdFromDatabase, fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { deleteUserListMembershipsByUserIdAndListOwnerIdFromDatabase } from '@/core/user/user-list-membership-store.js';
import type { IActivity, IBlock } from '@/core/activitypub/type.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { Packed } from '@/misc/json-schema.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import type { MiBlocking } from '@/models/Blocking.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { ApiError } from '../error.js';
import { clientError } from '../error.js';
import type { InternalEventPublisher, MainStreamPublisher } from '../../../core/events.js';
import { fetchOrRegisterFederatedInstance } from '../activitypub/federation.js';
import {
	addActivityContext,
	deleteFollowRequestAndEnqueueDelivery,
	enqueueFollowCancelDelivery,
	genLocalUserUri,
	isLocalUser,
	isRemoteUser,
	publishUnfollowToLocalFollower,
	renderUndo,
} from '../user/following.js';
import { packMeDetailed, packUserDetailedNotMe, packUserDetailedNotMeMany } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { UserDetailedNotMeApiResponse } from '../user/user.js';
import { parseApiParams } from '../validation.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';

export type AccountBlockingDependencies = UserPackingDependencies & {
	config: Config;
	db: MiDrizzleDatabase;
	deliverQueue: DeliverQueue;
	userWebhookDeliverQueue: UserWebhookDeliverQueue;
	publishInternalEvent?: InternalEventPublisher;
	publishMainStream?: MainStreamPublisher;
};

export const userIdParamDef = z.object({
	userId: misskeyId(),
});

export const blockingListParamDef = z.object({
	limit: z.int().min(1).max(100).optional().default(30),
	...paginationParams,
});

type BlockingResponse = {
	id: string;
	createdAt: string;
	blockeeId: MiUser['id'];
	blockee: UserDetailedNotMeApiResponse;
};

function blockingCreateNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '7cc4f851-e2f1-4621-9633-ec9e1d00c01e');
}

function blockingDeleteNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '8621d8bf-c358-4303-a066-5ea78610eb3f');
}

function renderBlock(config: Config, blocking: MiBlocking & { blockee: MiUser }): IBlock {
	if (blocking.blockee.uri == null) {
		throw new Error('renderBlock: missing blockee uri');
	}

	return {
		type: 'Block',
		id: `${config.instance.url}/blocks/${blocking.id}`,
		actor: genLocalUserUri(config, blocking.blockerId),
		object: blocking.blockee.uri,
	};
}

/** ブロックと解除は、同じ 2 人の間で、行った順に相手へ届ける。 */
function blockOrderingKey(blocker: Pick<MiUser, 'id'>, blockee: Pick<MiUser, 'id'>): string {
	return `block:${blocker.id}:${blockee.id}`;
}

async function fetchTargetUserOrThrow(
	deps: AccountBlockingDependencies,
	userId: MiUser['id'],
	errorFactory: () => ApiError,
): Promise<MiUser> {
	const user = await fetchUserByIdFromDatabase(deps.db, userId);
	if (user == null) {
		throw errorFactory();
	}

	return user;
}

/** 2 人の行をロックした transaction の中で呼ぶ。フォローがなければ何も送らず false を返す。 */
async function deleteFollowingAndEnqueueDelivery(
	config: Config,
	db: MiDrizzleDatabase,
	enqueueDelivery: DeliveryEnqueuer,
	follower: MiUser,
	followee: MiUser,
): Promise<boolean> {
	const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(db, follower.id, followee.id);
	if (following == null) return false;
	if (!(await deleteFollowingAndUpdateUserCountsByIdFromDatabase(db, following.id, follower.id, followee.id))) {
		return false;
	}
	await enqueueFollowCancelDelivery(config, enqueueDelivery, follower, followee);
	return true;
}

async function publishFollowRequestCanceled(
	deps: AccountBlockingDependencies,
	follower: MiUser,
	followee: MiUser,
	silent = false,
): Promise<void> {
	if (isLocalUser(followee)) {
		deps.publishMainStream?.(
			followee.id,
			'meUpdated',
			await packMeDetailed(deps, followee, {
				includeSecrets: false,
			}),
		);
	}

	if (!silent) {
		await publishUnfollowToLocalFollower(deps, follower, followee);
	}
}

async function decrementFollowing(
	deps: AccountBlockingDependencies,
	follower: MiUser,
	followee: MiUser,
): Promise<void> {
	deps.publishInternalEvent?.('unfollow', { followerId: follower.id, followeeId: followee.id });

	if (!follower.movedToUri && !followee.movedToUri) {
		if (deps.meta.enableStatsForFederatedInstances) {
			if (isRemoteUser(follower) && isLocalUser(followee)) {
				const instance = await fetchOrRegisterFederatedInstance(deps, follower.host);
				await adjustInstanceFollowingCountInDatabase(deps.db, instance.id, -1);
			} else if (isLocalUser(follower) && isRemoteUser(followee)) {
				const instance = await fetchOrRegisterFederatedInstance(deps, followee.host);
				await adjustInstanceFollowersCountInDatabase(deps.db, instance.id, -1);
			}
		}
		return;
	}
}

async function publishUnfollowed(
	deps: AccountBlockingDependencies,
	follower: MiUser,
	followee: MiUser,
	silent = false,
): Promise<void> {
	await decrementFollowing(deps, follower, followee);

	if (!silent) {
		await publishUnfollowToLocalFollower(deps, follower, followee);
	}
}

export async function unfollow(
	deps: AccountBlockingDependencies,
	follower: MiUser,
	followee: MiUser,
	silent = false,
): Promise<void> {
	const deleted = await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		return await deleteFollowingAndEnqueueDelivery(deps.config, db, enqueueDelivery, follower, followee);
	});
	if (deleted) await publishUnfollowed(deps, follower, followee, silent);
}

export async function undoFollow(
	deps: AccountBlockingDependencies,
	follower: MiUser,
	followee: MiUser,
): Promise<'request' | 'following' | 'none'> {
	const result = await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		const args = [deps.config, db, enqueueDelivery, follower, followee] as const;
		if (await deleteFollowRequestAndEnqueueDelivery(...args)) return 'request' as const;
		return (await deleteFollowingAndEnqueueDelivery(...args)) ? ('following' as const) : ('none' as const);
	});
	if (result === 'request') await publishFollowRequestCanceled(deps, follower, followee);
	if (result === 'following') await publishUnfollowed(deps, follower, followee);
	return result;
}

/**
 * リモートのフォロー対象から Reject を受信したときは、一切配送せず関係だけを削除する。
 */
export async function remoteReject(deps: AccountBlockingDependencies, actor: MiUser, follower: MiUser): Promise<void> {
	const request = await fetchFollowRequestFromDatabase(deps.db, follower.id, actor.id);
	if (request != null) {
		await deleteFollowRequestByIdFromDatabase(deps.db, request.id);
	}

	const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, actor.id);
	if (following != null) {
		const [followingFollower, followingFollowee] = await Promise.all([
			fetchUserByIdFromDatabase(deps.db, following.followerId),
			fetchUserByIdFromDatabase(deps.db, following.followeeId),
		]);
		if (followingFollower != null && followingFollowee != null) {
			const deleted = await deleteFollowingAndUpdateUserCountsByIdFromDatabase(
				deps.db,
				following.id,
				followingFollower.id,
				followingFollowee.id,
			);
			if (deleted) {
				await decrementFollowing(deps, followingFollower, followingFollowee);
			}
		}
	}

	await publishUnfollowToLocalFollower(deps, follower, actor);
}

async function packApiBlocking(
	deps: AccountBlockingDependencies,
	blocking: MiBlocking,
	me: { id: MiUser['id'] },
	packedBlockee?: UserDetailedNotMeApiResponse,
): Promise<BlockingResponse> {
	const blockee =
		packedBlockee ??
		(await packUserDetailedNotMe(
			deps,
			blocking.blockee ?? (await fetchUserByIdOrFailFromDatabase(deps.db, blocking.blockeeId)),
			me,
		));

	return {
		id: blocking.id,
		createdAt: parseId(blocking.id).date.toISOString(),
		blockeeId: blocking.blockeeId,
		blockee,
	};
}

/** 自分自身・二重ブロックのガードは呼び出し側の責務。 */
export async function blockUser(
	deps: AccountBlockingDependencies,
	blocker: MiUser,
	blockee: MiUser,
	silent?: boolean,
): Promise<MiBlocking & { blocker: MiUser; blockee: MiUser }> {
	const pairs = [
		[blocker, blockee],
		[blockee, blocker],
	] as const;
	const { blocking, canceled, unfollowed } = await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, blocker.id, blockee.id);
		const canceled: (typeof pairs)[number][] = [];
		const unfollowed: (typeof pairs)[number][] = [];
		for (const pair of pairs) {
			const args = [deps.config, db, enqueueDelivery, ...pair] as const;
			if (await deleteFollowRequestAndEnqueueDelivery(...args)) canceled.push(pair);
			if (await deleteFollowingAndEnqueueDelivery(...args)) unfollowed.push(pair);
		}
		await deleteUserListMembershipsByUserIdAndListOwnerIdFromDatabase(db, blocker.id, blockee.id);
		const blocking = (await createBlockingInDatabase(db, {
			id: genId(),
			blockerId: blocker.id,
			blockeeId: blockee.id,
		})) as MiBlocking & { blocker: MiUser; blockee: MiUser };
		blocking.blocker = blocker;
		blocking.blockee = blockee;
		if (isLocalUser(blocker) && isRemoteUser(blockee)) {
			const content = addActivityContext(deps.config, renderBlock(deps.config, blocking));
			await enqueueDelivery(createDeliverJob(deps.config, blocker, content as IActivity, blockee.inbox, false), {
				orderingKey: blockOrderingKey(blocker, blockee),
			});
		}
		return { blocking, canceled, unfollowed };
	});

	deps.publishInternalEvent?.('blockingCreated', { blockerId: blocker.id, blockeeId: blockee.id });
	await Promise.all([
		...canceled.map(async (pair) => await publishFollowRequestCanceled(deps, ...pair, silent)),
		...unfollowed.map(async (pair) => await publishUnfollowed(deps, ...pair, silent)),
	]);

	return blocking;
}

export async function handleApiBlockingCreate(
	deps: AccountBlockingDependencies,
	me: MiLocalUser,
	params: Params<typeof userIdParamDef>,
): Promise<UserDetailedNotMeApiResponse> {
	const blocker = await fetchUserByIdOrFailFromDatabase(deps.db, me.id);

	if (blocker.id === params.userId) {
		throw clientError('Blockee is yourself.', 'BLOCKEE_IS_YOURSELF', '88b19138-f28d-42c0-8499-6a31bbd0fdc6');
	}

	const blockee = await fetchTargetUserOrThrow(deps, params.userId, blockingCreateNoSuchUserError);
	if ((await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id)) != null) {
		throw clientError(
			'You are already blocking that user.',
			'ALREADY_BLOCKING',
			'787fed64-acb9-464a-82eb-afbd745b9614',
		);
	}

	const blocking = await blockUser(deps, blocker, blockee);

	return await packUserDetailedNotMe(deps, blocking.blockee, blocking.blocker);
}

/** ブロック行が存在しない場合は何もしない。 */
export async function unblock(deps: AccountBlockingDependencies, blocker: MiUser, blockee: MiUser): Promise<void> {
	const deleted = await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, blocker.id, blockee.id);
		const blocking = await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(db, blocker.id, blockee.id);
		if (blocking == null) return false;
		await deleteBlockingByIdFromDatabase(db, blocking.id);
		if (isLocalUser(blocker) && isRemoteUser(blockee)) {
			const undo = renderUndo(deps.config, renderBlock(deps.config, { ...blocking, blockee }), blocker);
			const content = addActivityContext(deps.config, undo);
			await enqueueDelivery(createDeliverJob(deps.config, blocker, content as IActivity, blockee.inbox, false), {
				orderingKey: blockOrderingKey(blocker, blockee),
			});
		}
		return true;
	});
	if (!deleted) {
		return;
	}

	deps.publishInternalEvent?.('blockingDeleted', { blockerId: blocker.id, blockeeId: blockee.id });
}

export async function handleApiBlockingDelete(
	deps: AccountBlockingDependencies,
	me: MiLocalUser,
	params: Params<typeof userIdParamDef>,
): Promise<UserDetailedNotMeApiResponse> {
	const blocker = await fetchUserByIdOrFailFromDatabase(deps.db, me.id);

	if (blocker.id === params.userId) {
		throw clientError('Blockee is yourself.', 'BLOCKEE_IS_YOURSELF', '06f6fac6-524b-473c-a354-e97a40ae6eac');
	}

	const blockee = await fetchTargetUserOrThrow(deps, params.userId, blockingDeleteNoSuchUserError);
	const existing = await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id);
	if (existing == null) {
		throw clientError('You are not blocking that user.', 'NOT_BLOCKING', '291b2efa-60c6-45c0-9f6a-045c8f9b02cd');
	}

	await unblock(deps, blocker, blockee);

	return await packUserDetailedNotMe(deps, blockee, blocker);
}

export async function handleApiBlockingList(
	deps: AccountBlockingDependencies,
	me: MiLocalUser,
	params: Params<typeof blockingListParamDef>,
): Promise<Packed<'Blocking'>[]> {
	const blockings = await listBlockingsByBlockerIdWithPaginationFromDatabase(deps.db, me.id, {
		...resolveDateIdPagination({ gen: genId }, params),
		limit: params.limit,
	});

	const blockees = await packUserDetailedNotMeMany(
		deps,
		blockings.map((blocking) => blocking.blockee ?? blocking.blockeeId),
		me,
	);
	// 一覧のクエリの後で相手の削除が確定した行は返さない (ブロックの行も同じ削除で消えている)。
	return await Promise.all(
		blockings.flatMap((blocking, index) => {
			const blockee = blockees[index];
			return blockee == null ? [] : [packApiBlocking(deps, blocking, me, blockee) as Promise<Packed<'Blocking'>>];
		}),
	);
}
