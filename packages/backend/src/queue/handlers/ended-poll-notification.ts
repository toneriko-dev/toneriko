/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fetchNoteByIdFromDatabase } from '@/core/note/note-store.js';
import { listLocalPollVoterIdsByNoteIdFromDatabase } from '@/core/note/poll-vote-store.js';
import { listUserProfilesByUserIdsFromDatabase } from '@/core/user/user-profile-store.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { EndedPollNotificationJobData } from '@/core/queue/types.js';
import { createPackNoteHintsForUsers, packNote } from '@/core/note/note-packing.js';
import { judgeNotificationWordMute } from '@/core/notification/note-word-mute.js';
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

	const needsJudge = (profile: MiUserProfile) => profile.hardMutedWords.length > 0 && profile.userId !== note.userId;
	const judged: MiUserProfile[] = [];
	for (let offset = 0; offset < userIds.length; offset += 100) {
		const profiles = await listUserProfilesByUserIdsFromDatabase(deps.db, userIds.slice(offset, offset + 100));
		const targets = profiles.filter(
			(profile) => profile.userHost === null && profile.notificationRecieveConfig.pollEnded?.type !== 'never',
		);
		judged.push(...targets.filter(needsJudge));
		await Promise.all(
			targets
				.filter((profile) => !needsJudge(profile))
				.map((profile) => createPollEndedNotification(deps, profile.userId, note.id, profile)),
		);
	}

	// 判定に使うノートの読み出しが失敗しても、判定の要らない人には届くよう、最後に行う。
	for (let offset = 0; offset < judged.length; offset += 100) {
		const targets = judged.slice(offset, offset + 100);
		const packHints = await createPackNoteHintsForUsers(
			deps,
			[note],
			targets.map((profile) => profile.userId),
		);
		await Promise.all(
			targets.map(async (profile) => {
				const hint = packHints.get(profile.userId)!;
				const packed = await packNote(deps, note, { id: profile.userId }, { detail: true, hint });
				if (!judgeNotificationWordMute(packed, profile).muted) {
					await createPollEndedNotification(deps, profile.userId, note.id, profile);
				}
			}),
		);
	}
}
