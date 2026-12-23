/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { parseId } from '@/misc/id/parse-id.js';
import { shouldHideNoteByTime } from '@/misc/should-hide-note-by-time.js';
import type { MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';

/**
 * 作者が「過去の投稿を非公開にする」「過去の投稿をフォロワー限定にする」と設定した投稿の、今の公開範囲。
 * 作者だけが読める投稿なら null。
 */
export function effectiveVisibility(
	author: Pick<MiUser, 'makeNotesHiddenBefore' | 'makeNotesFollowersOnlyBefore'>,
	note: Pick<MiNote, 'id' | 'visibility'>,
): MiNote['visibility'] | null {
	const createdAt = parseId(note.id).date;
	if (shouldHideNoteByTime(author.makeNotesHiddenBefore, createdAt)) return null;
	const isPublished = note.visibility === 'public' || note.visibility === 'home';
	return isPublished && shouldHideNoteByTime(author.makeNotesFollowersOnlyBefore, createdAt)
		? 'followers'
		: note.visibility;
}
