/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Feed } from 'feed';
import { parse as mfmParse } from 'mfm-js';
import type { Config } from '@/config.js';
import { getDriveFilePublicUrl } from '@/core/drive/drive-file-public-url.js';
import { getIdenticonUrl } from '@/core/drive/identicon-url.js';
import { mfmToHtml } from '@/core/mfm/mfm-to-html.js';
import { listDriveFilesByIdsFromDatabase } from '@/core/drive/drive-file-store.js';
import { listPublicFeedNotesByUserIdFromDatabase } from '@/core/note/note-store.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiUser } from '@/models/User.js';
import { parseId } from '@/misc/id/parse-id.js';
import { shouldHideNoteByTime } from '@/misc/should-hide-note-by-time.js';

export type FeedPackerDependencies = {
	config: Config;
	db: MiDrizzleDatabase;
	meta: MiMeta;
};

export async function packFeed(deps: FeedPackerDependencies, user: MiUser): Promise<Feed> {
	const author = {
		link: `${deps.config.instance.url}/@${user.username}`,
		name: user.name ?? user.username,
	};

	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);
	const notes = (await listPublicFeedNotesByUserIdFromDatabase(deps.db, user.id, 20)).filter((note) => {
		const createdAt = parseId(note.id).date;
		// フィードは誰でも読めるため、フォロワー限定に変わるノートも載せない。
		return (
			!shouldHideNoteByTime(user.makeNotesHiddenBefore, createdAt) &&
			!shouldHideNoteByTime(user.makeNotesFollowersOnlyBefore, createdAt)
		);
	});
	const latestNote = notes[0];

	const feed = new Feed({
		id: author.link,
		title: `${author.name} (@${user.username}@${deps.config.runtime.host})`,
		...(latestNote == null ? {} : { updated: parseId(latestNote.id).date }),
		generator: 'Toneriko',
		description: `${user.notesCount} Notes, ${profile.followingVisibility === 'public' ? user.followingCount : '?'} Following, ${profile.followersVisibility === 'public' ? user.followersCount : '?'} Followers${profile.description ? ` · ${profile.description}` : ''}`,
		link: author.link,
		image: (user.avatarId == null ? null : user.avatarUrl) ?? getIdenticonUrl(deps.config, deps.meta, user),
		feedLinks: {
			json: `${author.link}.json`,
			atom: `${author.link}.atom`,
		},
		author,
		copyright: user.name ?? user.username,
	});

	const allFileIds = [...new Set(notes.flatMap((note) => note.fileIds))];
	const allFiles = allFileIds.length > 0 ? await listDriveFilesByIdsFromDatabase(deps.db, allFileIds) : [];
	const filesById = new Map(allFiles.map((file) => [file.id, file]));

	for (const note of notes) {
		const files = note.fileIds.map((id) => filesById.get(id)).filter((file) => file != null);
		const file = files.find((file) => file.type.startsWith('image/'));
		const text = note.text;
		const content = text ? mfmToHtml(deps.config, mfmParse(text), JSON.parse(note.mentionedRemoteUsers)) : null;

		feed.addItem({
			title: `New note by ${author.name}`,
			link: `${deps.config.instance.url}/notes/${note.id}`,
			date: parseId(note.id).date,
			...(note.cw == null ? {} : { description: note.cw }),
			...(content == null ? {} : { content }),
			...(file ? { image: getDriveFilePublicUrl(file, deps) } : {}),
		});
	}

	return feed;
}
