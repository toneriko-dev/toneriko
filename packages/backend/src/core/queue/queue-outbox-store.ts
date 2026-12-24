/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { aliasedTable, and, desc, eq, getTableName, gt, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import { defineQueryPlan } from '@/db/prepared.js';
import { UnrecoverableError } from 'bullmq';
import type * as Bull from 'bullmq';
import type * as Redis from 'ioredis';
import { addDbJobs, addDeliverJobs } from '@/core/queue/queues.js';
import { enqueueDeliveryQueueCleanupInDatabase } from '@/core/queue/delivery-queue-cleanup-store.js';
import type { DbJobBulkInput, DbQueue, DeliverJobInput, DeliverQueue } from '@/core/queue/queues.js';
import { DeliveryRightLostError } from '@/core/queue/delivery-right.js';
import type { DeliveryRight } from '@/core/queue/delivery-right.js';
import { queueOutbox, queueOutboxOrderingSequence } from '@/db/schema/queue-outbox.js';
import type {
	QueueOutboxDeadLetterReason,
	QueueOutboxInsert,
	QueueOutboxLastError,
	QueueOutboxRow,
} from '@/db/schema/queue-outbox.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiNote } from '@/models/Note.js';
import { acquireAdvisoryTransactionLockInDatabase } from '@/misc/db-advisory-lock.js';
import { genId } from '@/misc/id/gen-id.js';
import { noteVisibilities } from '@/types.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import { QUEUE } from '@/core/queue/const.js';
import type { DbBroadcastActivityData, DbJobMap, DeliverJobBulkInput, DeliverJobData } from '@/core/queue/types.js';

const CLAIM_LEASE_MS = 30_000;
const MAX_POLL_INTERVAL_MS = 30_000;
// 完了の記録は、ジョブが終わる直前に行う。
const ACTIVE_JOB_CLEANUP_DELAY_MS = 2000;
const READY_BATCH_SIZE = 500;
const RECONCILE_BATCH_SIZE = 500;
// 待機元が終了した場合も実行結果を蓄積し続けない。期限切れは成功ではなく結果不明とする。
const EXECUTION_OUTCOME_TTL_MS = 60 * 60 * 1000;
/** 別の実行者に移った処理の終了を、応答が待つ上限。 */
export const EXECUTION_WAIT_TIMEOUT_MS = 5000;
const EXECUTION_POLL_INITIAL_MS = 25;
const EXECUTION_POLL_MAX_MS = 500;

type OutboxDbJobName =
	| 'deleteAccount'
	| 'deleteDriveFile'
	| 'userSuspensionPostEffects'
	| 'acceptAllFollowRequests'
	| 'accountMove'
	| 'broadcastActivity'
	| 'deliverAccountUpdate'
	| 'deliverQuestionUpdate'
	| 'scheduleNoteDraft'
	| 'notePostCreate';

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** SQL に保存する data。queue へ渡すジョブの data より多くを持つものがある。 */
type OutboxDbDataMap = Omit<DbJobMap, 'broadcastActivity'> & { broadcastActivity: DbBroadcastActivityData };

/** 実行の成功を応答が待つ段。実行後も、待つ側が読むまで結果の行を残す。 */
function hasExecutionWaiter(row: Pick<QueueOutboxRow, 'queue' | 'name' | 'data'>): boolean {
	return (
		row.queue === QUEUE.DB &&
		row.name === 'notePostCreate' &&
		isRecord(row.data) &&
		(row.data['stage'] === 'fanout' || row.data['stage'] === 'antennas')
	);
}

/** queue の受理ではなく、実行の成功を SQL に記録するまで行を保持するジョブ。 */
function awaitsDbExecution(row: Pick<QueueOutboxRow, 'queue' | 'name' | 'data'>): boolean {
	return (
		(row.queue === QUEUE.DB &&
			[
				'accountMove',
				'broadcastActivity',
				'deliverAccountUpdate',
				'deliverQuestionUpdate',
				'scheduleNoteDraft',
			].includes(row.name)) ||
		hasExecutionWaiter(row)
	);
}

type SerializedKeepJobs = Record<string, unknown> & {
	age?: unknown;
	count?: unknown;
	limit?: unknown;
};

type SerializedDeleteAccountData = Record<string, unknown> & {
	user?: unknown;
	soft?: unknown;
	accountDeleteCoordinatorId?: unknown;
};

type SerializedDeleteAccountUser = Record<string, unknown> & {
	id?: unknown;
};

type SerializedDbJobData = Record<string, unknown>;

type SerializedJobOptions = Record<string, unknown> & {
	attempts?: unknown;
	backoff?: unknown;
	removeOnComplete?: unknown;
	removeOnFail?: unknown;
};

type SerializedDeliverData = Record<string, unknown> & {
	user?: unknown;
	content?: unknown;
	digest?: unknown;
	to?: unknown;
	isSharedInbox?: unknown;
	skipIfSenderDeleted?: unknown;
	question?: unknown;
	userStateGuard?: unknown;
	followStateGuard?: unknown;
};

type SerializedDeliverEnvelope = Record<string, unknown> & {
	name?: unknown;
	data?: unknown;
};

const invalidKeepJobs = Symbol('invalidKeepJobs');
type KeepJobsOption = NonNullable<Bull.BulkJobOptions['removeOnComplete']>;

function parseKeepJobs(value: unknown): KeepJobsOption | undefined | typeof invalidKeepJobs {
	if (value === undefined || typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value) && value >= 0 ? value : invalidKeepJobs;
	}
	if (!isRecord(value)) {
		return invalidKeepJobs;
	}

	const serialized = value as SerializedKeepJobs;
	const { age, count, limit } = serialized;
	if (age === undefined) {
		return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? { count } : invalidKeepJobs;
	}
	if (typeof age !== 'number' || !Number.isFinite(age) || age < 0) {
		return invalidKeepJobs;
	}
	if (count !== undefined && (typeof count !== 'number' || !Number.isFinite(count) || count < 0)) {
		return invalidKeepJobs;
	}
	if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0)) {
		return invalidKeepJobs;
	}
	return {
		age,
		...(count === undefined ? {} : { count }),
		...(limit === undefined ? {} : { limit }),
	};
}

function isInboxList(value: unknown): boolean {
	return Array.isArray(value) && value.every((inbox) => typeof inbox === 'string');
}

export function parseBroadcastActivityData(value: unknown): DbBroadcastActivityData | null {
	return isRecord(value) &&
		isRecord(value['user']) &&
		typeof value['user']['id'] === 'string' &&
		isRecord(value['activity']) &&
		isInboxList(value['inboxes']) &&
		isInboxList(value['sharedInboxes']) &&
		isInboxList(value['relayInboxes']) &&
		(value['orderingGroup'] === undefined || typeof value['orderingGroup'] === 'string')
		? (value as DbBroadcastActivityData)
		: null;
}

function parseDbJobData(name: OutboxDbJobName, value: SerializedDbJobData): DbJobMap[OutboxDbJobName] | null {
	switch (name) {
		case 'deleteAccount': {
			const user = value['user'];
			if (!isRecord(user) || typeof (user as SerializedDeleteAccountUser).id !== 'string') {
				return null;
			}
			if (value['soft'] !== undefined && typeof value['soft'] !== 'boolean') {
				return null;
			}
			return value as DbJobMap['deleteAccount'];
		}
		case 'deleteDriveFile': {
			const file = value['file'];
			const replacementKeys = value['replacementKeys'];
			return typeof value['operationId'] === 'string' &&
				isRecord(file) &&
				typeof file['id'] === 'string' &&
				(file['userId'] === null || typeof file['userId'] === 'string') &&
				(file['userHost'] === null || typeof file['userHost'] === 'string') &&
				(file['userUsername'] === null || typeof file['userUsername'] === 'string') &&
				typeof file['size'] === 'number' &&
				(file['uri'] === null || typeof file['uri'] === 'string') &&
				typeof file['storedInternal'] === 'boolean' &&
				typeof file['isLink'] === 'boolean' &&
				(file['accessKey'] === null || typeof file['accessKey'] === 'string') &&
				(file['thumbnailUrl'] === null || typeof file['thumbnailUrl'] === 'string') &&
				(file['thumbnailAccessKey'] === null || typeof file['thumbnailAccessKey'] === 'string') &&
				(file['webpublicUrl'] === null || typeof file['webpublicUrl'] === 'string') &&
				(file['webpublicAccessKey'] === null || typeof file['webpublicAccessKey'] === 'string') &&
				typeof value['isExpired'] === 'boolean' &&
				(replacementKeys === undefined ||
					(isRecord(replacementKeys) &&
						typeof replacementKeys['accessKey'] === 'string' &&
						typeof replacementKeys['thumbnailAccessKey'] === 'string' &&
						typeof replacementKeys['webpublicAccessKey'] === 'string')) &&
				(value['deleterId'] === undefined || typeof value['deleterId'] === 'string')
				? (value as DbJobMap['deleteDriveFile'])
				: null;
		}
		case 'userSuspensionPostEffects':
			return typeof value['userId'] === 'string' &&
				typeof value['isSuspended'] === 'boolean' &&
				typeof value['transitionedAt'] === 'string' &&
				typeof value['transitionId'] === 'string'
				? (value as DbJobMap['userSuspensionPostEffects'])
				: null;
		case 'acceptAllFollowRequests':
			return isRecord(value['user']) && typeof value['user']['id'] === 'string'
				? (value as DbJobMap['acceptAllFollowRequests'])
				: null;
		case 'accountMove':
			return typeof value['srcId'] === 'string' &&
				typeof value['movedToUri'] === 'string' &&
				Array.isArray(value['movePreventUris']) &&
				value['movePreventUris'].every((uri) => typeof uri === 'string')
				? (value as DbJobMap['accountMove'])
				: null;
		case 'deliverAccountUpdate':
			return isRecord(value['user']) && typeof value['user']['id'] === 'string'
				? (value as DbJobMap['deliverAccountUpdate'])
				: null;
		case 'deliverQuestionUpdate':
			return typeof value['noteId'] === 'string' ? (value as DbJobMap['deliverQuestionUpdate']) : null;
		case 'broadcastActivity':
			// 本文と宛先は、実行時に SQL の行から読む。
			return parseBroadcastActivityData(value) == null ? null : {};
		case 'scheduleNoteDraft':
			return typeof value['noteDraftId'] === 'string' &&
				(value['previousScheduledAt'] === null || typeof value['previousScheduledAt'] === 'number')
				? (value as DbJobMap['scheduleNoteDraft'])
				: null;
		case 'notePostCreate':
			return typeof value['noteId'] === 'string' &&
				typeof value['silent'] === 'boolean' &&
				(value['reply'] === null ||
					(isRecord(value['reply']) &&
						typeof value['reply']['id'] === 'string' &&
						typeof value['reply']['userId'] === 'string' &&
						(value['reply']['userHost'] === null || typeof value['reply']['userHost'] === 'string') &&
						(value['reply']['threadId'] === null || typeof value['reply']['threadId'] === 'string'))) &&
				(value['renote'] === null ||
					(isRecord(value['renote']) &&
						typeof value['renote']['id'] === 'string' &&
						typeof value['renote']['userId'] === 'string' &&
						(value['renote']['userHost'] === null || typeof value['renote']['userHost'] === 'string') &&
						(value['renote']['uri'] === null || typeof value['renote']['uri'] === 'string'))) &&
				[
					'fanout',
					'antennas',
					'followerNotifications',
					'poll',
					'streamsAndRole',
					'notifications',
					'webhooks',
					'federation',
				].includes(value['stage'] as string) &&
				Array.isArray(value['mentionedUserIds']) &&
				value['mentionedUserIds'].every((id) => typeof id === 'string')
				? (value as DbJobMap['notePostCreate'])
				: null;
		default:
			return null;
	}
}

