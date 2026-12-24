/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as Bull from 'bullmq';
import { eq, inArray, sql } from 'drizzle-orm';
import { loadConfig } from '@/config.js';
import { memoizeInRequest, runInRequestScope } from '@/misc/request-scope.js';
import {
	clearQueue,
	removeQueueJob,
	retryQueueJob,
	retryQueueOutboxDeadLetter,
} from '@/core/queue/queue-admin-logic.js';
import {
	createNotePostProcessing,
	NotePostProcessingUnavailableError,
	notePostProcessingConcurrency,
} from '@/core/note/note-post-processing.js';
import {
	dispatchQueueOutbox,
	enqueueAccountDeleteCoordinatorInOutbox,
	enqueueDbJobInOutbox,
	enqueueDeliverJobInOutbox,
	enqueueInlineDbJobInOutbox,
	enqueueInlineDbJobsInOutbox,
	fetchQueueOutboxStats,
	publishDbOutboxRowEagerly,
	releaseDbOutboxJobs,
	runDbOutboxJobWithoutTransaction,
	runInlineDbOutboxJobs,
	runQueuedDbOutboxJob,
	waitForDbOutboxJob,
} from '@/core/queue/queue-outbox-store.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { deliveryQueueCleanup } from '@/db/schema/delivery-queue-cleanup.js';
import { runDeliveryQueueCleanup } from '@/core/queue/delivery-queue-cleanup-store.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { genId } from '@/misc/id/gen-id.js';
import { baseWorkerOptions, QUEUE } from '@/core/queue/const.js';

const waitForNextPoll = async () => await new Promise((resolve) => setTimeout(resolve, 1100));

/**
 * outbox 全体の件数を読む。ずれたときに出所を追えるよう、検査の失敗メッセージに今ある行を添える。
 */
async function readOutboxStats(db: RuntimeDependencies['db']) {
	const stats = await fetchQueueOutboxStats(db);
	const rows = await db
		.select({
			id: queueOutbox.id,
			queue: queueOutbox.queue,
			name: queueOutbox.name,
			kind: queueOutbox.kind,
			state: queueOutbox.state,
			coordinatorId: queueOutbox.coordinatorId,
			leaseToken: queueOutbox.leaseToken,
			availableAt: queueOutbox.availableAt,
			createdAt: queueOutbox.createdAt,
			data: queueOutbox.data,
		})
		.from(queueOutbox);
	const context = `queue_outbox rows: ${JSON.stringify(rows).slice(0, 4000)}`;
	return { stats, context };
}

function deliveryInput(userId: string, host = 'remote.example.test') {
	return {
		name: host,
		data: {
			user: { id: userId },
			content: '{"type":"Delete"}',
			digest: 'SHA-256=test',
			to: `https://${host}/inbox`,
			isSharedInbox: true,
		},
		opts: { attempts: 1, backoff: { type: 'custom' as const } },
	};
}

