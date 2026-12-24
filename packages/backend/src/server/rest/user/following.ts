/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Params } from '../validation.js';
import { randomUUID } from 'node:crypto';
import { toPunyNullable } from '@/misc/to-puny.js';
import { z } from 'zod';
import { omitUndefined } from '@/misc/clone.js';
import type * as Redis from 'ioredis';
import { enqueueAccountUpdateDeliveryInOutbox } from '@/core/account/account-update-delivery.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import { commitWithDeliveries, enqueueDbJobInOutbox } from '@/core/queue/queue-outbox-store.js';
import type { DeliveryEnqueuer } from '@/core/queue/queue-outbox-store.js';
import { isNewAccountFollowApprovalRequired, isPendingFollowRedelivery } from '@/core/user/follow-approval.js';
import {
	followAcceptanceKey,
	hasAcceptedFollowInDatabase,
	registerFollowAcceptanceDeliveryInDatabase,
} from '@/core/user/follow-acceptance-store.js';
import { blockingExistsInDatabase } from '@/core/user/blocking-store.js';
import {
	createFollowRequestInDatabase,
	deleteFollowRequestByIdFromDatabase,
	fetchFollowRequestFromDatabase,
	followRequestExistsInDatabase,
	listAllFollowRequestsByFolloweeIdFromDatabase,
	listFollowRequestsByFolloweeIdFromDatabase,
	listFollowRequestsByFollowerIdFromDatabase,
} from '@/core/user/follow-request-store.js';
import type { FollowRequestRow } from '@/db/schema/follow-request.js';
import {
	countNonMovedFolloweesByFollowerIdFromDatabase,
	countNonMovedFollowersByFolloweeIdFromDatabase,
	createFollowingInDatabase,
	deleteFollowingAndUpdateUserCountsByIdFromDatabase,
	fetchFollowingByFollowerIdAndFolloweeIdFromDatabase,
	followingExistsInDatabase,
	listFollowersByFolloweeIdWithPaginationFromDatabase,
	listFollowingsByFollowerIdAndBirthdayWithPaginationFromDatabase,
	lockFollowingUserPairInDatabase,
	listFollowingsByFollowerIdWithPaginationFromDatabase,
	updateFollowingByIdInDatabase,
	updateFollowingsByFollowerIdInDatabase,
} from '@/core/user/following-store.js';
import {
	adjustInstanceFollowersCountInDatabase,
	adjustInstanceFollowingCountInDatabase,
} from '@/core/instance/instance-store.js';
import type { DeliverQueue, UserWebhookDeliverQueue } from '@/core/queue/queues.js';
import {
	adjustUserFollowersCountInDatabase,
	adjustUserFollowingCountInDatabase,
	fetchUserByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	fetchUserByUsernameAndHostFromDatabase,
	listUsersByIdsFromDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import {
	fetchUserProfileByUserIdOrFailFromDatabase,
	listFollowingUsersByBirthdayDateFromDatabase,
} from '@/core/user/user-profile-store.js';
import { userIsModerator } from '../../../core/role/role-policy.js';
import { fetchOrRegisterFederatedInstance } from '../activitypub/federation.js';
import { listActiveWebhooksByUserIdAndEventFromDatabase } from '@/core/webhook/webhook-store.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import type { IAccept, IActivity, IFollow, IObject, IReject, IUndo } from '@/core/activitypub/type.js';
import type { Config } from '@/config.js';
import { queueRetentionOptions } from '@/core/queue/const.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { Packed } from '@/misc/json-schema.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import { promiseLimit } from '@/misc/promise-limit.js';
import { trackPromise, unrefDelay } from '@/misc/promise-tracker.js';
import type { MiFollowing } from '@/models/Following.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import type { UserWebhookDeliverJobData } from '@/core/queue/types.js';
import { ApiError, clientError } from '../error.js';
import type { InternalEventPublisher, MainStreamPublisher } from '../../../core/events.js';
import type { NotificationDependencies } from '../../../core/notification/notification.js';
import { createNotifierNotification } from '../../../core/notification/notifier-notification.js';
import { packUserLite, packUserLiteMany } from '../../../core/user/user-packing.js';
import { packMeDetailed, packUserDetailedNotMe, packUserDetailedNotMeMany, resolveAlsoKnownAs } from './user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { UserDetailedNotMeApiResponse } from './user.js';
import { parseApiParams } from '../validation.js';

export type FollowingDependencies = UserPackingDependencies & {
	config: Config;
	db: MiDrizzleDatabase;
	deliverQueue: DeliverQueue;
	meta: MiMeta;
	redis: Redis.Redis;
	userWebhookDeliverQueue: UserWebhookDeliverQueue;
	httpRequestService: NotificationDependencies['httpRequestService'];
	publishInternalEvent?: InternalEventPublisher;
	publishMainStream?: MainStreamPublisher;
};

const ACCEPT_FOLLOW_REQUEST_CONCURRENCY = 8;

export const followingCreateParamDef = z.object({
	userId: misskeyId(),
	withReplies: z.boolean().optional(),
});

export const followingUserIdParamDef = z.object({
	userId: misskeyId(),
});

export const followingUpdateParamDef = z.object({
	userId: misskeyId(),
	notify: z.enum(['normal', 'none']).optional(),
	withReplies: z.boolean().optional(),
});

export const followingUpdateAllParamDef = z.object({
	notify: z.enum(['normal', 'none']).optional(),
	withReplies: z.boolean().optional(),
});

export const followingRequestsListParamDef = z.object({
	...paginationParams,
	limit: z.int().min(1).max(100).default(10),
});

export const followingListParamDef = z.object({
	notification: z.boolean().default(false),
	...paginationParams,
	limit: z.int().min(1).max(100).default(10),
});

export type FollowingListItem = {
	id: string;
	createdAt: string;
	followeeId: string;
	followerId: string;
	followee: UserDetailedNotMeApiResponse;
};

function followingCreateNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', 'fcd2eef9-a9b2-4c4f-8624-038099e90aa5');
}

function followingDeleteNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '5b12c78d-2b28-4dca-99d2-f56139b42ff8');
}

function followingUpdateNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '14318698-f67e-492a-99da-5353a5ac52be');
}

function followingDeleteFolloweeIsYourselfError(): ApiError {
	return clientError('Followee is yourself.', 'FOLLOWEE_IS_YOURSELF', 'd9e400b9-36b0-4808-b1d8-79e707f1296c');
}

function followingDeleteNotFollowingError(): ApiError {
	return clientError('You are not following that user.', 'NOT_FOLLOWING', '5dbf82f5-c92b-40b1-87d1-6c8c0741fd09');
}

function followingUpdateFolloweeIsYourselfError(): ApiError {
	return clientError('Followee is yourself.', 'FOLLOWEE_IS_YOURSELF', '4c4cbaf9-962a-463b-8418-a5e365dbf2eb');
}

function followingUpdateNotFollowingError(): ApiError {
	return clientError('You are not following that user.', 'NOT_FOLLOWING', 'b8dc75cf-1cb5-46c9-b14b-5f1ffbd782c9');
}

function followingInvalidateNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', 'b77e6ae6-a3e5-40da-9cc8-c240115479cc');
}

function followingInvalidateFollowerIsYourselfError(): ApiError {
	return clientError('Follower is yourself.', 'FOLLOWER_IS_YOURSELF', '07dc03b9-03da-422d-885b-438313707662');
}

function followingInvalidateNotFollowingError(): ApiError {
	return clientError('The other use is not following you.', 'NOT_FOLLOWING', '918faac3-074f-41ae-9c43-ed5d2946770d');
}

function followingRequestsAcceptNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '66ce1645-d66c-46bb-8b79-96739af885bd');
}

function followingRequestsAcceptNoFollowRequestError(): ApiError {
	return clientError('No follow request.', 'NO_FOLLOW_REQUEST', 'bcde4f8b-0913-4614-8881-614e522fb041');
}

function followingRequestsCancelNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '4e68c551-fc4c-4e46-bb41-7d4a37bf9dab');
}

function followingRequestsCancelFollowRequestNotFoundError(): ApiError {
	return clientError('Follow request not found.', 'FOLLOW_REQUEST_NOT_FOUND', '089b125b-d338-482a-9a09-e2622ac9f8d4');
}

function followingRequestsRejectNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', 'abc2ffa6-25b2-4380-ba99-321ff3a94555');
}

export function isLocalUser(user: MiUser): user is MiUser & { host: null } {
	return user.host === null;
}

export function isRemoteUser(user: MiUser): user is MiUser & { host: string; uri: string; inbox: string } {
	return user.host !== null;
}

export function genLocalUserUri(config: Pick<Config, 'instance'>, userId: MiUser['id']): string {
	return `${config.instance.url}/users/${userId}`;
}

export function getUserUri(config: Config, user: MiUser): string {
	return isRemoteUser(user) ? user.uri : genLocalUserUri(config, user.id);
}

export function renderFollow(config: Config, follower: MiUser, followee: MiUser, requestId?: string | null): IFollow {
	return {
		id: requestId ?? `${config.instance.url}/follows/${follower.id}/${followee.id}`,
		type: 'Follow',
		actor: getUserUri(config, follower),
		object: getUserUri(config, followee),
	};
}

export function renderUndo(config: Config, object: string | IObject, user: { id: MiUser['id'] }): IUndo {
	const id =
		typeof object !== 'string' && typeof object.id === 'string' && object.id.startsWith(config.instance.url)
			? `${object.id}/undo`
			: undefined;

	return {
		type: 'Undo',
		...(id ? { id } : {}),
		actor: genLocalUserUri(config, user.id),
		object,
		published: new Date().toISOString(),
	};
}

function renderReject(config: Config, object: string | IObject, user: { id: MiUser['id'] }): IReject {
	return {
		type: 'Reject',
		actor: genLocalUserUri(config, user.id),
		object,
	};
}

function renderAccept(config: Config, object: string | IObject, user: { id: MiUser['id'] }): IAccept {
	return {
		type: 'Accept',
		actor: genLocalUserUri(config, user.id),
		object,
	};
}

export function addActivityContext<T extends IObject>(
	config: Config,
	activity: T,
): T & { '@context': typeof CONTEXT; id: string } {
	if (activity.id == null) {
		activity.id = `${config.instance.url}/${randomUUID()}`;
	}

	return { '@context': CONTEXT, ...(activity as T & { id: string }) };
}

async function fetchTargetUserOrThrow(
	deps: FollowingDependencies,
	userId: MiUser['id'],
	errorFactory: () => ApiError = followingCreateNoSuchUserError,
): Promise<MiUser> {
	const user = await fetchUserByIdFromDatabase(deps.db, userId);
	if (user == null) {
		throw errorFactory();
	}

	return user;
}

/** follow 系 webhook / mainStream 通知だけに必要な最小 deps (blocking 経路からも共有される)。 */
export type FollowEventPublishDependencies = UserPackingDependencies & {
	config: Config;
	db: MiDrizzleDatabase;
	userWebhookDeliverQueue: UserWebhookDeliverQueue;
	publishMainStream?: MainStreamPublisher;
};

async function enqueueUserWebhook(
	deps: FollowEventPublishDependencies,
	userId: MiUser['id'],
	type: 'follow' | 'followed' | 'unfollow',
	user: Packed<'UserDetailedNotMe'> | Packed<'UserLite'>,
): Promise<void> {
	const webhooks = await listActiveWebhooksByUserIdAndEventFromDatabase(deps.db, userId, type);

	await Promise.all(
		webhooks.map((webhook) => {
			const data: UserWebhookDeliverJobData = {
				type,
				content: { user } as UserWebhookDeliverJobData['content'],
				webhookId: webhook.id,
				userId: webhook.userId,
				to: webhook.url,
				secret: webhook.secret,
				createdAt: Date.now(),
				eventId: randomUUID(),
			};

			return deps.userWebhookDeliverQueue.add(webhook.id, data, {
				attempts: 4,
				backoff: {
					type: 'custom',
				},
				...queueRetentionOptions(deps.config),
			});
		}),
	);
}

async function publishFollowToLocalFollower(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
): Promise<void> {
	if (!isLocalUser(follower)) {
		return;
	}

	const packedFollowee = (await packUserDetailedNotMe(deps, followee, follower)) as Packed<'UserDetailedNotMe'>;
	deps.publishMainStream?.(follower.id, 'follow', packedFollowee);
	await enqueueUserWebhook(deps, follower.id, 'follow', packedFollowee);
}

/** 届いたフォロー申請が増減したことを、本人の画面へ知らせる。 */
async function publishMeUpdated(deps: FollowingDependencies, me: MiUser): Promise<void> {
	deps.publishMainStream?.(me.id, 'meUpdated', await packMeDetailed(deps, me, { includeSecrets: false }));
}

async function publishFollowedToLocalFollowee(
	deps: FollowingDependencies,
	followee: MiUser,
	follower: MiUser,
	awaitNotification = false,
): Promise<void> {
	if (!isLocalUser(followee)) {
		return;
	}

	const packedFollower = await packUserLite(deps, follower);
	deps.publishMainStream?.(followee.id, 'followed', packedFollower);
	await enqueueUserWebhook(deps, followee.id, 'followed', packedFollower);
	const notification = createNotifierNotification(deps, followee.id, follower, { type: 'follow' });
	if (awaitNotification) {
		await notification.catch(() => {});
	} else {
		trackPromise(notification);
	}
}

export async function publishUnfollowToLocalFollower(
	deps: FollowEventPublishDependencies,
	follower: MiUser,
	followee: MiUser,
): Promise<void> {
	if (!isLocalUser(follower)) {
		return;
	}

	const packedFollowee = (await packUserDetailedNotMe(deps, followee, follower)) as Packed<'UserDetailedNotMe'>;
	deps.publishMainStream?.(follower.id, 'unfollow', packedFollowee);
	await enqueueUserWebhook(deps, follower.id, 'unfollow', packedFollowee);
}

/** フォローを受け付ける条件が、判定した時点から変わっている。最新の状態で判定からやり直す。 */
export class FollowConditionChangedError extends Error {
	constructor() {
		super('The conditions for this follow have changed');
		this.name = 'FollowConditionChangedError';
	}
}

