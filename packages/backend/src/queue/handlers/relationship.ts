/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isHostInDenyList } from '@/misc/host-list.js';
import { fetchUserByIdFromDatabase, fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { listUserListMembershipsByUserIdFromDatabase } from '@/core/user/user-list-membership-store.js';
import { fetchSystemAccountUserFromDatabase } from '@/core/system-account/system-account-store.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import {
	blockingExistsInDatabase,
	fetchBlockingByBlockerIdAndBlockeeIdFromDatabase,
} from '@/core/user/blocking-store.js';
import { followingExistsInDatabase, lockFollowingUserPairInDatabase } from '@/core/user/following-store.js';
import { hasAcceptedFollowInDatabase } from '@/core/user/follow-acceptance-store.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { omitUndefined } from '@/misc/clone.js';
import { commitWithDeliveries } from '@/core/queue/queue-outbox-store.js';
import type { MiLocalUser, MiRemoteUser, MiUser } from '@/models/User.js';
import type { RelationshipJobData } from '@/core/queue/types.js';
import { blockUser, unblock, unfollow } from '@/server/rest/account/account-blocking.js';
import type { AccountBlockingDependencies } from '@/server/rest/account/account-blocking.js';
import {
	acceptExistingFollow,
	createFollowRequestWithSideEffects,
	enqueueFollowCancelDelivery,
	FollowConditionChangedError,
	genLocalUserUri,
	insertFollowingWithSideEffects,
	isLocalUser,
	isRemoteUser,
} from '@/server/rest/user/following.js';
import type { FollowingDependencies } from '@/server/rest/user/following.js';
import { validateAlsoKnownAs } from '@/server/rest/activitypub/ap-person.js';
import type { ApPersonDependencies } from '@/server/rest/activitypub/ap-person.js';

export type QueueRelationshipDependencies = AccountBlockingDependencies & FollowingDependencies & ApPersonDependencies;

type FollowOptions = { requestId?: string; silent?: boolean; withReplies?: boolean; movedFromId?: MiUser['id'] };

export async function followWithSideEffects(
	deps: QueueRelationshipDependencies,
	follower: MiLocalUser | MiRemoteUser,
	followee: MiLocalUser | MiRemoteUser,
	options: FollowOptions = {},
): Promise<string> {
	try {
		return await evaluateFollow(deps, follower, followee, options);
	} catch (error) {
		if (!(error instanceof FollowConditionChangedError)) throw error;
		// 処理を始めた後に届いたブロックは、この Follow より新しい意思なので、解除の意思とはみなさない。
		if (isRemoteUser(follower) && (await blockingExistsInDatabase(deps.db, follower.id, followee.id))) {
			return 'skip: follower is blocking followee';
		}
		const [currentFollower, currentFollowee] = (await Promise.all([
			fetchUserByIdOrFailFromDatabase(deps.db, follower.id),
			fetchUserByIdOrFailFromDatabase(deps.db, followee.id),
		])) as [MiLocalUser | MiRemoteUser, MiLocalUser | MiRemoteUser];
		return await evaluateFollow(deps, currentFollower, currentFollowee, options);
	}
}

/** 移行元が、今もその移行先に引き継げる状態か。 */
async function isMovedTo(deps: QueueRelationshipDependencies, movedFromId: MiUser['id'], to: MiUser): Promise<boolean> {
	const from = await fetchUserByIdFromDatabase(deps.db, movedFromId);
	return (
		from != null &&
		!from.isDeleted &&
		!from.isSuspended &&
		from.movedToUri != null &&
		from.movedToUri === (to.host == null ? genLocalUserUri(deps.config, to.id) : to.uri)
	);
}