describe('queue outbox', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		const config = loadConfig();
		config.valkey.jobQueue = {
			...config.valkey.jobQueue,
			prefix: `queue-outbox-test-${process.pid}`,
		};
		runtime = await createRuntimeDependencies(config);
		// このファイルは unit の組が終わってから、別の組として単独で走る (vitest.config.unit.ts)。outbox 全体の件数を
		// 検査するので、先に走ったファイルが後処理の途中で置いていった行を消してから始める。
		await runtime.db.delete(queueOutbox);
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	test('dispatches a committed DB row once with a deterministic job id', async () => {
		const outboxId = await enqueueDbJobInOutbox(
			runtime.db,
			'deleteAccount',
			{
				user: { id: 'queue-outbox-test-user' },
				soft: true,
			},
			{ removeOnComplete: true },
		);

		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);
		expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId))).toHaveLength(0);
		const job = await runtime.dbQueue.getJob(`outbox-${outboxId}`);
		expect(job?.data).toEqual({ user: { id: 'queue-outbox-test-user' }, soft: true });
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
		const { stats, context } = await readOutboxStats(runtime.db);
		expect(stats, context).toEqual({
			pending: 0,
			deadLetter: 0,
			deliveryFailed: 0,
			invalidPayload: 0,
			oldestPendingAgeMs: null,
		});
		await job?.remove();
	});

	test('does not dispatch a DB row while its inline owner holds the lease', async () => {
		const inlineJob = await enqueueInlineDbJobInOutbox(
			runtime.db,
			'deleteAccount',
			{ user: { id: 'queue-outbox-inline-user' }, soft: true },
			{ removeOnComplete: true },
		);
		await runtime.db
			.update(queueOutbox)
			.set({ leaseExpiresAt: new Date(0) })
			.where(eq(queueOutbox.id, inlineJob.outboxId));
		let finishTask!: () => void;
		const taskFinished = new Promise<void>((resolve) => {
			finishTask = resolve;
		});
		let taskStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			taskStarted = resolve;
		});
		const running = runInlineDbOutboxJobs(runtime.db, [inlineJob], async () => {
			taskStarted();
			await taskFinished;
		});

		await started;
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
		expect(await runtime.dbQueue.getJob(`outbox-${inlineJob.outboxId}`)).toBeUndefined();
		finishTask();
		await expect(running).resolves.toEqual(new Set([inlineJob.outboxId]));
		expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, inlineJob.outboxId))).toHaveLength(0);
	});

	test('asyncCommit はその transaction だけ COMMIT で WAL の書き出しを待たない', async () => {
		const setting = async (db: typeof runtime.db) => {
			const rows = (await db.execute(sql`SHOW synchronous_commit`)) as unknown as { synchronous_commit: string }[];
			return rows[0]?.synchronous_commit;
		};
		const enqueue = (id: string) =>
			enqueueInlineDbJobInOutbox(runtime.db, 'deleteAccount', { user: { id }, soft: true }, { removeOnComplete: true });
		const [asyncJob, syncJob] = [await enqueue('queue-outbox-async-commit'), await enqueue('queue-outbox-sync-commit')];

		let insideAsync: string | undefined;
		await runInlineDbOutboxJobs(
			runtime.db,
			[asyncJob],
			async (db) => {
				insideAsync = await setting(db);
			},
			{ asyncCommit: true },
		);
		let insideSync: string | undefined;
		await runInlineDbOutboxJobs(runtime.db, [syncJob], async (db) => {
			insideSync = await setting(db);
		});

		expect(insideAsync).toBe('off');
		expect(insideSync).toBe('on');
		expect(await setting(runtime.db)).toBe('on');
		expect(
			await runtime.db
				.select()
				.from(queueOutbox)
				.where(inArray(queueOutbox.id, [asyncJob.outboxId, syncJob.outboxId])),
		).toHaveLength(0);
	});

	test('a stale inline owner cannot execute or release a replacement lease', async () => {
		const original = await enqueueInlineDbJobInOutbox(
			runtime.db,
			'deleteAccount',
			{ user: { id: 'queue-outbox-stale-owner' }, soft: true },
			{ removeOnComplete: true },
		);
		const replacement = { ...original, leaseToken: genId() };
		await runtime.db
			.update(queueOutbox)
			.set({
				leaseToken: replacement.leaseToken,
				leaseExpiresAt: new Date(0),
			})
			.where(eq(queueOutbox.id, original.outboxId));
		let executions = 0;
		try {
			expect(
				await runInlineDbOutboxJobs(runtime.db, [original], async () => {
					executions++;
				}),
			).toEqual(new Set());
			await releaseDbOutboxJobs(runtime.db, [original], new Error('stale failure'));
			const [owned] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, original.outboxId));
			expect(owned).toMatchObject({ state: 'publishing', leaseToken: replacement.leaseToken, lastError: null });
			expect(
				await runInlineDbOutboxJobs(runtime.db, [replacement], async () => {
					executions++;
				}),
			).toEqual(new Set([replacement.outboxId]));
			expect(executions).toBe(1);
		} finally {
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, original.outboxId));
		}
	});

	test('later inline failure rolls back earlier SQL and releases every owned job for recovery', async () => {
		const jobs = await enqueueInlineDbJobsInOutbox(
			runtime.db,
			'deleteAccount',
			[
				{ user: { id: 'queue-outbox-inline-failure-first' }, soft: true },
				{ user: { id: 'queue-outbox-inline-failure-second' }, soft: true },
			],
			{ removeOnComplete: true },
		);
		let childId: string | undefined;
		try {
			await expect(
				runInlineDbOutboxJobs(runtime.db, jobs, async (db, ownedIds) => {
					for (const job of jobs) {
						if (!ownedIds.has(job.outboxId)) continue;
						if (childId != null) throw new Error('expected inline failure');
						childId = await enqueueDbJobInOutbox(
							db,
							'deleteAccount',
							{ user: { id: 'queue-outbox-rolled-back-child' }, soft: true },
							{ removeOnComplete: true },
						);
					}
				}),
			).rejects.toThrow('expected inline failure');
			expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, childId!))).toEqual([]);
			for (const job of jobs) {
				const [released] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, job.outboxId));
				expect(released).toMatchObject({
					state: 'ready',
					leaseToken: null,
					leaseExpiresAt: null,
					lastError: { message: 'expected inline failure' },
					revision: 1,
				});
			}
			expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(2);
			for (const [index, job] of jobs.entries()) {
				expect((await runtime.dbQueue.getJob(`outbox-${job.outboxId}`))?.data).toEqual({
					user: { id: `queue-outbox-inline-failure-${index === 0 ? 'first' : 'second'}` },
					soft: true,
				});
			}
		} finally {
			for (const job of jobs) await (await runtime.dbQueue.getJob(`outbox-${job.outboxId}`))?.remove();
			await runtime.db.delete(queueOutbox).where(
				inArray(
					queueOutbox.id,
					jobs.map((job) => job.outboxId),
				),
			);
		}
	});

	test('a mixed-owner batch executes only owned inputs in their requested order', async () => {
		const jobs = await Promise.all(
			['first', 'second', 'third'].map(
				async (suffix) =>
					await enqueueInlineDbJobInOutbox(
						runtime.db,
						'deleteAccount',
						{ user: { id: `queue-outbox-mixed-${suffix}` }, soft: true },
						{ removeOnComplete: true },
					),
			),
		);
		const replacement = { ...jobs[1]!, leaseToken: jobs[0]!.leaseToken };
		await runtime.db
			.update(queueOutbox)
			.set({ leaseToken: replacement.leaseToken })
			.where(eq(queueOutbox.id, replacement.outboxId));
		const inputs = [jobs[2]!, jobs[1]!, jobs[0]!];
		const executions: string[] = [];
		try {
			const owned = await runInlineDbOutboxJobs(runtime.db, inputs, async (_db, ownedIds) => {
				for (const job of inputs) {
					if (ownedIds.has(job.outboxId)) executions.push(job.outboxId);
				}
			});
			expect(executions).toEqual([jobs[2]!.outboxId, jobs[0]!.outboxId]);
			expect(owned).toEqual(new Set(executions));
			await releaseDbOutboxJobs(runtime.db, jobs, new Error('stale batch failure'));
			const remaining = await runtime.db
				.select()
				.from(queueOutbox)
				.where(
					inArray(
						queueOutbox.id,
						jobs.map((job) => job.outboxId),
					),
				);
			expect(remaining).toMatchObject([
				{ id: replacement.outboxId, state: 'publishing', leaseToken: replacement.leaseToken, lastError: null },
			]);
		} finally {
			await runtime.db.delete(queueOutbox).where(
				inArray(
					queueOutbox.id,
					jobs.map((job) => job.outboxId),
				),
			);
		}
	});

	test('inline execution and release failures both survive while SQL deletion rolls back', async () => {
		const job = await enqueueInlineDbJobInOutbox(
			runtime.db,
			'deleteAccount',
			{ user: { id: 'queue-outbox-release-failure' }, soft: true },
			{ removeOnComplete: true },
		);
		const executionError = new Error('inline callback failed');
		const releaseError = new Error('release connection failed');
		const release = vi.spyOn(runtime.db, 'update').mockImplementationOnce(() => {
			throw releaseError;
		});
		try {
			const error = await runInlineDbOutboxJobs(runtime.db, [job], async () => {
				throw executionError;
			}).catch((error: unknown) => error);
			expect(error).toBeInstanceOf(AggregateError);
			expect((error as AggregateError).errors).toEqual([executionError, releaseError]);
			expect((error as AggregateError).cause).toBe(releaseError);
			const [remaining] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, job.outboxId));
			expect(remaining).toMatchObject({ state: 'publishing', leaseToken: job.leaseToken, lastError: null });
		} finally {
			release.mockRestore();
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, job.outboxId));
		}
	});

	test('removed accepted fanout is recovered, and a waiter only succeeds after execution', async () => {
		const data = {
			noteId: genId(),
			stage: 'fanout' as const,
			silent: false,
			mentionedUserIds: [],
			reply: null,
			renote: null,
		};
		const outboxId = await enqueueDbJobInOutbox(runtime.db, 'notePostCreate', data, { removeOnComplete: true });
		const marker = `outbox-executed:${outboxId}`;
		let worker: Bull.Worker | undefined;
		try {
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			await removeQueueJob(runtime, 'db', `outbox-${outboxId}`);
			let settled = false;
			const waiting = waitForDbOutboxJob(runtime.db, runtime.dbQueue, outboxId).finally(() => {
				settled = true;
			});
			await delay(75);
			expect(settled).toBe(false);
			expect(await runtime.redis.get(marker)).toBeNull();
			await runtime.db
				.update(queueOutbox)
				.set({ availableAt: new Date(0) })
				.where(eq(queueOutbox.id, outboxId));
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			worker = new Bull.Worker(
				QUEUE.DB,
				async (job) => {
					await runQueuedDbOutboxJob(
						runtime.db,
						job.id!,
						async () => {
							await runtime.redis.set(marker, 'executed');
						},
						true,
					);
				},
				baseWorkerOptions(runtime.config, QUEUE.DB),
			);
			expect(await waiting).toBe('completed');
			expect(await runtime.redis.get(marker)).toBe('executed');
		} finally {
			await worker?.close();
			await (await runtime.dbQueue.getJob(`outbox-${outboxId}`))?.remove();
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
			await runtime.redis.del(marker);
		}
	});

	test('failed retention and admin clean cannot erase the failure or its retry payload', async () => {
		const data = {
			noteId: genId(),
			stage: 'antennas' as const,
			silent: false,
			mentionedUserIds: [],
			reply: null,
			renote: null,
		};
		const outboxId = await enqueueDbJobInOutbox(runtime.db, 'notePostCreate', data, {
			removeOnComplete: true,
			removeOnFail: true,
		});
		let worker = new Bull.Worker(
			QUEUE.DB,
			async (job) => {
				await runQueuedDbOutboxJob(
					runtime.db,
					job.id!,
					async () => {
						throw new Error('antenna execution failed');
					},
					true,
				);
			},
			baseWorkerOptions(runtime.config, QUEUE.DB),
		);
		try {
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			await vi.waitFor(async () => {
				const [row] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId));
				expect(row?.state).toBe('deadLetter');
			});
			await worker.close();
			await clearQueue(runtime, 'db', 'failed');
			await expect(waitForDbOutboxJob(runtime.db, runtime.dbQueue, outboxId)).rejects.toThrow(
				'antenna execution failed',
			);
			const [failed] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId));
			expect(failed?.data).toEqual(data);
			expect(await retryQueueOutboxDeadLetter(runtime, outboxId, failed!.revision)).toBe(true);
			let executedNote: string | undefined;
			worker = new Bull.Worker(
				QUEUE.DB,
				async (job) => {
					await runQueuedDbOutboxJob(
						runtime.db,
						job.id!,
						async () => {
							executedNote = job.data.noteId;
						},
						true,
					);
				},
				baseWorkerOptions(runtime.config, QUEUE.DB),
			);
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			expect(await waitForDbOutboxJob(runtime.db, runtime.dbQueue, outboxId)).toBe('completed');
			expect(executedNote).toBe(data.noteId);
		} finally {
			await worker.close();
			await (await runtime.dbQueue.getJob(`outbox-${outboxId}`))?.remove();
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
		}
	});

	describe('発行済みの DB ジョブの照合', () => {
		async function publishFanout(count = 1) {
			const ids: string[] = [];
			for (let index = 0; index < count; index++) {
				ids.push(
					await enqueueDbJobInOutbox(
						runtime.db,
						'notePostCreate',
						{ noteId: genId(), stage: 'fanout', silent: false, mentionedUserIds: [], reply: null, renote: null },
						{ removeOnComplete: true },
					),
				);
			}
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			await runtime.db
				.update(queueOutbox)
				.set({ availableAt: new Date(0) })
				.where(inArray(queueOutbox.id, ids));
			return ids;
		}

		async function cleanUp(ids: string[]) {
			for (const id of ids) await runtime.dbQueue.remove(`outbox-${id}`);
			await runtime.db.delete(queueOutbox).where(inArray(queueOutbox.id, ids));
		}

		/** 照合による queue の読み取りを止め、再開するまで待たせる。 */
		function pauseQueueRead() {
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const getJob = runtime.dbQueue.getJob.bind(runtime.dbQueue);
			const spy = vi.spyOn(runtime.dbQueue, 'getJob').mockImplementation(async (id) => {
				const job = await getJob(id);
				entered.resolve();
				await resume.promise;
				return job;
			});
			return { entered: entered.promise, resume: resume.resolve, restore: () => spy.mockRestore() };
		}

		test('queue の応答を待つ間もジョブは実行でき、照合は確定した結果を戻さない', async () => {
			const ids = await publishFanout();
			const read = pauseQueueRead();
			let dispatching: Promise<number> | undefined;
			let executing: Promise<void> | undefined;
			try {
				dispatching = dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
				await read.entered;
				executing = runQueuedDbOutboxJob(runtime.db, `outbox-${ids[0]!}`, async () => {}, true);
				expect(await Promise.race([executing.then(() => 'executed'), delay(3000, 'blocked')])).toBe('executed');
				read.resume();
				await dispatching;
				expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, ids[0]!))).toMatchObject([
					{ state: 'completed' },
				]);
			} finally {
				read.resume();
				await Promise.allSettled([dispatching, executing]);
				read.restore();
				await cleanUp(ids);
			}
		});

		const startMoveWorker = (task: () => Promise<void>) =>
			new Bull.Worker(
				QUEUE.DB,
				async (job) => await runDbOutboxJobWithoutTransaction(runtime.db, job.id!, task),
				baseWorkerOptions(runtime.config, QUEUE.DB),
			);

		/** 引っ越しの後続を 2 件失敗させる。最終失敗は SQL に記録されず、照合が確定する。ID 順に返す。 */
		async function failTwoMoves() {
			const enqueueMove = async () =>
				await enqueueDbJobInOutbox(
					runtime.db,
					'accountMove',
					{ srcId: genId(), movedToUri: 'https://remote.example.test/users/1', movePreventUris: [] },
					{ attempts: 1, removeOnComplete: true, removeOnFail: false },
				);
			const ids: [string, string] = [await enqueueMove(), await enqueueMove()];
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			const failing = startMoveWorker(async () => await Promise.reject(new Error('move failed')));
			try {
				await vi.waitFor(async () => {
					for (const id of ids) {
						expect(await (await runtime.dbQueue.getJob(`outbox-${id}`))?.getState()).toBe('failed');
					}
				});
			} finally {
				await failing.close();
			}
			await runtime.db
				.update(queueOutbox)
				.set({ availableAt: new Date(0) })
				.where(inArray(queueOutbox.id, ids));
			return ids;
		}

		/** 再試行した行は発行済みのまま、もう一方は失敗で確定し、再試行したジョブは 1 回実行されて行が消える。 */
		async function expectOnlyRetriedToRun(retried: string, dead: string) {
			const read = async (id: string) => await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, id));
			expect(await read(retried)).toMatchObject([{ state: 'published', deadLetterReason: null }]);
			expect(await read(dead)).toMatchObject([
				{
					state: 'deadLetter',
					deadLetterReason: 'deliveryFailed',
					lastError: { message: 'move failed', attemptsMade: 1 },
				},
			]);
			const task = vi.fn(async () => {});
			const worker = startMoveWorker(task);
			try {
				await vi.waitFor(async () => expect(await read(retried)).toEqual([]));
				expect(task).toHaveBeenCalledOnce();
			} finally {
				await worker.close();
			}
		}

		test('ほかの行の応答を待つ間に管理者が再試行したジョブは、失敗として確定せずに実行する', async () => {
			const ids = await failTwoMoves();
			const [retried, slow] = ids;
			const failureRead = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const getJob = runtime.dbQueue.getJob.bind(runtime.dbQueue);
			const spy = vi.spyOn(runtime.dbQueue, 'getJob').mockImplementation(async (jobId) => {
				const job = await getJob(jobId);
				if (jobId === `outbox-${slow}`) await resume.promise;
				if (jobId === `outbox-${retried}` && job != null) {
					const getState = job.getState.bind(job);
					job.getState = async () => {
						const state = await getState();
						failureRead.resolve();
						return state;
					};
				}
				return job;
			});
			let dispatching: Promise<number> | undefined;
			try {
				dispatching = dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
				await failureRead.promise;
				await retryQueueJob(runtime, 'db', `outbox-${retried}`);
				resume.resolve();
				await dispatching;
				await expectOnlyRetriedToRun(retried, slow);
			} finally {
				resume.resolve();
				await Promise.allSettled([dispatching]);
				spy.mockRestore();
				await cleanUp(ids);
			}
		});

		test('先の行の失敗を確定する間に管理者が再試行したジョブは、失敗として確定せずに実行する', async () => {
			const ids = await failTwoMoves();
			const [dead, retried] = ids;
			const updating = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const transaction = runtime.db.transaction.bind(runtime.db);
			const spy = vi.spyOn(runtime.db, 'transaction').mockImplementation(
				async (task, options) =>
					await transaction(async (tx) => {
						const update = tx.update.bind(tx);
						tx.update = ((table: typeof queueOutbox) => {
							const builder = update(table);
							const set = builder.set.bind(builder);
							builder.set = ((values: Parameters<typeof set>[0]) => {
								const query = set(values);
								if (values.state !== 'deadLetter') return query;
								const where = query.where.bind(query);
								// 先の行の更新だけを止める。後の行は、再開してから判定する。
								query.where = (async (condition: Parameters<typeof where>[0]) => {
									updating.resolve();
									await resume.promise;
									return await where(condition);
								}) as unknown as typeof query.where;
								return query;
							}) as typeof builder.set;
							return builder;
						}) as typeof tx.update;
						return await task(tx);
					}, options),
			);
			let dispatching: Promise<number> | undefined;
			try {
				dispatching = dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
				await updating.promise;
				await retryQueueJob(runtime, 'db', `outbox-${retried}`);
				resume.resolve();
				await dispatching;
				await expectOnlyRetriedToRun(retried, dead);
			} finally {
				resume.resolve();
				await Promise.allSettled([dispatching]);
				spy.mockRestore();
				await cleanUp(ids);
			}
		});

		test('queue の応答を待つ間に別の実行者へ移った行とジョブは変えない', async () => {
			const ids = await publishFanout();
			const [id] = ids as [string];
			// 完了したまま残るジョブは、照合が消して発行し直す対象になる。
			// 実行中のジョブは消せないので、入れ替えてから worker を動かす。
			await runtime.dbQueue.remove(`outbox-${id}`);
			await (runtime.dbQueue as unknown as Bull.Queue).add(
				'notePostCreate',
				{},
				{ jobId: `outbox-${id}`, removeOnComplete: false },
			);
			const worker = new Bull.Worker(QUEUE.DB, async () => {}, baseWorkerOptions(runtime.config, QUEUE.DB));
			await vi.waitFor(async () =>
				expect(await (await runtime.dbQueue.getJob(`outbox-${id}`))?.getState()).toBe('completed'),
			);
			await worker.close();
			const read = pauseQueueRead();
			const successor = { leaseToken: genId(), leaseExpiresAt: new Date(Date.now() + 60_000) };
			let dispatching: Promise<number> | undefined;
			try {
				dispatching = dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
				await read.entered;
				const takeover = runtime.db.update(queueOutbox).set(successor).where(eq(queueOutbox.id, id)).returning();
				expect(await Promise.race([takeover, delay(3000, 'blocked')])).toHaveLength(1);
				read.resume();
				await dispatching;
				expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, id))).toMatchObject([
					{ state: 'reconciling', leaseToken: successor.leaseToken },
				]);
				read.restore();
				expect(await runtime.dbQueue.getJob(`outbox-${id}`)).toBeDefined();
			} finally {
				read.resume();
				await Promise.allSettled([dispatching]);
				read.restore();
				await cleanUp(ids);
			}
		});

		test('多数の行を照合しても、queue の往復を 1 件ずつ待たない', async () => {
			const ids = await publishFanout(20);
			const getJob = runtime.dbQueue.getJob.bind(runtime.dbQueue);
			let active = 0;
			let peakActive = 0;
			const spy = vi.spyOn(runtime.dbQueue, 'getJob').mockImplementation(async (id) => {
				active++;
				peakActive = Math.max(peakActive, active);
				await delay(10);
				active--;
				return await getJob(id);
			});
			try {
				await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
				expect(peakActive).toBe(ids.length);
				const rows = await runtime.db.select().from(queueOutbox).where(inArray(queueOutbox.id, ids));
				expect(rows.map((row) => row.state)).toEqual(ids.map(() => 'published'));
			} finally {
				spy.mockRestore();
				await cleanUp(ids);
			}
		});
	});

	test('a missing or expired execution outcome is never acknowledged as success', async () => {
		await expect(waitForDbOutboxJob(runtime.db, runtime.dbQueue, genId())).rejects.toThrow(
			'execution outcome is unavailable',
		);
		const outboxId = await enqueueDbJobInOutbox(
			runtime.db,
			'notePostCreate',
			{ noteId: genId(), stage: 'fanout', silent: false, mentionedUserIds: [], reply: null, renote: null },
			{ removeOnComplete: true },
		);
		try {
			await runQueuedDbOutboxJob(runtime.db, `outbox-${outboxId}`, async () => {}, true);
			await runtime.db
				.update(queueOutbox)
				.set({ availableAt: new Date(0) })
				.where(eq(queueOutbox.id, outboxId));
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			await expect(waitForDbOutboxJob(runtime.db, runtime.dbQueue, outboxId)).rejects.toThrow(
				'execution outcome is unavailable',
			);
		} finally {
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
		}
	});

	test.each([
		{ name: 'ジョブを実行する worker がない', stallQueue: false },
		{ name: 'queue が応答しない', stallQueue: true },
	])('待機は期限で終わり、予定の行を残す ($name)', async ({ stallQueue }) => {
		const outboxId = await enqueueDbJobInOutbox(
			runtime.db,
			'notePostCreate',
			{ noteId: genId(), stage: 'fanout', silent: false, mentionedUserIds: [], reply: null, renote: null },
			{ removeOnComplete: true },
		);
		const stalled = Promise.withResolvers<Awaited<ReturnType<typeof runtime.dbQueue.getJob>>>();
		const getState = vi.fn(async () => 'waiting');
		const getJob = vi.spyOn(runtime.dbQueue, 'getJob');
		if (stallQueue) getJob.mockReturnValue(stalled.promise);
		try {
			const startedAt = performance.now();
			const waiting = waitForDbOutboxJob(runtime.db, runtime.dbQueue, outboxId, 1000);
			expect(await Promise.race([waiting, delay(5000, 'still waiting')])).toBe('unconfirmed');
			// タイマーは、期限より 1 ms ほど早く動くことがある。
			expect(performance.now() - startedAt).toBeGreaterThan(990);
			const reads = getJob.mock.calls.length;
			stalled.resolve({ getState } as unknown as Awaited<typeof stalled.promise>);
			await delay(600);
			expect(getState).not.toHaveBeenCalled();
			expect(getJob).toHaveBeenCalledTimes(reads);
			// 25 ms 間隔で確かめ続けると 1 秒で 30 回を超える。
			expect(getJob.mock.calls.length).toBeLessThanOrEqual(10);
			expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId))).toMatchObject([
				{ state: 'ready' },
			]);
		} finally {
			getJob.mockRestore();
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
			stalled.resolve(undefined);
		}
	});

	test('bounded reservations cancel waiting producers and drain accepted work after failure', async () => {
		const blocked = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const abort = new AbortController();
		const errors: unknown[] = [];
		const lifecycle = createNotePostProcessing((error) => errors.push(error), 2);
		const completed: number[] = [];
		const failure = new Error('accepted task failed');
		let active = 0;
		let peakActive = 0;
		let closed = false;
		let cancelledProducerRan = false;
		try {
			for (let index = 0; index < 64; index++) {
				await lifecycle.runProducer(async (reservation) => {
					reservation.submit(async () => {
						active++;
						peakActive = Math.max(peakActive, active);
						if (index < 2) {
							await memoizeInRequest('parallel-post-scope', async () => index);
							if (index === 1) started.resolve();
							await blocked.promise;
							expect(await memoizeInRequest('parallel-post-scope', async () => -1)).toBe(index);
						}
						completed.push(index);
						active--;
						if (index === 0) throw failure;
					});
				});
			}
			await started.promise;
			const waiting = Array.from({ length: 64 }, () =>
				lifecycle.runProducer(async () => {
					cancelledProducerRan = true;
				}, abort.signal),
			);
			const cancelled = Promise.allSettled(waiting);
			await expect(
				lifecycle.runProducer(async () => {
					cancelledProducerRan = true;
				}),
			).rejects.toMatchObject({ reason: 'overloaded' });
			expect(completed).toEqual([]);
			expect(cancelledProducerRan).toBe(false);
			const cancellation = new Error('caller cancelled');
			abort.abort(cancellation);
			expect(await cancelled).toEqual(Array.from({ length: 64 }, () => ({ status: 'rejected', reason: cancellation })));
			const closing = lifecycle.close().then(() => {
				closed = true;
			});
			await Promise.resolve();
			expect(closed).toBe(false);
			await expect(
				lifecycle.runProducer(async () => {
					cancelledProducerRan = true;
				}),
			).rejects.toBeInstanceOf(NotePostProcessingUnavailableError);
			blocked.resolve();
			await closing;
			expect(completed.toSorted((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, index) => index));
			expect(peakActive).toBe(2);
			expect(errors).toEqual([failure]);
			expect(cancelledProducerRan).toBe(false);
		} finally {
			abort.abort();
			blocked.resolve();
			await lifecycle.close();
		}
	});

	test('post-processing concurrency takes a quarter of the database pool within 2 to 8', () => {
		expect([1, 11, 12, 16, 30, 32, 60].map(notePostProcessingConcurrency)).toStrictEqual([2, 2, 3, 4, 7, 8, 8]);
	});

	test('shutdown waits for a reserved producer to submit or fail before releasing dependencies', async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const lifecycle = createNotePostProcessing(() => {}, 2);
		let completed = false;
		let closed = false;
		const producer = lifecycle.runProducer(async (reservation) => {
			entered.resolve();
			await release.promise;
			reservation.submit(async () => {
				completed = true;
			});
		});
		await entered.promise;
		const closing = lifecycle.close().then(() => {
			closed = true;
		});
		try {
			await Promise.resolve();
			expect(closed).toBe(false);
		} finally {
			release.resolve();
			await producer;
			await closing;
		}
		expect(completed).toBe(true);
		const failed = createNotePostProcessing(() => {}, 2);
		const validationError = new Error('producer validation failed');
		await expect(
			failed.runProducer(async () => {
				throw validationError;
			}),
		).rejects.toBe(validationError);
		await failed.close();
	});

	test('error-reporting failure stops admission but still drains accepted work', async () => {
		const taskError = new Error('task failed');
		const reportError = new Error('reporting failed');
		let reportedScope: Promise<string> | undefined;
		const lifecycle = createNotePostProcessing(() => {
			reportedScope = memoizeInRequest('post-processing-error-scope', async () => 'runtime-context');
			throw reportError;
		}, 2);
		let completed = false;
		await runInRequestScope(async () => {
			await memoizeInRequest('post-processing-error-scope', async () => 'http-context');
			await Promise.all([
				lifecycle.runProducer(async (reservation) => {
					reservation.submit(async () => {
						throw taskError;
					});
				}),
				lifecycle.runProducer(async (reservation) => {
					reservation.submit(async () => {
						completed = true;
					});
				}),
			]);
		});
		const error = await lifecycle.close().catch((error: unknown) => error);
		expect(completed).toBe(true);
		expect(await reportedScope).toBe('runtime-context');
		expect(error).toBeInstanceOf(AggregateError);
		expect(((error as AggregateError).errors[0] as AggregateError).errors).toEqual([taskError, reportError]);
		await expect(lifecycle.runProducer(async () => {})).rejects.toBeInstanceOf(NotePostProcessingUnavailableError);
	});

	test('retains delivery until queue completion is reconciled', async () => {
		const outboxId = await enqueueDeliverJobInOutbox(runtime.db, deliveryInput('queue-outbox-deliver-user'));
		try {
			expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);
			const job = await runtime.deliverQueue.getJob(`outbox-${outboxId}`);
			expect(job?.opts.removeOnComplete).toBe(false);
			expect(job?.opts.removeOnFail).toBe(false);
			const [row] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId));
			expect(row?.state).toBe('published');
			expect(row?.leaseToken).toBeNull();
			await job?.remove();
		} finally {
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
		}
	});

	test('keeps failed delivery as a dead letter until retry succeeds', async () => {
		const coordinatorId = await enqueueAccountDeleteCoordinatorInOutbox(
			runtime.db,
			{
				user: { id: 'queue-outbox-failed-user' },
				soft: false,
			},
			{ removeOnComplete: true },
		);
		const deliveryId = await enqueueDeliverJobInOutbox(runtime.db, deliveryInput('queue-outbox-failed-user'), {
			coordinatorId,
		});
		const deliveryJobId = `outbox-${deliveryId}`;

		const failingWorker = new Bull.Worker(
			QUEUE.DELIVER,
			async () => {
				throw new Error('expected delivery failure');
			},
			{ ...baseWorkerOptions(runtime.config, QUEUE.DELIVER) },
		);
		try {
			expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);
			await vi.waitFor(async () => expect(await runtime.deliverQueue.getJobState(deliveryJobId)).toBe('failed'));
		} finally {
			await failingWorker.close();
		}

		await waitForNextPoll();
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
		const [failedRow] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, deliveryId));
		expect(failedRow?.state).toBe('deadLetter');
		expect(failedRow?.deadLetterReason).toBe('deliveryFailed');
		expect(await runtime.dbQueue.getJob(`outbox-${coordinatorId}`)).toBeUndefined();

		await retryQueueJob(runtime, 'deliver', deliveryJobId);
		expect((await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, deliveryId)))[0]?.state).toBe('ready');
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);

		const successfulWorker = new Bull.Worker(QUEUE.DELIVER, async () => 'delivered', {
			...baseWorkerOptions(runtime.config, QUEUE.DELIVER),
		});
		try {
			await vi.waitFor(async () => expect(await runtime.deliverQueue.getJobState(deliveryJobId)).toBe('completed'));
		} finally {
			await successfulWorker.close();
		}

		await waitForNextPoll();
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);
		const dbJob = await runtime.dbQueue.getJob(`outbox-${coordinatorId}`);
		expect(dbJob?.data).toMatchObject({ accountDeleteCoordinatorId: coordinatorId });
		expect(
			await runtime.db
				.select()
				.from(queueOutbox)
				.where(inArray(queueOutbox.id, [deliveryId, coordinatorId])),
		).toHaveLength(0);
		expect(await runtime.deliverQueue.getJobState(deliveryJobId)).toBe('completed');
		expect(
			await runtime.db.select().from(deliveryQueueCleanup).where(eq(deliveryQueueCleanup.jobId, deliveryJobId)),
		).toMatchObject([{ jobId: deliveryJobId }]);
		await runDeliveryQueueCleanup(runtime.db, runtime.deliverQueue);
		expect(await runtime.deliverQueue.getJob(deliveryJobId)).toBeUndefined();
		await dbJob?.remove();
	});

	test('SQL acknowledgement rollback preserves completion and recovery never repeats the delivery effect', async () => {
		const coordinatorId = await enqueueAccountDeleteCoordinatorInOutbox(
			runtime.db,
			{ user: { id: 'queue-outbox-acknowledgement-user' }, soft: false },
			{ removeOnComplete: true },
		);
		const deliveryId = await enqueueDeliverJobInOutbox(runtime.db, deliveryInput('queue-outbox-acknowledgement-user'), {
			coordinatorId,
		});
		const jobId = `outbox-${deliveryId}`;
		const coordinatorJobId = `outbox-${coordinatorId}`;
		const effectKey = `outbox-acknowledgement-effect-${deliveryId}`;
		const worker = new Bull.Worker(QUEUE.DELIVER, async () => runtime.redis.incr(effectKey), {
			...baseWorkerOptions(runtime.config, QUEUE.DELIVER),
		});
		const transaction = runtime.db.transaction.bind(runtime.db);
		const failure = new Error('acknowledgement commit failed');
		try {
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			await vi.waitFor(async () => expect(await runtime.deliverQueue.getJobState(jobId)).toBe('completed'));
			await runtime.db
				.update(queueOutbox)
				.set({ availableAt: new Date(0) })
				.where(eq(queueOutbox.id, deliveryId));
			const failedCommit = vi.spyOn(runtime.db, 'transaction').mockImplementationOnce(async (task, options) =>
				transaction(async (tx) => {
					await task(tx);
					expect(await tx.select().from(queueOutbox).where(eq(queueOutbox.id, deliveryId))).toEqual([]);
					expect(
						await tx.select().from(deliveryQueueCleanup).where(eq(deliveryQueueCleanup.jobId, jobId)),
					).toMatchObject([{ jobId }]);
					expect(await runtime.deliverQueue.getJobState(jobId)).toBe('completed');
					throw failure;
				}, options),
			);
			await expect(dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).rejects.toBe(failure);
			failedCommit.mockRestore();
			expect(await runtime.db.select().from(deliveryQueueCleanup).where(eq(deliveryQueueCleanup.jobId, jobId))).toEqual(
				[],
			);
			expect((await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, deliveryId)))[0]?.state).toBe(
				'reconciling',
			);
			expect(await runtime.deliverQueue.getJobState(jobId)).toBe('completed');
			expect(await runtime.dbQueue.getJob(coordinatorJobId)).toBeUndefined();
			await runtime.db
				.update(queueOutbox)
				.set({ availableAt: new Date(0), leaseExpiresAt: new Date(0) })
				.where(eq(queueOutbox.id, deliveryId));
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			expect(await runtime.redis.get(effectKey)).toBe('1');
			expect((await runtime.dbQueue.getJob(coordinatorJobId))?.data).toMatchObject({
				accountDeleteCoordinatorId: coordinatorId,
			});
			expect(await runtime.deliverQueue.getJobState(jobId)).toBe('completed');
			await runDeliveryQueueCleanup(runtime.db, runtime.deliverQueue);
			expect(await runtime.deliverQueue.getJob(jobId)).toBeUndefined();
			expect(await runtime.db.select().from(deliveryQueueCleanup).where(eq(deliveryQueueCleanup.jobId, jobId))).toEqual(
				[],
			);
			expect(await runtime.redis.get(effectKey)).toBe('1');
		} finally {
			vi.restoreAllMocks();
			await worker.close();
			await runtime.deliverQueue.remove(jobId);
			await runtime.dbQueue.remove(coordinatorJobId);
			await runtime.db.delete(deliveryQueueCleanup).where(eq(deliveryQueueCleanup.jobId, jobId));
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, deliveryId));
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, coordinatorId));
			await runtime.redis.del(effectKey);
		}
	});

	test('quarantines malformed child and requires explicit abandon before coordinator dispatch', async () => {
		const coordinatorId = await enqueueAccountDeleteCoordinatorInOutbox(
			runtime.db,
			{
				user: { id: 'queue-outbox-invalid-user' },
				soft: false,
			},
			{ removeOnComplete: true },
		);
		const invalidId = genId();
		await runtime.db.insert(queueOutbox).values({
			id: invalidId,
			queue: QUEUE.DELIVER,
			name: 'deliver',
			coordinatorId,
			data: { name: 'remote.example.test', data: {} },
			opts: {},
			externalJobId: `outbox-${invalidId}`,
		});

		try {
			expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
			const [invalidRow] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, invalidId));
			expect(invalidRow?.state).toBe('deadLetter');
			expect(invalidRow?.deadLetterReason).toBe('invalidPayload');
			expect(await runtime.dbQueue.getJob(`outbox-${coordinatorId}`)).toBeUndefined();

			await removeQueueJob(runtime, 'deliver', `outbox-${invalidId}`);
			expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);
			const dbJob = await runtime.dbQueue.getJob(`outbox-${coordinatorId}`);
			expect(dbJob?.data).toMatchObject({ accountDeleteCoordinatorId: coordinatorId });
			await dbJob?.remove();
			await runDeliveryQueueCleanup(runtime.db, runtime.deliverQueue);
		} finally {
			await runtime.db.delete(queueOutbox).where(inArray(queueOutbox.id, [invalidId, coordinatorId]));
			await runtime.db.delete(deliveryQueueCleanup).where(eq(deliveryQueueCleanup.jobId, `outbox-${invalidId}`));
		}
	});

	test('backs off in-flight delivery polling exponentially', async () => {
		const outboxId = await enqueueDeliverJobInOutbox(runtime.db, deliveryInput('queue-outbox-backoff-user'));
		try {
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			await waitForNextPoll();
			expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
			const [row] = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId));
			expect(row?.state).toBe('published');
			expect(row?.pollIntervalMs).toBe(2000);
			expect(row?.availableAt.getTime()).toBeGreaterThan(Date.now());
		} finally {
			await (await runtime.deliverQueue.getJob(`outbox-${outboxId}`))?.remove();
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
		}
	});

	test('recovers an expired publishing lease', async () => {
		const outboxId = await enqueueDbJobInOutbox(
			runtime.db,
			'deleteAccount',
			{
				user: { id: 'queue-outbox-expired-lease-user' },
				soft: true,
			},
			{ removeOnComplete: true },
		);
		await runtime.db
			.update(queueOutbox)
			.set({
				state: 'publishing',
				leaseToken: 'abandoned-lease',
				leaseExpiresAt: new Date(0),
			})
			.where(eq(queueOutbox.id, outboxId));

		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(1);
		const job = await runtime.dbQueue.getJob(`outbox-${outboxId}`);
		expect(job).toBeDefined();
		await job?.remove();
	});

	test('reports the age of the oldest pending row as a number', async () => {
		// 生 sql で timestamptz を受けると文字列で返り、統計を読む admin/queue の endpoint が 500 になる。
		const outboxId = await enqueueDeliverJobInOutbox(runtime.db, deliveryInput('queue-outbox-stats-user'));
		try {
			const { stats, context } = await readOutboxStats(runtime.db);
			expect(stats.pending, context).toBe(1);
			expect(typeof stats.oldestPendingAgeMs).toBe('number');
			expect(stats.oldestPendingAgeMs).toBeGreaterThanOrEqual(0);
		} finally {
			await runtime.db.delete(queueOutbox).where(eq(queueOutbox.id, outboxId));
		}
	});

	test('drops the row when the eager publish path succeeds', async () => {
		const outboxId = await enqueueDbJobInOutbox(
			runtime.db,
			'deleteAccount',
			{
				user: { id: 'queue-outbox-eager-user' },
				soft: true,
			},
			{ removeOnComplete: true },
		);
		const jobId = `outbox-${outboxId}`;

		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() - 1000);
		try {
			await publishDbOutboxRowEagerly(runtime.db, runtime.dbQueue, outboxId);
		} finally {
			vi.useRealTimers();
		}

		expect(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.id, outboxId))).toHaveLength(0);
		const job = await runtime.dbQueue.getJob(jobId);
		expect(job?.data).toEqual({ user: { id: 'queue-outbox-eager-user' }, soft: true });

		// 行が残っているとジョブ完了後 (= Valkeyからジョブが消えた後) にディスパッチャが同じジョブを作り直してしまう
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
		await job?.remove();
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(0);
		expect(await runtime.dbQueue.getJob(jobId)).toBeUndefined();
	});

	test('dispatches a DB backlog in bounded batches', async () => {
		// 500 件を超える backlog でも、1 周の発行件数を上限内に保つ。
		const outboxIds: string[] = [];
		await runtime.db.transaction(async (transaction) => {
			for (let i = 0; i < 600; i++) {
				outboxIds.push(
					await enqueueDbJobInOutbox(
						transaction as RuntimeDependencies['db'],
						'deleteAccount',
						{
							user: { id: `queue-outbox-load-${i}` },
							soft: true,
						},
						{ removeOnComplete: true },
					),
				);
			}
		});

		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(500);
		expect(await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue)).toBe(100);
		const { stats, context } = await readOutboxStats(runtime.db);
		expect(stats.pending, context).toBe(0);
		await Promise.all(outboxIds.map(async (id) => await (await runtime.dbQueue.getJob(`outbox-${id}`))?.remove()));
	});
});