/**
 * フォローを受け付けるかの判定は、相手の情報の取得を伴うのでロックの外で行う。
 * 2 人の行をロックした transaction の中で呼び、判定に使った状態が今も正しいことを確かめてから保存する。
 */
async function assertFollowConditionsUnchanged(
	db: MiDrizzleDatabase,
	follower: MiUser,
	followee: MiUser,
	/** 申請にせず承認すると判定した根拠。申請として保存するなら渡さない。 */
	approval?: { followeeProfile: MiUserProfile; byFollowBack: boolean },
): Promise<void> {
	const [currentFollower, current] = [
		await fetchUserByIdFromDatabase(db, follower.id),
		await fetchUserByIdFromDatabase(db, followee.id),
	];
	if (
		current == null ||
		current.isSuspended !== followee.isSuspended ||
		// 先に承認されていれば、新しい申請は返事を受け取れないまま残る。
		(await followingExistsInDatabase(db, follower.id, followee.id)) ||
		(await blockingExistsInDatabase(db, follower.id, followee.id)) ||
		(await blockingExistsInDatabase(db, followee.id, follower.id))
	) {
		throw new FollowConditionChangedError();
	}
	if (approval == null) return;
	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(db, followee.id);
	if (
		currentFollower?.isBot !== follower.isBot ||
		current.isLocked !== followee.isLocked ||
		profile.carefulBot !== approval.followeeProfile.carefulBot ||
		profile.autoAcceptFollowed !== approval.followeeProfile.autoAcceptFollowed ||
		profile.followApprovalLocalSeconds !== approval.followeeProfile.followApprovalLocalSeconds ||
		profile.followApprovalRemoteSeconds !== approval.followeeProfile.followApprovalRemoteSeconds ||
		(approval.byFollowBack && !(await followingExistsInDatabase(db, followee.id, follower.id)))
	) {
		throw new FollowConditionChangedError();
	}
}

/** 2 人の行をロックした transaction の中で呼ぶ。鍵を外した後に状態が変わっていれば、残りの申請は利用者の判断を待つ。 */
async function assertStillUnlocked(db: MiDrizzleDatabase, follower: MiUser, followee: MiUser): Promise<void> {
	const current = await fetchUserByIdFromDatabase(db, followee.id);
	if (
		current == null ||
		current.isLocked ||
		current.isSuspended ||
		current.isDeleted ||
		(await blockingExistsInDatabase(db, follower.id, followee.id)) ||
		(await blockingExistsInDatabase(db, followee.id, follower.id))
	) {
		throw new FollowConditionChangedError();
	}
	// 作られたばかりのアカウントの申請は、鍵を外しても利用者の承認を待つ。
	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(db, followee.id);
	if (
		isNewAccountFollowApprovalRequired(follower, profile) &&
		!(profile.autoAcceptFollowed && (await followingExistsInDatabase(db, followee.id, follower.id)))
	) {
		throw new FollowConditionChangedError();
	}
}

/** 申請の元になった Follow の ID。ローカルの利用者が送った Follow の ID は、申請の行の ID から決まる。 */
export function followActivityId(config: Config, follower: MiUser, request: FollowRequestRow): string | null {
	return request.requestId ?? (isLocalUser(follower) ? `${config.instance.url}/follows/${request.id}` : null);
}

export async function createFollowRequestWithSideEffects(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
	withReplies?: boolean,
	requestId?: string,
): Promise<void> {
	await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		await assertFollowConditionsUnchanged(db, follower, followee);
		const previous = await fetchFollowRequestFromDatabase(db, follower.id, followee.id);
		if (previous != null) await deleteFollowRequestByIdFromDatabase(db, previous.id);
		// 返事を待つ間のやり直しは、同じ Follow をもう一度送る。ID を変えると、相手に取り消せない申請が残る。
		const resent = isLocalUser(follower) && isRemoteUser(followee) ? previous : null;
		const followRequest = await createFollowRequestInDatabase(db, {
			id: resent?.id ?? genId(),
			followerId: follower.id,
			followeeId: followee.id,
			withReplies,
			requestId: requestId ?? resent?.requestId ?? undefined,
			followerHost: follower.host,
			followerInbox: isRemoteUser(follower) ? follower.inbox : undefined,
			followerSharedInbox: isRemoteUser(follower) ? follower.sharedInbox : undefined,
			followeeHost: followee.host,
			followeeInbox: isRemoteUser(followee) ? followee.inbox : undefined,
			followeeSharedInbox: isRemoteUser(followee) ? followee.sharedInbox : undefined,
		});
		if (isLocalUser(follower) && isRemoteUser(followee)) {
			const content = addActivityContext(
				deps.config,
				renderFollow(deps.config, follower, followee, followActivityId(deps.config, follower, followRequest)),
			);
			await enqueueDelivery(createDeliverJob(deps.config, follower, content as IActivity, followee.inbox, false), {
				orderingKey: followOrderingKey(follower, followee),
			});
		}
	});

	if (isLocalUser(followee)) {
		const packedFollower = await packUserLite(deps, follower);
		deps.publishMainStream?.(followee.id, 'receiveFollowRequest', packedFollower);
		await publishMeUpdated(deps, followee);
		trackPromise(createNotifierNotification(deps, followee.id, follower, { type: 'receiveFollowRequest' }));
	}
}

async function incrementFollowing(deps: FollowingDependencies, follower: MiUser, followee: MiUser): Promise<void> {
	if (!follower.movedToUri && !followee.movedToUri) {
		await Promise.all([
			adjustUserFollowingCountInDatabase(deps.db, follower.id, 1),
			adjustUserFollowersCountInDatabase(deps.db, followee.id, 1),
		]);

		if (deps.meta.enableStatsForFederatedInstances && isLocalUser(follower) && isRemoteUser(followee)) {
			const instance = await fetchOrRegisterFederatedInstance(deps, followee.host);
			await adjustInstanceFollowersCountInDatabase(deps.db, instance.id, 1);
		}
		return;
	}

	for (const user of [follower, followee]) {
		if (user.movedToUri) {
			continue;
		}

		const [nonMovedFollowees, nonMovedFollowers] = await Promise.all([
			countNonMovedFolloweesByFollowerIdFromDatabase(deps.db, user.id),
			countNonMovedFollowersByFolloweeIdFromDatabase(deps.db, user.id),
		]);
		await updateUserInDatabase(deps.db, user.id, {
			followingCount: nonMovedFollowees,
			followersCount: nonMovedFollowers,
		});
	}
}

