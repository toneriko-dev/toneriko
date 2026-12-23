/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { followingExistsInDatabase } from '@/core/user/following-store.js';
import { mutingExistsInDatabase } from '@/core/user/muting-store.js';
import { userListMembershipExistsInDatabase } from '@/core/user/user-list-membership-store.js';
import { fetchUserProfileByUserIdFromDatabase } from '@/core/user/user-profile-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiNotification } from '@/models/Notification.js';
import type { MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { packUserLite } from '../user/user-packing.js';
import { deliverNotification, xaddNotification } from './notification.js';
import { packNotification } from './notification-packing.js';
import type { NotificationsListDependencies } from './notification-packing.js';

type NotifierNotificationType =
	| 'follow'
	| 'receiveFollowRequest'
	| 'followRequestAccepted'
	| 'chatRoomInvitationReceived';

type NotifierNotification = Extract<MiNotification, { type: NotifierNotificationType }>;

type NotifierNotificationData<T = NotifierNotification> = T extends NotifierNotification
	? Omit<T, 'id' | 'createdAt' | 'notifierId'>
	: never;

async function matchesReceiveConfig(
	db: MiDrizzleDatabase,
	receiveConfig: MiUserProfile['notificationRecieveConfig'][NotifierNotificationType],
	notifieeId: MiUser['id'],
	notifierId: MiUser['id'],
): Promise<boolean> {
	switch (receiveConfig?.type) {
		case 'never':
			return false;
		case 'following':
			return await followingExistsInDatabase(db, notifieeId, notifierId);
		case 'follower':
			return await followingExistsInDatabase(db, notifierId, notifieeId);
		case 'mutualFollow':
		case 'followingOrFollower': {
			const [isFollowing, isFollower] = await Promise.all([
				followingExistsInDatabase(db, notifieeId, notifierId),
				followingExistsInDatabase(db, notifierId, notifieeId),
			]);
			return receiveConfig.type === 'mutualFollow' ? isFollowing && isFollower : isFollowing || isFollower;
		}
		case 'list':
			return await userListMembershipExistsInDatabase(db, notifierId, receiveConfig.userListId);
		default:
			return true;
	}
}

/**
 * ほかの利用者の操作で届く通知を、受信設定とミュートで判定して保存し、一覧の API と同じ形で配信・Push する。
 * ノートに関する通知は宛先が多く、判定をまとめて行うので createNoteNotifications が扱う。
 */
export async function createNotifierNotification(
	deps: NotificationsListDependencies,
	notifieeId: MiUser['id'],
	notifier: MiUser,
	data: NotifierNotificationData,
): Promise<void> {
	if (notifieeId === notifier.id) {
		return;
	}

	const profile = await fetchUserProfileByUserIdFromDatabase(deps.db, notifieeId);
	const receiveConfig = profile?.notificationRecieveConfig[data.type];
	if (receiveConfig?.type === 'never') {
		return;
	}
	if (await mutingExistsInDatabase(deps.db, notifieeId, notifier.id)) {
		return;
	}
	if (!(await matchesReceiveConfig(deps.db, receiveConfig, notifieeId, notifier.id))) {
		return;
	}

	const notification = {
		...data,
		id: genId(),
		createdAt: new Date().toISOString(),
		notifierId: notifier.id,
	} as NotifierNotification;
	const redisId = await xaddNotification(deps, notifieeId, notification);

	// 一覧の API が表示時に除く相手 (filterValidNotifiers) は、保存だけして知らせない。
	if (notifier.isSuspended || (notifier.host != null && profile?.mutedInstances.includes(notifier.host))) {
		return;
	}

	const packed = await packNotification(
		deps,
		notification,
		notifieeId,
		{ checkValidNotifier: false },
		{ packedUsers: new Map([[notifier.id, await packUserLite(deps, notifier)]]) },
	);
	if (packed != null) {
		await deliverNotification(deps, notifieeId, redisId, packed);
	}
}