async function shouldFollowMovedAccount(
	deps: QueueRelationshipDependencies,
	movedFromId: MiUser['id'],
	follower: MiUser,
	followee: MiUser,
): Promise<boolean> {
	if ([follower, followee].some((user) => user.isDeleted || user.isSuspended)) return false;
	if (!(await isMovedTo(deps, movedFromId, followee))) return false;
	if (await followingExistsInDatabase(deps.db, follower.id, followee.id)) return false;
	for (const [blocker, blockee] of [
		[follower, followee],
		[followee, follower],
	] as const) {
		if (await blockingExistsInDatabase(deps.db, blocker.id, blockee.id)) return false;
	}
	if (await followingExistsInDatabase(deps.db, follower.id, movedFromId)) return true;
	// プロキシアカウントは、移行元のフォローではなく、リストに入っていることを理由にフォローする。
	const proxy = await fetchSystemAccountUserFromDatabase(deps.db, 'proxy');
	return (
		proxy?.id === follower.id && (await listUserListMembershipsByUserIdFromDatabase(deps.db, followee.id)).length > 0
	);
}

async function evaluateFollow(
	deps: QueueRelationshipDependencies,
	follower: MiLocalUser | MiRemoteUser,
	followee: MiLocalUser | MiRemoteUser,
	options: FollowOptions,
): Promise<string> {
	const { requestId, silent = false, withReplies, movedFromId } = options;

	if (movedFromId != null && !(await shouldFollowMovedAccount(deps, movedFromId, follower, followee))) {
		return 'skip: no longer inherits this follow';
	}

	if (isRemoteUser(follower) && isRemoteUser(followee)) {
		throw new Error('Remote user cannot follow remote user.');
	}

	const [blocking, blocked] = await Promise.all([
		blockingExistsInDatabase(deps.db, follower.id, followee.id),
		blockingExistsInDatabase(deps.db, followee.id, follower.id),
	]);

	if (
		isRemoteUser(follower) &&
		isLocalUser(followee) &&
		!blocked &&
		!followee.isSuspended &&
		(await hasAcceptedFollowInDatabase(deps.db, {
			actorUri: follower.uri,
			followeeId: followee.id,
			...(requestId == null ? {} : { requestId }),
		}))
	)
		return 'ok: follow activity already accepted';
	if (isRemoteUser(follower) && isLocalUser(followee) && (blocked || followee.isSuspended)) {
		// リモート側にアクターが残っていても、凍結中・ブロック中のフォロー要求は承認しない。
		await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
			await lockFollowingUserPairInDatabase(db, follower.id, followee.id);
			await enqueueFollowCancelDelivery(deps.config, enqueueDelivery, follower, followee, requestId);
		});
		return followee.isSuspended ? 'rejected: suspended' : 'rejected: blocked';
	} else if (isRemoteUser(follower) && isLocalUser(followee) && blocking) {
		// リモート側のフォロー要求を解除の意思とみなし、このサーバーに残る相手からのブロック行を削除する。
		await unblock(deps, follower, followee);
	} else {
		if (blocking) {
			throw new IdentifiableError('710e8fb0-b8c3-4922-be49-d5d93d8e6a6e', 'blocking');
		}
		if (blocked) {
			throw new IdentifiableError('3338392a-f764-498d-8855-db939dcf8c48', 'blocked');
		}
	}

	if (await followingExistsInDatabase(deps.db, follower.id, followee.id)) {
		if (isRemoteUser(follower) && isLocalUser(followee)) {
			// 既存の関係に対する別 ID の要求も、承認と配送登録を一度だけ確定する。
			await acceptExistingFollow(deps, follower, followee, requestId);
			return 'ok: already following';
		}
		if (isLocalUser(follower)) {
			throw new IdentifiableError('ec3f65c0-a9d1-47d9-8791-b2e7b9dcdced', 'already following');
		}
	}

	const followeeProfile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, followee.id);
	let approvedByFollowBack = false;

	// 承認条件を確認する必要がある組み合わせでは、フォロー要求として保留する。
	if (
		followee.isLocked ||
		(followeeProfile.carefulBot && follower.isBot) ||
		(isLocalUser(follower) &&
			isRemoteUser(followee) &&
			process.env['FORCE_FOLLOW_REMOTE_USER_FOR_TESTING'] !== 'true') ||
		(isLocalUser(followee) && isRemoteUser(follower) && isHostInDenyList(deps.meta.silencedHosts, follower.host))
	) {
		let autoAccept = false;

		// 鍵アカウントでも既存のフォロー関係があれば自動承認する。
		if (await followingExistsInDatabase(deps.db, follower.id, followee.id)) {
			autoAccept = true;
		}

		// autoAcceptFollowed はフォロー中の相手だけを自動承認する。
		if (!autoAccept && isLocalUser(followee) && followeeProfile.autoAcceptFollowed) {
			approvedByFollowBack = await followingExistsInDatabase(deps.db, followee.id, follower.id);
			autoAccept = approvedByFollowBack;
		}

		// 移行元からこの鍵アカウントへのフォロー関係があり、移行元・移行先の参照が一致する場合は自動承認する。
		if (!autoAccept && followee.isLocked) {
			autoAccept = !!(await validateAlsoKnownAs(
				deps,
				follower,
				(_oldSrc, newSrc) => followingExistsInDatabase(deps.db, newSrc.id, followee.id),
				true,
			));
		}

		if (!autoAccept) {
			await createFollowRequestWithSideEffects(deps, follower, followee, withReplies, requestId);
			return 'ok: follow request created';
		}
	}

	await insertFollowingWithSideEffects(
		deps,
		follower,
		followee,
		omitUndefined({ withReplies, followeeProfile, silent, requestId, approvedByFollowBack }),
	);

	return 'ok';
}

