/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MiUser } from '@/models/User.js';
import { UNREAD_NOTIFICATION_DELAY } from './notification.js';
import { filterPendingFollowRequests, filterValidNotifiers, parseStoredNotifications } from './notification-packing.js';
import type { NotificationsListDependencies } from './notification-packing.js';

/**
 * 未読の通知の数。通知の一覧と同じく、ミュートや凍結をした相手からの通知と、なくなったフォロー申請の通知を除く。
 * 保存したばかりの通知は、これから流れる未読の知らせでクライアントが足すので、二重に数えないよう含めない。
 */
export async function countUnreadNotifications(
	deps: Pick<NotificationsListDependencies, 'db' | 'redis'>,
	userId: MiUser['id'],
): Promise<number> {
	const latestReadId = await deps.redis.get(`latestReadNotification:${userId}`);
	const entries = await deps.redis.xrange(
		`notificationTimeline:${userId}`,
		latestReadId == null ? '-' : `(${latestReadId}`,
		String(Date.now() - UNREAD_NOTIFICATION_DELAY),
	);
	const notifications = parseStoredNotifications(entries);
	if (notifications.length === 0) {
		return 0;
	}
	const valid = await filterValidNotifiers(deps, notifications, userId);
	return (await filterPendingFollowRequests(deps, valid.notifications, userId)).length;
}