async function decrementFollowing(deps: FollowingDependencies, follower: MiUser, followee: MiUser): Promise<void> {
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

/**
 * 2 人の行をロックした transaction の中で呼ぶ。フォローがなければ何も送らず false を返す。
 * expectedId を渡すと、それより後に成立したフォローは解除しない。
 */
export async function deleteFollowingAndEnqueueDelivery(
	config: Config,
	db: MiDrizzleDatabase,
	enqueueDelivery: DeliveryEnqueuer,
	follower: MiUser,
	followee: MiUser,
	expectedId?: string,
): Promise<boolean> {
	const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(db, follower.id, followee.id);
	if (following == null || (expectedId != null && following.id !== expectedId)) return false;
	if (!(await deleteFollowingAndUpdateUserCountsByIdFromDatabase(db, following.id, follower.id, followee.id))) {
		return false;
	}
	await enqueueFollowCancelDelivery(config, enqueueDelivery, follower, followee, following.requestId);
	return true;
}

async function deleteFollowingWithSideEffects(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
	followingId: string,
): Promise<boolean> {
	const deleted = await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		return await deleteFollowingAndEnqueueDelivery(deps.config, db, enqueueDelivery, follower, followee, followingId);
	});
	if (!deleted) {
		return false;
	}

	await decrementFollowing(deps, follower, followee);
	await publishUnfollowToLocalFollower(deps, follower, followee);

	return true;
}

/** フォローと解除、承認と拒否は、同じ 2 人の間で、行った順に相手へ届ける。 */
function followOrderingKey(follower: Pick<MiUser, 'id'>, followee: Pick<MiUser, 'id'>): string {
	return `follow:${follower.id}:${followee.id}`;
}

/** フォロー (申請を含む) がなくなったことを相手のサーバーへ伝える。どちらもローカルなら何もしない。 */
export async function enqueueFollowCancelDelivery(
	config: Config,
	enqueueDelivery: DeliveryEnqueuer,
	follower: MiUser,
	followee: MiUser,
	requestId?: string | null,
): Promise<void> {
	const follow = renderFollow(config, follower, followee, requestId);
	const orderingKey = followOrderingKey(follower, followee);
	if (isLocalUser(follower) && isRemoteUser(followee)) {
		const content = addActivityContext(config, renderUndo(config, follow, follower));
		await enqueueDelivery(createDeliverJob(config, follower, content as IActivity, followee.inbox, false), {
			orderingKey,
		});
	} else if (isRemoteUser(follower) && isLocalUser(followee)) {
		const content = addActivityContext(config, renderReject(config, follow, followee));
		await enqueueDelivery(createDeliverJob(config, followee, content as IActivity, follower.inbox, false), {
			orderingKey,
		});
	}
}

export async function insertFollowingWithSideEffects(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
	options: {
		withReplies?: boolean;
		followeeProfile: MiUserProfile;
		silent?: boolean;
		awaitNotification?: boolean;
		requestId?: string | undefined;
		/** 承認する申請。省略すると、申請を経ずに承認する。 */
		requestRowId?: string;
		/** 鍵を外したことによる一括承認。鍵が外れたままであることを、保存する時点で確かめる。 */
		byUnlocking?: boolean;
		/** 申請を経ない承認の根拠が、対象の利用者もフォローしていることか。 */
		approvedByFollowBack?: boolean;
		/** 申請を経ない承認の根拠が、引っ越す前からのフォローを確かめたことか。 */
		approvedByMove?: boolean;
	},
): Promise<boolean> {
	const requestExists = await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		const transactionDeps = { ...deps, db };
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		if (
			isRemoteUser(follower) &&
			isLocalUser(followee) &&
			(await hasAcceptedFollowInDatabase(db, {
				actorUri: follower.uri,
				followeeId: followee.id,
				...(options.requestId == null ? {} : { requestId: options.requestId }),
			}))
		)
			return null;
		const request = await fetchFollowRequestFromDatabase(db, follower.id, followee.id);
		if (options.requestRowId != null && request?.id !== options.requestRowId) {
			throw followingRequestsAcceptNoFollowRequestError();
		}
		if (options.byUnlocking) await assertStillUnlocked(db, follower, followee);
		if (options.requestRowId == null) {
			await assertFollowConditionsUnchanged(db, follower, followee, {
				followeeProfile: options.followeeProfile,
				byFollowBack: options.approvedByFollowBack ?? false,
			});
			if (
				isRemoteUser(follower) &&
				!options.approvedByFollowBack &&
				!options.approvedByMove &&
				isPendingFollowRedelivery(request, options.requestId, options.followeeProfile)
			) {
				throw new FollowConditionChangedError();
			}
		}
		await createFollowingInDatabase(db, {
			id: genId(),
			followerId: follower.id,
			followeeId: followee.id,
			requestId: request == null ? options.requestId : followActivityId(deps.config, follower, request),
			withReplies: options.withReplies,
			followerHost: follower.host,
			followerInbox: isRemoteUser(follower) ? follower.inbox : null,
			followerSharedInbox: isRemoteUser(follower) ? follower.sharedInbox : null,
			followeeHost: followee.host,
			followeeInbox: isRemoteUser(followee) ? followee.inbox : null,
			followeeSharedInbox: isRemoteUser(followee) ? followee.sharedInbox : null,
		});
		const exists = request != null;
		if (request != null) await deleteFollowRequestByIdFromDatabase(db, request.id);
		await incrementFollowing(transactionDeps, follower, followee);
		await deliverAcceptForFollow(transactionDeps, follower, followee, options.requestId);
		// 鍵を外したときの Update は、その時点のフォロワーにしか届かない。承認で増えたフォロワーにも、鍵を外した actor を届ける。
		if (options.byUnlocking && isRemoteUser(follower)) {
			await enqueueAccountUpdateDeliveryInOutbox(db, deps.config, followee.id);
		}
		return exists;
	});
	if (requestExists == null) return false;
	if (requestExists && isLocalUser(follower)) {
		const notification = createNotifierNotification(deps, follower.id, followee, {
			type: 'followRequestAccepted',
			message: options.followeeProfile.followedMessage,
		});
		if (options.awaitNotification) {
			await notification.catch(() => {});
		} else {
			trackPromise(notification);
		}
	}
	deps.publishInternalEvent?.('follow', {
		followerId: follower.id,
		followeeId: followee.id,
		withReplies: options.withReplies ?? false,
	});
	await Promise.all([
		options.silent ? Promise.resolve() : publishFollowToLocalFollower(deps, follower, followee),
		publishFollowedToLocalFollowee(deps, followee, follower, options.awaitNotification),
	]);
	// 一括の承認では、すべて終えてから 1 回だけ知らせる。
	if (requestExists && !options.byUnlocking && isLocalUser(followee)) {
		await publishMeUpdated(deps, followee);
	}
	return true;
}

/** フォローが既にある相手からの要求を承認する。拒否や解除と競合しても、確定した順に届ける。 */
export async function acceptExistingFollow(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
	requestId?: string,
): Promise<void> {
	await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		await deliverAcceptForFollow({ ...deps, db }, follower, followee, requestId);
	});
}