export async function handleQueueRelationshipFollow(
	deps: QueueRelationshipDependencies,
	data: RelationshipJobData,
): Promise<string> {
	const [follower, followee] = (await Promise.all([
		fetchUserByIdOrFailFromDatabase(deps.db, data.from.id),
		fetchUserByIdOrFailFromDatabase(deps.db, data.to.id),
	])) as [MiLocalUser | MiRemoteUser, MiLocalUser | MiRemoteUser];

	return followWithSideEffects(
		deps,
		follower,
		followee,
		omitUndefined({
			requestId: data.requestId,
			silent: data.silent,
			withReplies: data.withReplies,
			movedFromId: data.movedFromId,
		}),
	);
}

export async function handleQueueRelationshipUnfollow(
	deps: QueueRelationshipDependencies,
	data: RelationshipJobData,
): Promise<string> {
	if (data.userStateGuard != null) {
		const guard = data.userStateGuard;
		const guardedUser = await fetchUserByIdOrFailFromDatabase(deps.db, guard.userId);
		if (guardedUser.isSuspended !== guard.isSuspended || guardedUser.suspensionTransitionId !== guard.transitionId) {
			return 'skip (stale user state)';
		}
	}
	const [follower, followee] = await Promise.all([
		fetchUserByIdOrFailFromDatabase(deps.db, data.from.id),
		fetchUserByIdOrFailFromDatabase(deps.db, data.to.id),
	]);

	await unfollow(deps, follower, followee, data.silent);

	return 'ok';
}

export async function handleQueueRelationshipBlock(
	deps: QueueRelationshipDependencies,
	data: RelationshipJobData,
): Promise<string> {
	const [blocker, blockee] = await Promise.all([
		fetchUserByIdOrFailFromDatabase(deps.db, data.from.id),
		fetchUserByIdOrFailFromDatabase(deps.db, data.to.id),
	]);

	if (
		data.movedFromId != null &&
		(blocker.isDeleted ||
			blockee.isDeleted ||
			!(await isMovedTo(deps, data.movedFromId, blockee)) ||
			!(await blockingExistsInDatabase(deps.db, blocker.id, data.movedFromId)) ||
			(await blockingExistsInDatabase(deps.db, blocker.id, blockee.id)))
	) {
		return 'skip: no longer inherits this block';
	}

	await blockUser(deps, blocker, blockee, data.silent);

	return 'ok';
}

export async function handleQueueRelationshipUnblock(
	deps: QueueRelationshipDependencies,
	data: RelationshipJobData,
): Promise<string> {
	const [blocker, blockee] = await Promise.all([
		fetchUserByIdOrFailFromDatabase(deps.db, data.from.id),
		fetchUserByIdOrFailFromDatabase(deps.db, data.to.id),
	]);

	const blocking = await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id);
	if (blocking == null) {
		return 'skip: not blocking';
	}

	await unblock(deps, blocker, blockee);

	return 'ok';
}