function parseDbOutboxJob(row: QueueOutboxRow): DbJobBulkInput | null {
	if (row.queue !== QUEUE.DB || !isRecord(row.data) || !isRecord(row.opts)) {
		return null;
	}
	if (
		![
			'deleteAccount',
			'deleteDriveFile',
			'userSuspensionPostEffects',
			'acceptAllFollowRequests',
			'accountMove',
			'broadcastActivity',
			'deliverAccountUpdate',
			'deliverQuestionUpdate',
			'scheduleNoteDraft',
			'notePostCreate',
		].includes(row.name)
	) {
		return null;
	}
	const name = row.name as OutboxDbJobName;
	const data = row.data as SerializedDeleteAccountData;
	const parsedData = parseDbJobData(name, data);
	if (parsedData == null) {
		return null;
	}
	const removeOnComplete = parseKeepJobs((row.opts as SerializedJobOptions).removeOnComplete);
	const removeOnFail = parseKeepJobs((row.opts as SerializedJobOptions).removeOnFail);
	if (removeOnComplete === invalidKeepJobs || removeOnFail === invalidKeepJobs) {
		return null;
	}
	const serializedOpts = row.opts as SerializedJobOptions;
	if (
		serializedOpts.attempts !== undefined &&
		(typeof serializedOpts.attempts !== 'number' ||
			!Number.isInteger(serializedOpts.attempts) ||
			serializedOpts.attempts < 1)
	) {
		return null;
	}
	const backoff = serializedOpts.backoff;
	if (
		backoff !== undefined &&
		(!isRecord(backoff) ||
			(backoff['type'] !== 'custom' && backoff['type'] !== 'exponential') ||
			(backoff['delay'] !== undefined && typeof backoff['delay'] !== 'number'))
	) {
		return null;
	}
	const parsedBackoff =
		backoff === undefined
			? undefined
			: {
					type: backoff['type'] as 'custom' | 'exponential',
					...(backoff['delay'] === undefined ? {} : { delay: backoff['delay'] as number }),
				};

	const opts = {
		...(serializedOpts.attempts === undefined ? {} : { attempts: serializedOpts.attempts }),
		...(parsedBackoff === undefined ? {} : { backoff: parsedBackoff }),
		...(removeOnComplete === undefined ? {} : { removeOnComplete }),
		...(removeOnFail === undefined ? {} : { removeOnFail }),
		jobId: row.externalJobId ?? `outbox-${row.id}`,
	};
	switch (name) {
		case 'deleteAccount':
			return {
				name,
				data: {
					...(parsedData as DbJobMap['deleteAccount']),
					...(row.kind === 'accountDeleteCoordinator' ? { accountDeleteCoordinatorId: row.id } : {}),
				},
				opts,
			};
		case 'deleteDriveFile':
			return { name, data: parsedData as DbJobMap['deleteDriveFile'], opts };
		case 'userSuspensionPostEffects':
			return { name, data: parsedData as DbJobMap['userSuspensionPostEffects'], opts };
		case 'acceptAllFollowRequests':
			return { name, data: parsedData as DbJobMap['acceptAllFollowRequests'], opts };
		case 'accountMove':
			return { name, data: parsedData as DbJobMap['accountMove'], opts };
		case 'broadcastActivity':
			return { name, data: parsedData as DbJobMap['broadcastActivity'], opts };
		case 'deliverAccountUpdate':
			return { name, data: parsedData as DbJobMap['deliverAccountUpdate'], opts };
		case 'deliverQuestionUpdate':
			return { name, data: parsedData as DbJobMap['deliverQuestionUpdate'], opts };
		case 'scheduleNoteDraft':
			return { name, data: parsedData as DbJobMap['scheduleNoteDraft'], opts };
		case 'notePostCreate':
			return { name, data: parsedData as DbJobMap['notePostCreate'], opts };
		default:
			return null;
	}
}

function parseDeliverOutboxJob(row: QueueOutboxRow): DeliverJobBulkInput | null {
	if (row.queue !== QUEUE.DELIVER || row.name !== 'deliver' || !isRecord(row.data) || !isRecord(row.opts)) {
		return null;
	}
	const envelope = row.data as SerializedDeliverEnvelope;
	if (typeof envelope.name !== 'string' || !isRecord(envelope.data)) {
		return null;
	}
	const data = envelope.data as SerializedDeliverData;
	const user = data.user;
	if (!isRecord(user) || typeof user['id'] !== 'string') return null;
	const userId = user['id'];
	if (
		typeof data.content !== 'string' ||
		typeof data.digest !== 'string' ||
		typeof data.to !== 'string' ||
		typeof data.isSharedInbox !== 'boolean' ||
		(data.skipIfSenderDeleted !== undefined && typeof data.skipIfSenderDeleted !== 'boolean')
	) {
		return null;
	}
	const opts = row.opts as SerializedJobOptions;
	if (
		opts.attempts !== undefined &&
		(typeof opts.attempts !== 'number' || !Number.isInteger(opts.attempts) || opts.attempts < 0)
	) {
		return null;
	}
	if (!isRecord(opts.backoff) || opts.backoff['type'] !== 'custom') {
		return null;
	}
	let userStateGuard: DeliverJobData['userStateGuard'];
	if (data.userStateGuard !== undefined) {
		const guard = data.userStateGuard;
		if (
			!isRecord(guard) ||
			typeof guard['userId'] !== 'string' ||
			typeof guard['isSuspended'] !== 'boolean' ||
			typeof guard['transitionedAt'] !== 'string' ||
			typeof guard['transitionId'] !== 'string'
		)
			return null;
		userStateGuard = {
			userId: guard['userId'],
			isSuspended: guard['isSuspended'],
			transitionedAt: guard['transitionedAt'],
			transitionId: guard['transitionId'],
		};
	}
	let followStateGuard: DeliverJobData['followStateGuard'];
	if (data.followStateGuard !== undefined) {
		const guard = data.followStateGuard;
		if (
			!isRecord(guard) ||
			typeof guard['followerId'] !== 'string' ||
			typeof guard['followeeId'] !== 'string' ||
			typeof guard['followingId'] !== 'string'
		)
			return null;
		followStateGuard = {
			followerId: guard['followerId'],
			followeeId: guard['followeeId'],
			followingId: guard['followingId'],
		};
	}

	let question: DeliverJobData['question'];
	if (data.question !== undefined) {
		const guard = data.question;
		if (
			!isRecord(guard) ||
			typeof guard['noteId'] !== 'string' ||
			!noteVisibilities.includes(guard['visibility'] as MiNote['visibility']) ||
			typeof guard['toRelay'] !== 'boolean'
		) {
			return null;
		}
		question = {
			noteId: guard['noteId'],
			visibility: guard['visibility'] as MiNote['visibility'],
			toRelay: guard['toRelay'],
		};
	}

	return {
		name: envelope.name,
		data: {
			user: { id: userId },
			content: data.content,
			digest: data.digest,
			to: data.to,
			isSharedInbox: data.isSharedInbox,
			...(data.skipIfSenderDeleted === undefined ? {} : { skipIfSenderDeleted: data.skipIfSenderDeleted }),
			...(userStateGuard == null ? {} : { userStateGuard }),
			...(followStateGuard == null ? {} : { followStateGuard }),
			...(question == null ? {} : { question }),
		},
		opts: {
			...(opts.attempts === undefined ? {} : { attempts: opts.attempts }),
			backoff: { type: 'custom' },
			removeOnComplete: false,
			removeOnFail: false,
			jobId: row.externalJobId ?? `outbox-${row.id}`,
		},
	};
}

function errorDetails(error: unknown): QueueOutboxLastError {
	return { message: error instanceof Error ? error.message : String(error) };
}

function outboxJobId(row: QueueOutboxRow): string {
	return row.externalJobId ?? `outbox-${row.id}`;
}

type DeliverJobState = 'completed' | 'failed' | 'unknown' | 'inFlight' | 'pollError';

/**
 * outbox 由来の配送ジョブは removeOnComplete/removeOnFail=false で投入し、終了状態を
 * completed / failed の ZSET に保持する。ジョブごとの Lua 呼び出しを避け、
 * ジョブキーの存在確認と両 ZSET の参照を pipeline でまとめる。
 */
