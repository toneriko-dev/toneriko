/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import type { DeliverJobBulkInput } from '@/core/queue/types.js';
import type { DeliverQueue } from '@/core/queue/queues.js';
import { retryQueueOutboxDeadLetter } from '@/core/queue/queue-admin-logic.js';
import { dispatchQueueOutbox, enqueueDeliverJobInOutbox, runOutboxDelivery } from '@/core/queue/queue-outbox-store.js';
import type { IActivity } from '@/core/activitypub/type.js';
import { deliveryQueueCleanup } from '@/db/schema/delivery-queue-cleanup.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { genId } from '@/misc/id/gen-id.js';

type JobState = 'waiting' | 'completed' | 'failed';

/** 配送キューの代わり。ジョブの状態だけを持ち、実行はテストが進める。 */
class ScriptedDeliverQueue {
	readonly jobs = new Map<string, JobState>();
	/** false の間は、ジョブの削除だけが失敗する。 */
	removable = true;

	async addBulk(jobs: DeliverJobBulkInput[]): Promise<void> {
		// 同じ ID のジョブが残っていれば、実体と同じく何もしない。
		for (const { opts } of jobs) if (!this.jobs.has(opts!.jobId!)) this.jobs.set(opts!.jobId!, 'waiting');
	}

	async remove(id: string): Promise<number> {
		if (!this.removable) throw new Error('unavailable');
		this.jobs.delete(id);
		return 1;
	}

	async getJob(id: string) {
		const state = this.jobs.get(id);
		if (state == null) return undefined;
		return {
			getState: async () => state,
			remove: async () => await this.remove(id),
			failedReason: 'failed',
			attemptsMade: 1,
			stacktrace: [],
		};
	}

	toKey(key: string): string {
		return key;
	}

	getBackend() {
		const replies: [null, number | null][] = [];
		const pipeline = {
			exists: (id: string) => replies.push([null, this.jobs.has(id) ? 1 : 0]),
			zscore: (state: string, id: string) => replies.push([null, this.jobs.get(id) === state ? 1 : null]),
			exec: async () => replies,
		};
		return { client: Promise.resolve({ pipeline: () => pipeline }) };
	}
}

type ActivityType = 'Follow' | 'Undo' | 'Accept' | 'Reject';
type Operation = readonly [ActivityType, 'A' | 'B'];

/** 2 人の間で起こりうる操作の並び。A と B は、元の Follow。 */
const SEQUENCES: readonly (readonly Operation[])[] = [
	[['Follow', 'A']],
	[
		['Follow', 'A'],
		['Follow', 'A'],
	],
	[
		['Follow', 'A'],
		['Undo', 'A'],
	],
	[
		['Follow', 'A'],
		['Follow', 'A'],
		['Undo', 'A'],
	],
	[
		['Follow', 'A'],
		['Undo', 'A'],
		['Follow', 'B'],
	],
	[
		['Follow', 'A'],
		['Undo', 'A'],
		['Follow', 'B'],
		['Undo', 'B'],
	],
	[
		['Accept', 'A'],
		['Accept', 'B'],
	],
	[
		['Accept', 'A'],
		['Reject', 'A'],
	],
	[
		['Reject', 'A'],
		['Accept', 'B'],
	],
	[
		['Reject', 'A'],
		['Reject', 'B'],
	],
	[
		['Accept', 'A'],
		['Accept', 'B'],
		['Reject', 'B'],
	],
	[
		['Accept', 'A'],
		['Reject', 'A'],
		['Accept', 'B'],
	],
];

/** 1 つの予定に起こる停止と失敗。 */
const FAULTS = [
	'なし',
	'取得した後、キューに登録する前に停止',
	'キューに登録した後、受理を記録する前に停止',
	'送った後、結果を記録する前に停止',
	'届いたことを記録した後、ジョブが終わる前に停止',
	'1 回失敗して、キューが再試行',
	'失敗が確定',
	'失敗の確定を記録した後、ジョブが終わる前に停止',
] as const;
type Fault = (typeof FAULTS)[number];

