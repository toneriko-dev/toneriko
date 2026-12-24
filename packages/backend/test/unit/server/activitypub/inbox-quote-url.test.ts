/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createNoteInDatabase, fetchNoteByIdFromDatabase } from '@/core/note/note-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { StatusError } from '@/misc/status-error.js';
import type { MiRemoteUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { performOneActivity } from '@/server/activitypub/inbox-dispatch.js';
import type { InboxDispatchDependencies } from '@/server/activitypub/inbox-dispatch.js';
import { createNoteFromAp } from '@/server/rest/activitypub/ap-note.js';
import type { IObject } from '@/core/activitypub/type.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';

describe('引用に付く引用先の URL の受信', () => {
	let runtime: RuntimeDependencies;
	let deps: InboxDispatchDependencies;
	let actor: MiRemoteUser;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		// 新規テスト DB の meta.federation はデフォルトで 'none' で、全ホストを拒否する。
		runtime.meta.federation = 'all';
		const getActivityJson = vi.fn(async (uri: string) => {
			if (uri.includes('/gone/')) throw new StatusError('gone', 410);
			return note(uri, { content: '<p>quoted</p>' });
		});
		deps = {
			...runtime,
			meta: { ...runtime.meta, signToActivityPubGet: false },
			logger: runtime.loggerService.getLogger('test-ap-quote-url'),
			httpRequestService: Object.assign(Object.create(runtime.httpRequestService), { getActivityJson }),
		} as InboxDispatchDependencies;
		const id = genId();
		const host = `quote-url-${id}.example.com`;
		actor = (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id,
				username: `quoter${id}`,
				usernameLower: `quoter${id}`,
				host,
				uri: `https://${host}/users/${id}`,
				inbox: `https://${host}/inbox`,
				lastFetchedAt: new Date(),
			},
			profile: { userId: id },
		})) as MiRemoteUser;
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	function note(id: string, values: Record<string, unknown>) {
		return {
			'@context': 'https://www.w3.org/ns/activitystreams',
			type: 'Note',
			id,
			attributedTo: actor.uri,
			to: [PUBLIC],
			...values,
		} as unknown as IObject;
	}
	const uri = (path = 'notes') => `https://${actor.host}/${path}/${genId()}`;
	const quoteInline = (url: string) => `<span class="quote-inline">RE: <a href="${url}">${url}</a></span>`;
	const receive = async (values: Record<string, unknown>) =>
		(await createNoteFromAp(deps, note(uri(), values), actor, new Set(), true))!;

	test('引用先を取り込めたときだけ、本文から URL を除く', async () => {
		const [target, gone] = [uri(), uri('gone')];
		const [quoted, unresolved, unrelated] = await Promise.all([
			receive({ quoteUrl: target, content: `<p>hello</p><br><br>${quoteInline(target)}` }),
			receive({ quoteUrl: gone, content: `<p>hello</p><br><br>${quoteInline(gone)}` }),
			receive({ content: `<p>hello</p><br><br>${quoteInline(target)}` }),
		]);
		expect(quoted.renoteId).not.toBeNull();
		expect(quoted.text).toBe('hello');
		expect(unresolved.renoteId).toBeNull();
		expect(unresolved.text).toContain(`RE: ${gone}`);
		expect(unrelated.text).toContain(`RE: ${target}`);
	});

	test('URL のほかに中身のない引用は、URL を残して引用のままにする', async () => {
		const target = uri();
		const [onlyUrl, withCw] = await Promise.all([
			receive({ quoteUrl: target, content: quoteInline(target) }),
			receive({ quoteUrl: target, content: quoteInline(target), summary: 'cw' }),
		]);
		expect(onlyUrl).toMatchObject({ renoteId: expect.any(String), text: `RE: ${target}` });
		expect(withCw).toMatchObject({ renoteId: expect.any(String), text: null, cw: 'cw' });
	});

	test('編集でも、引用先のあるノートからだけ URL を除く', async () => {
		const quotedId = genId();
		const base = { userId: actor.id, userHost: actor.host, text: 'quoted', visibility: 'public' as const };
		await createNoteInDatabase(runtime.db, { ...base, id: quotedId, uri: uri() });
		const edit = async (renoteId: string | null) => {
			const id = genId();
			const noteUri = uri();
			await createNoteInDatabase(runtime.db, { ...base, id, uri: noteUri, text: 'original', renoteId });
			const object = note(noteUri, {
				content: `<p>edited</p>${quoteInline('https://example.com/1')}`,
				updated: '2026-01-02T03:04:05Z',
			});
			await performOneActivity(
				deps,
				actor,
				{ type: 'Update', id: uri('updates'), actor: actor.uri, object } as IObject,
				new Set(),
			);
			return (await fetchNoteByIdFromDatabase(runtime.db, id))!.text;
		};
		expect(await edit(quotedId)).toBe('edited');
		expect(await edit(null)).toContain('RE: https://example.com/1');
	});
});