async function resolveDeliverJobStates(
	deliverQueue: DeliverQueue,
	jobIds: string[],
): Promise<Map<string, DeliverJobState>> {
	const states = new Map<string, DeliverJobState>();
	if (jobIds.length === 0) {
		return states;
	}

	let replies: [Error | null, unknown][] | null;
	try {
		// bullmq v6 の生クライアントは getBackend() からしか取れない。IRedisClient 型は BullMQ 自身が使う
		// コマンドしか宣言していないが、実体は ioredis クライアントの Proxy (createIORedisClient) なので
		// ioredis として扱える。
		const client = (await deliverQueue.getBackend().client) as unknown as Redis.Redis;
		const completedKey = deliverQueue.toKey('completed');
		const failedKey = deliverQueue.toKey('failed');
		const pipeline = client.pipeline();
		for (const jobId of jobIds) {
			pipeline.exists(deliverQueue.toKey(jobId));
			pipeline.zscore(completedKey, jobId);
			pipeline.zscore(failedKey, jobId);
		}
		replies = await pipeline.exec();
	} catch {
		replies = null;
	}

	for (const [index, jobId] of jobIds.entries()) {
		const exists = replies?.[index * 3];
		const completed = replies?.[index * 3 + 1];
		const failed = replies?.[index * 3 + 2];
		if (
			exists == null ||
			completed == null ||
			failed == null ||
			exists[0] != null ||
			completed[0] != null ||
			failed[0] != null
		) {
			states.set(jobId, 'pollError');
			continue;
		}
		if (completed[1] != null) {
			states.set(jobId, 'completed');
		} else if (failed[1] != null) {
			states.set(jobId, 'failed');
		} else if (exists[1] !== 1) {
			states.set(jobId, 'unknown');
		} else {
			states.set(jobId, 'inFlight');
		}
	}
	return states;
}

export async function enqueueDbJobInOutbox<K extends OutboxDbJobName>(
	db: MiDrizzleDatabase,
	name: K,
	data: OutboxDbDataMap[K],
	opts: Bull.BulkJobOptions,
	/**
	 * 同じ key の仕事を 1 つずつ順に実行する。subject も同じなら、まだ実行していない古い仕事は新しい仕事に置き換える。
	 * 途中の仕事を省けないときは、subject を null にする。
	 */
	ordering?: { key: string; subject: string | null },
): Promise<string> {
	const id = genId();
	if (ordering != null) {
		await lockOrderingKey(db, ordering.key);
		if (ordering.subject != null) {
			// 発行の前なら、行を消すだけで置き換えられる。発行済みの古い仕事は removeSupersededDeliveries が取り除く。
			await db.delete(queueOutbox).where(
				inArray(
					queueOutbox.id,
					db
						.select({ id: queueOutbox.id })
						.from(queueOutbox)
						.where(
							and(
								eq(queueOutbox.orderingKey, ordering.key),
								eq(queueOutbox.orderingSubject, ordering.subject),
								eq(queueOutbox.state, 'ready'),
							),
						)
						.for('update', { skipLocked: true }),
				),
			);
		}
	}
	await db.insert(queueOutbox).values({
		id,
		queue: QUEUE.DB,
		name,
		kind: 'job',
		...(ordering == null
			? {}
			: { orderingKey: ordering.key, orderingSequence: nextOrderingSequence, orderingSubject: ordering.subject }),
		data,
		opts,
		externalJobId: `outbox-${id}`,
	});
	return id;
}

export type InlineDbOutboxJob = {
	outboxId: string;
	leaseToken: string;
};

/**
 * 行数ごとに INSERT の形が変わるので、行数を key に含めて固定形を持つ。notePostCreate のステージ数
 * (数行) を想定した上限で、超える場合は毎回組み立てる。
 */
export const MAX_PREPARED_INLINE_JOB_ROWS = 16;

function inlineJobInsertPlaceholders(rowCount: number): QueueOutboxInsert[] {
	const placeholder = (name: string) => sql.placeholder(name) as unknown as string;
	return Array.from({ length: rowCount }, (_, index) => ({
		id: placeholder(`id${index}`),
		queue: QUEUE.DB,
		name: placeholder('name'),
		kind: 'job' as const,
		state: 'publishing' as const,
		data: sql.placeholder(`data${index}`) as unknown as QueueOutboxInsert['data'],
		opts: sql.placeholder('opts') as unknown as QueueOutboxInsert['opts'],
		externalJobId: placeholder(`externalJobId${index}`),
		leaseToken: placeholder(`leaseToken${index}`),
		leaseExpiresAt: sql.placeholder('leaseExpiresAt') as unknown as Date,
		updatedAt: sql.placeholder('updatedAt') as unknown as Date,
	}));
}

export function createInlineDbOutboxInsert(db: MiDrizzleDatabase, rowCount: number) {
	return db.insert(queueOutbox).values(inlineJobInsertPlaceholders(rowCount));
}

const inlineJobInsertPlans = Array.from({ length: MAX_PREPARED_INLINE_JOB_ROWS }, (_, index) =>
	defineQueryPlan((db) => ({
		query: createInlineDbOutboxInsert(db, index + 1),
		metadata: { type: 'insert', tables: [getTableName(queueOutbox)] },
		mutationTables: [queueOutbox],
	})),
);

export function prepareInlineDbOutboxJobs<K extends OutboxDbJobName>(
	name: K,
	dataList: DbJobMap[K][],
	opts: Bull.BulkJobOptions,
) {
	const now = new Date();
	const leaseExpiresAt = new Date(now.getTime() + CLAIM_LEASE_MS);
	const jobs = dataList.map(() => ({ outboxId: genId(), leaseToken: genId() }));
	const values: Record<string, unknown> & { leaseExpiresAt: Date; updatedAt: Date } = {
		name,
		opts,
		leaseExpiresAt,
		updatedAt: now,
	};
	dataList.forEach((data, index) => {
		values[`id${index}`] = jobs[index]!.outboxId;
		values[`data${index}`] = data;
		values[`externalJobId${index}`] = `outbox-${jobs[index]!.outboxId}`;
		values[`leaseToken${index}`] = jobs[index]!.leaseToken;
	});
	return { jobs, values };
}

export async function enqueueInlineDbJobsInOutbox<K extends OutboxDbJobName>(
	db: MiDrizzleDatabase,
	name: K,
	dataList: DbJobMap[K][],
	opts: Bull.BulkJobOptions,
): Promise<InlineDbOutboxJob[]> {
	if (dataList.length === 0) {
		return [];
	}

	const { jobs, values } = prepareInlineDbOutboxJobs(name, dataList, opts);

	if (dataList.length <= MAX_PREPARED_INLINE_JOB_ROWS) {
		await inlineJobInsertPlans[dataList.length - 1]!.execute(db, values);
		return jobs;
	}

	await db.insert(queueOutbox).values(
		dataList.map((data, index) => ({
			id: jobs[index]!.outboxId,
			queue: QUEUE.DB,
			name,
			kind: 'job' as const,
			state: 'publishing' as const,
			data,
			opts,
			externalJobId: `outbox-${jobs[index]!.outboxId}`,
			leaseToken: jobs[index]!.leaseToken,
			leaseExpiresAt: values.leaseExpiresAt,
			updatedAt: values.updatedAt,
		})),
	);

	return jobs;
}

export async function enqueueInlineDbJobInOutbox<K extends OutboxDbJobName>(
	db: MiDrizzleDatabase,
	name: K,
	data: DbJobMap[K],
	opts: Bull.BulkJobOptions,
): Promise<InlineDbOutboxJob> {
	const [job] = await enqueueInlineDbJobsInOutbox(db, name, [data], opts);
	return job!;
}

/** 失敗・inline 辞退のどちらも、現在の所有者の行だけを再試行可能に戻す。 */
export async function releaseDbOutboxJobs(
	db: MiDrizzleDatabase,
	jobs: InlineDbOutboxJob[],
	error?: unknown,
	delayMs = 0,
): Promise<void> {
	if (jobs.length === 0) {
		return;
	}
	const idsByToken = new Map<string, string[]>();
	for (const job of jobs) {
		const ids = idsByToken.get(job.leaseToken);
		if (ids == null) idsByToken.set(job.leaseToken, [job.outboxId]);
		else ids.push(job.outboxId);
	}
	await db
		.update(queueOutbox)
		.set({
			state: 'ready',
			availableAt: new Date(Date.now() + delayMs),
			leaseToken: null,
			leaseExpiresAt: null,
			lastError: error === undefined ? null : errorDetails(error),
			updatedAt: new Date(),
			revision: sql`${queueOutbox.revision} + 1`,
		})
		.where(or(...Array.from(idsByToken, ([token, ids]) => claimedWhere(ids, 'publishing', token))));
}

// id と lease token の組を unnest で照合し、行数によらず SQL の形を固定する。
const inlineJobDeletionPlan = defineQueryPlan((db) => {
	const selection = { id: queueOutbox.id };
	return {
		query: db
			.delete(queueOutbox)
			.where(
				and(
					eq(queueOutbox.state, 'publishing'),
					sql`(${queueOutbox.id}, ${queueOutbox.leaseToken}) IN (SELECT * FROM unnest(${sql.placeholder('ids')}::varchar[], ${sql.placeholder('leaseTokens')}::varchar[]))`,
				),
			)
			.returning(selection),
		selection,
		metadata: { type: 'delete', tables: [getTableName(queueOutbox)] },
		mutationTables: [queueOutbox],
	};
});

/**
 * DELETE が持つ行ロックを callback の SQL と同じ transaction で保持する。
 * 期限超過でも引継ぎを許さず、失敗・強制停止では削除と副作用を一緒に rollback する。
 */
export async function runInlineDbOutboxJobs(
	db: MiDrizzleDatabase,
	jobs: InlineDbOutboxJob[],
	task: (db: MiDrizzleDatabase, ownedIds: ReadonlySet<string>) => Promise<void>,
	options: {
		/**
		 * COMMIT で WAL の書き出しを待たない。transaction 内の書き込みが outbox 行の削除だけで、段の処理が
		 * 冪等なときだけ使う。クラッシュで失われるのは削除ごとなので、回復処理が同じ段をもう一度実行する。
		 */
		asyncCommit?: boolean;
	} = {},
): Promise<ReadonlySet<string>> {
	if (jobs.length === 0) return new Set<string>();
	try {
		return await db.transaction(async (transaction) => {
			const tx = transaction as MiDrizzleDatabase;
			if (options.asyncCommit) await tx.execute(sql`SET LOCAL synchronous_commit = off`);
			const deleted = await inlineJobDeletionPlan.execute(tx, {
				ids: jobs.map((job) => job.outboxId),
				leaseTokens: jobs.map((job) => job.leaseToken),
			});
			const ownedIds = new Set(deleted.map((row) => row.id));
			if (ownedIds.size > 0) await task(tx, ownedIds);
			return ownedIds;
		});
	} catch (error) {
		try {
			await releaseDbOutboxJobs(db, jobs, error);
		} catch (releaseError) {
			throw new AggregateError([error, releaseError], 'Outbox execution and claim release failed', {
				cause: releaseError,
			});
		}
		throw error;
	}
}

