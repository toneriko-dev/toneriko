/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SQL } from 'bun';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { createBunSqlClient, createBunSqlDatabase, createBunSqlRuntime } from '@/db/bun-sql.js';
import { getPlanCacheDatabase } from '@/db/prepared.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { resetDatabase, runMigrations, truncateDatabase } from '@/migration-runner.js';
import { resetDb } from '@/misc/reset-db.js';

// 接続先を取り違えても共有のテスト DB や他の DB に触れないよう、このテストが作った DB だけを使う。
describe('database connection target', () => {
	const baseConfig = loadConfig();
	const suffix = randomUUID().replaceAll('-', '');
	const names = {
		configured: `test_target_${suffix}`,
		environment: `test_environment_${suffix}`,
		// 語としての test を含まない。
		application: `latest_application_${suffix}`,
	};
	const configFor = (name: string): Config => ({
		...baseConfig,
		database: { ...baseConfig.database, primary: { ...baseConfig.database.primary, name } },
	});
	const config = configFor(names.configured);
	let admin: SQL;
	const clients = new Map<string, SQL>();

	const keptRows = async (name: string) => Array.from(await clients.get(name)!.unsafe('SELECT id FROM kept'));

	beforeAll(async () => {
		admin = createBunSqlClient(baseConfig, 1, { idleTimeoutSeconds: 0 });
		for (const name of Object.values(names)) {
			await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
			clients.set(name, createBunSqlClient(configFor(name), 1, { idleTimeoutSeconds: 0 }));
		}
	});

	beforeEach(async () => {
		for (const client of clients.values()) {
			await client.unsafe('CREATE TABLE IF NOT EXISTS kept (id integer PRIMARY KEY)');
			await client.unsafe('INSERT INTO kept VALUES (1) ON CONFLICT DO NOTHING');
		}
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	afterAll(async () => {
		await Promise.all([...clients.values()].map((client) => client.close({ timeout: 0 })));
		for (const name of Object.values(names)) {
			await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
		}
		await admin.close({ timeout: 0 });
	});

	const connection = async (db: MiDrizzleDatabase) =>
		(
			await db.execute<{ name: string; timeout: string }>(
				sql`SELECT current_database() AS "name", current_setting('statement_timeout') AS "timeout"`,
			)
		).rows[0];

	test('PGDATABASE does not replace the configured database in the regular and plan cache pools', async () => {
		vi.stubEnv('PGDATABASE', names.environment);
		const runtime = createBunSqlRuntime({
			...config,
			database: { ...config.database, pool: { ...config.database.pool, statementTimeoutMs: 12_345 } },
		});
		try {
			const expected = { name: names.configured, timeout: '12345ms' };
			expect(await connection(runtime.db)).toEqual(expected);
			expect(await connection(getPlanCacheDatabase(runtime.db)!)).toEqual(expected);
		} finally {
			await runtime.close();
		}
	});

	test('PGDATABASE does not redirect migrations or a reset', async () => {
		vi.stubEnv('PGDATABASE', names.environment);

		await resetDatabase(config);
		await runMigrations(config);

		const migrated = "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS migrated";
		expect(Array.from(await clients.get(names.configured)!.unsafe(migrated))).toEqual([{ migrated: true }]);
		expect(Array.from(await clients.get(names.environment)!.unsafe(migrated))).toEqual([{ migrated: false }]);
		expect(await keptRows(names.environment)).toEqual([{ id: 1 }]);
	}, 60_000);

	test('a database whose name does not mark it as a test database is never cleared', async () => {
		const application = configFor(names.application);
		const db = createBunSqlDatabase(clients.get(names.application)!, application);

		await expect(resetDatabase(application)).rejects.toThrow('Refusing to reset');
		await expect(truncateDatabase(application, [])).rejects.toThrow('Refusing to reset');
		await expect(resetDb(db, application)).rejects.toThrow('Refusing to reset');
		expect(await keptRows(names.application)).toEqual([{ id: 1 }]);
	});

	test('a connection to another database than the configured one is never cleared', async () => {
		const db = createBunSqlDatabase(clients.get(names.environment)!, config);

		await expect(resetDb(db, config)).rejects.toThrow(`connected to "${names.environment}"`);
		expect(await keptRows(names.environment)).toEqual([{ id: 1 }]);
	});
});
