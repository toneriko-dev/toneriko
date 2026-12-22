/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { useCustomEmojiUrl } from '@/shared/utility/use-custom-emoji-url.js';

function resolve(props: Parameters<typeof useCustomEmojiUrl>[0]): string | undefined {
	return useCustomEmojiUrl(props, {
		emojisMap: new Map([['local', { url: 'https://example.com/local.webp' }]]),
		getProxiedImageUrl: (url) => `proxied:${url}`,
	}).url.value;
}

describe('useCustomEmojiUrl', () => {
	test('自サーバーの絵文字のパスは、プロキシを重ねずに使う', () => {
		expect(resolve({ name: 'party', host: 'remote.example' })).toBe('/emoji/party@remote.example.webp');
		expect(resolve({ name: 'party', host: 'localhost:3000' })).toBe('/emoji/party@localhost:3000.webp');
		expect(resolve({ name: 'party', url: '/emoji/party@remote.example.webp' })).toBe(
			'/emoji/party@remote.example.webp',
		);
	});

	test('絶対 URL はプロキシを通す', () => {
		expect(resolve({ name: ':local:' })).toBe('proxied:https://example.com/local.webp');
	});

	test.each([
		'/emoji/../api/x.webp',
		'/emoji/a/../../api/x',
		'/emoji/%2e%2e/api.webp',
		'/emoji/a.webp?x=1',
		'/emoji/a',
	])('絵文字の画像ではないパスはそのまま使わない: %s', (url) => {
		expect(resolve({ name: 'party', host: 'remote.example', url })).toBe(`proxied:${url}`);
	});
});