/**
 * inline の引継ぎ後も、fanout/antenna は queue 受理ではなく処理終了まで待つ。
 * 期限までに成功も失敗も確認できなければ unconfirmed を返す。行は残るので、処理は worker が続ける。
 */
export async function waitForDbOutboxJob(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	outboxId: string,
	timeoutMs = EXECUTION_WAIT_TIMEOUT_MS,
): Promise<'completed' | 'unconfirmed'> {
	const expiry = new AbortController();
	const timer = setTimeout(() => expiry.abort(), timeoutMs);
	const expired = new Promise<'unconfirmed'>((resolve) => {
		expiry.signal.addEventListener('abort', () => resolve('unconfirmed'), { once: true });
	});
	const poll = async (): Promise<'completed' | 'unconfirmed'> => {
		let interval = EXECUTION_POLL_INITIAL_MS;
		while (!expiry.signal.aborted) {
			const row = await fetchQueueOutboxByIdFromDatabase(db, outboxId);
			if (expiry.signal.aborted) break;
			if (row == null) throw new Error(`Queue outbox execution outcome is unavailable: ${outboxId}`);
			if (row.state === 'deadLetter') {
				throw new Error(row.lastError?.message ?? 'Queue outbox job is dead-lettered');
			}
			if (row.state === 'completed') {
				await db.delete(queueOutbox).where(and(eq(queueOutbox.id, outboxId), eq(queueOutbox.state, 'completed')));
				return 'completed';
			}
			const job = await dbQueue.getJob(row.externalJobId ?? `outbox-${outboxId}`);
			if (expiry.signal.aborted) break;
			if ((await job?.getState()) === 'failed') throw new Error(job?.failedReason ?? 'Queue outbox job failed');
			await sleep(interval, undefined, { signal: expiry.signal }).catch(() => {});
			interval = Math.min(interval * 2, EXECUTION_POLL_MAX_MS);
		}
		return 'unconfirmed';
	};
	try {
		// queue や DB が応答しない間は poll が進まないので、期限は poll の外で数える。
		// 期限後に応答が届いても、poll は次の問い合わせやタイマーを始めない。
		return await Promise.race([poll(), expired]);
	} finally {
		clearTimeout(timer);
	}
}

/** 予定ごとの今の状態。行が無い予定は含めない。 */
export async function fetchQueueOutboxStatesFromDatabase(
	db: MiDrizzleDatabase,
	outboxIds: string[],
): Promise<Map<string, QueueOutboxRow['state']>> {
	const rows = await db
		.select({ id: queueOutbox.id, state: queueOutbox.state })
		.from(queueOutbox)
		.where(inArray(queueOutbox.id, outboxIds));
	return new Map(rows.map(({ id, state }) => [id, state]));
}

/** SQL の実行結果は Bull の retention・管理操作とは独立に確定する。 */
export async function runQueuedDbOutboxJob(
	db: MiDrizzleDatabase,
	jobId: string,
	task: (db: MiDrizzleDatabase, data: unknown) => Promise<void>,
	finalAttempt: boolean,
): Promise<void> {
	const outboxId = jobId.slice('outbox-'.length);
	try {
		await db.transaction(async (transaction) => {
			const tx = transaction as MiDrizzleDatabase;
			const [row] = await tx.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId)).for('update');
			if (row == null || row.state === 'completed') return;
			if (!awaitsDbExecution(row)) throw new Error('Queue outbox execution payload does not match');
			if (row.state === 'deadLetter') throw new Error(row.lastError?.message ?? 'Queue outbox job is dead-lettered');
			// 古い失敗の行を、task が取る順番のロックより先にロックする。再試行と同じ順にして、デッドロックさせない。
			await discardOutdatedFailures(tx, row);
			await task(tx, row.data);
			if (!hasExecutionWaiter(row)) {
				await tx.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
				return;
			}
			await tx
				.update(queueOutbox)
				.set({
					state: 'completed',
					availableAt: new Date(Date.now() + EXECUTION_OUTCOME_TTL_MS),
					leaseToken: null,
					leaseExpiresAt: null,
					lastError: null,
					updatedAt: new Date(),
					revision: sql`${queueOutbox.revision} + 1`,
				})
				.where(eq(queueOutbox.id, outboxId));
		});
	} catch (error) {
		await db
			.update(queueOutbox)
			.set({
				...(finalAttempt
					? {
							state: 'deadLetter' as const,
							deadLetterReason: 'deliveryFailed' as const,
							leaseToken: null,
							leaseExpiresAt: null,
						}
					: {}),
				lastError: errorDetails(error),
				updatedAt: new Date(),
				revision: sql`${queueOutbox.revision} + 1`,
			})
			.where(
				and(
					eq(queueOutbox.id, outboxId),
					inArray(queueOutbox.state, ['ready', 'publishing', 'published', 'reconciling']),
				),
			);
		throw error;
	}
}

export async function enqueueDeliverJobInOutbox(
	db: MiDrizzleDatabase,
	job: DeliverJobInput,
	options: {
		coordinatorId?: string;
		/**
		 * 同じ相手への順番を守る操作 (フォローと解除など) に共通の値。前の操作の配送が終わってから次を送る。
		 * 状態を変える transaction で、対象の行をロックした後に登録する。
		 */
		orderingKey?: string;
	} = {},
): Promise<string> {
	const id = genId();
	if (options.orderingKey != null) await lockOrderingKey(db, options.orderingKey);
	await db.insert(queueOutbox).values({
		id,
		queue: QUEUE.DELIVER,
		name: 'deliver',
		kind: 'job',
		coordinatorId: options.coordinatorId,
		...(options.orderingKey == null
			? {}
			: {
					orderingKey: options.orderingKey,
					orderingSequence: nextOrderingSequence,
					orderingSubject: orderingSubjectOf(job.data.content),
				}),
		data: { name: job.name, data: job.data },
		opts: job.opts ?? {},
		externalJobId: `outbox-${id}`,
	});
	return id;
}

/*
 * 同じ orderingKey の配送は、次の規則で送る。
 * 1. 番号は、キーをロックして末尾に付ける。古い番号の行は減るだけなので、先頭かどうかの判定は後から覆らない。
 * 2. 発行するのは、失敗が確定した行を除いて先頭の行だけ。
 * 3. 対象が同じ新しい行があれば、古い行は発行も再試行もせずに消す。発行済みのジョブも、送信を始める前に確かめる。
 * 4. 失敗が確定した行の再試行は、新しい行と食い違うならしない。後ろに終わっていない行があれば、末尾に並び直す。
 * 5. リクエストを送る直前に、ジョブのロックを延長してから、行が残っていて新しい行がないことを確かめる。
 *    3 の削除はロックがある間は待つので、確かめた後に登録された行が、送信中の行を追い越すことはない。
 *
 * 1 回の変更を多くの宛先へ送るときは、相手のサーバーごとに順番を守る。キーの「#」より後ろがサーバー (宛先ごとなら inbox) を表す。
 * 相手は、共有 inbox と個別の inbox のどちらに届いても同じデータを変えるので、inbox ごとに分けると、宛先が
 * 切り替わったときに順番を守れない。同じ変更の行は番号も同じにして、互いに待たせず、置き換えもしない。
 * ピン留めだけは、宛先ごとに順番を守る。途中の操作を省けないので、サーバーごとにすると、1 つの宛先の再試行が
 * 終わるまで、同じサーバーのほかの宛先にも次の操作を送れない。
 * 宛先の数だけロックを取ると PostgreSQL のロック表を使い切るので、「#」より前が同じキーは 1 つのロックを共有する。
 */
const nextOrderingSequence = sql`nextval(${queueOutboxOrderingSequence.seqName}::regclass)`;

async function lockOrderingKey(db: MiDrizzleDatabase, orderingKey: string): Promise<void> {
	await acquireAdvisoryTransactionLockInDatabase(db, 'queue-outbox-ordering', orderingKey.split('#', 1)[0]!);
}

/** 古い配送を今から送ると、新しい配送が相手に伝える結果を変えてしまうか。 */
function isOutdatedBy(older: QueueOutboxRow, newer: QueueOutboxRow): boolean {
	return (
		(older.orderingSubject != null && older.orderingSubject === newer.orderingSubject) ||
		cancelsRelation(older) !== cancelsRelation(newer) ||
		(pinnedNoteOf(older) != null && pinnedNoteOf(older) === pinnedNoteOf(newer))
	);
}

/**
 * ピン留めの追加 (Add) と解除 (Remove) の対象の投稿。宛先ごとの配送を作る前の仕事でも同じ。ほかの活動なら null。
 * 相手のピン留めには上限があり、途中の解除を省くと次の追加が入らないので、対象を orderingSubject にして
 * 古い操作を省くことはせず、失敗が確定した操作の再試行だけを、同じ投稿の新しい操作と比べて断る。
 */
function pinnedNoteOf(row: QueueOutboxRow): string | null {
	const activity: unknown =
		row.name === 'broadcastActivity'
			? parseBroadcastActivityData(row.data)?.activity
			: JSON.parse(parseDeliverOutboxJob(row)?.data.content ?? 'null');
	return isRecord(activity) &&
		(activity['type'] === 'Add' || activity['type'] === 'Remove') &&
		typeof activity['object'] === 'string'
		? activity['object']
		: null;
}

