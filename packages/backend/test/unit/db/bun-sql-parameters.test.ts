/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createBunSqlClient, createBunSqlDatabase } from '@/db/bun-sql.js';

const strings: [name: string, value: (string | null)[]][] = [
	['空の配列', []],
	['null だけ', [null]],
	['null と空文字と NULL という文字列', [null, '', 'NULL', 'null', null]],
	['引用符', ['"', '""', "'", `"a"'b'`]],
	['カンマと波括弧', [',', 'a,b', '{', '}', '{a,b}', '{}']],
	['逆斜線', ['\\', '\\\\', '\\"', 'a\\,b', '\\n', 'C:\\path\\']],
	['空白と改行', [' ', ' a ', '\t', '\n', '\r\n']],
	['多バイト文字', ['日本語', '👨‍👩‍👧', 'é', '\u{10ffff}']],
	['多い件数', Array.from({ length: 5000 }, (_, i) => `id${i}`)],
];

const instants = [
	'1969-12-31T23:59:59.999Z',
	'1970-01-01T00:00:00.000Z',
	'2000-02-29T12:34:56.001Z',
	'2023-11-14T22:13:20.010Z',
	'2025-12-31T23:59:59.999Z',
	// アメリカの夏時間が始まる前後と終わる前後
	'2026-03-08T06:59:59.123Z',
	'2026-03-08T07:00:00.123Z',
	'2026-11-01T05:30:00.500Z',
	'2026-11-01T06:30:00.500Z',
	'9999-12-31T23:59:59.999Z',
];

const timeZones = ['UTC', 'Asia/Tokyo', 'America/New_York', 'Asia/Kathmandu', 'America/St_Johns'];

// prepare は通常用のプールが false、計画を使い回すプールが true。
describe.each([false, true])('Bun.sql の値の書き込みと読み戻し (prepare: %s)', (prepare) => {
	const config = loadConfig();
	// 一時表と SET TIME ZONE は接続ごとなので、接続を 1 本に固定する。
	const client = createBunSqlClient(config, 1, { prepare });
	const db = createBunSqlDatabase(client, config);
	const originalTimeZone = process.env['TZ'] ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;

	beforeAll(async () => {
		await db.execute(sql`CREATE TEMP TABLE bun_sql_value (
			id integer PRIMARY KEY,
			texts text[],
			varchars character varying(64)[],
			integers integer[],
			at timestamp with time zone,
			ats timestamp with time zone[]
		)`);
	});

	afterEach(async () => {
		process.env['TZ'] = originalTimeZone;
		await db.execute(sql`RESET TIME ZONE`);
		await db.execute(sql`TRUNCATE bun_sql_value`);
	});

	afterAll(async () => {
		await client.close({ timeout: 0 });
	});

	test.each(strings)('文字列の配列: %s', async (_, value) => {
		await db.execute(
			sql`INSERT INTO bun_sql_value (id, texts, varchars) VALUES (1, ${sql.param(value)}, ${sql.param(value)})`,
		);

		// 配列の読み取りに左右されないよう、PostgreSQL が作る JSON でも比べる。
		const result = await db.execute<{ texts: unknown; varchars: unknown; json: string; size: number }>(
			sql`SELECT texts, varchars, json_build_array(texts, varchars)::text AS json, cardinality(texts) AS size FROM bun_sql_value`,
		);
		const row = result.rows[0]!;
		expect(row.texts).toEqual(value);
		expect(row.varchars).toEqual(value);
		expect(JSON.parse(row.json)).toEqual([value, value]);
		expect(row.size).toBe(value.length);
	});

	test('配列そのものの null と、数値の配列', async () => {
		const integers = [0, -1, null, 2_147_483_647, -2_147_483_648];
		await db.execute(
			sql`INSERT INTO bun_sql_value (id, texts, integers) VALUES (1, ${sql.param(null)}, ${sql.param(integers)}), (2, ${sql.param([])}, ${sql.param([])})`,
		);

		const result = await db.execute<{ json: string }>(
			sql`SELECT json_build_array(texts, integers)::text AS json FROM bun_sql_value ORDER BY id`,
		);
		expect(result.rows.map((row) => JSON.parse(row.json))).toEqual([
			[null, integers],
			[[], []],
		]);
	});

	test('配列を ANY・重なり・包含・unnest の条件に使う', async () => {
		const values = ['a,b', '"', '\\', '{}', ''];
		await db.execute(sql`INSERT INTO bun_sql_value (id, varchars) VALUES (1, ${sql.param(values)})`);

		for (const value of values) {
			const result = await db.execute<Record<string, unknown>>(sql`SELECT
				${value}::varchar = ANY(${sql.param([value, 'x'])}) AS any_hit,
				${value}::varchar = ANY(${sql.param(['x'])}) AS any_miss,
				${value}::varchar = ANY(${sql.param([])}) AS any_empty,
				varchars && ${sql.param([value, 'x'])} AS overlap,
				varchars @> ${sql.param([value])} AS contains,
				(SELECT array_agg(v || ':' || w) FROM unnest(${sql.param([value])}::varchar[], ${sql.param(['w'])}::varchar[]) AS t(v, w)) AS pairs
				FROM bun_sql_value`);
			expect({ ...result.rows[0] }).toEqual({
				any_hit: true,
				any_miss: false,
				any_empty: false,
				overlap: true,
				contains: true,
				pairs: [`${value}:w`],
			});
		}
	});

	test.each(timeZones)('日時: プロセスと DB のタイムゾーンが %s', async (timeZone) => {
		process.env['TZ'] = timeZone;
		expect(new Date(0).getHours()).toBe(
			Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(new Date(0))),
		);
		await db.execute(sql`SELECT set_config('TimeZone', ${timeZone}, false)`);

		const dates = instants.map((instant) => new Date(instant));
		for (const [id, date] of dates.entries()) {
			await db.execute(sql`INSERT INTO bun_sql_value (id, at) VALUES (${id}, ${date})`);
		}
		await db.execute(
			sql`INSERT INTO bun_sql_value (id, at, ats) VALUES (100, ${sql.param(null)}, ${sql.param([...dates, null])})`,
		);

		const utc = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
		const stored = await db.execute<{ at: Date; utc: string }>(
			sql`SELECT at, ${utc('at')} AS utc FROM bun_sql_value WHERE id < 100 ORDER BY id`,
		);
		expect(stored.rows.map((row) => new Date(row.at).toISOString())).toEqual(instants);
		expect(stored.rows.map((row) => row.utc)).toEqual(instants.map((instant) => instant.replace('Z', '000Z')));

		const array = await db.execute<{ at: Date | null; utc: string | null }>(
			sql`SELECT at, (SELECT json_agg(${utc('v')} ORDER BY n)::text FROM unnest(ats) WITH ORDINALITY AS t(v, n)) AS utc FROM bun_sql_value WHERE id = 100`,
		);
		expect(array.rows[0]!.at).toBeNull();
		expect(JSON.parse(array.rows[0]!.utc!)).toEqual([...instants.map((instant) => instant.replace('Z', '000Z')), null]);

		for (const [id, date] of dates.entries()) {
			const hit = await db.execute<{ id: number }>(
				sql`SELECT id FROM bun_sql_value WHERE at >= ${date} AND at <= ${date}`,
			);
			expect(hit.rows.map((row) => row.id)).toEqual([id]);
		}
	});
});
