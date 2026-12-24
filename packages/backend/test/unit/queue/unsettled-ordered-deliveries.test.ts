/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import { enqueueDeliverJobInOutbox } from '@/core/queue/queue-outbox-store.js';
import { listUnsettledOrderedDeliveries } from '@/core/queue/unsettled-ordered-deliveries.js';
import type { IActivity } from '@/core/activitypub/type.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { genId } from '@/misc/id/gen-id.js';

describe('終わっていないフォローやブロックの配送の確認', () => {
	let config: Config;
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		config = loadConfig();
		config.valkey.jobQueue = { ...config.valkey.jobQueue, prefix: `unsettled-deliveries-${process.pid}` };
		runtime = await createRuntimeDependencies(config);
		await runtime.db.delete(queueOutbox);
	});

	afterEach(async () => {
		await runtime.db.delete(queueOutbox);
		await runtime.deliverQueue.obliterate({ force: true });
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	const createJob = (type: string, object?: object) =>
		createDeliverJob(
			config,
			{ id: 'sender' },
			{ type, id: `https://local.example/${genId()}`, ...(object == null ? {} : { object }) } as unknown as IActivity,
			'https://remote.example/inbox',
			false,
		)!;
	/** 順番を記録しない版と同じように、キューへ直接登録する。 */
	const addDelayed = async (jobs: ReturnType<typeof createJob>[]) =>
		await runtime.deliverQueue.addBulk(
			jobs.map((job, index) => ({ ...job, opts: { ...job.opts, delay: 3_600_000 + index } })),
		);
	const list = async () => await listUnsettledOrderedDeliveries(runtime.db, runtime.deliverQueue);

	test('通常の配送が 1000 件を超えて遅延していても、その後ろのブロックを見つける', async () => {
		await addDelayed([...Array.from({ length: 1001 }, () => createJob('Create')), createJob('Block')]);
		expect(await list()).toEqual([{ place: 'queue', state: 'delayed', type: 'Block', count: 1 }]);
	});

	test.each(['ready', 'publishing', 'published', 'reconciling', 'deadLetter'] as const)(
		'同じ相手への配送が 1 件だけでも、%s の行を残りとして数える',
		async (state) => {
			await enqueueDeliverJobInOutbox(runtime.db, createJob('Block'), { orderingKey: 'block:a:b' });
			await runtime.db.update(queueOutbox).set({ state });
			expect(await list()).toEqual([{ place: 'outbox', state, type: 'Block', count: 1 }]);
		},
	);

	test('順番を記録していない行と、ほかの版では実行できない仕事も数える', async () => {
		await enqueueDeliverJobInOutbox(runtime.db, createJob('Accept'));
		for (const name of [
			'accountMove',
			'broadcastActivity',
			'deliverAccountUpdate',
			'deliverQuestionUpdate',
			'scheduleNoteDraft',
		]) {
			const id = genId();
			await runtime.db
				.insert(queueOutbox)
				.values({ id, queue: 'db', name, kind: 'job', data: {}, opts: {}, externalJobId: `outbox-${id}` });
		}
		expect(await list()).toEqual([
			{ place: 'outbox', state: 'ready', type: 'Accept', count: 1 },
			{ place: 'outbox', state: 'ready', type: 'accountMove', count: 1 },
			{ place: 'outbox', state: 'ready', type: 'broadcastActivity', count: 1 },
			{ place: 'outbox', state: 'ready', type: 'deliverAccountUpdate', count: 1 },
			{ place: 'outbox', state: 'ready', type: 'deliverQuestionUpdate', count: 1 },
			{ place: 'outbox', state: 'ready', type: 'scheduleNoteDraft', count: 1 },
		]);
	});

	test('順番が結果を変えない配送だけなら、残りはない', async () => {
		await addDelayed([createJob('Create'), createJob('Undo', { type: 'Like' }), createJob('Update', { type: 'Note' })]);
		await enqueueDeliverJobInOutbox(runtime.db, createJob('Delete'));
		expect(await list()).toEqual([]);
	});

	test('遅延中のプロフィールの配送も数える', async () => {
		await addDelayed([createJob('Update', { type: 'Person' }), createJob('Update', { type: 'Service' })]);
		expect(await list()).toEqual([{ place: 'queue', state: 'delayed', type: 'Update (プロフィール)', count: 2 }]);
	});

	test('遅延中のアンケートの結果の配送も数える', async () => {
		await addDelayed([createJob('Update', { type: 'Question' })]);
		expect(await list()).toEqual([{ place: 'queue', state: 'delayed', type: 'Update (アンケートの結果)', count: 1 }]);
	});

	test('遅延中のピン留めの追加と解除も数える', async () => {
		await addDelayed([createJob('Add'), createJob('Remove')]);
		expect((await list()).sort((a, b) => a.type.localeCompare(b.type))).toEqual([
			{ place: 'queue', state: 'delayed', type: 'Add', count: 1 },
			{ place: 'queue', state: 'delayed', type: 'Remove', count: 1 },
		]);
	});

	test('すぐに実行を待つ配送と、解除の配送も数える', async () => {
		for (const object of ['Follow', 'Block']) {
			const job = createJob('Undo', { type: object });
			await runtime.deliverQueue.add(job.name, job.data, job.opts);
		}
		expect((await list()).sort((a, b) => a.type.localeCompare(b.type))).toEqual([
			{ place: 'queue', state: 'prioritized', type: 'Undo Block', count: 1 },
			{ place: 'queue', state: 'prioritized', type: 'Undo Follow', count: 1 },
		]);
	});
});
