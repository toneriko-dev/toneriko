/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, count, eq, inArray, lt, sql, getTableColumns, getTableName } from 'drizzle-orm';
import { defineCachedQueryPlan } from '@/db/prepared.js';
import { antenna } from '@/db/schema/antenna.js';
import type { AntennaInsert, AntennaRow } from '@/db/schema/antenna.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { acquireAdvisoryTransactionLockInDatabase } from '@/misc/db-advisory-lock.js';
import { EntityNotFoundError } from '@/misc/db-errors.js';
import { MiAntenna } from '@/models/Antenna.js';
import type { MiUser } from '@/models/User.js';

function deserializeAntenna(row: AntennaRow): MiAntenna {
	return {
		...row,
		user: null,
		userList: null,
	} as MiAntenna;
}

export async function countAntennasByUserIdFromDatabase(db: MiDrizzleDatabase, userId: MiUser['id']): Promise<number> {
	const [row] = await db.select({ count: count() }).from(antenna).where(eq(antenna.userId, userId));

	return row?.count ?? 0;
}

export async function createAntennaInDatabase(db: MiDrizzleDatabase, data: AntennaInsert): Promise<MiAntenna> {
	const [row] = await db.insert(antenna).values(data).returning();

	if (row == null) {
		throw new Error('Failed to create antenna');
	}

	return deserializeAntenna(row);
}

export type AntennaCreateValues = Omit<AntennaInsert, 'userId'>;

export type CreateAntennasWithinLimitResult =
	| {
			status: 'created';
			antennas: MiAntenna[];
			previousCount: number;
			limit: number;
	  }
	| {
			status: 'limitExceeded';
			currentCount: number;
			requestedCount: number;
			limit: number;
	  };

export async function createAntennasWithinLimitInDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	values: AntennaCreateValues[],
	resolveLimit: (tx: MiDrizzleDatabase) => Promise<number>,
): Promise<CreateAntennasWithinLimitResult> {
	return await db.transaction(async (tx) => {
		await acquireAdvisoryTransactionLockInDatabase(tx, 'antenna-limit', userId);

		const limit = await resolveLimit(tx);
		const currentCount = await countAntennasByUserIdFromDatabase(tx, userId);
		if (currentCount + values.length > limit) {
			return {
				status: 'limitExceeded',
				currentCount,
				requestedCount: values.length,
				limit,
			};
		}

		if (values.length === 0) {
			return { status: 'created', antennas: [], previousCount: currentCount, limit };
		}

		const rows = await tx
			.insert(antenna)
			.values(values.map((value) => ({ ...value, userId })))
			.returning();
		if (rows.length !== values.length) {
			throw new Error('Failed to create all antennas');
		}

		return {
			status: 'created',
			antennas: rows.map(deserializeAntenna),
			previousCount: currentCount,
			limit,
		};
	});
}

export async function updateAntennaInDatabase(
	db: MiDrizzleDatabase,
	id: MiAntenna['id'],
	values: Partial<AntennaInsert>,
): Promise<void> {
	await db.update(antenna).set(values).where(eq(antenna.id, id));
}

export async function deleteAntennaFromDatabase(db: MiDrizzleDatabase, id: MiAntenna['id']): Promise<void> {
	await db.delete(antenna).where(eq(antenna.id, id));
}

export async function fetchAntennaByIdFromDatabase(
	db: MiDrizzleDatabase,
	id: MiAntenna['id'],
): Promise<MiAntenna | null> {
	const [row] = await db.select().from(antenna).where(eq(antenna.id, id)).limit(1);

	return row ? deserializeAntenna(row) : null;
}

export async function fetchAntennaByIdOrFailFromDatabase(
	db: MiDrizzleDatabase,
	id: MiAntenna['id'],
): Promise<MiAntenna> {
	const row = await fetchAntennaByIdFromDatabase(db, id);

	if (row == null) {
		throw new EntityNotFoundError(MiAntenna, { id });
	}

	return row;
}

