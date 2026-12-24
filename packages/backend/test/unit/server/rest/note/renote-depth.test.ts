/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { packNote } from '@/core/note/note-packing.js';
import { createNoteInDatabase, fetchNoteByIdOrFailFromDatabase } from '@/core/note/note-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { packNoteMany } from '@/server/rest/note/note.js';

describe('リノート先の組み立て', () => {
	let runtime: RuntimeDependencies;
	let user: MiUser;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		const id = genId();
		user = await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username: `renotedepth${id}`, usernameLower: `renotedepth${id}` },
			profile: { userId: id },
		});
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	async function createNote(text: string | null, renoteId: MiNote['id'] | null, replyId: MiNote['id'] | null = null) {
		const id = genId();
		await createNoteInDatabase(runtime.db, {
			id,
			userId: user.id,
			userHost: null,
			text,
			visibility: 'public',
			renoteId,
			renoteUserId: renoteId == null ? null : user.id,
			replyId,
			replyUserId: replyId == null ? null : user.id,
		} as Parameters<typeof createNoteInDatabase>[1]);
		return id;
	}

	test('リノート、その先の引用、引用先までは返信先も含め、それより先は ID だけを持つ', async () => {
		const parent = await createNote('parent', null);
		let last = await createNote('oldest', null);
		for (let i = 0; i < 20; i++) last = await createNote(`quote ${i}`, last);
		const quoted = await createNote('quoted', last);
		const quote = await createNote('quote', quoted, parent);
		const renote = await createNote(null, quote);

		const note = await fetchNoteByIdOrFailFromDatabase(runtime.db, renote);
		for (const packed of [await packNote(runtime, renote, user), (await packNoteMany(runtime, [note], user))[0]!]) {
			expect(packed.renote).toMatchObject({ id: quote, text: 'quote', reply: { id: parent, text: 'parent' } });
			expect(packed.renote?.renote).toMatchObject({ id: quoted, text: 'quoted', renoteId: last });
			expect(packed.renote?.renote?.renote).toMatchObject({ id: last, text: 'quote 19' });
			expect(packed.renote?.renote?.renote?.renoteId).toBeTruthy();
			expect(packed.renote?.renote?.renote?.renote).toBeUndefined();
		}
	});
});
