/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, not, or, sql, getTableName } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { defineCachedQueryPlan } from '@/db/prepared.js';
import { following } from '@/db/schema/following.js';
import type { FollowingInsert, FollowingRow } from '@/db/schema/following.js';
import { user as userTable } from '@/db/schema/user.js';
import { userProfile } from '@/db/schema/user-profile.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { memoizeInRequest } from '@/misc/request-scope.js';
import type { MiFollowing } from '@/models/Following.js';
import type { MiUser } from '@/models/User.js';
import {
	adjustUserFollowersCountInDatabase,
	adjustUserFollowingCountInDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import { pushIdPaginationConditions } from '@/db/id-pagination.js';

export type FollowingUpdate = Partial<
	Pick<FollowingRow, 'notify' | 'withReplies' | 'isFollowerHibernated' | 'followerSharedInbox' | 'requestId'>
>;
export type FollowingOrder = 'asc' | 'desc';

function deserializeFollowing(row: FollowingRow): MiFollowing {
	return {
		...row,
		followee: null,
		follower: null,
	} as MiFollowing;
}

export async function listFollowingsByFollowerIdFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiFollowing['id'] | null;
		excludeFolloweeIds?: MiUser['id'][];
	},
): Promise<MiFollowing[]> {
	const conditions: SQL[] = [eq(following.followerId, followerId)];

	if (options.excludeFolloweeIds && options.excludeFolloweeIds.length > 0) {
		conditions.push(not(inArray(following.followeeId, options.excludeFolloweeIds))!);
	}

	if (options.sinceId) {
		conditions.push(gt(following.id, options.sinceId));
	}

	const rows = await db
		.select()
		.from(following)
		.where(and(...conditions))
		.orderBy(asc(following.id))
		.limit(options.limit);

	return rows.map((row) => deserializeFollowing(row));
}

export async function listAllFollowingsByFollowerIdFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
): Promise<MiFollowing[]> {
	const rows = await db.select().from(following).where(eq(following.followerId, followerId));

	return rows.map((row) => deserializeFollowing(row));
}

export async function listFollowingsByFollowerIdAndFolloweeIdsFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	followeeIds: MiUser['id'][],
): Promise<MiFollowing[]> {
	if (followeeIds.length === 0) {
		return [];
	}

	const rows = await db
		.select()
		.from(following)
		.where(and(eq(following.followerId, followerId), sql`${following.followeeId} = ANY(${sql.param(followeeIds)})`));

	return rows.map((row) => deserializeFollowing(row));
}

export async function listFolloweeIdsByFollowerIdAndFolloweeIdsFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	followeeIds: MiUser['id'][],
): Promise<MiUser['id'][]> {
	if (followeeIds.length === 0) {
		return [];
	}

	const rows = await db
		.select({ followeeId: following.followeeId })
		.from(following)
		.where(and(eq(following.followerId, followerId), sql`${following.followeeId} = ANY(${sql.param(followeeIds)})`));

	return rows.map((row) => row.followeeId);
}

export async function listLocalFollowerFollowingsByFolloweeIdFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
	options: {
		excludeFollowerIds?: MiUser['id'][];
	} = {},
): Promise<Pick<MiFollowing, 'followerId' | 'followeeId'>[]> {
	const conditions: SQL[] = [eq(following.followeeId, followeeId), isNull(following.followerHost)];

	if (options.excludeFollowerIds && options.excludeFollowerIds.length > 0) {
		conditions.push(not(inArray(following.followerId, options.excludeFollowerIds))!);
	}

	return await db
		.select({
			followerId: following.followerId,
			followeeId: following.followeeId,
		})
		.from(following)
		.where(and(...conditions));
}

export async function listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
	followerIds: MiUser['id'][],
): Promise<MiUser['id'][]> {
	if (followerIds.length === 0) {
		return [];
	}

	const rows = await db
		.select({ followerId: following.followerId })
		.from(following)
		.where(and(eq(following.followeeId, followeeId), sql`${following.followerId} = ANY(${sql.param(followerIds)})`));

	return rows.map((row) => row.followerId);
}

export async function listFollowingsByFollowerIdsAndFolloweeIdsFromDatabase(
	db: MiDrizzleDatabase,
	followerIds: MiUser['id'][],
	followeeIds: MiUser['id'][],
): Promise<Pick<MiFollowing, 'followerId' | 'followeeId'>[]> {
	if (followerIds.length === 0 || followeeIds.length === 0) {
		return [];
	}

	return await db
		.select({
			followerId: following.followerId,
			followeeId: following.followeeId,
		})
		.from(following)
		.where(
			and(
				sql`${following.followerId} = ANY(${sql.param(followerIds)})`,
				sql`${following.followeeId} = ANY(${sql.param(followeeIds)})`,
			),
		);
}

