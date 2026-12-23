/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { sql } from 'drizzle-orm';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { assertTestDatabase, NotTestDatabaseError } from '@/misc/test-database.js';

export async function resetDb(db: MiDrizzleDatabase, config: Pick<Config, 'database'>): Promise<void> {
	const reset = () =>
		db.transaction(async (tx) => {
			const { rows: connected } = await tx.execute<{ name: string }>(sql`SELECT current_database() AS "name"`);
			assertTestDatabase(connected[0]?.name, config);

			// 適用済み migration の journal と、TRUNCATE トリガが進める cache 世代は残す。
			const { rows: tables } = await tx.execute<{
				schema: string;
				table: string;
			}>(sql`SELECT quote_ident(N.nspname) AS "schema", quote_ident(C.relname) AS "table"
			FROM pg_class C LEFT JOIN pg_namespace N ON (N.oid = C.relnamespace)
			WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'drizzle')
				AND NOT (N.nspname = 'public' AND C.relname = 'cache_version')
				AND C.relkind = 'r'
				AND nspname !~ '^pg_toast';`);

			if (tables.length !== 0) {
				await tx.execute(
					sql.raw(
						`TRUNCATE TABLE ${tables.map((table) => `${table.schema}.${table.table}`).join(', ')} RESTART IDENTITY CASCADE`,
					),
				);
			}
		});

	for (let i = 1; i <= 3; i++) {
		try {
			await reset();
		} catch (e) {
			if (i === 3 || e instanceof NotTestDatabaseError) {
				throw e;
			} else {
				await new Promise((resolve) => setTimeout(resolve, 1000));
				continue;
			}
		}
		break;
	}
}
