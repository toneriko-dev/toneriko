/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import type * as Redis from 'ioredis';
import { z } from 'zod';
import type { Config } from '@/config.js';
import { fetchMetaFromDatabase } from '@/core/meta/meta-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { Logger } from '@/logger.js';
import { resetDb } from '@/misc/reset-db.js';
import type { MiMeta } from '@/models/entities.js';
import type { InternalEventPublisher } from '@/core/events.js';
import { parseApiParams } from '../validation.js';

export type ResetDbDependencies = {
	config: Pick<Config, 'database'>;
	db: MiDrizzleDatabase;
	meta: MiMeta;
	redis: Redis.Redis;
	logger: Pick<Logger, 'info'>;
	publishInternalEvent?: InternalEventPublisher;
};

export const resetDbParamDef = z.object({});

export async function handleApiResetDb(deps: ResetDbDependencies, body: Record<string, unknown>): Promise<void> {
	parseApiParams(resetDbParamDef, body);

	if (process.env['NODE_ENV'] !== 'test') {
		throw new Error('NODE_ENV is not a test');
	}

	deps.logger.info('---- Resetting database...');

	// resetDb はテスト用の DB でなければ失敗する。Valkey も、その確認が済んでから消す。
	await resetDb(deps.db, deps.config);
	await deps.redis.flushdb();

	const after = await fetchMetaFromDatabase(deps.db);
	Object.assign(deps.meta, after);
	deps.meta.rootUser = null;
	deps.publishInternalEvent?.('metaUpdated', { after });

	deps.logger.info('---- Database reset complete.');

	await delay(1000);
}