export async function fetchAntennaByIdAndUserIdFromDatabase(
	db: MiDrizzleDatabase,
	id: MiAntenna['id'],
	userId: MiUser['id'],
): Promise<MiAntenna | null> {
	const [row] = await db
		.select()
		.from(antenna)
		.where(and(eq(antenna.id, id), eq(antenna.userId, userId)))
		.limit(1);

	return row ? deserializeAntenna(row) : null;
}

export async function antennaExistsForUserFromDatabase(
	db: MiDrizzleDatabase,
	id: MiAntenna['id'],
	userId: MiUser['id'],
): Promise<boolean> {
	const [row] = await db
		.select({ id: antenna.id })
		.from(antenna)
		.where(and(eq(antenna.id, id), eq(antenna.userId, userId)))
		.limit(1);

	return row != null;
}

export async function listAntennasByUserIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<MiAntenna[]> {
	const rows = await db.select().from(antenna).where(eq(antenna.userId, userId));

	return rows.map(deserializeAntenna);
}

const antennaActivePlan = defineCachedQueryPlan((db) => {
	const selection = getTableColumns(antenna);
	return {
		query: db.select(selection).from(antenna).where(eq(antenna.isActive, true)),
		selection,
		metadata: { type: 'select', tables: [getTableName(antenna)] },
	};
});

/** ノート配信時の照合対象として、有効なアンテナを件数制限なしで取得する。 */
export async function listActiveAntennasFromDatabase(db: MiDrizzleDatabase): Promise<MiAntenna[]> {
	const rows = await antennaActivePlan.execute(db);

	return rows.map(deserializeAntenna);
}

let activeAntennasByVersion: { version: number; antennas: readonly MiAntenna[] } | null = null;

/**
 * 有効なアンテナ一覧を世代番号付きで使い回し、世代が同じ間は DB を読まない。
 * 世代は cache_version の antennas 行で、antenna への INSERT・DELETE・TRUNCATE と lastUsedAt 以外の UPDATE で
 * トリガが進める。書き込みが API・Store 関数・生 SQL・外部キーの連鎖のどれでも進むので、別プロセスの書き込みも判る。
 * version は一覧を読むより前の snapshot で取った値を渡すこと。後から読んだ一覧はその世代以上に新しいので、
 * 古い一覧に新しい世代が付くことはない。返す配列と要素は共有物なので凍結する。
 */
export async function listActiveAntennasFromDatabaseCachedByVersion(
	db: MiDrizzleDatabase,
	version: number,
): Promise<readonly MiAntenna[]> {
	if (activeAntennasByVersion?.version === version) {
		return activeAntennasByVersion.antennas;
	}

	const antennas = await listActiveAntennasFromDatabase(db);
	for (const entry of antennas) {
		Object.freeze(entry);
	}
	Object.freeze(antennas);
	activeAntennasByVersion = { version, antennas };

	return antennas;
}

export async function listAntennasByIdsFromDatabase(
	db: MiDrizzleDatabase,
	ids: MiAntenna['id'][],
): Promise<MiAntenna[]> {
	if (ids.length === 0) {
		return [];
	}

	const rows = await db.select().from(antenna).where(inArray(antenna.id, ids));

	return rows.map(deserializeAntenna);
}

/** アカウント移行向け。 */
export async function appendUserToAntennasInDatabase(
	db: MiDrizzleDatabase,
	ids: MiAntenna['id'][],
	acct: string,
): Promise<void> {
	if (ids.length === 0) {
		return;
	}

	await db
		.update(antenna)
		.set({
			users: sql`array_append(${antenna.users}, ${acct})`,
		})
		.where(and(inArray(antenna.id, ids), sql`NOT (${acct} = ANY(${antenna.users}))`));
}

export async function deactivateAntennasNotUsedSinceFromDatabase(db: MiDrizzleDatabase, cutoff: Date): Promise<void> {
	await db.update(antenna).set({ isActive: false }).where(lt(antenna.lastUsedAt, cutoff));
}
