/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isNotNull } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { bigint, index, integer, jsonb, pgSequence, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core';

export const queueOutboxStates = [
	'ready',
	'publishing',
	'published',
	'reconciling',
	'completed',
	'deadLetter',
] as const;
export type QueueOutboxState = (typeof queueOutboxStates)[number];

export const queueOutboxKinds = ['job', 'accountDeleteCoordinator'] as const;
export type QueueOutboxKind = (typeof queueOutboxKinds)[number];

export const queueOutboxDeadLetterReasons = ['deliveryFailed', 'invalidPayload'] as const;
export type QueueOutboxDeadLetterReason = (typeof queueOutboxDeadLetterReasons)[number];

export type QueueOutboxLastError = {
	message: string;
	attemptsMade?: number;
	stacktrace?: string[];
};

// 操作の順番。時計は巻き戻ることも同時刻になることもあるので使わない。
export const queueOutboxOrderingSequence = pgSequence('queue_outbox_ordering_seq');

export const queueOutbox = pgTable(
	'queue_outbox',
	{
		id: varchar({ length: 32 }).primaryKey().notNull(),
		// 行を作るのは deliver と db のキューだけ (QueueOutboxStore)。
		queue: varchar({ length: 64 }).notNull().$type<'deliver' | 'db'>(),
		name: varchar({ length: 128 }).notNull(),
		kind: varchar({ length: 32 }).default('job').notNull().$type<QueueOutboxKind>(),
		state: varchar({ length: 32 }).default('ready').notNull().$type<QueueOutboxState>(),
		coordinatorId: varchar({ length: 32 }).references((): AnyPgColumn => queueOutbox.id, { onDelete: 'restrict' }),
		// 同じ相手への順番を守る操作に共通の値。持つ行は、同じ値の行を 1 つずつ、orderingSequence の順に発行する。
		orderingKey: varchar({ length: 128 }),
		orderingSequence: bigint({ mode: 'number' }),
		// 操作の対象になる元の活動の ID。同じ値の新しい操作があれば、送っていない古い操作は要らない。
		orderingSubject: text(),
		data: jsonb().notNull(),
		opts: jsonb().notNull(),
		externalJobId: varchar({ length: 128 }),
		availableAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		leaseToken: varchar({ length: 64 }),
		leaseExpiresAt: timestamp({ withTimezone: true }),
		pollIntervalMs: integer().default(1000).notNull(),
		deadLetterReason: varchar({ length: 32 }).$type<QueueOutboxDeadLetterReason>(),
		lastError: jsonb().$type<QueueOutboxLastError>(),
		revision: integer().default(0).notNull(),
		createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
		updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
	},
	(table) => [
		index('IDX_QUEUE_OUTBOX_STATE_AVAILABLE_AT').on(table.state, table.availableAt, table.createdAt),
		index('IDX_QUEUE_OUTBOX_COORDINATOR_ID').on(table.coordinatorId),
		index('IDX_QUEUE_OUTBOX_ORDERING_KEY')
			.on(table.orderingKey, table.orderingSequence)
			.where(isNotNull(table.orderingKey)),
		// デッドレター一覧の `state = 'deadLetter' AND id < :cursor ORDER BY id DESC` 用。
		// updatedAt 順は retry/abandon で並びが変わり、ページングできない。
		index('IDX_QUEUE_OUTBOX_STATE_ID').on(table.state, table.id),
	],
);

export type QueueOutboxRow = typeof queueOutbox.$inferSelect;
export type QueueOutboxInsert = typeof queueOutbox.$inferInsert;