export async function listFollowingsByFollowerIdWithPaginationFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiFollowing['id'] | null;
		untilId?: MiFollowing['id'] | null;
		order: FollowingOrder;
		notification?: boolean;
	},
): Promise<MiFollowing[]> {
	const conditions: SQL[] = [eq(following.followerId, followerId)];

	pushIdPaginationConditions(conditions, following.id, options.sinceId, options.untilId);

	if (options.notification) {
		conditions.push(isNotNull(following.notify));
	}

	const rows = await db
		.select()
		.from(following)
		.where(and(...conditions))
		.orderBy(options.order === 'asc' ? asc(following.id) : desc(following.id))
		.limit(options.limit);

	return rows.map((row) => deserializeFollowing(row));
}

export async function listFollowersByFolloweeIdWithPaginationFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiFollowing['id'] | null;
		untilId?: MiFollowing['id'] | null;
		order: FollowingOrder;
	},
): Promise<MiFollowing[]> {
	const conditions: SQL[] = [eq(following.followeeId, followeeId)];

	pushIdPaginationConditions(conditions, following.id, options.sinceId, options.untilId);

	const rows = await db
		.select()
		.from(following)
		.where(and(...conditions))
		.orderBy(options.order === 'asc' ? asc(following.id) : desc(following.id))
		.limit(options.limit);

	return rows.map((row) => deserializeFollowing(row));
}

export async function listFollowingsByFollowerIdAndBirthdayWithPaginationFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	birthdayDate: number,
	options: {
		limit: number;
		sinceId?: MiFollowing['id'] | null;
		untilId?: MiFollowing['id'] | null;
		order: FollowingOrder;
	},
): Promise<MiFollowing[]> {
	const conditions: SQL[] = [
		eq(following.followerId, followerId),
		sql`get_birthday_date(${userProfile.birthday}) BETWEEN ${birthdayDate} AND ${birthdayDate}`,
	];

	pushIdPaginationConditions(conditions, following.id, options.sinceId, options.untilId);

	const rows = await db
		.select()
		.from(following)
		.innerJoin(userProfile, eq(userProfile.userId, following.followeeId))
		.where(and(...conditions))
		.orderBy(options.order === 'asc' ? asc(following.id) : desc(following.id))
		.limit(options.limit);

	return rows.map((row) => deserializeFollowing(row.following));
}

export async function listFollowingsByHostWithPaginationFromDatabase(
	db: MiDrizzleDatabase,
	hostType: 'follower' | 'followee',
	host: NonNullable<MiFollowing['followerHost'] | MiFollowing['followeeHost']>,
	options: {
		limit: number;
		sinceId?: MiFollowing['id'] | null;
		untilId?: MiFollowing['id'] | null;
		order: FollowingOrder;
		/** 'all' は公開範囲を問わず返す。null は未ログインの閲覧者を表す。 */
		viewer: 'all' | Pick<MiUser, 'id'> | null;
	},
): Promise<MiFollowing[]> {
	// host 側の利用者を一覧の持ち主とする。followee の行はその人のフォロワー一覧、follower の行はフォロー一覧にあたる。
	const [hostColumn, ownerId, visibility] =
		hostType === 'follower'
			? [following.followerHost, following.followerId, userProfile.followingVisibility]
			: [following.followeeHost, following.followeeId, userProfile.followersVisibility];
	const conditions: (SQL | undefined)[] = [eq(hostColumn, host)];
	const { viewer } = options;
	if (viewer == null) {
		conditions.push(eq(visibility, 'public'));
	} else if (viewer !== 'all') {
		const viewerFollowing = alias(following, 'viewerFollowing');
		conditions.push(
			or(
				eq(visibility, 'public'),
				eq(ownerId, viewer.id),
				and(
					eq(visibility, 'followers'),
					inArray(
						ownerId,
						db
							.select({ followeeId: viewerFollowing.followeeId })
							.from(viewerFollowing)
							.where(eq(viewerFollowing.followerId, viewer.id)),
					),
				),
			),
		);
	}

	const idConditions: SQL[] = [];
	pushIdPaginationConditions(idConditions, following.id, options.sinceId, options.untilId);

	const rows = await db
		.select({ following })
		.from(following)
		.innerJoin(userProfile, eq(userProfile.userId, ownerId))
		.where(and(...conditions, ...idConditions))
		.orderBy(options.order === 'asc' ? asc(following.id) : desc(following.id))
		.limit(options.limit);

	return rows.map((row) => deserializeFollowing(row.following));
}

