/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { SQL as NativeSqlClient } from 'bun';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import type { IObject } from '@/core/activitypub/type.js';
import { insertEmojiInDatabase } from '@/core/emoji/emoji-store.js';
import { populateEmojis } from '@/core/note/note-packing.js';
import { createBunSqlClient, createBunSqlDatabase } from '@/db/bun-sql.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { extractEmojis } from '@/server/rest/activitypub/ap-person.js';

describe('リモートの絵文字の URL', () => {
	let config: Config;
	let pool: NativeSqlClient;
	let db: MiDrizzleDatabase;

	beforeAll(() => {
		config = loadConfig();
		pool = createBunSqlClient(config);
		db = createBunSqlDatabase(pool, config);
	});

	afterAll(async () => {
		await pool.close();
	});

	test('http(s) の絶対 URL を持つ絵文字だけを取り込む', async () => {
		const host = `${genId()}.example.com`;
		const tag = (name: string, url: unknown) => ({ type: 'Emoji', name: `:${name}:`, icon: { type: 'Image', url } });
		const emojis = await extractEmojis(
			{ db } as unknown as Parameters<typeof extractEmojis>[0],
			[
				tag('valid', `https://${host}/valid.png`),
				tag('relative', '/api/x'),
				tag('data', 'data:image/png;base64,AAAA'),
				tag('object', { href: 'https://example.com/a.png' }),
			] as unknown as IObject[],
			host,
		);
		expect(emojis.map((emoji) => emoji.name)).toEqual(['valid']);
	});

	test('保存されている URL が http(s) でない絵文字は、クライアントへ URL を渡さない', async () => {
		const host = `${genId()}.example.com`;
		const urls = { valid: `https://${host}/valid.png`, relative: '/emoji/../api/x', script: 'javascript:0' };
		for (const [name, url] of Object.entries(urls)) {
			await insertEmojiInDatabase(db, {
				id: genId(),
				host,
				name,
				originalUrl: url,
				publicUrl: url,
				updatedAt: new Date(),
				aliases: [],
			});
		}
		const populated = await populateEmojis(
			{ config, db } as unknown as Parameters<typeof populateEmojis>[0],
			Object.keys(urls),
			host,
		);
		expect(populated).toEqual({ valid: urls.valid });
	});
});