/** 2 人の行をロックした transaction の中で呼ぶ。 */
async function deliverAcceptForFollow(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
	requestId?: string,
): Promise<void> {
	if (!isRemoteUser(follower) || !isLocalUser(followee)) return;
	const relationship = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
	if (relationship == null) throw new Error('Follow acceptance requires a current relationship');
	const identity = {
		actorUri: follower.uri!,
		followeeId: followee.id,
		followingId: relationship.id,
		...(requestId == null ? {} : { requestId }),
	};
	const accept = renderAccept(deps.config, renderFollow(deps.config, follower, followee, requestId), followee);
	accept.id = `${deps.config.instance.url}/accepts/${followAcceptanceKey(requestId, relationship.id)}`;
	const content = addActivityContext(deps.config, accept);
	const job = createDeliverJob(deps.config, followee, content as IActivity, follower.inbox, false);
	if (job == null) throw new Error('Accepted remote Follow has no delivery destination');
	job.data.followStateGuard = { followerId: follower.id, followeeId: followee.id, followingId: relationship.id };
	const registered = await registerFollowAcceptanceDeliveryInDatabase(
		deps.db,
		identity,
		job,
		followOrderingKey(follower, followee),
	);
	// 既にある関係に別の Follow が届いたら、相手が覚えているのは新しい方なので、拒否もそちらを指す。
	if (registered && requestId != null && requestId !== relationship.requestId) {
		await updateFollowingByIdInDatabase(deps.db, relationship.id, { requestId });
	}
}

// 移行前に承認済みのフォローは、承認が要るアカウントでも自動承認する。
// この経路へ到達する follower はローカルユーザーに限られるため、AP 再取得は不要。
async function checkAutoAcceptIfMoved(
	deps: FollowingDependencies,
	follower: MiUser,
	followee: MiUser,
): Promise<boolean> {
	const oldSelfIds = await resolveAlsoKnownAs(deps, follower.alsoKnownAs);
	if (!oldSelfIds || oldSelfIds.length === 0) {
		return false;
	}

	const followerUri = getUserUri(deps.config, follower);
	const oldSelfs = await listUsersByIdsFromDatabase(deps.db, oldSelfIds, { includeSuspended: true });

	for (const oldSelf of oldSelfs) {
		if (oldSelf.movedToUri !== followerUri) {
			continue;
		}
		if (await followingExistsInDatabase(deps.db, oldSelf.id, followee.id)) {
			return true;
		}
	}

	return false;
}

export async function handleApiFollowingCreate(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingCreateParamDef>,
): Promise<Packed<'UserLite'>> {
	try {
		return await createApiFollowing(deps, me, params);
	} catch (error) {
		if (!(error instanceof FollowConditionChangedError)) throw error;
		return await createApiFollowing(deps, me, params);
	}
}

async function createApiFollowing(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingCreateParamDef>,
): Promise<Packed<'UserLite'>> {
	const follower = await fetchTargetUserOrThrow(deps, me.id);

	if (follower.id === params.userId) {
		throw clientError('Followee is yourself.', 'FOLLOWEE_IS_YOURSELF', '26fbe7bb-a331-4857-af17-205b426669a9');
	}

	const followee = await fetchTargetUserOrThrow(deps, params.userId);
	const [blocking, blocked] = await Promise.all([
		blockingExistsInDatabase(deps.db, follower.id, followee.id),
		blockingExistsInDatabase(deps.db, followee.id, follower.id),
	]);

	if (blocking) {
		throw clientError('You are blocking that user.', 'BLOCKING', '4e2206ec-aa4f-4960-b865-6c23ac38e2d9');
	}
	if (blocked) {
		throw clientError('You are blocked by that user.', 'BLOCKED', 'c4ab57cc-4e41-45e9-bfd9-584f61e35ce0');
	}

	if (await followingExistsInDatabase(deps.db, follower.id, followee.id)) {
		throw clientError(
			'You are already following that user.',
			'ALREADY_FOLLOWING',
			'35387507-38c7-4cb9-9197-300b93783fa0',
		);
	}

	const followeeProfile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, followee.id);
	const isNewAccount = isLocalUser(followee) && isNewAccountFollowApprovalRequired(follower, followeeProfile);
	const shouldCreateRequest =
		followee.isLocked ||
		isNewAccount ||
		(followeeProfile.carefulBot && follower.isBot) ||
		(isLocalUser(follower) && isRemoteUser(followee) && process.env['FORCE_FOLLOW_REMOTE_USER_FOR_TESTING'] !== 'true');

	let approvedByFollowBack = false;
	if (shouldCreateRequest) {
		if (isLocalUser(followee) && followeeProfile.autoAcceptFollowed) {
			approvedByFollowBack = await followingExistsInDatabase(deps.db, followee.id, follower.id);
		}
		let autoAccept = approvedByFollowBack;

		if (!autoAccept && (followee.isLocked || isNewAccount)) {
			autoAccept = await checkAutoAcceptIfMoved(deps, follower, followee);
		}

		if (!autoAccept) {
			await createFollowRequestWithSideEffects(deps, follower, followee, params.withReplies);
			return await packUserLite(deps, followee);
		}
	}

	await insertFollowingWithSideEffects(
		deps,
		follower,
		followee,
		omitUndefined({
			withReplies: params.withReplies,
			followeeProfile,
			approvedByFollowBack,
		}),
	);

	return await packUserLite(deps, followee);
}

export async function handleApiFollowingUpdateAll(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUpdateAllParamDef>,
): Promise<void> {
	await updateFollowingsByFollowerIdInDatabase(
		deps.db,
		me.id,
		omitUndefined({
			notify: params.notify != null ? (params.notify === 'none' ? null : params.notify) : undefined,
			withReplies: params.withReplies ?? undefined,
		}),
	);
	if (params.withReplies != null) {
		deps.publishInternalEvent?.('followingsUpdated', { followerId: me.id, withReplies: params.withReplies });
	}
}

export async function handleApiFollowingDelete(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUserIdParamDef>,
): Promise<Packed<'UserLite'>> {
	const follower = me;

	if (me.id === params.userId) {
		throw followingDeleteFolloweeIsYourselfError();
	}

	const followee = await fetchTargetUserOrThrow(deps, params.userId, followingDeleteNoSuchUserError);

	const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
	if (following == null) {
		throw followingDeleteNotFollowingError();
	}

	if (!(await deleteFollowingWithSideEffects(deps, follower, followee, following.id))) {
		throw followingDeleteNotFollowingError();
	}

	return await packUserLite(deps, followee);
}

export async function handleApiFollowingUpdate(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUpdateParamDef>,
): Promise<Packed<'UserLite'>> {
	const follower = me;

	if (me.id === params.userId) {
		throw followingUpdateFolloweeIsYourselfError();
	}

	const followee = await fetchTargetUserOrThrow(deps, params.userId, followingUpdateNoSuchUserError);

	const exist = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
	if (exist == null) {
		throw followingUpdateNotFollowingError();
	}

	await updateFollowingByIdInDatabase(
		deps.db,
		exist.id,
		omitUndefined({
			notify: params.notify != null ? (params.notify === 'none' ? null : params.notify) : undefined,
			withReplies: params.withReplies ?? undefined,
		}),
	);
	if (params.withReplies != null) {
		deps.publishInternalEvent?.('followingUpdated', {
			followerId: me.id,
			followeeId: followee.id,
			withReplies: params.withReplies,
		});
	}

	return await packUserLite(deps, follower);
}