/** 関係を取り消す活動 (Undo、Reject) の配送か。そうでなければ、関係を作る活動 (Follow、Accept、Block)。 */
function cancelsRelation(row: QueueOutboxRow): boolean {
	const activity: unknown = JSON.parse(parseDeliverOutboxJob(row)?.data.content ?? 'null');
	return isRecord(activity) && (activity['type'] === 'Undo' || activity['type'] === 'Reject');
}

/** 操作の対象になる元の活動の ID。Follow と、それを指す Undo・Accept・Reject は同じ値になる。 */
function orderingSubjectOf(content: string): string | null {
	const activity: unknown = JSON.parse(content);
	if (!isRecord(activity)) return null;
	const target = isRecord(activity['object']) ? activity['object'] : activity;
	return typeof target['id'] === 'string' ? target['id'] : null;
}

/** 1 回の変更を伝える配送を、相手のサーバー (または inbox) ごとに順番を守る行として登録する。同じ orderingGroup の配送だけが、互いに順番を持つ。 */
export async function enqueueOrderedDeliverJobsInOutbox(
	db: MiDrizzleDatabase,
	jobs: DeliverJobInput[],
	orderingGroup: string,
	orderingUnit: 'server' | 'inbox' = 'server',
): Promise<void> {
	if (jobs.length === 0) return;
	await lockOrderingKey(db, orderingGroup);
	const orderingSubject = orderingSubjectOf(jobs[0]!.data.content);
	const { rows } = await db.execute<{ sequence: string }>(sql`SELECT ${nextOrderingSequence}::text AS sequence`);
	const orderingSequence = sql`${rows[0]!.sequence}::bigint`;
	for (let index = 0; index < jobs.length; index += 250) {
		await db.insert(queueOutbox).values(
			jobs.slice(index, index + 250).map((job) => {
				const id = genId();
				return {
					id,
					queue: QUEUE.DELIVER,
					name: 'deliver',
					kind: 'job' as const,
					orderingKey: `${orderingGroup}#${createHash('sha256')
						.update(orderingUnit === 'inbox' ? job.data.to : new URL(job.data.to).host)
						.digest('hex')
						.slice(0, 32)}`,
					orderingSequence,
					orderingSubject,
					data: { name: job.name, data: job.data },
					opts: job.opts ?? {},
					externalJobId: `outbox-${id}`,
				};
			}),
		);
	}
}

export async function enqueueDeliverJobsInOutbox(
	db: MiDrizzleDatabase,
	jobs: DeliverJobInput[],
	coordinatorId: string,
): Promise<string[]> {
	const rows = jobs.map((job) => {
		const id = genId();
		return {
			id,
			queue: QUEUE.DELIVER,
			name: 'deliver',
			kind: 'job' as const,
			coordinatorId,
			data: { name: job.name, data: job.data },
			opts: job.opts ?? {},
			externalJobId: `outbox-${id}`,
		};
	});
	for (let index = 0; index < rows.length; index += 250) {
		await db.insert(queueOutbox).values(rows.slice(index, index + 250));
	}
	return rows.map((row) => row.id);
}

export async function enqueueAccountDeleteCoordinatorInOutbox(
	db: MiDrizzleDatabase,
	data: DbJobMap['deleteAccount'],
	opts: Pick<Bull.BulkJobOptions, 'removeOnComplete' | 'removeOnFail'>,
): Promise<string> {
	const id = genId();
	await db.insert(queueOutbox).values({
		id,
		queue: QUEUE.DB,
		name: 'deleteAccount',
		kind: 'accountDeleteCoordinator',
		data,
		opts,
		externalJobId: `outbox-${id}`,
	});
	return id;
}

// 即時発行は接続を 1 本ずつ使うので、キューの応答が遅いときに接続を使い切らない数に抑える。
const MAX_EAGER_PUBLICATIONS = 4;
let eagerPublications = 0;

/**
 * 確定済みの行の発行を、応答を待たせずに始める。枠が空いていなければ何もしない (待たせると、キューの応答が
 * 遅い間に際限なくたまる)。発行しなかった行と失敗した行は SQL に残り、ポーリングが発行する。
 */
export function publishAfterCommit(label: string, publish: () => Promise<unknown>): void {
	if (eagerPublications >= MAX_EAGER_PUBLICATIONS) return;
	eagerPublications++;
	trackPromise(
		(async () => {
			try {
				await publish();
			} catch (error) {
				console.error(`Failed to eagerly publish ${label}`, error);
			} finally {
				eagerPublications--;
			}
		})(),
	);
}

export type DeliveryEnqueuer = (job: DeliverJobInput | null, options?: { orderingKey?: string }) => Promise<void>;

/**
 * 状態の変更と、それを相手に伝える配送の予定を、同じ transaction で確定する。
 * `deps.db` には transaction ではない接続を渡す。確定前の行は発行できない。
 */
export async function commitWithDeliveries<T>(
	deps: { db: MiDrizzleDatabase; deliverQueue: DeliverQueue },
	task: (db: MiDrizzleDatabase, enqueueDelivery: DeliveryEnqueuer) => Promise<T>,
): Promise<T> {
	const outboxIds: string[] = [];
	const result = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		return await task(tx, async (job, options) => {
			if (job != null) outboxIds.push(await enqueueDeliverJobInOutbox(tx, job, options));
		});
	});
	if (outboxIds.length > 0) {
		publishAfterCommit(`deliveries ${outboxIds.join(', ')}`, async () => {
			for (const outboxId of outboxIds) {
				const { rows, leaseToken } = await claimReadyRows(deps.db, outboxId);
				await publishClaimedDeliverRows(deps.db, deps.deliverQueue, rows, leaseToken);
			}
		});
	}
	return result;
}

/** 保存済みの DB ジョブを、queue を通さずこのプロセスで実行する。他が先に取得していれば何もしない。 */
export async function runDbOutboxJobEagerly(
	db: MiDrizzleDatabase,
	outboxId: string,
	task: (db: MiDrizzleDatabase, data: unknown) => Promise<void>,
): Promise<void> {
	const { rows, leaseToken } = await claimReadyRows(db, outboxId);
	const [row] = rows;
	if (row == null) return;
	await runInlineDbOutboxJobs(db, [{ outboxId, leaseToken }], async (tx) => {
		await discardOutdatedFailures(tx, row);
		await task(tx, row.data);
	});
}

const RESERVATION_MS = 2 * 60_000;

async function setOutboxAvailability(db: MiDrizzleDatabase, outboxId: string, delayMs: number): Promise<void> {
	await db
		.update(queueOutbox)
		.set({ availableAt: sql`CURRENT_TIMESTAMP + make_interval(secs => ${delayMs / 1000})` })
		.where(and(eq(queueOutbox.id, outboxId), eq(queueOutbox.state, 'ready')));
}

/** 予定を保存した transaction の中で呼ぶ。このプロセスがその場で実行する間、キューに発行させない。 */
export async function reserveDbOutboxJob(db: MiDrizzleDatabase, outboxId: string): Promise<void> {
	await setOutboxAvailability(db, outboxId, RESERVATION_MS);
}

/**
 * reserveDbOutboxJob で確保した予定をその場で実行し、成功したら消す。失敗したら、すぐにキューが再実行できるようにする。
 * このプロセスが止まると確保を延ばせなくなり、RESERVATION_MS の後にキューが再実行する。
 */
export async function runReservedDbOutboxJob(
	db: MiDrizzleDatabase,
	outboxId: string,
	task: () => Promise<void>,
): Promise<void> {
	const renewal = setInterval(() => {
		void reserveDbOutboxJob(db, outboxId).catch(() => {});
	}, RESERVATION_MS / 4);
	try {
		await task();
		await db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
	} catch (error) {
		console.error(`Failed to run outbox ${outboxId} inline`, error);
		clearInterval(renewal);
		await setOutboxAvailability(db, outboxId, 0).catch(() => {});
	} finally {
		clearInterval(renewal);
	}
}

/**
 * キューが渡した予定を、接続を確保し続けずに実行し、成功したら消す。同じ予定を同時に動かさないことは、キューのジョブのロックで守る。
 * すべての試行が失敗すると、発行済みの行の照合が失敗を確定する。
 */
export async function runDbOutboxJobWithoutTransaction(
	db: MiDrizzleDatabase,
	jobId: string,
	task: () => Promise<void>,
): Promise<void> {
	const outboxId = jobId.slice('outbox-'.length);
	const row = await fetchQueueOutboxByIdFromDatabase(db, outboxId);
	if (row == null) return;
	if (row.state === 'deadLetter') throw new Error(row.lastError?.message ?? 'Queue outbox job is dead-lettered');
	await task();
	await db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
}

export async function publishDbOutboxRowEagerly(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	outboxId: string,
): Promise<void> {
	try {
		const { rows, leaseToken } = await claimReadyRows(db, outboxId);
		await publishClaimedDbRows(db, dbQueue, rows, leaseToken);
	} catch (error) {
		// 投稿・削除の transaction は確定済み。SQL に残る行はポーリングで回復する。
		console.error(`Failed to eagerly publish outbox ${outboxId}`, error);
	}
}

type ClaimedRows = {
	rows: QueueOutboxRow[];
	leaseToken: string;
};

