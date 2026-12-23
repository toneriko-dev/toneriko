/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as Redis from 'ioredis';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiMeta } from '@/models/Meta.js';
import { createApiShellApp } from '@/server/rest/shell.js';
import type { ShellDependencies } from '@/server/rest/shell.js';
import { handleApiResetDb } from '@/server/rest/admin/reset-db.js';

const { fetchMetaFromDatabaseMock, resetDbMock } = vi.hoisted(() => ({
	fetchMetaFromDatabaseMock: vi.fn(),
	resetDbMock: vi.fn(),
}));

vi.mock('@/core/meta/meta-store.js', () => ({
	fetchMetaFromDatabase: fetchMetaFromDatabaseMock,
}));

vi.mock('@/misc/reset-db.js', () => ({
	resetDb: resetDbMock,
}));

function createDeps() {
	const meta = {
		id: 'x',
		name: 'before',
		rootUser: { id: 'root' },
	} as MiMeta;
	const flushdb = vi.fn();
	const info = vi.fn();
	const publishInternalEvent = vi.fn();

	return {
		deps: {
			config: { database: { primary: { name: 'test-misskey' } } } as Config,
			db: {} as MiDrizzleDatabase,
			meta,
			redis: { flushdb } as unknown as Redis.Redis,
			logger: { info },
			publishInternalEvent,
		},
		flushdb,
	};
}

describe('handleApiResetDb', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
		process.env['NODE_ENV'] = 'test';
	});

	test('rejects outside test environment before destructive operations', async () => {
		process.env['NODE_ENV'] = 'production';
		const { deps, flushdb } = createDeps();

		await expect(handleApiResetDb(deps, {})).rejects.toThrow('NODE_ENV is not a test');

		expect(flushdb).not.toHaveBeenCalled();
		expect(resetDbMock).not.toHaveBeenCalled();
		expect(fetchMetaFromDatabaseMock).not.toHaveBeenCalled();
	});

	test('keeps Valkey when the database is not a test database', async () => {
		const { deps, flushdb } = createDeps();
		resetDbMock.mockRejectedValue(new Error('not a test database'));

		await expect(handleApiResetDb(deps, {})).rejects.toThrow('not a test database');

		expect(resetDbMock).toHaveBeenCalledWith(deps.db, deps.config);
		expect(flushdb).not.toHaveBeenCalled();
	});

	test('api shell route returns no content after reset', async () => {
		vi.useFakeTimers();
		const { deps } = createDeps();

		fetchMetaFromDatabaseMock.mockResolvedValue({
			id: 'x',
			name: 'after',
			rootUser: null,
		} as MiMeta);
		resetDbMock.mockResolvedValue(undefined);

		const app = createApiShellApp(deps as unknown as ShellDependencies);
		const response = app.request('/reset-db', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
			},
			body: '{}',
		});
		await vi.advanceTimersByTimeAsync(1000);
		const res = await response;

		expect(res.status).toBe(204);
		expect(await res.text()).toBe('');
	});
});
