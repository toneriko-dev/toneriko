/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { createWebUtilityApp } from '@/server/web-utility.js';

const app = createWebUtilityApp({
	config: { instance: { url: 'https://example.com' } },
} as unknown as Parameters<typeof createWebUtilityApp>[0]);

const flush = async (headers: Record<string, string>) => await app.request('https://example.com/flush', { headers });

describe('GET /flush', () => {
	test.each<Record<string, string>[]>([
		[{}],
		[{ 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' }],
		[{ origin: 'https://example.com' }],
	])('ページとして開いたときは Clear-Site-Data を付ける: %j', async (headers) => {
		const res = await flush(headers);
		expect(res.status).toBe(200);
		expect(res.headers.get('clear-site-data')).toBe('"*"');
	});

	test.each<Record<string, string>[]>([
		[{ 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' }],
		[{ 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' }],
		[{ 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate' }],
		[{ origin: 'https://other.example' }],
		[{ origin: 'http://example.com' }],
		[{ origin: 'null' }],
	])('ほかの読み込み方では付けない: %j', async (headers) => {
		const res = await flush(headers);
		expect(res.status).toBe(200);
		expect(res.headers.get('clear-site-data')).toBeNull();
	});
});