export async function listFolloweeIdsWithRepliesByFollowerIdFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
): Promise<{ followeeId: MiUser['id']; withReplies: boolean }[]> {
	return await db
		.select({
			followeeId: following.followeeId,
			withReplies: following.withReplies,
		})
		.from(following)
		.where(eq(following.followerId, followerId));
}

export type FollowerForNoteDelivery = Pick<
	MiFollowing,
	| 'followerId'
	| 'followerHost'
	| 'isFollowerHibernated'
	| 'withReplies'
	| 'notify'
	| 'followerSharedInbox'
	| 'followerInbox'
>;

export const followerForNoteDeliverySelection = {
	followerId: following.followerId,
	followerHost: following.followerHost,
	isFollowerHibernated: following.isFollowerHibernated,
	withReplies: following.withReplies,
	notify: following.notify,
	followerSharedInbox: following.followerSharedInbox,
	followerInbox: following.followerInbox,
} as const;

const followingForNoteDeliveryByFolloweeIdPlan = defineCachedQueryPlan((db) => ({
	query: db
		.select(followerForNoteDeliverySelection)
		.from(following)
		.where(eq(following.followeeId, sql.placeholder('followeeId'))),
	selection: followerForNoteDeliverySelection,
	metadata: { type: 'select', tables: [getTableName(following)] },
}));

/**
 * 投稿 1 件の配送に要るフォロワー情報を 1 回で読む。fanout (ローカル・休眠でない)、通知 (notify)、
 * 連合配送 (リモートの inbox) が読む範囲の合計はほぼ全フォロワーなので、1 本で読んで呼び出し側で絞る。
 * 同一リクエスト内は listFollowersForNoteDeliveryForRequest で使い回す。
 */
async function listFollowersForNoteDeliveryFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
): Promise<FollowerForNoteDelivery[]> {
	return await followingForNoteDeliveryByFolloweeIdPlan.execute(db, { followeeId });
}

/** 投稿を配る先になる、リモートのフォロワーの inbox。同じサーバーのフォロワーは 1 行にまとめる。 */
export async function listRemoteFollowerInboxesFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
): Promise<Pick<MiFollowing, 'followerInbox' | 'followerSharedInbox'>[]> {
	return await db
		.selectDistinct({
			// 共有 inbox があれば個別の inbox は使わない。
			followerInbox: sql<
				string | null
			>`CASE WHEN ${following.followerSharedInbox} IS NULL THEN ${following.followerInbox} END`,
			followerSharedInbox: following.followerSharedInbox,
		})
		.from(following)
		.where(and(eq(following.followeeId, followeeId), isNotNull(following.followerHost)));
}

/** 宛先が、今のリモートのフォロワーの inbox か。 */
export async function followerInboxExistsInDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
	inbox: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: following.id })
		.from(following)
		.where(
			and(
				eq(following.followeeId, followeeId),
				isNotNull(following.followerHost),
				or(eq(following.followerSharedInbox, inbox), eq(following.followerInbox, inbox)),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export function followersForNoteDeliveryMemoKey(followeeId: MiUser['id']): string {
	return `followersForNoteDelivery:${followeeId}`;
}

/** 投稿の各ステージ (fanout / 通知 / 連合配送) が同じリクエスト内で同じフォロワー一覧を共有する。 */
export function listFollowersForNoteDeliveryForRequest(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
): Promise<FollowerForNoteDelivery[]> {
	return memoizeInRequest(followersForNoteDeliveryMemoKey(followeeId), () =>
		listFollowersForNoteDeliveryFromDatabase(db, followeeId),
	);
}

export async function listSharedInboxesOfFollowingsFromDatabase(db: MiDrizzleDatabase): Promise<string[]> {
	const rows = await db
		.select({
			followerSharedInbox: following.followerSharedInbox,
			followeeSharedInbox: following.followeeSharedInbox,
		})
		.from(following)
		.where(or(isNotNull(following.followerSharedInbox), isNotNull(following.followeeSharedInbox)));

	return [
		...new Set(
			rows
				.flatMap((row) => [row.followerSharedInbox, row.followeeSharedInbox])
				.filter((inbox): inbox is string => inbox != null),
		),
	];
}

export async function listFollowingsForUnfollowByFollowerIdFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
): Promise<Pick<MiFollowing, 'followerId' | 'followeeId'>[]> {
	return await db
		.select({
			followerId: following.followerId,
			followeeId: following.followeeId,
		})
		.from(following)
		.where(eq(following.followerId, followerId));
}

export async function fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	followeeId: MiUser['id'],
): Promise<MiFollowing | null> {
	const [row] = await db
		.select()
		.from(following)
		.where(and(eq(following.followerId, followerId), eq(following.followeeId, followeeId)))
		.limit(1);

	return row ? deserializeFollowing(row) : null;
}