async function claimReadyRows(db: MiDrizzleDatabase, outboxId?: string): Promise<ClaimedRows> {
	const now = new Date();
	const leaseToken = genId();
	const candidates = db.$with('ready_candidates').as(
		db
			.select()
			.from(queueOutbox)
			// availableAt のデフォルト値と同じ DB 時計で判定し、JS のミリ秒丸めや時計差で即時発行を遅らせない。
			.where(
				and(
					outboxId == null ? undefined : eq(queueOutbox.id, outboxId),
					sql`(
			(${queueOutbox.state} = 'ready' AND ${queueOutbox.availableAt} <= CURRENT_TIMESTAMP)
			OR (${queueOutbox.state} = 'publishing' AND ${queueOutbox.leaseExpiresAt} <= ${now})
		) AND (
			${queueOutbox.kind} <> 'accountDeleteCoordinator'
			OR NOT EXISTS (
				SELECT 1 FROM "queue_outbox" AS child
				WHERE child."coordinatorId" = ${queueOutbox.id}
			)
		) AND (
			${queueOutbox.orderingKey} IS NULL
			OR NOT EXISTS (
				SELECT 1 FROM "queue_outbox" AS sibling
				WHERE sibling."orderingKey" = ${queueOutbox.orderingKey} AND (
					(sibling."orderingSequence" < ${queueOutbox.orderingSequence} AND sibling."state" <> 'deadLetter')
					OR (
						sibling."orderingSequence" > ${queueOutbox.orderingSequence}
						AND sibling."orderingSubject" = ${queueOutbox.orderingSubject}
					)
				)
			)
		)`,
				),
			)
			.orderBy(queueOutbox.createdAt)
			.limit(READY_BATCH_SIZE)
			.for('update', { skipLocked: true }),
	);
	const claimed = db.$with('ready_claimed').as(
		db
			.update(queueOutbox)
			.set({
				state: 'publishing',
				leaseToken,
				leaseExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
				updatedAt: now,
				revision: sql`${queueOutbox.revision} + 1`,
			})
			.where(inArray(queueOutbox.id, db.select({ id: candidates.id }).from(candidates)))
			.returning({ id: queueOutbox.id }),
	);
	// ロック付き候補 CTE は更新完了まで保持される。返す payload は更新前の候補から取り、再取得しない。
	const rows = await db
		.with(candidates, claimed)
		.select()
		.from(candidates)
		.where(inArray(candidates.id, db.select({ id: claimed.id }).from(claimed)))
		.orderBy(candidates.createdAt);
	return { rows, leaseToken };
}

async function claimPublishedRows(db: MiDrizzleDatabase): Promise<ClaimedRows> {
	const now = new Date();
	const leaseToken = genId();
	const selectCandidates = (queue: string) =>
		db
			.select()
			.from(queueOutbox)
			.where(sql`
			${queueOutbox.queue} = ${queue} AND (
				(${queueOutbox.state} = 'published' AND ${queueOutbox.availableAt} <= ${now})
				OR (${queueOutbox.state} = 'reconciling' AND ${queueOutbox.leaseExpiresAt} <= ${now})
			)
		`)
			.orderBy(queueOutbox.availableAt, queueOutbox.createdAt)
			.limit(RECONCILE_BATCH_SIZE)
			.for('update', { skipLocked: true });
	// 各 queue の上限を独立に適用し、一方の滞留で他方の再調停を飢餓状態にしない。
	const deliveryCandidates = db.$with('delivery_candidates').as(selectCandidates(QUEUE.DELIVER));
	const dbCandidates = db.$with('db_candidates').as(selectCandidates(QUEUE.DB));
	const candidates = db
		.$with('published_candidates')
		.as(db.select().from(deliveryCandidates).unionAll(db.select().from(dbCandidates)));
	const claimed = db.$with('published_claimed').as(
		db
			.update(queueOutbox)
			.set({
				state: 'reconciling',
				leaseToken,
				leaseExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
				updatedAt: now,
				revision: sql`${queueOutbox.revision} + 1`,
			})
			.where(inArray(queueOutbox.id, db.select({ id: candidates.id }).from(candidates)))
			.returning({ id: queueOutbox.id }),
	);
	// データ変更 CTE は参照されなくても完走する。completed の削除と claim の対象状態は交差しない。
	const expired = db
		.$with('expired_outcomes')
		.as(db.delete(queueOutbox).where(and(eq(queueOutbox.state, 'completed'), lt(queueOutbox.availableAt, now))));
	const rows = await db
		.with(deliveryCandidates, dbCandidates, candidates, claimed, expired)
		.select()
		.from(candidates)
		.where(inArray(candidates.id, db.select({ id: claimed.id }).from(claimed)))
		.orderBy(candidates.availableAt, candidates.createdAt);
	return { rows, leaseToken };
}

function claimedWhere(ids: string[], state: 'publishing' | 'reconciling', leaseToken: string) {
	return and(inArray(queueOutbox.id, ids), eq(queueOutbox.state, state), eq(queueOutbox.leaseToken, leaseToken));
}

/**
 * リース期限は他の実行者が取得できる時刻であり、実行中の排他は行ロックが担う。
 * 待機後は必ず token/state を再確認する。同じ token の期限超過はロック取得で再取得し、
 * 引継ぎ済みの古い実行者には副作用も完了更新も許さない。強制停止では SQL が rollback される。
 */
async function withOutboxClaim(
	db: MiDrizzleDatabase,
	ids: string[],
	state: 'publishing' | 'reconciling',
	leaseToken: string,
	task: (tx: MiDrizzleDatabase, rows: QueueOutboxRow[]) => Promise<void>,
): Promise<number> {
	if (ids.length === 0) return 0;
	return await db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const rows = await tx
			.select()
			.from(queueOutbox)
			.where(claimedWhere(ids, state, leaseToken))
			.orderBy(queueOutbox.id)
			.for('update');
		if (rows.length === 0) return 0;
		await task(tx, rows);
		return rows.length;
	});
}

async function publishClaimedDbRows(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	rows: QueueOutboxRow[],
	leaseToken: string,
): Promise<number> {
	const ids = rows.map((row) => row.id);
	try {
		return await withOutboxClaim(db, ids, 'publishing', leaseToken, async (tx, owned) => {
			const jobs: DbJobBulkInput[] = [];
			const validIds: string[] = [];
			const executionIds: string[] = [];
			const invalidIds: string[] = [];
			for (const row of owned) {
				const job = parseDbOutboxJob(row);
				if (job == null) {
					invalidIds.push(row.id);
				} else {
					jobs.push(job);
					if (awaitsDbExecution(row)) executionIds.push(row.id);
					else validIds.push(row.id);
				}
			}
			await markDeadLetter(tx, invalidIds, 'publishing', leaseToken, 'invalidPayload', {
				message: 'Queue outbox payload is invalid',
			});
			if (jobs.length === 0) return;
			await addDbJobs(dbQueue, jobs);
			// 通常の DB job は受理まで。awaitsDbExecution のジョブは実行確認まで SQL を保持する。
			if (validIds.length > 0) await tx.delete(queueOutbox).where(claimedWhere(validIds, 'publishing', leaseToken));
			if (executionIds.length > 0) {
				await tx
					.update(queueOutbox)
					.set({
						state: 'published',
						availableAt: new Date(Date.now() + 1000),
						leaseToken: null,
						leaseExpiresAt: null,
						lastError: null,
						updatedAt: new Date(),
						revision: sql`${queueOutbox.revision} + 1`,
					})
					.where(claimedWhere(executionIds, 'publishing', leaseToken));
			}
		});
	} catch (error) {
		await releaseDbOutboxJobs(
			db,
			ids.map((outboxId) => ({ outboxId, leaseToken })),
			error,
			1000,
		);
		return 0;
	}
}

async function markDeadLetter(
	db: MiDrizzleDatabase,
	ids: string[],
	claimedState: 'publishing' | 'reconciling',
	leaseToken: string,
	reason: QueueOutboxDeadLetterReason,
	error: QueueOutboxLastError,
): Promise<void> {
	if (ids.length === 0) {
		return;
	}
	await db
		.update(queueOutbox)
		.set({
			state: 'deadLetter',
			deadLetterReason: reason,
			lastError: error,
			leaseToken: null,
			leaseExpiresAt: null,
			updatedAt: new Date(),
			revision: sql`${queueOutbox.revision} + 1`,
		})
		.where(claimedWhere(ids, claimedState, leaseToken));
}

/** 検査済みの配送行を発行する。発行した件数を返す。 */
async function publishClaimedDeliverRows(
	db: MiDrizzleDatabase,
	deliverQueue: DeliverQueue,
	rows: QueueOutboxRow[],
	leaseToken: string,
): Promise<number> {
	if (rows.length === 0) return 0;
	const ids = rows.map((row) => row.id);
	try {
		return await withOutboxClaim(db, ids, 'publishing', leaseToken, async (tx, owned) => {
			await addDeliverJobs(
				deliverQueue,
				owned.map((row) => parseDeliverOutboxJob(row)!),
			);
			await tx
				.update(queueOutbox)
				.set({
					state: 'published',
					availableAt: new Date(Date.now() + 1000),
					pollIntervalMs: 1000,
					leaseToken: null,
					leaseExpiresAt: null,
					lastError: null,
					updatedAt: new Date(),
					revision: sql`${queueOutbox.revision} + 1`,
				})
				.where(
					claimedWhere(
						owned.map((row) => row.id),
						'publishing',
						leaseToken,
					),
				);
		});
	} catch (error) {
		await releaseDbOutboxJobs(
			db,
			ids.map((outboxId) => ({ outboxId, leaseToken })),
			error,
			1000,
		);
		return 0;
	}
}

/**
 * 同じ対象への新しい操作 (フォローの解除など) に置き換わった配送を取り除き、再試行を待たずに新しい操作を送る。
 * 送信中のジョブはキューのロックで削除できないので、その試行が終わるまで残り、新しい操作の発行も待つ。
 */
async function removeSupersededDeliveries(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	deliverQueue: DeliverQueue,
): Promise<void> {
	// 新しい操作は発行されるまで ready に留まるので、件数の少ない ready の行から探す。
	const older = aliasedTable(queueOutbox, 'older');
	const candidates = await db
		.selectDistinct({ id: older.id })
		.from(queueOutbox)
		.innerJoin(older, eq(older.orderingKey, queueOutbox.orderingKey))
		.where(
			and(
				eq(queueOutbox.state, 'ready'),
				isNotNull(queueOutbox.orderingKey),
				eq(older.orderingSubject, queueOutbox.orderingSubject),
				lt(older.orderingSequence, queueOutbox.orderingSequence),
				sql`(${older.leaseExpiresAt} IS NULL OR ${older.leaseExpiresAt} <= CURRENT_TIMESTAMP)`,
			),
		)
		.limit(READY_BATCH_SIZE);
	if (candidates.length === 0) return;
	await db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const rows = await tx
			.select()
			.from(queueOutbox)
			.where(
				and(
					inArray(
						queueOutbox.id,
						candidates.map((candidate) => candidate.id),
					),
					sql`(${queueOutbox.leaseExpiresAt} IS NULL OR ${queueOutbox.leaseExpiresAt} <= CURRENT_TIMESTAMP)`,
				),
			)
			.for('update', { skipLocked: true });
		// 削除できない間は行を残し、次のポーリングでやり直す。存在しないジョブの削除は成功として返る。
		const removals = await Promise.allSettled(
			rows.map(
				async (row) =>
					await (row.queue === QUEUE.DB ? dbQueue : deliverQueue).remove(outboxJobId(row), { removeChildren: false }),
			),
		);
		const removedIds = rows.flatMap((row, index) => {
			const removal = removals[index]!;
			return removal.status === 'fulfilled' && removal.value === 1 ? [row.id] : [];
		});
		if (removedIds.length > 0) await tx.delete(queueOutbox).where(inArray(queueOutbox.id, removedIds));
	});
}

