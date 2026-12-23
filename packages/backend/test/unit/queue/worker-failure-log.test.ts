/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createEventPublishers } from '@/core/events.js';
import { genId } from '@/misc/id/gen-id.js';
import { createQueueWorkers } from '@/queue/worker.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';

const fail = vi.hoisted(() => async () => {
	throw new Error('handler failed');
});
vi.mock('@/queue/handlers/post-scheduled-note.js', () => ({ handleQueuePostScheduledNote: fail }));
vi.mock('@/queue/handlers/ended-poll-notification.js', () => ({ handleQueueEndedPollNotification: fail }));

let runtime: RuntimeDependencies;
beforeAll(async () => {
	const config = loadConfig();
	config.valkey.jobQueue = { ...config.valkey.jobQueue, prefix: `worker-failure-log-${process.pid}` };
	runtime = await createRuntimeDependencies(config);
});
afterAll(async () => {
	await runtime.dispose();
});

test('予約投稿と投票終了のジョブの失敗を、試行ごとに ID・回数・エラーとともに 1 回ずつ記録する', async () => {
	const logger = runtime.loggerService.getLogger('failure-log-test');
	const errors = new Map<string, unknown[][]>();
	vi.spyOn(logger, 'createSubLogger').mockImplementation((name) => {
		const calls: unknown[][] = [];
		errors.set(name, calls);
		return {
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: (...args: unknown[]) => calls.push(args),
		} as never;
	});
	const workers = createQueueWorkers({
		...runtime,
		...createEventPublishers({
			config: runtime.config,
			publish: (host, message) => runtime.redisForPub.publish(host, message),
		}),
		logger,
	});
	try {
		await workers.start();
		const options = { attempts: 2, removeOnComplete: true, removeOnFail: true };
		const scheduled = await runtime.postScheduledNoteQueue.add('x', { noteDraftId: genId(), scheduledAt: 0 }, options);
		const poll = await runtime.endedPollNotificationQueue.add('x', { noteId: genId() }, options);

		for (const [name, job] of [
			['post-scheduled-note', scheduled],
			['ended-poll-notification', poll],
		] as const) {
			await vi.waitFor(() => expect(errors.get(name)).toHaveLength(2), { timeout: 5000 });
			for (const [index, [message, detail]] of errors.get(name)!.entries()) {
				expect(message).toContain(`failed(Error: handler failed) id=${job.id} attempts=${index + 1}/2`);
				expect(detail).toMatchObject({ e: { message: 'handler failed' } });
			}
		}
	} finally {
		await workers.stop();
	}
});