export async function lockFollowingUserPairInDatabase(
	db: MiDrizzleDatabase,
	followerId: string,
	followeeId: string,
): Promise<void> {
	// 相互フォローの同時処理でも、集計更新の行ロックは同じ順序で取得する。
	await db
		.select({ id: userTable.id })
		.from(userTable)
		.where(inArray(userTable.id, [followerId, followeeId]))
		.orderBy(asc(userTable.id))
		.for('update');
}

export async function createFollowingInDatabase(db: MiDrizzleDatabase, data: FollowingInsert): Promise<MiFollowing> {
	const [row] = await db.insert(following).values(data).returning();

	if (row == null) {
		throw new Error('Failed to create following');
	}

	return deserializeFollowing(row);
}

export async function deleteFollowingAndUpdateUserCountsByIdFromDatabase(
	db: MiDrizzleDatabase,
	id: MiFollowing['id'],
	followerId: MiUser['id'],
	followeeId: MiUser['id'],
): Promise<boolean> {
	return await db.transaction(async (transaction) => {
		const tx = transaction as typeof db;
		const users = await tx
			.select({ id: userTable.id, movedToUri: userTable.movedToUri })
			.from(userTable)
			.where(inArray(userTable.id, [followerId, followeeId]))
			.orderBy(asc(userTable.id))
			.for('update');
		const movedToUriByUserId = new Map(users.map((user) => [user.id, user.movedToUri]));

		const deleted = await tx
			.delete(following)
			.where(and(eq(following.id, id), eq(following.followerId, followerId), eq(following.followeeId, followeeId)))
			.returning({ id: following.id });
		if (deleted.length === 0) {
			return false;
		}

		if (!movedToUriByUserId.get(followerId) && !movedToUriByUserId.get(followeeId)) {
			await Promise.all([
				adjustUserFollowingCountInDatabase(tx, followerId, -1),
				adjustUserFollowersCountInDatabase(tx, followeeId, -1),
			]);
			return true;
		}

		for (const userId of [followerId, followeeId]) {
			if (movedToUriByUserId.get(userId)) {
				continue;
			}

			const [nonMovedFollowees, nonMovedFollowers] = await Promise.all([
				countNonMovedFolloweesByFollowerIdFromDatabase(tx, userId),
				countNonMovedFollowersByFolloweeIdFromDatabase(tx, userId),
			]);
			await updateUserInDatabase(tx, userId, {
				followingCount: nonMovedFollowees,
				followersCount: nonMovedFollowers,
			});
		}

		return true;
	});
}

/** フォローやブロックと同じ順にロックし、互いに待ち合わせない。 */
export async function lockUsersInDatabase(db: MiDrizzleDatabase, userIds: MiUser['id'][]): Promise<void> {
	await db
		.select({ id: userTable.id })
		.from(userTable)
		.where(inArray(userTable.id, userIds))
		.orderBy(asc(userTable.id))
		.for('no key update');
}

const RECOUNT_BATCH_SIZE = 500;

/**
 * フォローとフォロワーの件数を、引っ越していない相手だけで数え直す。引っ越した利用者の件数は変えない。
 * 行をロックしてから数えるので、同時に行うフォローや解除の増減と食い違わない。
 */
export async function recountFollowingsInDatabase(db: MiDrizzleDatabase, userIds: MiUser['id'][]): Promise<void> {
	const ids = [...new Set(userIds)].sort();
	for (let start = 0; start < ids.length; start += RECOUNT_BATCH_SIZE) {
		const batch = ids.slice(start, start + RECOUNT_BATCH_SIZE);
		await db.transaction(async (tx) => {
			await lockUsersInDatabase(tx as MiDrizzleDatabase, batch);
			// 1 人ずつ数えると、統計がないときや一部の利用者に偏るときに、人数分だけ表を読むことがある。
			const ids = sql`${sql.param(batch)}::varchar[]`;
			await tx.execute(sql`
				WITH followees AS (
					SELECT f."followerId" AS id, count(*) AS value FROM "following" f
					JOIN "user" u ON u."id" = f."followeeId" AND u."movedToUri" IS NULL
					WHERE f."followerId" = ANY(${ids}) GROUP BY f."followerId"
				), followers AS (
					SELECT f."followeeId" AS id, count(*) AS value FROM "following" f
					JOIN "user" u ON u."id" = f."followerId" AND u."movedToUri" IS NULL
					WHERE f."followeeId" = ANY(${ids}) GROUP BY f."followeeId"
				)
				UPDATE "user" SET
					"followingCount" = COALESCE(followees.value, 0),
					"followersCount" = COALESCE(followers.value, 0)
				FROM unnest(${ids}) AS target(id)
				LEFT JOIN followees ON followees.id = target.id
				LEFT JOIN followers ON followers.id = target.id
				WHERE "user"."id" = target.id AND "user"."movedToUri" IS NULL
			`);
		});
	}
}