async function dispatchReadyOutbox(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	deliverQueue: DeliverQueue,
): Promise<number> {
	const { rows, leaseToken } = await claimReadyRows(db);
	if (rows.length === 0) {
		return 0;
	}

	const deliverRows: QueueOutboxRow[] = [];
	const dbRows: { row: QueueOutboxRow; job: DbJobBulkInput }[] = [];
	const invalidIds: string[] = [];
	for (const row of rows) {
		if (row.queue === QUEUE.DELIVER) {
			const job = parseDeliverOutboxJob(row);
			if (job != null) {
				deliverRows.push(row);
				continue;
			}
		} else if (row.queue === QUEUE.DB) {
			const job = parseDbOutboxJob(row);
			if (job != null) {
				dbRows.push({ row, job });
				continue;
			}
		}
		invalidIds.push(row.id);
	}
	await markDeadLetter(db, invalidIds, 'publishing', leaseToken, 'invalidPayload', {
		message: 'Queue outbox payload is invalid',
	});

	let dispatched = await publishClaimedDeliverRows(db, deliverQueue, deliverRows, leaseToken);

	dispatched += await publishClaimedDbRows(
		db,
		dbQueue,
		dbRows.map(({ row }) => row),
		leaseToken,
	);

	return dispatched;
}

async function restorePublishedRows(db: MiDrizzleDatabase, rows: QueueOutboxRow[], leaseToken: string): Promise<void> {
	const grouped = new Map<number, string[]>();
	for (const row of rows) {
		const interval = Math.min(MAX_POLL_INTERVAL_MS, Math.max(1000, row.pollIntervalMs * 2));
		const ids = grouped.get(interval);
		if (ids == null) {
			grouped.set(interval, [row.id]);
		} else {
			ids.push(row.id);
		}
	}
	for (const [interval, ids] of grouped) {
		await db
			.update(queueOutbox)
			.set({
				state: 'published',
				availableAt: new Date(Date.now() + interval),
				pollIntervalMs: interval,
				leaseToken: null,
				leaseExpiresAt: null,
				updatedAt: new Date(),
				revision: sql`${queueOutbox.revision} + 1`,
			})
			.where(claimedWhere(ids, 'reconciling', leaseToken));
	}
}

/**
 * 終わった配送 (届いた、または管理者が破棄した) の行を消し、ジョブの清掃を登録する。
 * それより古い失敗のうち、今から送ると終わった配送と食い違うものも、再試行できないように一緒に消す。
 */
export async function settleDeliveries(db: MiDrizzleDatabase, ids: string[], cleanupDelayMs = 0): Promise<void> {
	if (ids.length === 0) return;
	const settled = await db
		.delete(queueOutbox)
		.where(and(inArray(queueOutbox.id, ids), eq(queueOutbox.queue, QUEUE.DELIVER)))
		.returning();
	for (const row of settled) await discardOutdatedFailures(db, row);
	await enqueueDeliveryQueueCleanupInDatabase(db, settled.map(outboxJobId), cleanupDelayMs);
}

/** 終わった操作より古い失敗のうち、今から実行すると食い違うものを消し、配送ならジョブの清掃を登録する。 */
async function discardOutdatedFailures(db: MiDrizzleDatabase, row: QueueOutboxRow): Promise<void> {
	if (row.orderingKey == null || row.orderingSequence == null) return;
	const failures = await db
		.select()
		.from(queueOutbox)
		.where(
			and(
				eq(queueOutbox.orderingKey, row.orderingKey),
				lt(queueOutbox.orderingSequence, row.orderingSequence),
				eq(queueOutbox.state, 'deadLetter'),
			),
		)
		// 終わった行もこの行も新しい順にロックし、同じ相手の別の行を同時に終わらせてもデッドロックさせない。
		.orderBy(desc(queueOutbox.orderingSequence))
		.for('update');
	const outdated = failures.filter((failure) => isOutdatedBy(failure, row));
	if (outdated.length === 0) return;
	await db.delete(queueOutbox).where(
		inArray(
			queueOutbox.id,
			outdated.map((failure) => failure.id),
		),
	);
	await enqueueDeliveryQueueCleanupInDatabase(
		db,
		outdated.filter((failure) => failure.queue === QUEUE.DELIVER).map(outboxJobId),
	);
}

/**
 * 対象が同じ新しい操作があれば、送っていない古い行を消し、ジョブの清掃を登録する。
 * 相手には何も伝えていないので、settleDeliveries とは違って、ほかの対象の失敗は残す。
 */
async function discardSupersededDelivery(db: MiDrizzleDatabase, id: string): Promise<boolean> {
	return await db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const discarded = await tx
			.delete(queueOutbox)
			.where(
				and(
					eq(queueOutbox.id, id),
					sql`EXISTS (
						SELECT 1 FROM "queue_outbox" AS newer
						WHERE newer."orderingKey" = ${queueOutbox.orderingKey}
							AND newer."orderingSubject" = ${queueOutbox.orderingSubject}
							AND newer."orderingSequence" > ${queueOutbox.orderingSequence}
					)`,
				),
			)
			.returning();
		await enqueueDeliveryQueueCleanupInDatabase(tx, discarded.map(outboxJobId), ACTIVE_JOB_CLEANUP_DELAY_MS);
		return discarded.length > 0;
	});
}

/** 配送のジョブのロックが切れるまでの時間。処理している間は、BullMQ が半分の間隔で延長する。 */
export const DELIVERY_LOCK_MS = 30_000;

function deliveryRight(
	db: MiDrizzleDatabase,
	outboxId: string,
	job: { signal: AbortSignal; extendLock: () => Promise<boolean> },
): DeliveryRight {
	return {
		signal: job.signal,
		confirm: async () => {
			const extendedAt = Date.now();
			let owned: boolean;
			try {
				owned = await job.extendLock();
			} catch (error) {
				throw new DeliveryRightLostError({ cause: error });
			}
			if (!owned) throw new DeliveryRightLostError();
			if (await discardSupersededDelivery(db, outboxId)) return 'skip (superseded)';
			if ((await fetchQueueOutboxByIdFromDatabase(db, outboxId)) == null) return 'skip (already settled)';
			// 確かめている間に止まっていたら、ロックが残っているとは限らない。
			if (Date.now() - extendedAt >= DELIVERY_LOCK_MS / 2) throw new DeliveryRightLostError();
			return null;
		},
	};
}

/**
 * outbox から発行した配送を実行し、終了をジョブの終了より先に SQL へ記録する。
 * 通常の配送の件数制限はキュー全体の終了記録を消すので、キューに残る記録だけでは終わった配送を見分けられない。
 * SQL に記録できなければ、キューの記録から照合する。
 */
export async function runOutboxDelivery(
	db: MiDrizzleDatabase,
	job: {
		id: string;
		attempt: number;
		isFinalError: (error: unknown) => boolean;
		/** ジョブのロックを失うと中断される。 */
		signal: AbortSignal;
		/** ジョブのロックを DELIVERY_LOCK_MS だけ延ばす。失っていれば false を返す。 */
		extendLock: () => Promise<boolean>;
	},
	deliver: (right?: DeliveryRight) => Promise<string>,
	onRecordError: (error: unknown) => void,
): Promise<string> {
	if (!job.id.startsWith('outbox-')) return await deliver();
	const outboxId = job.id.slice('outbox-'.length);
	const record = async (write: () => Promise<unknown>) => {
		try {
			await write();
		} catch (error) {
			onRecordError(error);
		}
	};
	const row = await fetchQueueOutboxByIdFromDatabase(db, outboxId);
	// 記録の後、ジョブが終わる前に止まると、キューが同じジョブをもう一度渡す。送らずに、記録と同じ結果で終える。
	if (row == null) return 'skip (already settled)';
	if (row.state === 'deadLetter') throw new UnrecoverableError(row.lastError?.message ?? 'Delivery failed');
	if (row.orderingKey != null && (await discardSupersededDelivery(db, row.id))) return 'skip (superseded)';
	let result: string;
	try {
		result = await deliver(row.orderingKey == null ? undefined : deliveryRight(db, row.id, job));
	} catch (error) {
		if (!(error instanceof DeliveryRightLostError) && job.isFinalError(error)) {
			await record(
				async () =>
					await db
						.update(queueOutbox)
						.set({
							state: 'deadLetter',
							deadLetterReason: 'deliveryFailed',
							lastError: {
								...errorDetails(error),
								attemptsMade: job.attempt,
								...(error instanceof Error && error.stack != null ? { stacktrace: [error.stack] } : {}),
							},
							leaseToken: null,
							leaseExpiresAt: null,
							updatedAt: new Date(),
							revision: sql`${queueOutbox.revision} + 1`,
						})
						.where(
							and(
								eq(queueOutbox.id, outboxId),
								eq(queueOutbox.queue, QUEUE.DELIVER),
								inArray(queueOutbox.state, ['ready', 'publishing', 'published', 'reconciling']),
							),
						),
			);
		}
		throw error;
	}
	await record(
		async () =>
			await db.transaction(async (transaction) => {
				await settleDeliveries(transaction as MiDrizzleDatabase, [outboxId], ACTIVE_JOB_CLEANUP_DELAY_MS);
			}),
	);
	return result;
}