export async function handleApiFollowingInvalidate(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUserIdParamDef>,
): Promise<Packed<'UserLite'>> {
	const followee = me;

	if (me.id === params.userId) {
		throw followingInvalidateFollowerIsYourselfError();
	}

	const follower = await fetchTargetUserOrThrow(deps, params.userId, followingInvalidateNoSuchUserError);

	const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
	if (following == null) {
		throw followingInvalidateNotFollowingError();
	}

	if (!(await deleteFollowingWithSideEffects(deps, follower, followee, following.id))) {
		throw followingInvalidateNotFollowingError();
	}

	return await packUserLite(deps, follower);
}

/**
 * 相手からの返答が、別の Follow を指しているか。このサーバーが付けた形の ID だけを比べる。
 * 相手が付けた ID や、元の Follow の ID が分からない関係では見分けられないので、2 人の組だけで照合する。
 */
export function answersAnotherFollow(config: Config, followId: string | null, answeredId: string | undefined): boolean {
	const prefix = `${config.instance.url}/follows/`;
	if (followId == null || !answeredId?.startsWith(prefix) || answeredId.slice(prefix.length).includes('/'))
		return false;
	return answeredId !== followId;
}

/** フォローリクエストが存在しない場合は例外を投げる。answeredId は、相手からの承認が指す Follow の ID。 */
export async function acceptFollowRequest(
	deps: FollowingDependencies,
	followee: MiUser,
	follower: MiUser,
	answeredId?: string,
): Promise<void> {
	const request = await fetchFollowRequestFromDatabase(deps.db, follower.id, followee.id);
	if (
		request == null ||
		answersAnotherFollow(deps.config, followActivityId(deps.config, follower, request), answeredId)
	) {
		throw followingRequestsAcceptNoFollowRequestError();
	}

	const followeeProfile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, followee.id);
	await insertFollowingWithSideEffects(deps, follower, followee, {
		withReplies: request.withReplies ?? undefined,
		followeeProfile,
		requestId: request.requestId ?? undefined,
		requestRowId: request.id,
	});
}

export async function handleApiFollowingRequestsAccept(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUserIdParamDef>,
): Promise<void> {
	const follower = await fetchTargetUserOrThrow(deps, params.userId, followingRequestsAcceptNoSuchUserError);

	await acceptFollowRequest(deps, me, follower);
}

/** 1件以上承認したら true。承認できなかった申請があれば、承認済みの分を確定したうえで AggregateError を投げる。 */
export async function acceptAllFollowRequests(deps: FollowingDependencies, followee: MiLocalUser): Promise<boolean> {
	const requests = await listAllFollowRequestsByFolloweeIdFromDatabase(deps.db, followee.id);
	if (requests.length === 0) {
		return false;
	}

	const followerIds = [...new Set(requests.map((request) => request.followerId))];
	const [followeeProfile, followers] = await Promise.all([
		fetchUserProfileByUserIdOrFailFromDatabase(deps.db, followee.id),
		listUsersByIdsFromDatabase(deps.db, followerIds, { includeSuspended: true }),
	]);
	const followerById = new Map(followers.map((follower) => [follower.id, follower]));
	const limit = promiseLimit<void>(ACCEPT_FOLLOW_REQUEST_CONCURRENCY);
	let accepted = false;
	const failures: unknown[] = [];

	await Promise.all(
		requests.map((request) =>
			limit(async () => {
				try {
					const currentRequest = await fetchFollowRequestFromDatabase(deps.db, request.followerId, followee.id);
					if (currentRequest == null) {
						return;
					}
					const follower =
						followerById.get(request.followerId) ??
						(await fetchUserByIdOrFailFromDatabase(deps.db, request.followerId));
					const created = await insertFollowingWithSideEffects(deps, follower, followee, {
						withReplies: currentRequest.withReplies ?? undefined,
						followeeProfile,
						awaitNotification: true,
						requestId: currentRequest.requestId ?? undefined,
						requestRowId: currentRequest.id,
						byUnlocking: true,
					});
					accepted = created || accepted;
				} catch (error) {
					if (error instanceof FollowConditionChangedError) return;
					if (!(error instanceof ApiError) || error.code !== 'NO_FOLLOW_REQUEST') failures.push(error);
				}
			}),
		),
	);

	if (accepted) {
		const freshFollowee = await fetchUserByIdOrFailFromDatabase(deps.db, followee.id);
		await publishMeUpdated(deps, freshFollowee);
	}
	if (failures.length > 0) throw new AggregateError(failures, 'Some follow requests could not be approved');
	return accepted;
}

// 申請の件数に比例する承認を応答から切り離し、失敗した分は再試行で残りだけを承認する。
const ACCEPT_ALL_FOLLOW_REQUESTS_JOB_OPTIONS = {
	attempts: 4,
	backoff: { type: 'exponential', delay: 60_000 },
} as const;

export async function enqueueAcceptAllFollowRequestsInOutbox(
	db: MiDrizzleDatabase,
	config: Pick<Config, 'queues'>,
	followee: Pick<MiLocalUser, 'id'>,
): Promise<string> {
	return await enqueueDbJobInOutbox(
		db,
		'acceptAllFollowRequests',
		{ user: { id: followee.id } },
		{ ...queueRetentionOptions(config), ...ACCEPT_ALL_FOLLOW_REQUESTS_JOB_OPTIONS },
	);
}

/** 2 人の行をロックした transaction の中で呼ぶ。申請がなければ何も送らず false を返す。 */
export async function deleteFollowRequestAndEnqueueDelivery(
	config: Config,
	db: MiDrizzleDatabase,
	enqueueDelivery: DeliveryEnqueuer,
	follower: MiUser,
	followee: MiUser,
): Promise<boolean> {
	const request = await fetchFollowRequestFromDatabase(db, follower.id, followee.id);
	if (request == null) return false;
	await deleteFollowRequestByIdFromDatabase(db, request.id);
	await enqueueFollowCancelDelivery(
		config,
		enqueueDelivery,
		follower,
		followee,
		followActivityId(config, follower, request),
	);
	return true;
}

async function cancelFollowRequest(deps: FollowingDependencies, follower: MiUser, followee: MiUser): Promise<boolean> {
	return await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
		return await deleteFollowRequestAndEnqueueDelivery(deps.config, db, enqueueDelivery, follower, followee);
	});
}

export async function handleApiFollowingRequestsCancel(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUserIdParamDef>,
): Promise<Packed<'UserLite'>> {
	const follower = me;
	const followee = await fetchTargetUserOrThrow(deps, params.userId, followingRequestsCancelNoSuchUserError);

	if (!(await cancelFollowRequest(deps, follower, followee))) {
		throw followingRequestsCancelFollowRequestNotFoundError();
	}

	if (isLocalUser(followee)) {
		await publishMeUpdated(deps, followee);
	}

	return await packUserLite(deps, followee);
}

export async function handleApiFollowingRequestsReject(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingUserIdParamDef>,
): Promise<void> {
	const followee = me;
	const follower = await fetchTargetUserOrThrow(deps, params.userId, followingRequestsRejectNoSuchUserError);

	if (await cancelFollowRequest(deps, follower, followee)) {
		await publishMeUpdated(deps, followee);
	}

	if (isLocalUser(follower)) {
		await publishUnfollowToLocalFollower(deps, follower, followee);
	}
}

