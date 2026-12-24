/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createBunSqlDatabase, createBunSqlClient } from '@/db/bun-sql.js';
import type { SQL as NativeSqlClient } from 'bun';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import {
	createUserPendingInDatabase,
	deleteExpiredUserPendingsFromDatabase,
	deleteUserPendingFromDatabase,
	fetchUserPendingByCodeFromDatabase,
	isUserPendingExpired,
} from '@/core/account/user-pending-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';

describe('UserPendingStore', () => {
	let pool: NativeSqlClient;
	let db: MiDrizzleDatabase;

	beforeAll(() => {
		const config = loadConfig();
		pool = createBunSqlClient(config);
		db = createBunSqlDatabase(pool, config);
	});

	afterAll(async () => {
		await pool.close();
	});

	test('create, fetch, and delete pending user', async () => {
		const data = {
			id: genId(Date.now()),
			code: secureRndstr(16),
			username: secureRndstr(8),
			email: `${secureRndstr(8)}@example.test`,
			password: secureRndstr(32),
		};

		const created = await createUserPendingInDatabase(db, data);
		const fetched = await fetchUserPendingByCodeFromDatabase(db, data.code);

		expect(created).toEqual(data);
		expect(fetched).toEqual(data);

		expect(await deleteUserPendingFromDatabase(db, data.id)).toBe(true);
		expect(await deleteUserPendingFromDatabase(db, data.id)).toBe(false);

		expect(await fetchUserPendingByCodeFromDatabase(db, data.code)).toBeNull();
	});

	test('期限を過ぎた確認待ちだけを消す', async () => {
		const minute = 60 * 1000;
		const create = async (age: number) =>
			await createUserPendingInDatabase(db, {
				id: genId(Date.now() - age),
				code: secureRndstr(16),
				username: secureRndstr(8),
				email: `${secureRndstr(8)}@example.test`,
				password: secureRndstr(32),
			});
		const active = await create(29 * minute);
		const expired = await create(31 * minute);
		expect(isUserPendingExpired(active)).toBe(false);
		expect(isUserPendingExpired(expired)).toBe(true);

		await deleteExpiredUserPendingsFromDatabase(db);
		expect(await fetchUserPendingByCodeFromDatabase(db, active.code)).toEqual(active);
		expect(await fetchUserPendingByCodeFromDatabase(db, expired.code)).toBeNull();
	});
});