async function reconcilePublishedDeliveries(
	db: MiDrizzleDatabase,
	deliverQueue: DeliverQueue,
	{ rows, leaseToken }: ClaimedRows,
): Promise<void> {
	if (rows.length === 0) {
		return;
	}

	await withOutboxClaim(
		db,
		rows.map((row) => row.id),
		'reconciling',
		leaseToken,
		async (db, rows) => {
			const validRows: QueueOutboxRow[] = [];
			const invalidIds: string[] = [];
			for (const row of rows) {
				if (parseDeliverOutboxJob(row) == null) {
					invalidIds.push(row.id);
				} else {
					validRows.push(row);
				}
			}
			await markDeadLetter(db, invalidIds, 'reconciling', leaseToken, 'invalidPayload', {
				message: 'Queue outbox payload is invalid',
			});

			const states = await resolveDeliverJobStates(
				deliverQueue,
				validRows.map((row) => outboxJobId(row)),
			);
			const completed: QueueOutboxRow[] = [];
			const failed: QueueOutboxRow[] = [];
			const unknown: QueueOutboxRow[] = [];
			const waiting: QueueOutboxRow[] = [];
			for (const row of validRows) {
				switch (states.get(outboxJobId(row))) {
					case 'completed':
						completed.push(row);
						break;
					case 'failed':
						failed.push(row);
						break;
					case 'unknown':
						unknown.push(row);
						break;
					default:
						waiting.push(row);
				}
			}

			await settleDeliveries(
				db,
				completed.map((row) => row.id),
			);

			for (const row of failed) {
				const job = await deliverQueue.getJob(outboxJobId(row));
				await markDeadLetter(db, [row.id], 'reconciling', leaseToken, 'deliveryFailed', {
					message: job?.failedReason ?? 'Delivery job failed',
					...(job == null ? {} : { attemptsMade: job.attemptsMade }),
					...(job?.stacktrace == null ? {} : { stacktrace: job.stacktrace }),
				});
			}

			if (unknown.length > 0) {
				await db
					.update(queueOutbox)
					.set({
						state: 'ready',
						availableAt: new Date(),
						pollIntervalMs: 1000,
						leaseToken: null,
						leaseExpiresAt: null,
						updatedAt: new Date(),
						revision: sql`${queueOutbox.revision} + 1`,
					})
					.where(
						claimedWhere(
							unknown.map((row) => row.id),
							'reconciling',
							leaseToken,
						),
					);
			}
			await restorePublishedRows(db, waiting, leaseToken);
		},
	);
}

async function reconcilePublishedDbExecutions(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	{ rows, leaseToken }: ClaimedRows,
): Promise<void> {
	if (rows.length === 0) return;
	// queue の応答は、行ロックと接続を持たずに待つ。ジョブの実行は SQL の結果を queue より先に確定するので、
	// 読んだ後に状態が変わっていても、ロック後の token/state の再確認で除かれる。
	const observe = async (row: QueueOutboxRow) => {
		const job = await dbQueue.getJob(outboxJobId(row));
		return { job, state: await job?.getState() };
	};
	const observed = new Map(await Promise.all(rows.map(async (row) => [row.id, await observe(row)] as const)));
	await withOutboxClaim(
		db,
		rows.map((row) => row.id),
		'reconciling',
		leaseToken,
		async (tx, owned) => {
			const waiting: QueueOutboxRow[] = [];
			const republished: string[] = [];
			for (const row of owned) {
				let { job, state } = observed.get(row.id)!;
				// 管理者による再試行は SQL の行を変えずにジョブだけを動かすので、token/state では見分けられない。
				// ほかの行の更新を待つ間に再試行したジョブも失敗として確定しないよう、失敗と読んだ行は判定の直前に読み直す。
				if (state === 'failed') ({ job, state } = await observe(row));
				if (job != null && state === 'failed') {
					await markDeadLetter(tx, [row.id], 'reconciling', leaseToken, 'deliveryFailed', {
						message: job.failedReason || 'DB stage failed',
						attemptsMade: job.attemptsMade,
					});
				} else if (job == null || state === 'unknown' || state === 'completed') {
					// Bull の消失・完了だけでは実行を認めない。SQL 完了がなければ元の payload で再発行する。
					// 引継ぎ先が発行し直したジョブを消さないよう、所有を確かめた後に消す。
					if (state === 'completed') await job?.remove();
					republished.push(row.id);
				} else {
					waiting.push(row);
				}
			}
			if (republished.length > 0) {
				await tx
					.update(queueOutbox)
					.set({
						state: 'ready',
						availableAt: new Date(),
						leaseToken: null,
						leaseExpiresAt: null,
						pollIntervalMs: 1000,
						updatedAt: new Date(),
						revision: sql`${queueOutbox.revision} + 1`,
					})
					.where(claimedWhere(republished, 'reconciling', leaseToken));
			}
			await restorePublishedRows(tx, waiting, leaseToken);
		},
	);
}

export async function dispatchQueueOutbox(
	db: MiDrizzleDatabase,
	dbQueue: DbQueue,
	deliverQueue: DeliverQueue,
): Promise<number> {
	const { rows, leaseToken } = await claimPublishedRows(db);
	await reconcilePublishedDeliveries(db, deliverQueue, {
		rows: rows.filter((row) => row.queue === QUEUE.DELIVER),
		leaseToken,
	});
	await reconcilePublishedDbExecutions(db, dbQueue, {
		rows: rows.filter((row) => row.queue === QUEUE.DB),
		leaseToken,
	});
	await removeSupersededDeliveries(db, dbQueue, deliverQueue);
	return await dispatchReadyOutbox(db, dbQueue, deliverQueue);
}

export async function fetchQueueOutboxStats(db: MiDrizzleDatabase): Promise<{
	pending: number;
	deadLetter: number;
	deliveryFailed: number;
	invalidPayload: number;
	oldestPendingAgeMs: number | null;
}> {
	const [stats] = await db
		.select({
			pending: sql<number>`count(*) FILTER (WHERE ${queueOutbox.state} NOT IN ('deadLetter', 'completed'))::integer`,
			deadLetter: sql<number>`count(*) FILTER (WHERE ${queueOutbox.state} = 'deadLetter')::integer`,
			deliveryFailed: sql<number>`count(*) FILTER (WHERE ${queueOutbox.deadLetterReason} = 'deliveryFailed')::integer`,
			invalidPayload: sql<number>`count(*) FILTER (WHERE ${queueOutbox.deadLetterReason} = 'invalidPayload')::integer`,
			// 生の sql`` で timestamptz を select すると drizzle のカラム変換を通らず文字列のまま返るため、
			// 経過時間の計算自体を SQL 側で済ませて double precision (= pg が number にパースする型) で受ける。
			oldestPendingAgeMs: sql<
				number | null
			>`(extract(epoch from (now() - min(${queueOutbox.createdAt}) FILTER (WHERE ${queueOutbox.state} NOT IN ('deadLetter', 'completed')))) * 1000)::double precision`,
		})
		.from(queueOutbox);
	if (stats == null) {
		throw new Error('Queue outbox aggregate query returned no rows');
	}

	return {
		pending: stats.pending,
		deadLetter: stats.deadLetter,
		deliveryFailed: stats.deliveryFailed,
		invalidPayload: stats.invalidPayload,
		oldestPendingAgeMs: stats.oldestPendingAgeMs == null ? null : Math.max(0, stats.oldestPendingAgeMs),
	};
}

/** 失敗が確定した仕事を、もう一度発行できるようにする。後の操作と食い違う配送なら、何もせず false を返す。 */
export async function retryDeadLetterOutboxInDatabase(
	db: MiDrizzleDatabase,
	id: string,
	revision: number,
): Promise<boolean> {
	return await db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const [row] = await tx
			.select()
			.from(queueOutbox)
			.where(and(eq(queueOutbox.id, id), eq(queueOutbox.state, 'deadLetter'), eq(queueOutbox.revision, revision)))
			.for('update');
		if (row == null) return false;
		let moveToTail = false;
		if (row.orderingKey != null && row.orderingSequence != null) {
			await lockOrderingKey(tx, row.orderingKey);
			const newer = await tx
				.select()
				.from(queueOutbox)
				.where(
					and(eq(queueOutbox.orderingKey, row.orderingKey), gt(queueOutbox.orderingSequence, row.orderingSequence)),
				);
			if (newer.some((other) => isOutdatedBy(row, other))) return false;
			moveToTail = newer.some((other) => other.state !== 'deadLetter');
		}
		await tx
			.update(queueOutbox)
			.set({
				state: 'ready',
				availableAt: new Date(),
				pollIntervalMs: 1000,
				deadLetterReason: null,
				lastError: null,
				leaseToken: null,
				leaseExpiresAt: null,
				updatedAt: new Date(),
				revision: sql`${queueOutbox.revision} + 1`,
				...(moveToTail ? { orderingSequence: nextOrderingSequence } : {}),
			})
			.where(eq(queueOutbox.id, id));
		return true;
	});
}

export async function abandonDeadLetterOutboxInDatabase(
	db: MiDrizzleDatabase,
	id: string,
	revision: number,
): Promise<boolean> {
	return await db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const [row] = await tx
			.delete(queueOutbox)
			.where(and(eq(queueOutbox.id, id), eq(queueOutbox.state, 'deadLetter'), eq(queueOutbox.revision, revision)))
			.returning();
		if (row == null) return false;
		await discardOutdatedFailures(tx, row);
		return true;
	});
}

/**
 * id (時系列順) の降順で返す。updatedAt 順にすると retry/abandon のたびに並びが変わって
 * ページングが成り立たなくなるうえ、古いデッドレターに到達できなくなる。
 */
export async function listDeadLetterQueueOutboxFromDatabase(
	db: MiDrizzleDatabase,
	limit: number,
	untilId?: string,
): Promise<QueueOutboxRow[]> {
	return await db
		.select()
		.from(queueOutbox)
		.where(and(eq(queueOutbox.state, 'deadLetter'), untilId == null ? undefined : lt(queueOutbox.id, untilId)))
		.orderBy(desc(queueOutbox.id))
		.limit(limit);
}

export async function fetchQueueOutboxByIdFromDatabase(
	db: MiDrizzleDatabase,
	id: string,
): Promise<QueueOutboxRow | null> {
	const [row] = await db.select().from(queueOutbox).where(eq(queueOutbox.id, id)).limit(1);
	return row ?? null;
}
