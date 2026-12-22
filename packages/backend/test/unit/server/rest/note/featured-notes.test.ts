/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import {
	GLOBAL_NOTES_RANKING_WINDOW,
	incrementFeaturedRanking,
	removeFromFeaturedRanking,
} from '@/core/featured/featured-ranking.js';
import { createNoteInDatabase } from '@/core/note/note-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiNotesFeatured } from '@/server/rest/note/notes.js';

const RANKING = 'featuredGlobalNotesRanking';

describe('notes/featured の全体のハイライト', () => {
	let runtime: RuntimeDependencies;
	const noteIds = { local: genId(), remote: genId() };
	let viewerId: string;

	async function createUser(host: string | null): Promise<string> {
		const id = genId();
		await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username: `featured${id}`, usernameLower: `featured${id}`, host },
			profile: { userId: id },
		});
		return id;
	}

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		viewerId = await createUser(null);
		// ランキングはプロセス内に 30 分キャッシュされ、消す手段がない。日時を進めて、ここで入れた分を読ませる。
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 * 60 * 60 });
		for (const [author, host] of [
			['local', null],
			['remote', 'featured-remote.example.com'],
		] as const) {
			await createNoteInDatabase(runtime.db, {
				id: noteIds[author],
				userId: await createUser(host),
				userHost: host,
				text: author,
				visibility: 'public',
			});
			await incrementFeaturedRanking(runtime.redis, RANKING, GLOBAL_NOTES_RANKING_WINDOW, noteIds[author], 1000);
		}
	});

	afterAll(async () => {
		await removeFromFeaturedRanking(runtime.redis, RANKING, GLOBAL_NOTES_RANKING_WINDOW, Object.values(noteIds));
		vi.useRealTimers();
		await runtime.dispose();
	});

	test.each([
		['all', ['local', 'remote']],
		['local', ['local']],
		['none', []],
	] as const)('ugcVisibilityForVisitor=%s の未ログインの閲覧者には %j の投稿を返す', async (setting, visible) => {
		runtime.meta.ugcVisibilityForVisitor = setting;
		const authors = async (me: { id: string } | null) => {
			const found = new Map((await handleApiNotesFeatured(runtime, me, { limit: 100 })).map((note) => [note.id, note]));
			return (['local', 'remote'] as const).filter((author) => {
				const note = found.get(noteIds[author]);
				// 一覧に出るなら、本文も隠れずに出る。
				if (note != null) expect(note.text).toBe(author);
				return note != null;
			});
		};

		expect(await authors(null)).toEqual(visible);
		expect(await authors({ id: viewerId })).toEqual(['local', 'remote']);
	});
});