/** 失敗が確定した予定を、管理者が再試行する時期。 */
const RETRIES = ['しない', 'すぐ', '次の予定が発行中', '後の予定が終わった後'] as const;

/** 操作の確定から次の発行と掃除までの間に、キューに残っているジョブを worker が始めるか。 */
const WORKER_TIMINGS = ['発行と掃除の後', '操作の確定の直後'] as const;

type Scenario = {
	key: string;
	operations: readonly Operation[];
	/** 停止や失敗が起こる予定の位置。 */
	target: number;
	fault: Fault;
	/** 次の操作までに進める段の数。0 ならすべての操作を先に登録する。 */
	gap: number;
	retry: (typeof RETRIES)[number];
	worker: (typeof WORKER_TIMINGS)[number];
	label: string;
	rows: { id: string; activityId: string; type: ActivityType; subject: string }[];
	faulted: boolean;
	failedAt: number | null;
	/** 再試行を受け付けたか。 */
	retried: boolean | null;
	/** 再試行した時点で、後の操作と食い違っていたか。 */
	outdatedAtRetry: boolean;
	/** 送信を始めた予定と、発行中に止まって、始めたかどうかが分からない予定。 */
	attempted: Set<string>;
	received: string[];
	/** 同じ対象への新しい操作が確定した後に、送信を始めた古い操作。 */
	outdated: string[];
};

const isFinalFailure = (fault: Fault) =>
	fault === '失敗が確定' || fault === '失敗の確定を記録した後、ジョブが終わる前に停止';
const cancels = (type: ActivityType) => type === 'Undo' || type === 'Reject';

function listScenarios(): Scenario[] {
	const scenarios: Scenario[] = [];
	for (const operations of SEQUENCES) {
		for (let target = 0; target < operations.length; target++) {
			for (const fault of FAULTS) {
				for (const gap of operations.length === 1 ? [0] : [0, 1, 2, 3]) {
					for (const retry of isFinalFailure(fault) ? RETRIES : (['しない'] as const)) {
						// すべての操作を先に登録するなら、その間に発行済みのジョブはない。
						for (const worker of gap === 0 ? WORKER_TIMINGS.slice(0, 1) : WORKER_TIMINGS) {
							const names = operations.map(([type, subject]) => `${type} ${subject}`).join(' → ');
							scenarios.push({
								key: `follow:${genId()}`,
								operations,
								target,
								fault,
								gap,
								retry,
								worker,
								label: `${names} / ${target + 1} 番目: ${fault} / 間隔 ${gap} / 再試行 ${retry} / worker は${worker}`,
								rows: [],
								faulted: false,
								failedAt: null,
								retried: null,
								outdatedAtRetry: false,
								attempted: new Set(),
								received: [],
								outdated: [],
							});
						}
					}
				}
			}
		}
	}
	return scenarios;
}

const STEPS = 30;

