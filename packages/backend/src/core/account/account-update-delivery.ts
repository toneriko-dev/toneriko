/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Config } from '@/config.js';
import {
	enqueueDbJobInOutbox,
	publishAfterCommit,
	publishDbOutboxRowEagerly,
} from '@/core/queue/queue-outbox-store.js';
import type { DbQueue } from '@/core/queue/queues.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiUser } from '@/models/User.js';

/**
 * 変更した Actor をフォロワーのサーバーに届ける予定を、変更と同じ transaction で保存する。
 * 内容と宛先は実行するときに決めるので、実行前に続けて変更しても、最新の内容を 1 回だけ送る。
 */
export async function enqueueAccountUpdateDeliveryInOutbox(
	db: MiDrizzleDatabase,
	config: Pick<Config, 'instance'>,
	userId: MiUser['id'],
): Promise<string> {
	return await enqueueDbJobInOutbox(
		db,
		'deliverAccountUpdate',
		{ user: { id: userId } },
		{
			attempts: 12,
			backoff: { type: 'exponential', delay: 1000 },
			removeOnComplete: true,
			removeOnFail: false,
		},
		{ key: `accountUpdate:${userId}`, subject: `${config.instance.url}/users/${userId}` },
	);
}

/** 予定を保存した transaction の確定後に呼ぶ。 */
export function publishAccountUpdateDeliveryAfterCommit(
	deps: { db: MiDrizzleDatabase; dbQueue: DbQueue },
	outboxId: string,
): void {
	publishAfterCommit(
		`account update ${outboxId}`,
		async () => await publishDbOutboxRowEagerly(deps.db, deps.dbQueue, outboxId),
	);
}
