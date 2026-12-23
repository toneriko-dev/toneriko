/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mocked } from 'vitest';
import type * as Redis from 'ioredis';
import { entityToCreateTableSql, mergeChartDiffs } from '@/core/chart/core.js';
import { createTestChart } from '../../chart-fixtures/test.js';
import type { TestChart } from '../../chart-fixtures/test.js';
import { createTestGroupedChart } from '../../chart-fixtures/test-grouped.js';
import type { TestGroupedChart } from '../../chart-fixtures/test-grouped.js';
import { createTestUniqueChart } from '../../chart-fixtures/test-unique.js';
import type { TestUniqueChart } from '../../chart-fixtures/test-unique.js';
import { createTestIntersectionChart } from '../../chart-fixtures/test-intersection.js';
import type { TestIntersectionChart } from '../../chart-fixtures/test-intersection.js';
import { entity as TestChartEntity } from '../../chart-fixtures/entities/test.js';
import { entity as TestGroupedChartEntity } from '../../chart-fixtures/entities/test-grouped.js';
import { entity as TestUniqueChartEntity } from '../../chart-fixtures/entities/test-unique.js';
import { entity as TestIntersectionChartEntity } from '../../chart-fixtures/entities/test-intersection.js';
import { loadConfig } from '@/config.js';
import { createBunSqlDatabase, createBunSqlClient } from '@/db/bun-sql.js';
import type { SQL as NativeSqlClient } from 'bun';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { createLogger } from '@/logger.js';
import { promiseLimit } from '@/misc/promise-limit.js';