const followingExistsPlan = defineCachedQueryPlan((db) => {
	const selection = { id: following.id };
	return {
		query: db
			.select(selection)
			.from(following)
			.where(
				and(
					eq(following.followerId, sql.placeholder('followerId')),
					eq(following.followeeId, sql.placeholder('followeeId')),
				),
			)
			.limit(1),
		selection,
		metadata: { type: 'select', tables: [getTableName(following)] },
	};
});

export async function followingExistsInDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	followeeId: MiUser['id'],
): Promise<boolean> {
	const [row] = await followingExistsPlan.execute(db, { followerId, followeeId });

	return row != null;
}

export async function updateFollowingByIdInDatabase(
	db: MiDrizzleDatabase,
	id: MiFollowing['id'],
	values: FollowingUpdate,
): Promise<void> {
	await db.update(following).set(values).where(eq(following.id, id));
}

export async function updateFollowingsByFollowerIdInDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	values: FollowingUpdate,
): Promise<void> {
	await db.update(following).set(values).where(eq(following.followerId, followerId));
}

export async function listFollowingsByFollowerHostFromDatabase(
	db: MiDrizzleDatabase,
	followerHost: NonNullable<MiFollowing['followerHost']>,
): Promise<Pick<MiFollowing, 'followerId' | 'followeeId'>[]> {
	return await db
		.select({
			followerId: following.followerId,
			followeeId: following.followeeId,
		})
		.from(following)
		.where(eq(following.followerHost, followerHost));
}

export async function countFollowingsWithRemoteFolloweeHostFromDatabase(db: MiDrizzleDatabase): Promise<number> {
	const [row] = await db.select({ value: count() }).from(following).where(isNotNull(following.followeeHost));

	return row?.value ?? 0;
}

export async function countFollowingsWithRemoteFollowerHostFromDatabase(db: MiDrizzleDatabase): Promise<number> {
	const [row] = await db.select({ value: count() }).from(following).where(isNotNull(following.followerHost));

	return row?.value ?? 0;
}

export async function countNonMovedFolloweesByFollowerIdFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(following)
		.innerJoin(userTable, eq(userTable.id, following.followeeId))
		.where(and(eq(following.followerId, followerId), isNull(userTable.movedToUri)));

	return row?.value ?? 0;
}

export async function countNonMovedFollowersByFolloweeIdFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(following)
		.innerJoin(userTable, eq(userTable.id, following.followerId))
		.where(and(eq(following.followeeId, followeeId), isNull(userTable.movedToUri)));

	return row?.value ?? 0;
}

export async function countMutualFollowingsBetweenUsersFromDatabase(
	db: MiDrizzleDatabase,
	aUserId: MiUser['id'],
	bUserId: MiUser['id'],
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(following)
		.where(
			or(
				and(eq(following.followerId, aUserId), eq(following.followeeId, bUserId)),
				and(eq(following.followerId, bUserId), eq(following.followeeId, aUserId)),
			),
		);

	return row?.value ?? 0;
}

export async function countFollowingsByFollowerIdAndFolloweeHostStateFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	isRemoteFollowee: boolean,
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(following)
		.where(
			and(
				eq(following.followerId, followerId),
				isRemoteFollowee ? isNotNull(following.followeeHost) : isNull(following.followeeHost),
			),
		);

	return row?.value ?? 0;
}

export async function countFollowingsByFolloweeIdAndFollowerHostStateFromDatabase(
	db: MiDrizzleDatabase,
	followeeId: MiUser['id'],
	isRemoteFollower: boolean,
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(following)
		.where(
			and(
				eq(following.followeeId, followeeId),
				isRemoteFollower ? isNotNull(following.followerHost) : isNull(following.followerHost),
			),
		);

	return row?.value ?? 0;
}
