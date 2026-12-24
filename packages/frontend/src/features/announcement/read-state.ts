/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { updateCurrentAccountPartial } from '@/accounts.js';
import { isAnnouncementActive } from '@/features/announcement/auto-archive.js';
import { $i } from '@/i.js';

/** 読んだお知らせを自分の未読から外す。続いている未読がなくなれば、メニューの印も消す。 */
export function removeUnreadAnnouncement(id: string): void {
	if ($i == null) {
		return;
	}
	const unreadAnnouncements = $i.unreadAnnouncements.filter((announcement) => announcement.id !== id);
	updateCurrentAccountPartial({
		unreadAnnouncements,
		hasUnreadAnnouncement: unreadAnnouncements.some((announcement) => isAnnouncementActive(announcement, Date.now())),
	});
}
