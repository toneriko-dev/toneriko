/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fetchNoteByIdFromDatabase } from '@/core/note/note-store.js';
import { listLocalPollVoterIdsByNoteIdFromDatabase } from '@/core/note/poll-vote-store.js';
import { listUserProfilesByUserIdsFromDatabase } from '@/core/user/user-profile-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { EndedPollNotificationJobData } from '@/core/queue/types.js';
import { packNote } from '@/core/note/note-packing.js';
import { isNotificationHardMuted } from '@/core/notification/note-word-mute.js';
import { createPollEndedNotification } from '@/core/notification/notification.js';
import type { NotificationsListDependencies } from '@/core/notification/notification-packing.js';

export type QueueEndedPollNotificationDependencies = NotificationsListDependencies & {
	db: MiDrizzleDatabase;
};

/**
 * 通知設定はジョブ実行時に DB から取得し、受信可否の判定に渡す。
 */
export async function handleQueueEndedPollNotification(
	deps: QueueEndedPollNotificationDependencies,
	data: EndedPollNotificationJobData,
): Promise<void> {
	const note = await fetchNoteByIdFromDatabase(deps.db, data.noteId);
	if (note == null || !note.hasPoll) {
		return;
	}

	const voterIds = await listLocalPollVoterIdsByNoteIdFromDatabase(deps.db, note.id);
	const userIds = [...new Set([note.userId, ...voterIds])];

	for (let offset = 0; offset < userIds.length; offset += 100) {
		const profiles = await listUserProfilesByUserIdsFromDatabase(deps.db, userIds.slice(offset, offset + 100));
		await Promise.all(
			profiles
				.filter((profile) => profile.userHost === null)
				.map(async (profile) => {
					if (profile.hardMutedWords.length > 0 && profile.userId !== note.userId) {
						const packed = await packNote(deps, note, { id: profile.userId }, { detail: true });
						if (isNotificationHardMuted(packed, profile)) {
							return;
						}
					}
					await createPollEndedNotification(deps, profile.userId, note.id, profile);
				}),
		);
	}
}
