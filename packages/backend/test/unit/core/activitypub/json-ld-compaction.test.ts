/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createJsonLd, JsonLdError } from '@/core/activitypub/json-ld.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';

const contexts = ['first', 'second', 'third'].map((name) => `https://contexts.example/${name}`);

function createDocument(remoteContexts: string[]) {
	return {
		'@context': ['https://www.w3.org/ns/activitystreams', ...remoteContexts],
		type: 'Announce',
		id: 'https://actor.example/activities/1',
		actor: 'https://actor.example/users/alice',
		object: 'https://actor.example/notes/1',
	};
}

describe('JSON-LD の変換時間', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('全体の期限を過ぎたら、残りの context を取得せずに打ち切る', async () => {
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
		const send = vi.fn(async (url: string, _args: { signal?: AbortSignal }) => {
			if (url === contexts[1]) deadline.abort(new DOMException('expired', 'TimeoutError'));
			return { ok: true, json: async () => ({ '@context': {} }) };
		});
		const jsonLd = createJsonLd({ send } as unknown as HttpRequestService);

		await expect(jsonLd.compact(createDocument(contexts))).rejects.toBeInstanceOf(JsonLdError);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
		// 取得中の通信も同じ期限で中断できる。
		expect(send.mock.calls.map(([url, args]) => [url, args.signal])).toStrictEqual([
			[contexts[0], deadline.signal],
			[contexts[1], deadline.signal],
		]);
	});

	test('期限内に取得できた context を使って変換する', async () => {
		const send = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ '@context': { note: 'https://www.w3.org/ns/activitystreams#summary' } }),
		});
		const jsonLd = createJsonLd({ send } as unknown as HttpRequestService);

		const compacted = await jsonLd.compact({ ...createDocument(contexts), note: 'text' });
		expect(compacted).toMatchObject({ type: 'Announce', summary: 'text' });
		expect(send).toHaveBeenCalledTimes(3);
	});
});
