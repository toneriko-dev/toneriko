/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import type { AdminQueueDependencies } from '@/core/queue/queue-admin-logic.js';
import { fetchQueueJob, fetchQueueJobs } from '@/core/queue/queue-admin-logic.js';

describe('webhook 配送ジョブの表示', () => {
	test.each(['userWebhookDeliver', 'systemWebhookDeliver'] as const)(
		'%s の secret を返さず、検索の対象にもしない',
		async (type) => {
			const job = {
				id: '1',
				name: 'hook',
				data: { to: 'https://hook.example.test/', secret: 'top-secret-value' },
				opts: {},
			};
			const queue = { getJob: vi.fn(async () => job), getJobs: vi.fn(async () => [job]) };
			const deps = { [`${type}Queue`]: queue } as unknown as AdminQueueDependencies;
			const data = { to: 'https://hook.example.test/', secret: '(redacted)' };

			expect((await fetchQueueJob(deps, type, '1')).data).toEqual(data);
			expect((await fetchQueueJobs(deps, type, ['failed'])).map((packed) => packed.data)).toEqual([data]);
			expect((await fetchQueueJobs(deps, type, ['failed'], 'hook.example')).map((packed) => packed.data)).toEqual([
				data,
			]);
			expect(await fetchQueueJobs(deps, type, ['failed'], 'top-secret')).toEqual([]);
			// 配送に使うジョブ自体は書き換えない。
			expect(job.data.secret).toBe('top-secret-value');
		},
	);
});
