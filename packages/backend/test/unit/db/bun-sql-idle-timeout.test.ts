/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { createBunSqlClient } from '@/db/bun-sql.js';

// Bun.sql の idleTimeout は使われていない接続だけを閉じ、応答待ちのクエリは切らない。
// 実行中に切られると、数十秒かかる問い合わせが statement_timeout ではなく切断で失敗する。
describe('createBunSqlClient idle timeout', () => {
	const config = loadConfig();
	const withIdleTimeout = (ms: number): Config => ({
		...config,
		database: { ...config.database, pool: { ...config.database.pool, idleConnectionTimeoutMs: ms } },
	});

	const sleepOnReserved = async (sql: ReturnType<typeof createBunSqlClient>) => {
		const reserved = await sql.reserve();
		try {
			await reserved.unsafe('SELECT pg_sleep(1.5)');
		} finally {
			reserved.release();
			await sql.close({ timeout: 0 });
		}
	};

	test('the pool idle timeout does not cut a running query', async () => {
		await expect(sleepOnReserved(createBunSqlClient(withIdleTimeout(1000), 1))).resolves.toBeUndefined();
	});

	test('the pool idle timeout closes an unused connection', async () => {
		const observer = createBunSqlClient(config, 1);
		const sql = createBunSqlClient(withIdleTimeout(1000), 1);
		try {
			const [row] = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
			await vi.waitFor(
				async () => {
					const alive = await observer.unsafe('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [row!.pid]);
					expect(alive).toHaveLength(0);
				},
				{ timeout: 10_000, interval: 100 },
			);
		} finally {
			await Promise.all([sql.close({ timeout: 0 }), observer.close({ timeout: 0 })]);
		}
	});

	test('idleTimeoutSeconds 0 lets a long statement finish', async () => {
		await expect(
			sleepOnReserved(createBunSqlClient(withIdleTimeout(1000), 1, { idleTimeoutSeconds: 0 })),
		).resolves.toBeUndefined();
	});
});
