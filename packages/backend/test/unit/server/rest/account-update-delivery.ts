/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, eq, sql } from 'drizzle-orm';
import type { DeliverJobData } from '@/core/queue/types.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import type { MiUser } from '@/models/User.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { handleQueueDeliverAccountUpdate } from '@/server/rest/account/account-update.js';

const scheduledFor = (userId: MiUser['id']) =>
	and(eq(queueOutbox.name, 'deliverAccountUpdate'), sql`${queueOutbox.data} -> 'user' ->> 'id' = ${userId}`);

const deliveriesFrom = (userId: MiUser['id']) =>
	and(eq(queueOutbox.queue, 'deliver'), sql`${queueOutbox.data} -> 'data' -> 'user' ->> 'id' = ${userId}`);

/** 保存された、プロフィールの配送の予定の数。 */
export async function countScheduledAccountUpdates(db: MiDrizzleDatabase, userId: MiUser['id']): Promise<number> {
	return (await db.select({ id: queueOutbox.id }).from(queueOutbox).where(scheduledFor(userId))).length;
}

/** 残っている予定を、worker と同じく最新の 1 つにまとめて実行する。 */
export async function runScheduledAccountUpdates(deps: RuntimeDependencies, userId: MiUser['id']): Promise<void> {
	await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		const rows = await db.delete(queueOutbox).where(scheduledFor(userId)).returning();
		if (rows.length > 0) await handleQueueDeliverAccountUpdate({ ...deps, db }, { user: { id: userId } });
	});
}

/** 登録された Update の配送を、登録した順に返す。 */
export async function listAccountUpdateDeliveries(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<DeliverJobData[]> {
	const rows = await db.select().from(queueOutbox).where(deliveriesFrom(userId)).orderBy(queueOutbox.orderingSequence);
	return rows
		.map((row) => (row.data as { data: DeliverJobData }).data)
		.filter(({ content }) => (JSON.parse(content) as { type: string }).type === 'Update');
}

export async function clearAccountUpdates(db: MiDrizzleDatabase, userId: MiUser['id']): Promise<void> {
	await db.delete(queueOutbox).where(scheduledFor(userId));
	await db.delete(queueOutbox).where(deliveriesFrom(userId));
}
