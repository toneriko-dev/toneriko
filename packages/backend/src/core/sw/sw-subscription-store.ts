/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, desc, eq, inArray } from 'drizzle-orm';
import { swSubscription } from '@/db/schema/sw-subscription.js';
import type { SwSubscriptionInsert, SwSubscriptionRow } from '@/db/schema/sw-subscription.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { acquireAdvisoryTransactionLockInDatabase } from '@/misc/db-advisory-lock.js';
import type { MiSwSubscription } from '@/models/SwSubscription.js';
import type { MiUser } from '@/models/User.js';

/**
 * 1 人が持てるプッシュ通知の登録の数。通知のたびに全件へ送信するため制限する。
 * 登録はブラウザのプロファイルごとに 1 件なので、1 人が使う端末の数より十分に多い。
 */
const MAX_SW_SUBSCRIPTIONS_PER_USER = 32;

type SwSubscriptionUpdate = Pick<MiSwSubscription, 'auth' | 'publickey' | 'sendReadMessage'>;

function deserializeSwSubscription(row: SwSubscriptionRow): MiSwSubscription {
	return row as MiSwSubscription;
}

function swSubscriptionByUserAndEndpointCondition(userId: MiUser['id'], endpoint: string) {
	return and(eq(swSubscription.userId, userId), eq(swSubscription.endpoint, endpoint));
}

/** 通知を送る対象に入っている登録だけを返す。上限を超えて残っている古い登録は、無いものとして扱う。 */
export async function fetchSwSubscriptionFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	endpoint: string,
): Promise<MiSwSubscription | null> {
	const subscriptions = await listSwSubscriptionsByUserIdFromDatabase(db, userId);

	return subscriptions.find((subscription) => subscription.endpoint === endpoint) ?? null;
}

/** 通知を送る対象の登録を、新しい登録から上限の件数まで返す。 */
export async function listSwSubscriptionsByUserIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<MiSwSubscription[]> {
	const rows = await db
		.select()
		.from(swSubscription)
		.where(eq(swSubscription.userId, userId))
		.orderBy(desc(swSubscription.id))
		.limit(MAX_SW_SUBSCRIPTIONS_PER_USER);

	return rows.map(deserializeSwSubscription);
}

/**
 * 登録を加え、上限を超えた分は古い登録から消す。同じ購読が既にあれば、ID も含めて新しい登録に置き換えるので、
 * 登録し直した端末は最も新しい登録として残る。同じ内容の登録が既にあったかを返す。
 */
export async function registerSwSubscriptionInDatabase(
	db: MiDrizzleDatabase,
	data: SwSubscriptionInsert,
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		await acquireAdvisoryTransactionLockInDatabase(tx, 'sw-subscription-limit', data.userId);
		const [existing] = await tx
			.select()
			.from(swSubscription)
			.where(swSubscriptionByUserAndEndpointCondition(data.userId, data.endpoint))
			.limit(1);
		await tx
			.insert(swSubscription)
			.values(data)
			.onConflictDoUpdate({
				target: [swSubscription.userId, swSubscription.endpoint],
				set: { id: data.id, auth: data.auth, publickey: data.publickey, sendReadMessage: data.sendReadMessage },
			});
		const excess = tx
			.select({ id: swSubscription.id })
			.from(swSubscription)
			.where(eq(swSubscription.userId, data.userId))
			.orderBy(desc(swSubscription.id))
			.offset(MAX_SW_SUBSCRIPTIONS_PER_USER);
		await tx.delete(swSubscription).where(inArray(swSubscription.id, excess));

		return (
			existing != null &&
			existing.auth === data.auth &&
			existing.publickey === data.publickey &&
			existing.sendReadMessage === (data.sendReadMessage ?? false)
		);
	});
}

/** 登録が無ければ false。ID は登録し直すと変わるので、利用者と購読の組で指定する。 */
export async function updateSwSubscriptionInDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	endpoint: string,
	data: Partial<SwSubscriptionUpdate>,
): Promise<boolean> {
	const updated = await db
		.update(swSubscription)
		.set(data)
		.where(swSubscriptionByUserAndEndpointCondition(userId, endpoint))
		.returning({ id: swSubscription.id });

	return updated.length > 0;
}

/** userId が null なら、同じブラウザの購読に結び付いた全アカウントの登録を削除する。 */
export async function deleteSwSubscriptionsByPushSubscriptionFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'] | null,
	params: Pick<MiSwSubscription, 'endpoint' | 'auth' | 'publickey'>,
): Promise<void> {
	await db
		.delete(swSubscription)
		.where(
			and(
				eq(swSubscription.endpoint, params.endpoint),
				eq(swSubscription.auth, params.auth),
				eq(swSubscription.publickey, params.publickey),
				userId == null ? undefined : eq(swSubscription.userId, userId),
			),
		);
}

export async function deleteSwSubscriptionForPushEndpointFromDatabase(
	db: MiDrizzleDatabase,
	params: Pick<MiSwSubscription, 'userId' | 'endpoint' | 'auth' | 'publickey'>,
): Promise<void> {
	await db
		.delete(swSubscription)
		.where(
			and(
				eq(swSubscription.userId, params.userId),
				eq(swSubscription.endpoint, params.endpoint),
				eq(swSubscription.auth, params.auth),
				eq(swSubscription.publickey, params.publickey),
			),
		);
}
