/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as Redis from 'ioredis';
import type { SQL as NativeSqlClient } from 'bun';
import { loadConfig } from '@/config.js';
import { chartSaveConcurrency, createChartWriters, saveChartWriters } from '@/core/chart/chart-runtime.js';
import { fetchMetaFromDatabase } from '@/core/meta/meta-store.js';
import { createBunSqlClient, createBunSqlDatabase } from '@/db/bun-sql.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { createLogger } from '@/logger.js';
import { genId } from '@/misc/id/gen-id.js';

test.each([
	// 既定の 60 接続を HTTP とキューの 2 プロセスで分けた場合と、1 プロセスで使う場合。
	[30, 4],
	[60, 4],
	[16, 2],
	[6, 1],
	[1, 1],
])('接続の上限が %i のとき、%i グループずつ保存する', (poolSize, expected) => {
	expect(chartSaveConcurrency(poolSize)).toBe(expected);
});

describe('saveChartWriters', () => {
	let pool: NativeSqlClient;
	let db: MiDrizzleDatabase;
	let redis: Redis.Redis;

	beforeAll(() => {
		const config = loadConfig();
		pool = createBunSqlClient(config);
		db = createBunSqlDatabase(pool, config);
		redis = new Redis.Redis(config.valkey.primary);
	});

	afterAll(async () => {
		redis.disconnect();
		await pool.close();
	});

	test('全チャートで 1 つの上限を共有し、定期の保存と重なった終了時の保存でも、差分をすべて 1 回ずつ書く', async () => {
		let active = 0;
		let maximum = 0;
		const observedDb = new Proxy(db, {
			get(target, property) {
				const value = Reflect.get(target, property, target);
				if (typeof value !== 'function') return value;
				if (property !== 'transaction' && property !== 'execute') return value.bind(target);
				return async (...args: unknown[]) => {
					maximum = Math.max(maximum, ++active);
					try {
						return await value.apply(target, args);
					} finally {
						active--;
					}
				};
			},
		});
		const writers = createChartWriters({
			db: observedDb,
			redis,
			meta: await fetchMetaFromDatabase(db),
			logger: createLogger('test-chart'),
			databasePoolSize: 30,
		});
		const ids = Array.from({ length: 40 }, () => genId());
		const add = () => {
			for (const id of ids) {
				void writers.perUserDriveChart.update({ userId: id, size: 1000 }, true);
				void writers.perUserPvChart.commitByUser({ id }, id);
				void writers.instanceChart.requestReceived(`${id}.example.test`);
			}
		};

		add();
		const periodicSave = saveChartWriters(writers);
		add();
		const shutdownSave = saveChartWriters(writers);
		await Promise.all([periodicSave, shutdownSave]);

		expect(maximum).toBeLessThanOrEqual(8);
		for (const id of ids) {
			// 日付の境目をまたいでも数えられるよう、2 日分を足す。
			const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
			const drive: Record<string, number[]> = await writers.perUserDriveChart.getChartRaw('day', 2, null, id);
			const pv: Record<string, number[]> = await writers.perUserPvChart.getChartRaw('day', 2, null, id);
			const instance: Record<string, number[]> = await writers.instanceChart.getChartRaw(
				'day',
				2,
				null,
				`${id}.example.test`,
			);
			expect([sum(drive['incCount']!), sum(pv['pv.user']!), sum(instance['requests.received']!)]).toStrictEqual([
				2, 2, 2,
			]);
		}
	});
});