describe('Chart', () => {
	const config = loadConfig();

	let drizzlePool: NativeSqlClient | undefined;
	let drizzle: MiDrizzleDatabase | undefined;
	const redisClient = {
		set: () => Promise.resolve('OK'),
		get: () => Promise.resolve(null),
		eval: () => Promise.resolve(1),
	} as unknown as Mocked<Redis.Redis>;

	let testChart: TestChart;
	let testGroupedChart: TestGroupedChart;
	let testUniqueChart: TestUniqueChart;
	let testIntersectionChart: TestIntersectionChart;

	const fixtureEntities = [
		TestChartEntity.hour,
		TestChartEntity.day,
		TestGroupedChartEntity.hour,
		TestGroupedChartEntity.day,
		TestUniqueChartEntity.hour,
		TestUniqueChartEntity.day,
		TestIntersectionChartEntity.hour,
		TestIntersectionChartEntity.day,
	];
	const fixtureTables = fixtureEntities.map((entity) => `"${entity.tableName}"`).join(', ');

	// テスト用のチャートの表だけを作って使う。共有のテスト DB を丸ごと作り直すと、並行して走る他のファイルの表まで消える。
	beforeAll(async () => {
		drizzlePool = createBunSqlClient(config);
		await drizzlePool.unsafe(`DROP TABLE IF EXISTS ${fixtureTables}`);
		for (const entity of fixtureEntities) {
			for (const statement of entityToCreateTableSql(entity)) {
				await drizzlePool.unsafe(statement);
			}
		}
		drizzle = createBunSqlDatabase(drizzlePool, config);
	});

	beforeEach(async () => {
		await drizzlePool!.unsafe(`TRUNCATE ${fixtureTables}`);

		const logger = createLogger('chart');
		testChart = createTestChart(drizzle!, redisClient, logger);
		testGroupedChart = createTestGroupedChart(drizzle!, redisClient, logger);
		testUniqueChart = createTestUniqueChart(drizzle!, redisClient, logger);
		testIntersectionChart = createTestIntersectionChart(drizzle!, redisClient, logger);

		vi.useFakeTimers({
			toFake: ['Date'],
			now: new Date(Date.UTC(2000, 0, 1, 0, 0, 0)),
		});
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	afterAll(async () => {
		if (drizzlePool) {
			await drizzlePool.unsafe(`DROP TABLE IF EXISTS ${fixtureTables}`);
			await drizzlePool.close();
		}
	});

	// 列の型を超える値で UPDATE が失敗すると、そのグループの差分が保存されず蓄積する。
	test('列の範囲を超える差分は範囲に丸めて保存し、以後の保存も止まらない', async () => {
		const commit = (diff: Record<string, number>) => testChart.commit(diff);
		commit({ 'foo.inc': 3_000_000_000, 'foo.total': -3_000_000_000 });
		await testChart.save();
		commit({ 'foo.inc': 1, 'foo.dec': 1 });
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 1, null);
		expect(chartHours).toStrictEqual({
			foo: { dec: [1], inc: [2147483647], total: [-2147483648] },
		});

		// 保存済みの差分は積み残されない。もう 1 度保存しても、集計は変わらない。
		await testChart.save();
		expect(await testChart.getChart('hour', 1, null)).toStrictEqual(chartHours);
	});

	test('Can updates (dec)', async () => {
		await testChart.decrement();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [1, 0, 0],
				inc: [0, 0, 0],
				total: [-1, 0, 0],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [1, 0, 0],
				inc: [0, 0, 0],
				total: [-1, 0, 0],
			},
		});
	});

	test('Empty chart', async () => {
		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [0, 0, 0],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [0, 0, 0],
			},
		});
	});

	test('同一区間の差分を累積し、複数回saveしても再加算しない', async () => {
		await testChart.increment();
		await testChart.increment();
		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [3, 0, 0],
				total: [3, 0, 0],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [3, 0, 0],
				total: [3, 0, 0],
			},
		});

		await testChart.save();
		await testChart.save();
		expect(await testChart.getChart('hour', 3, null)).toStrictEqual(chartHours);
		expect(await testChart.getChart('day', 3, null)).toStrictEqual(chartDays);
	});

	test('Can updates at different times', async () => {
		await testChart.increment();
		await testChart.save();

		vi.advanceTimersByTime(60 * 60 * 1000);

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [1, 1, 0],
				total: [2, 1, 0],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	test('Can padding', async () => {
		await testChart.increment();
		await testChart.save();

		vi.advanceTimersByTime(2 * 60 * 60 * 1000);

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 1],
				total: [2, 1, 1],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	// https://github.com/misskey-dev/misskey/issues/3190
	test('範囲外の過去値を読み取り、新差分の保存後も引き継ぐ', async () => {
		await testChart.increment();
		await testChart.save();

		vi.advanceTimersByTime(5 * 60 * 60 * 1000);

		expect(await testChart.getChart('hour', 3, null)).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [0, 0, 0],
				total: [1, 1, 1],
			},
		});
		expect(await testChart.getChart('day', 3, null)).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, null);
		const chartDays = await testChart.getChart('day', 3, null);

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [2, 1, 1],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	test('Can specify offset (floor time)', async () => {
		vi.advanceTimersByTime(30 * 60 * 1000);

		await testChart.increment();
		await testChart.save();

		vi.advanceTimersByTime(90 * 60 * 1000);

		await testChart.increment();
		await testChart.save();

		const chartHours = await testChart.getChart('hour', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));
		const chartDays = await testChart.getChart('day', 3, new Date(Date.UTC(2000, 0, 1, 0, 0, 0)));

		expect(chartHours).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [1, 0, 0],
				total: [1, 0, 0],
			},
		});

		expect(chartDays).toStrictEqual({
			foo: {
				dec: [0, 0, 0],
				inc: [2, 0, 0],
				total: [2, 0, 0],
			},
		});
	});

	/**
	 * 保存中の UPDATE (トランザクション) を、テストが解放するまで止める DB を渡した集計。
	 * 保存の途中で差分が積まれる場合と、保存が重なる場合の挙動を確かめるのに使う。
	 */
	function createGatedGroupedChart() {
		const updateStarted = Promise.withResolvers<void>();
		const continueUpdate = Promise.withResolvers<void>();
		const gatedDb = new Proxy(drizzle!, {
			get(target, property) {
				if (property === 'transaction') {
					return async (...args: Parameters<MiDrizzleDatabase['transaction']>) => {
						updateStarted.resolve();
						await continueUpdate.promise;
						return await target.transaction(...args);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		return {
			chart: createTestGroupedChart(gatedDb, redisClient, createLogger('chart')),
			updateStarted,
			continueUpdate,
		};
	}

	describe('Grouped', () => {
		test('Can updates', async () => {
			await testGroupedChart.increment('alice');
			await testGroupedChart.save();

			const aliceChartHours = await testGroupedChart.getChart('hour', 3, null, 'alice');
			const aliceChartDays = await testGroupedChart.getChart('day', 3, null, 'alice');
			const bobChartHours = await testGroupedChart.getChart('hour', 3, null, 'bob');
			const bobChartDays = await testGroupedChart.getChart('day', 3, null, 'bob');

			expect(aliceChartHours).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [1, 0, 0],
				},
			});

			expect(aliceChartDays).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [1, 0, 0],
				},
			});

			expect(bobChartHours).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [0, 0, 0],
				},
			});

			expect(bobChartDays).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [0, 0, 0],
				},
			});
		});

		test('同じgroupのsave中に追加されたdiffは次のsaveまで保持される', async () => {
			const { chart: testGroupedChart, updateStarted, continueUpdate } = createGatedGroupedChart();

			await testGroupedChart.increment('alice');
			const firstSave = testGroupedChart.save();
			await updateStarted.promise;

			await testGroupedChart.increment('alice');
			continueUpdate.resolve();
			await firstSave;
			await testGroupedChart.save();

			const aliceChartHours = await testGroupedChart.getChart('hour', 1, null, 'alice');
			const aliceChartDays = await testGroupedChart.getChart('day', 1, null, 'alice');

			expect(aliceChartHours).toStrictEqual({
				foo: {
					dec: [0],
					inc: [2],
					total: [2],
				},
			});
			expect(aliceChartDays).toStrictEqual({
				foo: {
					dec: [0],
					inc: [2],
					total: [2],
				},
			});
		});

		test('重複したsaveは同じdiffを二重に保存しない', async () => {
			const { chart: testGroupedChart, updateStarted, continueUpdate } = createGatedGroupedChart();

			await testGroupedChart.increment('alice');
			const firstSave = testGroupedChart.save();
			await updateStarted.promise;

			const secondSave = testGroupedChart.save();
			await testGroupedChart.increment('alice');
			continueUpdate.resolve();
			await Promise.all([firstSave, secondSave]);
			await testGroupedChart.save();

			const aliceChartHours = await testGroupedChart.getChart('hour', 1, null, 'alice');
			const aliceChartDays = await testGroupedChart.getChart('day', 1, null, 'alice');

			expect(aliceChartHours).toStrictEqual({
				foo: {
					dec: [0],
					inc: [2],
					total: [2],
				},
			});
			expect(aliceChartDays).toStrictEqual({
				foo: {
					dec: [0],
					inc: [2],
					total: [2],
				},
			});
		});
	});

	/** 保存の transaction ごとに、実行の前に onTransaction を呼ぶ DB。同時に実行中の SQL と transaction の最大数も数える。 */
	function createObservedDb(onTransaction: (index: number) => Promise<void> | void = () => {}) {
		const observed = { active: 0, maximum: 0, transactions: 0 };
		const track = async <T>(run: () => PromiseLike<T>): Promise<T> => {
			observed.maximum = Math.max(observed.maximum, ++observed.active);
			try {
				return await run();
			} finally {
				observed.active--;
			}
		};
		const db = new Proxy(drizzle!, {
			get(target, property) {
				if (property === 'transaction') {
					return async (...args: Parameters<MiDrizzleDatabase['transaction']>) =>
						await track(async () => {
							await onTransaction(observed.transactions++);
							return await target.transaction(...args);
						});
				}
				if (property === 'execute') {
					return async (...args: Parameters<MiDrizzleDatabase['execute']>) =>
						await track(() => target.execute(...args));
				}
				const value = Reflect.get(target, property, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
		return { db, observed };
	}

	async function savedCounts(groups: string[]): Promise<{ hour: number[]; day: number[] }> {
		const read = async (span: 'hour' | 'day') =>
			await Promise.all(
				groups.map(async (group) => (await testGroupedChart.getChart(span, 1, null, group)).foo.inc[0]!),
			);
		return { hour: await read('hour'), day: await read('day') };
	}

	describe('多数のグループの保存', () => {
		const groups = Array.from({ length: 60 }, (_, i) => `group${i}`);

		test('複数のチャートを同時に保存しても、使う接続の数が上限を超えない', async () => {
			const { db, observed } = createObservedDb();
			const limitSave = promiseLimit<void>(4);
			const logger = createLogger('chart');
			const charts = [
				createTestGroupedChart(db, redisClient, logger, limitSave),
				createTestChart(db, redisClient, logger, limitSave),
			] as const;
			for (const group of groups) await charts[0].increment(group);
			await charts[1].increment();

			await Promise.all(charts.map((chart) => chart.save()));

			// 1 グループは hour と day を並行して読む。
			expect(observed.maximum).toBeLessThanOrEqual(8);
			expect(await savedCounts(groups)).toStrictEqual({ hour: groups.map(() => 1), day: groups.map(() => 1) });
			expect((await charts[1].getChart('hour', 1, null)).foo.inc).toStrictEqual([1]);
		});

		test('保存中の追記と一部のグループの失敗があっても、再試行で差分が欠けず、重ならない', async () => {
			let incremented = 0;
			const increment = async (group: string) => {
				incremented++;
				await chart.increment(group);
			};
			const { db } = createObservedDb(async (index) => {
				// 保存の途中で、保存済み・保存中・待機中のグループへ追記する。
				if (index % 10 === 0) await increment(groups[(index * 7) % groups.length]!);
				if (index % 5 === 3 && index < groups.length) throw new Error('transaction failed');
			});
			const chart = createTestGroupedChart(db, redisClient, createLogger('chart'));
			for (const group of groups) await increment(group);

			await expect(chart.save()).rejects.toThrow('transaction failed');
			// 2 回目の保存中にも追記があるので、追記が止まるまで保存する。
			for (let i = 0; i < 5; i++) await chart.save();

			expect(incremented).toBeGreaterThan(groups.length);
			const counts = await savedCounts(groups);
			expect(counts.day).toStrictEqual(counts.hour);
			const total = counts.hour.reduce((sum, count) => sum + count, 0);
			expect(total).toBe(incremented);
		});

		test('失敗がすぐ返る間は、残りのグループの保存を続ける', async () => {
			const { db } = createObservedDb((index) => {
				if (index < 20) throw new Error('transaction failed');
			});
			const chart = createTestGroupedChart(db, redisClient, createLogger('chart'));
			for (const group of groups) await chart.increment(group);

			await expect(chart.save()).rejects.toThrow('transaction failed');
			expect((await savedCounts(groups)).hour.filter((count) => count === 1)).toHaveLength(40);
		});

		test('DB が応答しないときは残りのグループを待たずに終え、次の保存ですべて書く', async () => {
			let responsive = false;
			let now = 0;
			const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
			try {
				const { db, observed } = createObservedDb(() => {
					if (responsive) return;
					// 接続の時間切れと同じだけ待った後に失敗したことにする。
					now += 5000;
					throw new Error('connection timed out');
				});
				const chart = createTestGroupedChart(db, redisClient, createLogger('chart'));
				for (const group of groups) await chart.increment(group);

				await expect(chart.save()).rejects.toThrow('connection timed out');
				expect(observed.transactions).toBeLessThanOrEqual(4);

				responsive = true;
				await chart.increment(groups[0]!);
				await chart.save();
			} finally {
				clock.mockRestore();
			}
			const expected = groups.map((_, i) => (i === 0 ? 2 : 1));
			expect(await savedCounts(groups)).toStrictEqual({ hour: expected, day: expected });
		});
	});

	describe('Unique increment', () => {
		test('Can updates', async () => {
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.uniqueIncrement('alice');
			await testUniqueChart.uniqueIncrement('bob');
			await testUniqueChart.save();

			const chartHours = await testUniqueChart.getChart('hour', 3, null);
			const chartDays = await testUniqueChart.getChart('day', 3, null);

			expect(chartHours).toStrictEqual({
				foo: [2, 0, 0],
			});

			expect(chartDays).toStrictEqual({
				foo: [2, 0, 0],
			});
		});

		describe('Intersection', () => {
			test('同一save内の共通利用者を数え、交差のない区間は数えない', async () => {
				await testIntersectionChart.addA('alice');
				await testIntersectionChart.addA('bob');
				await testIntersectionChart.addB('carol');
				await testIntersectionChart.addB('alice');
				await testIntersectionChart.save();

				const chartHours = await testIntersectionChart.getChart('hour', 3, null);
				const chartDays = await testIntersectionChart.getChart('day', 3, null);

				expect(chartHours).toStrictEqual({
					a: [2, 0, 0],
					b: [2, 0, 0],
					aAndB: [1, 0, 0],
				});

				expect(chartDays).toStrictEqual({
					a: [2, 0, 0],
					b: [2, 0, 0],
					aAndB: [1, 0, 0],
				});

				vi.advanceTimersByTime(24 * 60 * 60 * 1000);
				await testIntersectionChart.addA('dave');
				await testIntersectionChart.addA('erin');
				await testIntersectionChart.addB('frank');
				await testIntersectionChart.save();

				expect(await testIntersectionChart.getChart('hour', 3, null)).toStrictEqual({
					a: [2, 0, 0],
					b: [1, 0, 0],
					aAndB: [0, 0, 0],
				});
				expect(await testIntersectionChart.getChart('day', 3, null)).toStrictEqual({
					a: [2, 2, 0],
					b: [1, 2, 0],
					aAndB: [0, 1, 0],
				});
			});
		});
	});

	describe('Resync', () => {
		test('Can resync', async () => {
			testChart.total = 1;

			await testChart.resync();

			const chartHours = await testChart.getChart('hour', 3, null);
			const chartDays = await testChart.getChart('day', 3, null);

			expect(chartHours).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [1, 0, 0],
				},
			});

			expect(chartDays).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [0, 0, 0],
					total: [1, 0, 0],
				},
			});
		});

		test('Can resync (2)', async () => {
			await testChart.increment();
			await testChart.save();

			vi.advanceTimersByTime(60 * 60 * 1000);

			testChart.total = 100;

			await testChart.resync();

			const chartHours = await testChart.getChart('hour', 3, null);
			const chartDays = await testChart.getChart('day', 3, null);

			expect(chartHours).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [0, 1, 0],
					total: [100, 1, 0],
				},
			});

			expect(chartDays).toStrictEqual({
				foo: {
					dec: [0, 0, 0],
					inc: [1, 0, 0],
					total: [100, 0, 0],
				},
			});
		});
	});
});

describe('mergeChartDiffs', () => {
	test('数値は足し、一意集計の値は重複を除いて集める', () => {
		expect(
			mergeChartDiffs([
				{ requests: 1, users: ['a'] },
				{ requests: 2, users: ['b', 'a'] },
				{ requests: -1, users: ['a'], hosts: ['x'] },
			]),
		).toStrictEqual({ requests: 2, users: ['a', 'b'], hosts: ['x'] });
	});

	test('差分が無ければ空', () => {
		expect(mergeChartDiffs([])).toStrictEqual({});
	});
});
