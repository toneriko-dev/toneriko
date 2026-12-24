/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, asc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { validActor } from '@/core/activitypub/type.js';
import { QUEUE } from '@/core/queue/const.js';
import type { DeliverQueue } from '@/core/queue/queues.js';

const BATCH_SIZE = 500;
const UNFINISHED_JOB_STATES = ['waiting', 'prioritized', 'active', 'delayed'] as const;
/** 配送の順番を記録しない版では実行できない DB ジョブ。 */
const UNSUPPORTED_DB_JOBS = [
	'accountMove',
	'broadcastActivity',
	'deliverAccountUpdate',
	'deliverQuestionUpdate',
	'scheduleNoteDraft',
];

export type UnsettledDeliveries = { place: 'queue' | 'outbox'; state: string; type: string; count: number };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value != null;
}

/** 後の操作と順番が入れ替わると、相手に残る関係、プロフィール、ピン留め、票数が変わる活動の種類。そうでなければ null。 */
function orderedActivityType(content: unknown): string | null {
	const activity: unknown = typeof content === 'string' ? JSON.parse(content) : null;
	if (!isRecord(activity)) return null;
	const { type, object } = activity;
	if (type === 'Add' || type === 'Remove') return type;
	if (type === 'Follow' || type === 'Accept' || type === 'Reject' || type === 'Block') return type;
	if (!isRecord(object)) return null;
	if (type === 'Update') {
		if (object['type'] === 'Question') return 'Update (アンケートの結果)';
		return validActor.includes(object['type'] as string) ? 'Update (プロフィール)' : null;
	}
	if (type !== 'Undo') return null;
	return object['type'] === 'Follow' || object['type'] === 'Block' ? `Undo ${object['type']}` : null;
}

/**
 * 終わっていないフォロー、ブロック、プロフィール、ピン留め、アンケートの結果の配送と、ほかの版では実行できない仕事を、種類ごとに数える。
 * 配送の順番を記録しない版との間で切り替える前に、残りがないことを確かめるために使う。
 * 順番の列がない schema でも読めるように、列の有無は行の JSON で調べる。
 */
export async function listUnsettledOrderedDeliveries(
	db: MiDrizzleDatabase,
	deliverQueue: Pick<DeliverQueue, 'getJobs'>,
): Promise<UnsettledDeliveries[]> {
	const counts = new Map<string, UnsettledDeliveries>();
	const add = (place: UnsettledDeliveries['place'], state: string, type: string) => {
		const key = [place, state, type].join('\0');
		const entry = counts.get(key) ?? { place, state, type, count: 0 };
		entry.count++;
		counts.set(key, entry);
	};

	for (const state of UNFINISHED_JOB_STATES) {
		for (let start = 0; ; start += BATCH_SIZE) {
			const jobs = await deliverQueue.getJobs([state], start, start + BATCH_SIZE - 1);
			if (jobs.length === 0) break;
			for (const job of jobs) {
				// 読む間に消えたジョブは、型と違って undefined になる。
				const type = orderedActivityType((job as typeof job | undefined)?.data.content);
				if (type != null) add('queue', state, type);
			}
		}
	}

	for (let lastId = ''; ;) {
		const rows = await db
			.select({
				id: queueOutbox.id,
				queue: queueOutbox.queue,
				name: queueOutbox.name,
				state: queueOutbox.state,
				content: sql<string | null>`${queueOutbox.data} -> 'data' ->> 'content'`,
				isOrdered: sql<boolean>`to_jsonb("queue_outbox") ->> 'orderingKey' IS NOT NULL`,
			})
			.from(queueOutbox)
			.where(
				and(
					gt(queueOutbox.id, lastId),
					ne(queueOutbox.state, 'completed'),
					or(eq(queueOutbox.queue, QUEUE.DELIVER), inArray(queueOutbox.name, UNSUPPORTED_DB_JOBS)),
				),
			)
			.orderBy(asc(queueOutbox.id))
			.limit(BATCH_SIZE);
		for (const row of rows) {
			const type = row.queue === QUEUE.DELIVER ? orderedActivityType(row.content) : row.name;
			if (type != null || row.isOrdered) add('outbox', row.state, type ?? row.name);
		}
		if (rows.length < BATCH_SIZE) break;
		lastId = rows.at(-1)!.id;
	}

	return [...counts.values()];
}
