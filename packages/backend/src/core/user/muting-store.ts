/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql, getTableName } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { defineCachedQueryPlan } from '@/db/prepared.js';
import { muting } from '@/db/schema/muting.js';
import type { MutingInsert, MutingRow } from '@/db/schema/muting.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiMuting } from '@/models/Muting.js';
import type { MiUser } from '@/models/User.js';
import { pushIdPaginationConditions } from '@/db/id-pagination.js';

export type MutingOrder = 'asc' | 'desc';

function deserializeMuting(row: MutingRow): MiMuting {
	return {
		...row,
		mutee: null,
		muter: null,
	} as MiMuting;
}

export async function countMutingsByMuterIdFromDatabase(db: MiDrizzleDatabase, muterId: MiUser['id']): Promise<number> {
	const [row] = await db.select({ value: count() }).from(muting).where(eq(muting.muterId, muterId));

	return row?.value ?? 0;
}

export async function mutingExistsInDatabase(
	db: MiDrizzleDatabase,
	muterId: MiUser['id'],
	muteeId: MiUser['id'],
): Promise<boolean> {
	const [row] = await db
		.select({ id: muting.id })
		.from(muting)
		.where(and(eq(muting.muterId, muterId), eq(muting.muteeId, muteeId)))
		.limit(1);

	return row != null;
}

export async function listMuterIdsByMuteeIdAndMuterIdsFromDatabase(
	db: MiDrizzleDatabase,
	muteeId: MiUser['id'],
	muterIds: MiUser['id'][],
): Promise<MiUser['id'][]> {
	if (muterIds.length === 0) {
		return [];
	}

	const rows = await db
		.select({ muterId: muting.muterId })
		.from(muting)
		.where(and(eq(muting.muteeId, muteeId), sql`${muting.muterId} = ANY(${sql.param(muterIds)})`));

	return rows.map((row) => row.muterId);
}

export async function fetchMutingByMuterIdAndMuteeIdFromDatabase(
	db: MiDrizzleDatabase,
	muterId: MiUser['id'],
	muteeId: MiUser['id'],
): Promise<MiMuting | null> {
	const [row] = await db
		.select()
		.from(muting)
		.where(and(eq(muting.muterId, muterId), eq(muting.muteeId, muteeId)))
		.limit(1);

	return row ? deserializeMuting(row) : null;
}

export async function listPermanentMutingsByMuterIdFromDatabase(
	db: MiDrizzleDatabase,
	muterId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiMuting['id'] | null;
	},
): Promise<MiMuting[]> {
	const conditions = [eq(muting.muterId, muterId), isNull(muting.expiresAt)];

	if (options.sinceId) {
		conditions.push(gt(muting.id, options.sinceId));
	}

	const rows = await db
		.select()
		.from(muting)
		.where(and(...conditions))
		.orderBy(asc(muting.id))
		.limit(options.limit);

	return rows.map((row) => deserializeMuting(row));
}

export async function listMutingsByMuterIdWithPaginationFromDatabase(
	db: MiDrizzleDatabase,
	muterId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiMuting['id'] | null;
		untilId?: MiMuting['id'] | null;
		order: MutingOrder;
	},
): Promise<MiMuting[]> {
	const conditions: SQL[] = [eq(muting.muterId, muterId)];

	pushIdPaginationConditions(conditions, muting.id, options.sinceId, options.untilId);

	const rows = await db
		.select()
		.from(muting)
		.where(and(...conditions))
		.orderBy(options.order === 'asc' ? asc(muting.id) : desc(muting.id))
		.limit(options.limit);

	return rows.map((row) => deserializeMuting(row));
}

const mutingMuteeIdsByMuterIdPlan = defineCachedQueryPlan((db) => {
	const selection = { muteeId: muting.muteeId };
	return {
		query: db
			.select(selection)
			.from(muting)
			.where(eq(muting.muterId, sql.placeholder('muterId'))),
		selection,
		metadata: { type: 'select', tables: [getTableName(muting)] },
	};
});

export async function listMuteeIdsByMuterIdFromDatabase(
	db: MiDrizzleDatabase,
	muterId: MiUser['id'],
): Promise<MiUser['id'][]> {
	const rows = await mutingMuteeIdsByMuterIdPlan.execute(db, { muterId });

	return rows.map((row) => row.muteeId);
}

export async function listMuteeIdsByMuterIdAndMuteeIdsFromDatabase(
	db: MiDrizzleDatabase,
	muterId: MiUser['id'],
	muteeIds: MiUser['id'][],
): Promise<MiUser['id'][]> {
	if (muteeIds.length === 0) {
		return [];
	}

	const rows = await db
		.select({ muteeId: muting.muteeId })
		.from(muting)
		.where(and(eq(muting.muterId, muterId), sql`${muting.muteeId} = ANY(${sql.param(muteeIds)})`));

	return rows.map((row) => row.muteeId);
}

export async function listActiveMutingsByMuteeIdFromDatabase(
	db: MiDrizzleDatabase,
	muteeId: MiUser['id'],
	now: Date,
): Promise<MiMuting[]> {
	const rows = await db
		.select()
		.from(muting)
		.where(and(eq(muting.muteeId, muteeId), or(isNull(muting.expiresAt), gt(muting.expiresAt, now))));

	return rows.map((row) => deserializeMuting(row));
}

/** 期限切れのミュートを消し、消したものを返す。読んだ後に期限が延びたミュートを消さないよう、1 つの文で行う。 */
export async function deleteExpiredMutingsFromDatabase(db: MiDrizzleDatabase, now: Date): Promise<MiMuting[]> {
	const rows = await db.delete(muting).where(lt(muting.expiresAt, now)).returning();

	return rows.map((row) => deserializeMuting(row));
}

export async function listPermanentMuterIdsByMuteeIdFromDatabase(
	db: MiDrizzleDatabase,
	muteeId: MiUser['id'],
): Promise<MiUser['id'][]> {
	const rows = await db
		.select({ muterId: muting.muterId })
		.from(muting)
		.where(and(eq(muting.muteeId, muteeId), isNull(muting.expiresAt)));

	return rows.map((row) => row.muterId);
}

export async function createMutingInDatabase(db: MiDrizzleDatabase, values: MutingInsert): Promise<void> {
	await db.insert(muting).values(values);
}

/** 期限のあるミュートが既にあれば、期限の遅いほうに合わせる。 */
export async function createOrExtendMutingsInDatabase(db: MiDrizzleDatabase, values: MutingInsert[]): Promise<void> {
	if (values.length === 0) {
		return;
	}

	await db
		.insert(muting)
		.values(values)
		.onConflictDoUpdate({
			target: [muting.muterId, muting.muteeId],
			set: {
				// GREATEST は NULL を無視するので、無期限は先に選ぶ。
				expiresAt: sql`CASE WHEN ${muting.expiresAt} IS NULL OR excluded."expiresAt" IS NULL THEN NULL ELSE GREATEST(${muting.expiresAt}, excluded."expiresAt") END`,
			},
		});
}

export async function deleteMutingsByIdsFromDatabase(db: MiDrizzleDatabase, ids: MiMuting['id'][]): Promise<void> {
	if (ids.length === 0) {
		return;
	}

	await db.delete(muting).where(inArray(muting.id, ids));
}
