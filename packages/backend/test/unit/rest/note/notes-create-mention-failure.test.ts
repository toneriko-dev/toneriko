/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createNote } from '@/core/note/note-creation-service.js';
import type { NoteCreationDependencies } from '@/core/note/note-creation-service.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { note } from '@/db/schema/note.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';

const lookup = vi.hoisted(() => ({ fails: false }));
vi.mock('@/core/user/user-store.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('@/core/user/user-store.js')>();
	return {
		...original,
		listUsersByUsernamesAndHostsFromDatabase: async (
			...args: Parameters<typeof original.listUsersByUsernamesAndHostsFromDatabase>
		) => {
			if (lookup.fails) throw new Error('mention lookup failed');
			return await original.listUsersByUsernamesAndHostsFromDatabase(...args);
		},
	};
});

describe('createNote のメンション検索', () => {
	let runtime: RuntimeDependencies;
	let author: MiLocalUser;
	let mentioned: MiLocalUser;

	async function createUser(): Promise<MiLocalUser> {
		const id = genId();
		const username = `m${id.slice(-16)}`;
		return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username, usernameLower: username },
			profile: { userId: id },
		})) as MiLocalUser;
	}

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		author = await createUser();
		mentioned = await createUser();
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	const post = async () =>
		await createNote(
			runtime as unknown as NoteCreationDependencies,
			author,
			{
				createdAt: new Date(),
				text: `@${mentioned.username} @nobody_${genId().slice(-8)} hello`,
				reply: null,
				renote: null,
				files: [],
				poll: null,
				cw: null,
				localOnly: true,
				reactionAcceptance: null,
				visibility: 'home',
				visibleUsers: [],
				channel: null,
			},
			false,
		);
	const countNotes = async () => await runtime.db.$count(note, eq(note.userId, author.id));
	const outboxIds = async () =>
		(
			await runtime.db
				.select({ id: queueOutbox.id })
				.from(queueOutbox)
				.orderBy(sql`1`)
		).map((row) => row.id);

	test('問い合わせに失敗したら、投稿も後処理のジョブも保存せずに失敗を返す', async () => {
		const before = await outboxIds();
		lookup.fails = true;
		try {
			await expect(post()).rejects.toThrow('mention lookup failed');
		} finally {
			lookup.fails = false;
		}
		expect(await countNotes()).toBe(0);
		expect(await outboxIds()).toEqual(before);
	});

	test('存在しない名前は無視し、存在する利用者だけを宛先にする', async () => {
		expect((await post()).mentions).toEqual([mentioned.id]);
	});
});