describe('同じ相手への操作の配送は、停止・失敗・再試行がどこで起きても', () => {
	let config: Config;
	let runtime: RuntimeDependencies;
	const queue = new ScriptedDeliverQueue();
	const deliverQueue = queue as unknown as DeliverQueue;
	const scenarios = listScenarios();
	let rows: (typeof queueOutbox.$inferSelect)[];
	let receipts: Set<string>;
	/** 2 件以上の予定を同時に発行していたことがある orderingKey。 */
	const overlapped = new Set<string | null>();

	const jobIdOf = (row: { id: string }) => `outbox-${row.id}`;

	/** 新しい予定が、対象の同じ予定か、逆の結果を伝える予定なら、古い予定はもう要らない。 */
	const isOutdated = ({ rows }: Pick<Scenario, 'rows'>, index: number) =>
		rows
			.slice(index + 1)
			.some(({ type, subject }) => subject === rows[index]!.subject || cancels(type) !== cancels(rows[index]!.type));
	/** 対象が同じ新しい予定があるか。 */
	const isSuperseded = ({ rows }: Scenario, index: number) =>
		rows.slice(index + 1).some(({ subject }) => subject === rows[index]!.subject);

	type Conversation = Pick<Scenario, 'key' | 'operations' | 'rows'>;

	async function enqueue(scenario: Conversation): Promise<void> {
		const [type, name] = scenario.operations[scenario.rows.length]!;
		const subject = `${config.instance.url}/${scenario.key}/${name}`;
		const activityId = type === 'Follow' ? subject : `${subject}/${type}`;
		const content = { type, id: activityId, ...(type === 'Follow' ? {} : { object: { id: subject } }) };
		const inbox = 'https://remote.example/inbox';
		const job = createDeliverJob(config, { id: 'sender' }, content as unknown as IActivity, inbox, false)!;
		const id = await enqueueDeliverJobInOutbox(runtime.db, job, { orderingKey: scenario.key });
		scenario.rows.push({ id, activityId, type, subject });
	}

	/** 発行した直後の停止。保存されている状態を、その位置で止まったときと同じにする。 */
	async function stopWhilePublishing(id: string, registered: boolean): Promise<void> {
		if (!registered) queue.jobs.delete(jobIdOf({ id }));
		await runtime.db
			.update(queueOutbox)
			.set({ state: 'publishing', leaseToken: 'stopped', leaseExpiresAt: new Date(Date.now() + 60_000) })
			.where(eq(queueOutbox.id, id));
	}

	async function runJob(scenario: Scenario, row: Scenario['rows'][number], step: number): Promise<void> {
		const jobId = jobIdOf(row);
		const faulty = scenario.rows.indexOf(row) === scenario.target && !scenario.faulted;
		const fault = faulty ? scenario.fault : 'なし';
		if (faulty) scenario.faulted = true;
		const final = isFinalFailure(fault);
		const fails = final || fault === '1 回失敗して、キューが再試行';
		const stopped = fault === '送った後、結果を記録する前に停止';
		let state: JobState = 'completed';
		try {
			await runOutboxDelivery(
				runtime.db,
				{
					id: jobId,
					attempt: 1,
					isFinalError: () => final,
					signal: new AbortController().signal,
					extendLock: async () => true,
				},
				async (right) => {
					const reason = await right!.confirm();
					if (reason != null) return reason;
					scenario.attempted.add(row.id);
					if (isSuperseded(scenario, scenario.rows.indexOf(row))) scenario.outdated.push(row.activityId);
					if (final) scenario.failedAt = step;
					if (fails) throw new Error('refused');
					scenario.received.push(row.activityId);
					if (stopped) throw new Error('stopped');
					return 'Success';
				},
				(error) => {
					throw error;
				},
			);
		} catch {
			state = (fails && !final) || stopped ? 'waiting' : 'failed';
		}
		if (fault.endsWith('ジョブが終わる前に停止')) state = 'waiting';
		queue.jobs.set(jobId, state);
	}

	async function retry(scenario: Scenario): Promise<void> {
		const { id } = scenario.rows[scenario.target]!;
		const [row] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, id));
		// 送らないまま打ち消された予定は、相手に何も伝えていないので、食い違いの相手にならない。
		const told = scenario.rows.filter(
			(other, index) => index <= scenario.target || scenario.attempted.has(other.id) || !isSuperseded(scenario, index),
		);
		scenario.outdatedAtRetry = isOutdated({ rows: told }, scenario.target);
		// 後の予定が届いて、再試行の対象から外れていることがある。
		scenario.retried =
			row != null &&
			(await retryQueueOutboxDeadLetter({ ...runtime, deliverQueue }, id, row.revision).catch(() => false));
	}

	/** キューで実行を待つジョブを、停止と失敗を挟みながら 1 回ずつ実行する。 */
	async function work(scenario: Scenario, step: number): Promise<void> {
		for (const [index, row] of scenario.rows.entries()) {
			if (queue.jobs.get(jobIdOf(row)) !== 'waiting') continue;
			const { fault, target } = scenario;
			if (index === target && !scenario.faulted && fault.startsWith('取得した後')) {
				scenario.faulted = true;
				await stopWhilePublishing(row.id, false);
				continue;
			}
			if (index === target && !scenario.faulted && fault.startsWith('キューに登録した後')) {
				scenario.faulted = true;
				await stopWhilePublishing(row.id, true);
				continue;
			}
			// 失敗した予定の再試行が、次の予定の発行中の停止と重なる。
			if (
				scenario.retry === '次の予定が発行中' &&
				index > target &&
				scenario.failedAt != null &&
				scenario.retried == null
			) {
				await stopWhilePublishing(row.id, false);
				scenario.attempted.add(row.id);
				await retry(scenario);
				continue;
			}
			await runJob(scenario, row, step);
		}
	}

	/** 各シナリオを、同じデータベースの上で同時に 1 段ずつ進める。 */
	async function each(task: (scenario: Scenario) => Promise<void>): Promise<void> {
		let next = 0;
		await Promise.all(
			Array.from({ length: 16 }, async () => {
				while (next < scenarios.length) await task(scenarios[next++]!);
			}),
		);
	}

	beforeAll(async () => {
		config = loadConfig();
		runtime = await createRuntimeDependencies(config);
		await runtime.db.delete(queueOutbox);

		for (let step = 0; step < STEPS; step++) {
			await each(async (scenario) => {
				const { operations, gap } = scenario;
				const due = gap === 0 ? operations.length : Math.min(operations.length, Math.floor(step / gap) + 1);
				while (scenario.rows.length < due) await enqueue(scenario);
				if (scenario.worker === '操作の確定の直後') await work(scenario, step);
				if (scenario.failedAt == null || scenario.retried != null) return;
				const waited = step - scenario.failedAt;
				if (scenario.retry === 'すぐ' || (scenario.retry === '後の予定が終わった後' && waited > 12))
					await retry(scenario);
			});
			// 期限と待ち時間が過ぎた状態にして、上限の件数ごとの発行を、対象がなくなるまで続ける。
			await runtime.db.update(queueOutbox).set({
				availableAt: sql`CURRENT_TIMESTAMP - interval '1 second'`,
				leaseExpiresAt: sql`CASE WHEN ${queueOutbox.leaseExpiresAt} IS NULL THEN NULL ELSE CURRENT_TIMESTAMP - interval '1 second' END`,
			});
			while ((await dispatchQueueOutbox(runtime.db, runtime.dbQueue, deliverQueue)) > 0);
			const inFlight = await runtime.db
				.select({ key: queueOutbox.orderingKey })
				.from(queueOutbox)
				.where(inArray(queueOutbox.state, ['publishing', 'published', 'reconciling']))
				.groupBy(queueOutbox.orderingKey)
				.having(sql`count(*) > 1`);
			for (const { key } of inFlight) overlapped.add(key);

			await each(async (scenario) => {
				if (scenario.worker === '発行と掃除の後') await work(scenario, step);
			});
		}
		rows = await runtime.db.select().from(queueOutbox);
		receipts = new Set((await runtime.db.select().from(deliveryQueueCleanup)).map(({ jobId }) => jobId));
	}, 120_000);

	afterAll(async () => {
		await runtime.db.delete(queueOutbox);
		await runtime.db.delete(deliveryQueueCleanup);
		await runtime.dispose();
	});

	/** 条件に反したシナリオの説明を返す。 */
	const violations = (broken: (scenario: Scenario) => boolean) => scenarios.filter(broken).map(({ label }) => label);
	const rowOf = (id: string) => rows.find((row) => row.id === id);

	test('起こりうる組み合わせを、すべて通る', () => {
		expect(scenarios.length).toBeGreaterThan(1000);
		// 送る前に打ち消された予定には、停止も失敗も起こらない。
		expect(violations(({ gap, fault, faulted }) => gap === 3 && fault !== 'なし' && !faulted)).toEqual([]);
	});

	test('止まったままの予定を残さない', () => {
		expect(
			violations((scenario) => scenario.rows.some(({ id }) => (rowOf(id)?.state ?? 'deadLetter') !== 'deadLetter')),
		).toEqual([]);
	});

	test('同じ相手への予定は、同時に 1 件しか発行しない', () => {
		expect(violations(({ key }) => overlapped.has(key))).toEqual([]);
	});

	test('最後の操作が、相手にとっても最後になる', () => {
		expect(
			violations((scenario) => {
				const last = scenario.rows.at(-1)!;
				if (rowOf(last.id) != null) return false;
				const received = scenario.received.map((id) => scenario.rows.find((row) => row.activityId === id)!);
				// ID を照合しない相手には、最後に届いた活動の種類がそのまま結果になる。
				if (received.length === 0 || cancels(received.at(-1)!.type) !== cancels(last.type)) return true;
				// ID を照合する相手には、Follow ごとに、最後に届いた活動が結果になる。
				return received.findLast(({ subject }) => subject === last.subject)!.activityId !== last.activityId;
			}),
		).toEqual([]);
	});

	test('後の操作と食い違わない予定は、届くか、管理者が再試行できる失敗として残る', () => {
		expect(
			violations((scenario) =>
				scenario.rows.some(
					({ id, activityId }, index) =>
						!isOutdated(scenario, index) && !scenario.received.includes(activityId) && rowOf(id) == null,
				),
			),
		).toEqual([]);
	});

	test('管理者の再試行は、後の操作と食い違うときだけ断る', () => {
		expect(
			violations((scenario) => {
				if (scenario.failedAt == null || scenario.retried == null) return false;
				if (scenario.retried === scenario.outdatedAtRetry) return true;
				// 受け付けた再試行は、送る前に打ち消されないかぎり届く。
				return (
					scenario.retried &&
					!isSuperseded(scenario, scenario.target) &&
					!scenario.received.includes(scenario.rows[scenario.target]!.activityId)
				);
			}),
		).toEqual([]);
	});

	test('送る前に打ち消した操作は送らない', () => {
		expect(
			violations(({ gap, target, fault, rows, received }) => {
				if (gap !== 0 || (target === 0 && fault !== 'なし')) return false;
				const superseded = rows.slice(1).some(({ subject }) => subject === rows[0]!.subject);
				return superseded && rows[0]!.activityId !== rows[1]!.activityId && received.includes(rows[0]!.activityId);
			}),
		).toEqual([]);
	});

	test('同じ対象への新しい操作が確定した後は、発行済みの古い操作も送り始めない', () => {
		expect(violations(({ outdated }) => outdated.length > 0)).toEqual([]);
	});

	test('結果を記録する前に停止したときのほかは、同じ予定を 2 回送らない', () => {
		expect(
			violations(({ fault, rows, received }) => {
				if (fault === '送った後、結果を記録する前に停止') return false;
				return new Set(rows.map(({ activityId }) => activityId)).size < rows.length
					? received.length > rows.length
					: new Set(received).size < received.length;
			}),
		).toEqual([]);
	});

	test('終わった予定のジョブには、すべて清掃の予定がある', () => {
		expect(
			violations((scenario) =>
				scenario.rows.some((row) => {
					const jobId = jobIdOf(row);
					return queue.jobs.has(jobId) && rowOf(row.id) == null && !receipts.has(jobId);
				}),
			),
		).toEqual([]);
	});

	test('打ち消した予定をキューから外せない間は、どちらの予定も発行せず、外せたら打ち消しだけを発行する', async () => {
		const conversation: Conversation = {
			key: `follow:${genId()}`,
			operations: [
				['Follow', 'A'],
				['Undo', 'A'],
			],
			rows: [],
		};
		await enqueue(conversation);
		await enqueue(conversation);
		const dispatch = async () => {
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, deliverQueue);
			return conversation.rows.filter((row) => queue.jobs.has(jobIdOf(row))).map(({ type }) => type);
		};
		queue.removable = false;
		expect(await dispatch()).toEqual([]);
		queue.removable = true;
		expect(await dispatch()).toEqual(['Undo']);
	});
});