async function packFollowRequests(
	deps: FollowingDependencies,
	requests: FollowRequestRow[],
	me: MiLocalUser,
): Promise<{ id: string; follower: Packed<'UserLite'>; followee: Packed<'UserLite'> }[]> {
	const userIds = [...new Set([...requests.map((r) => r.followerId), ...requests.map((r) => r.followeeId)])];
	const packedUsers = await packUserLiteMany(deps, userIds);
	const userById = new Map(packedUsers.map((user) => [user.id, user]));

	return requests.map((request) => ({
		id: request.id,
		follower: userById.get(request.followerId)!,
		followee: userById.get(request.followeeId)!,
	}));
}

export async function handleApiFollowingRequestsList(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingRequestsListParamDef>,
): Promise<{ id: string; follower: Packed<'UserLite'>; followee: Packed<'UserLite'> }[]> {
	const pagination = resolveDateIdPagination({ gen: (time) => genId(time) }, params);
	const requests = await listFollowRequestsByFolloweeIdFromDatabase(deps.db, me.id, {
		limit: params.limit,
		order: pagination.order,
		sinceId: pagination.sinceId,
		untilId: pagination.untilId,
	});

	return await packFollowRequests(deps, requests, me);
}

export async function handleApiFollowingRequestsSent(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingRequestsListParamDef>,
): Promise<{ id: string; follower: Packed<'UserLite'>; followee: Packed<'UserLite'> }[]> {
	const pagination = resolveDateIdPagination({ gen: (time) => genId(time) }, params);
	const requests = await listFollowRequestsByFollowerIdFromDatabase(deps.db, me.id, {
		limit: params.limit,
		order: pagination.order,
		sinceId: pagination.sinceId,
		untilId: pagination.untilId,
	});

	return await packFollowRequests(deps, requests, me);
}

export async function packFollowings(
	deps: UserPackingDependencies,
	followings: MiFollowing[],
	viewer: { id: MiUser['id'] } | null | undefined,
): Promise<FollowingListItem[]> {
	const packedFollowees = await packUserDetailedNotMeMany(
		deps,
		followings.map((f) => f.followee ?? f.followeeId),
		null,
		{ ignoreVisitorVisibility: viewer != null },
	);

	// 一覧のクエリの後で相手の削除が確定した行は返さない (フォローの行も同じ削除で消えている)。
	return followings.flatMap((following, index) => {
		const followee = packedFollowees[index];
		if (followee == null) {
			return [];
		}
		return [
			{
				id: following.id,
				createdAt: parseId(following.id).date.toISOString(),
				followeeId: following.followeeId,
				followerId: following.followerId,
				followee,
			},
		];
	});
}

export async function handleApiFollowingList(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof followingListParamDef>,
): Promise<FollowingListItem[]> {
	const pagination = resolveDateIdPagination({ gen: (time) => genId(time) }, params);
	const followings = await listFollowingsByFollowerIdWithPaginationFromDatabase(deps.db, me.id, {
		limit: params.limit,
		order: pagination.order,
		sinceId: pagination.sinceId,
		untilId: pagination.untilId,
		notification: params.notification,
	});

	return await packFollowings(deps, followings, me);
}

export type FollowerListItem = {
	id: string;
	createdAt: string;
	followeeId: string;
	followerId: string;
	follower: UserDetailedNotMeApiResponse;
};

async function packFollowers(
	deps: UserPackingDependencies,
	followings: MiFollowing[],
	viewer: { id: MiUser['id'] } | null | undefined,
): Promise<FollowerListItem[]> {
	const packedFollowers = await packUserDetailedNotMeMany(
		deps,
		followings.map((f) => f.follower ?? f.followerId),
		null,
		{ ignoreVisitorVisibility: viewer != null },
	);

	// 一覧のクエリの後で相手の削除が確定した行は返さない (フォローの行も同じ削除で消えている)。
	return followings.flatMap((following, index) => {
		const follower = packedFollowers[index];
		if (follower == null) {
			return [];
		}
		return [
			{
				id: following.id,
				createdAt: parseId(following.id).date.toISOString(),
				followeeId: following.followeeId,
				followerId: following.followerId,
				follower,
			},
		];
	});
}

// userId と username+host の分岐は複数の paramDef で共有するため、再利用可能な base object として定義する。
const usersPaginationShape = {
	...paginationParams,
	limit: z.int().min(1).max(100).default(10),
};

// 他方の分岐だけに属するプロパティも拒否しないため、passthrough() が必要になる。
const usersByUserIdBaseParamDef = z
	.object({
		userId: misskeyId(),
		...usersPaginationShape,
	})
	.passthrough();

const usersByUsernameHostBaseParamDef = z
	.object({
		username: z.string(),
		host: z.string().nullable(),
		...usersPaginationShape,
	})
	.passthrough();

export const usersFollowersOrFollowingParamDef = z.union([usersByUserIdBaseParamDef, usersByUsernameHostBaseParamDef]);

// 月ごとの最大日数。2 月は 29 まで許す (閏日生まれの誕生日は実在するため)。
const MAX_DAY_OF_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// この絞り込みはハンドラが年を捨てて月日しか使わないので、年込みのうるう年判定はしない。
// `birthdaySchema` (z.iso.date()) をそのまま使うと平年の年で 02-29 を渡したときだけ 400 になる。
const birthdayFilterSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'must match format "date"' })
	.refine(
		(value) => {
			const [, month, day] = value.split('-').map((part) => Number.parseInt(part, 10));
			if (month == null || day == null || month < 1 || month > 12 || day < 1) {
				return false;
			}
			return day <= MAX_DAY_OF_MONTH[month - 1]!;
		},
		{ message: 'must be an existing month and day' },
	);

export const usersFollowingParamDef = z.union([
	usersByUserIdBaseParamDef.extend({ birthday: birthdayFilterSchema.nullable().optional() }),
	usersByUsernameHostBaseParamDef.extend({ birthday: birthdayFilterSchema.nullable().optional() }),
]);

// z.union の各枝は互いに素なプロパティ集合を持つため、推論される型では userId 版に username/host が
// (逆も同様) 存在しない扱いになり、分岐後アクセス (`params.username!` 等) が型エラーになる。
// 実行時検証は z.union に任せ、ハンドラ内部では両枝を表す flat 型を使う。
type UsersFollowersOrFollowingParams = {
	userId?: string;
	username?: string;
	host?: string | null;
	sinceId?: string;
	untilId?: string;
	sinceDate?: number;
	untilDate?: number;
	limit: number;
};

type UsersFollowingParams = UsersFollowersOrFollowingParams & {
	birthday?: string | null;
};

function usersFollowersNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '27fa5435-88ab-43de-9360-387de88727cd');
}
function usersFollowersForbiddenError(): ApiError {
	return clientError('Forbidden.', 'FORBIDDEN', '3c6a84db-d619-26af-ca14-06232a21df8a');
}
function usersFollowingNoSuchUserError(): ApiError {
	return clientError('No such user.', 'NO_SUCH_USER', '63e4aba4-4156-4e53-be25-c9559e42d71b');
}
function usersFollowingForbiddenError(): ApiError {
	return clientError('Forbidden.', 'FORBIDDEN', 'f6cdb0df-c19f-ec5c-7dbb-0ba84a1f92ba');
}
function usersFollowingBirthdayInvalidError(): ApiError {
	return clientError(
		'Birthday date format is invalid.',
		'BIRTHDAY_DATE_FORMAT_INVALID',
		'a2b007b9-4782-4eba-abd3-93b05ed4130d',
	);
}

export async function handleApiUsersFollowers(
	deps: FollowingDependencies,
	me: MiLocalUser | null,
	params: UsersFollowersOrFollowingParams,
): Promise<FollowerListItem[]> {
	const user =
		params.userId != null
			? await fetchUserByIdFromDatabase(deps.db, params.userId)
			: await fetchUserByUsernameAndHostFromDatabase(deps.db, params.username!, toPunyNullable(params.host));
	if (user == null) {
		throw usersFollowersNoSuchUserError();
	}

	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);

	if (profile.followersVisibility !== 'public' && !(await userIsModerator(deps, me))) {
		if (profile.followersVisibility === 'private') {
			if (me == null || me.id !== user.id) {
				throw usersFollowersForbiddenError();
			}
		} else if (profile.followersVisibility === 'followers') {
			if (me == null) {
				throw usersFollowersForbiddenError();
			}
			if (me.id !== user.id) {
				const isFollowing = await followingExistsInDatabase(deps.db, me.id, user.id);
				if (!isFollowing) {
					throw usersFollowersForbiddenError();
				}
			}
		}
	}

	const pagination = resolveDateIdPagination({ gen: (time) => genId(time) }, params);
	const followings = await listFollowersByFolloweeIdWithPaginationFromDatabase(deps.db, user.id, {
		limit: params.limit,
		order: pagination.order,
		sinceId: pagination.sinceId,
		untilId: pagination.untilId,
	});

	return await packFollowers(deps, followings, me);
}

export async function handleApiUsersFollowing(
	deps: FollowingDependencies,
	me: MiLocalUser | null,
	params: UsersFollowingParams,
): Promise<FollowingListItem[]> {
	const user =
		params.userId != null
			? await fetchUserByIdFromDatabase(deps.db, params.userId)
			: await fetchUserByUsernameAndHostFromDatabase(deps.db, params.username!, toPunyNullable(params.host));
	if (user == null) {
		throw usersFollowingNoSuchUserError();
	}

	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);

	if (profile.followingVisibility !== 'public' && !(await userIsModerator(deps, me))) {
		if (profile.followingVisibility === 'private') {
			if (me == null || me.id !== user.id) {
				throw usersFollowingForbiddenError();
			}
		} else if (profile.followingVisibility === 'followers') {
			if (me == null) {
				throw usersFollowingForbiddenError();
			}
			if (me.id !== user.id) {
				const isFollowing = await followingExistsInDatabase(deps.db, me.id, user.id);
				if (!isFollowing) {
					throw usersFollowingForbiddenError();
				}
			}
		}
	}

	const pagination = resolveDateIdPagination({ gen: (time) => genId(time) }, params);
	let followings: MiFollowing[];
	if (params.birthday) {
		try {
			const parts = params.birthday.split('-');
			parts.shift();
			const birthdayNum = Number.parseInt(parts.join(''), 10);
			followings = await listFollowingsByFollowerIdAndBirthdayWithPaginationFromDatabase(
				deps.db,
				user.id,
				birthdayNum,
				{
					limit: params.limit,
					order: pagination.order,
					sinceId: pagination.sinceId,
					untilId: pagination.untilId,
				},
			);
		} catch {
			throw usersFollowingBirthdayInvalidError();
		}
	} else {
		followings = await listFollowingsByFollowerIdWithPaginationFromDatabase(deps.db, user.id, {
			limit: params.limit,
			order: pagination.order,
			sinceId: pagination.sinceId,
			untilId: pagination.untilId,
		});
	}

	return await packFollowings(deps, followings, me);
}

const birthdayMonthDaySchema = z
	.object({
		month: z.int().min(1).max(12),
		day: z.int().min(1).max(31),
	})
	// refine による月日の組み合わせ検証は、生成される JSON Schema に含まれない。
	.refine(({ month, day }) => day <= MAX_DAY_OF_MONTH[month - 1]!, {
		message: 'must be an existing month and day',
	});

const birthdayRangeSchema = z.object({
	begin: birthdayMonthDaySchema,
	end: birthdayMonthDaySchema,
});

// 月日だけの指定と範囲指定は排他 (両方の形を同時に満たす入力は受け付けない)。
// z.union は anyOf 相当なので、ちょうど 1 つに一致することを要求する z.xor を使う。
export const usersGetFollowingUsersByBirthdayParamDef = z.object({
	limit: z.int().min(1).max(100).default(10),
	offset: z.int().nonnegative().default(0),
	birthday: z.xor([birthdayMonthDaySchema, birthdayRangeSchema]),
});

export async function handleApiUsersGetFollowingUsersByBirthday(
	deps: FollowingDependencies,
	me: MiLocalUser,
	params: Params<typeof usersGetFollowingUsersByBirthdayParamDef>,
): Promise<{ id: string; birthday: string; user: Packed<'UserLite'> }[]> {
	let condition: { type: 'single'; value: number } | { type: 'range'; begin: number; end: number };
	if (Object.hasOwn(params.birthday, 'begin') && Object.hasOwn(params.birthday, 'end')) {
		const range = params.birthday as { begin: { month: number; day: number }; end: { month: number; day: number } };
		const begin = range.begin.month * 100 + range.begin.day;
		const end = range.end.month * 100 + range.end.day;
		condition = { type: 'range', begin, end };
	} else {
		const { month, day } = params.birthday as { month: number; day: number };
		condition = { type: 'single', value: month * 100 + day };
	}

	const birthdayUsers = await listFollowingUsersByBirthdayDateFromDatabase(deps.db, me.id, condition, {
		offset: params.offset,
		limit: params.limit,
	});

	const users = new Map<string, Packed<'UserLite'>>(
		(
			await packUserLiteMany(
				deps,
				birthdayUsers.map((u) => u.userId),
			)
		).map((u) => [u.id, u]),
	);

	return birthdayUsers
		.map((item) => {
			const birthday = new Date();
			birthday.setHours(0, 0, 0, 0);
			birthday.setMonth(Math.floor(item.birthdayDate / 100) - 1, item.birthdayDate % 100);

			if (birthday.getTime() < new Date().setHours(0, 0, 0, 0)) {
				birthday.setFullYear(new Date().getFullYear() + 1);
			}

			const birthdayStr = `${birthday.getFullYear()}-${(birthday.getMonth() + 1).toString().padStart(2, '0')}-${birthday.getDate().toString().padStart(2, '0')}`;
			return {
				id: item.userId,
				birthday: birthdayStr,
				user: users.get(item.userId),
			};
		})
		.filter((item): item is { id: string; birthday: string; user: Packed<'UserLite'> } => item.user != null);
}
