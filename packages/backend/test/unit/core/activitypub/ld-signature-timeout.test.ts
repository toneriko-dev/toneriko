/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createJsonLd, JsonLdError } from '@/core/activitypub/json-ld.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';

describe('LD 署名の検証時間', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test('期限を過ぎた正規化を打ち切り、再試行しないエラーにする', async () => {
		const { publicKey, privateKey } = await genRsaKeyPair();
		const jsonLd = createJsonLd({
			send: vi.fn().mockRejectedValue(new Error('Unexpected remote context')),
		} as unknown as HttpRequestService);
		const blankNodes = Array.from({ length: 8 }, () => ({ type: 'Note', name: 'same' }));
		const signed = await jsonLd.signRsaSignature2017(
			{
				'@context': 'https://www.w3.org/ns/activitystreams',
				type: 'Announce',
				id: 'https://actor.example/activities/1',
				actor: 'https://actor.example/users/alice',
				object: blankNodes,
			},
			privateKey,
			'https://actor.example/users/alice#main-key',
		);

		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
		expect(await jsonLd.verifyRsaSignature2017(signed, publicKey)).toBe(true);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);

		const verifying = jsonLd.verifyRsaSignature2017(signed, publicKey);
		deadline.abort(new DOMException('expired', 'TimeoutError'));
		// 受信処理は JsonLdError を UnrecoverableError に変え、同じ文書を何度も検証しない。
		await expect(verifying).rejects.toBeInstanceOf(JsonLdError);
	});
});
