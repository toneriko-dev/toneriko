/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createBunSqlClient, createBunSqlDatabase } from '@/db/bun-sql.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';

// 1 本は接続の空き待ちを、3 本は新しい接続の確立と空き待ちの両方を挟む。
describe.each([1, 3])('Bun.sql の transaction の巻き戻し (接続 %i 本)', (connections) => {
	const config = loadConfig();
	const client = createBunSqlClient(config, connections);
	const db = createBunSqlDatabase(client, config);
	const table = sql.identifier(`bun_sql_transaction_test_${connections}`);
	const context = new AsyncLocalStorage<number>();

	const insert = (tx: Pick<MiDrizzleDatabase, 'execute'>, id: number) =>
		tx.execute(sql`INSERT INTO ${table} (id) VALUES (${id})`);
	const storedIds = async () => {
		const result = await db.execute<{ id: number }>(sql`SELECT id FROM ${table} ORDER BY id`);
		return result.rows.map((row) => row.id);
	};

	beforeAll(async () => {
		await db.execute(sql`DROP TABLE IF EXISTS ${table}`);
		await db.execute(sql`CREATE TABLE ${table} (id integer PRIMARY KEY)`);
	});

	afterEach(async () => {
		await db.execute(sql`TRUNCATE ${table}`);
	});

	afterAll(async () => {
		await db.execute(sql`DROP TABLE IF EXISTS ${table}`);
		await client.close({ timeout: 0 });
	});

	test('途中の例外は全体を巻き戻し、同じ例外を呼び出し元へ返す', async () => {
		const failure = new Error('stop');
		await expect(
			db.transaction(async (tx) => {
				await insert(tx, 1);
				await tx.transaction((nested) => insert(nested, 2));
				throw failure;
			}),
		).rejects.toBe(failure);

		expect(await storedIds()).toEqual([]);
	});

	test('内側の失敗を受け止めると、内側だけを巻き戻して続けられる', async () => {
		const failure = new Error('inner');
		await db.transaction(async (tx) => {
			await insert(tx, 1);
			await expect(
				tx.transaction(async (nested) => {
					await insert(nested, 2);
					await nested.transaction((deepest) => insert(deepest, 3));
					throw failure;
				}),
			).rejects.toBe(failure);
			// SQL の失敗で中断した状態も、savepoint まで戻れば続けられる。
			await expect(tx.transaction((nested) => insert(nested, 1))).rejects.toMatchObject({
				cause: { code: '23505' },
			});
			await tx.transaction((nested) => insert(nested, 4));
		});

		expect(await storedIds()).toEqual([1, 4]);
	});

	test('受け止めない内側の失敗は、外側も巻き戻す', async () => {
		await expect(
			db.transaction(async (tx) => {
				await insert(tx, 1);
				await tx.transaction((nested) => insert(nested, 1));
			}),
		).rejects.toMatchObject({ cause: { code: '23505' } });

		expect(await storedIds()).toEqual([]);
	});

	test('並行する transaction は、失敗したものだけを巻き戻し、それぞれの文脈を保つ', async () => {
		const callers = Array.from({ length: 24 }, (_, i) => i);
		const seen = new Map<number, (number | undefined)[]>(callers.map((caller) => [caller, []]));
		const settled = await Promise.allSettled(
			callers.map((caller) =>
				context.run(caller, async () => {
					const record = () => seen.get(caller)!.push(context.getStore());
					try {
						await db.transaction(async (tx) => {
							record();
							await insert(tx, caller * 10);
							await tx
								.transaction(async (nested) => {
									record();
									await insert(nested, caller * 10 + 1);
									record();
									if (caller % 2 === 1) throw new Error(`inner ${caller}`);
								})
								.catch(record);
							record();
							if (caller % 3 === 0) throw new Error(`outer ${caller}`);
						});
					} finally {
						record();
					}
				}),
			),
		);

		expect(settled.map((result) => (result.status === 'rejected' ? result.reason.message : null))).toEqual(
			callers.map((caller) => (caller % 3 === 0 ? `outer ${caller}` : null)),
		);
		for (const caller of callers) {
			expect(seen.get(caller)).toEqual(Array.from({ length: caller % 2 === 1 ? 6 : 5 }, () => caller));
		}
		expect(await storedIds()).toEqual(
			callers
				.filter((caller) => caller % 3 !== 0)
				.flatMap((caller) => (caller % 2 === 1 ? [caller * 10] : [caller * 10, caller * 10 + 1])),
		);
	});
});
