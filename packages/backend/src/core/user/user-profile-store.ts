/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, count, eq, sql, getTableColumns, getTableName } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { defineCachedQueryPlan } from '@/db/prepared.js';
import { user } from '@/db/schema/user.js';
import { userProfile } from '@/db/schema/user-profile.js';
import type { UserProfileRow } from '@/db/schema/user-profile.js';
import { userSecurityKey } from '@/db/schema/user-security-key.js';
import { deserializeUser } from '@/core/user/user-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { EntityNotFoundError } from '@/misc/db-errors.js';
import { MiUserProfile } from '@/models/UserProfile.js';
import type { MiUser } from '@/models/User.js';

export type UserProfileUpdate = Partial<Omit<UserProfileRow, 'userId'>>;

function deserializeUserProfile(row: UserProfileRow): MiUserProfile {
	return {
		...row,
		user: null,
		pinnedPage: null,
	} as MiUserProfile;
}

const userProfileByUserIdPlan = defineCachedQueryPlan((db) => {
	const selection = getTableColumns(userProfile);
	return {
		query: db
			.select(selection)
			.from(userProfile)
			.where(eq(userProfile.userId, sql.placeholder('userId')))
			.limit(1),
		selection,
		metadata: { type: 'select', tables: [getTableName(userProfile)] },
	};
});

export async function fetchUserProfileByUserIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<MiUserProfile | null> {
	const [row] = await userProfileByUserIdPlan.execute(db, { userId });

	return row ? deserializeUserProfile(row) : null;
}

/** 利用者とプロフィールを、間に別の保存が入らないように 1 つの SQL で読む。 */
export async function fetchUserWithProfileFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<{ user: MiUser; profile: MiUserProfile } | null> {
	const [row] = await db
		.select({ user, profile: userProfile })
		.from(user)
		.innerJoin(userProfile, eq(userProfile.userId, user.id))
		.where(eq(user.id, userId))
		.limit(1);

	return row ? { user: deserializeUser(row.user), profile: deserializeUserProfile(row.profile) } : null;
}

export async function fetchUserProfileByUserIdOrFailFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<MiUserProfile> {
	const row = await fetchUserProfileByUserIdFromDatabase(db, userId);

	if (row == null) {
		throw new EntityNotFoundError(MiUserProfile, { userId });
	}

	return row;
}

export async function fetchUserProfileByEmailFromDatabase(
	db: MiDrizzleDatabase,
	email: NonNullable<MiUserProfile['email']>,
): Promise<MiUserProfile | null> {
	const [row] = await db.select().from(userProfile).where(eq(userProfile.email, email)).limit(1);

	return row ? deserializeUserProfile(row) : null;
}

/** ドメイン (最後の @ より後ろ) は、大文字と小文字の違いを同じアドレスとみなす。@ より前は区別する。 */
export async function countVerifiedUserProfilesByEmailFromDatabase(
	db: MiDrizzleDatabase,
	email: NonNullable<MiUserProfile['email']>,
): Promise<number> {
	const local = email.slice(0, email.lastIndexOf('@') + 1);
	const [row] = await db
		.select({ value: count() })
		.from(userProfile)
		.where(
			and(
				eq(userProfile.emailVerified, true),
				sql`lower(${userProfile.email}) = lower(${email})`,
				sql`starts_with(${userProfile.email}, ${local})`,
			),
		);

	return row?.value ?? 0;
}

export async function fetchUserProfileByEmailVerifyCodeFromDatabase(
	db: MiDrizzleDatabase,
	emailVerifyCode: NonNullable<MiUserProfile['emailVerifyCode']>,
): Promise<MiUserProfile | null> {
	const [row] = await db.select().from(userProfile).where(eq(userProfile.emailVerifyCode, emailVerifyCode)).limit(1);

	return row ? deserializeUserProfile(row) : null;
}

const userProfileByUserIdsPlan = defineCachedQueryPlan((db) => {
	const selection = getTableColumns(userProfile);
	return {
		query: db
			.select(selection)
			.from(userProfile)
			.where(sql`${userProfile.userId} = ANY(${sql.placeholder('userIds')})`),
		selection,
		metadata: { type: 'select', tables: [getTableName(userProfile)] },
	};
});

export async function listUserProfilesByUserIdsFromDatabase(
	db: MiDrizzleDatabase,
	userIds: MiUser['id'][],
): Promise<MiUserProfile[]> {
	if (userIds.length === 0) {
		return [];
	}

	const rows = await userProfileByUserIdsPlan.execute(db, { userIds });

	return rows.map((row) => deserializeUserProfile(row));
}

/** transaction の終わりまで、同じプロフィールの他の更新を待たせる。 */
export async function lockUserProfileByUserIdInDatabase(
	tx: MiDrizzleDatabase,
	userId: MiUser['id'],
): Promise<MiUserProfile> {
	const [row] = await tx.select().from(userProfile).where(eq(userProfile.userId, userId)).for('no key update');

	if (row == null) {
		throw new EntityNotFoundError(MiUserProfile, { userId });
	}

	return deserializeUserProfile(row);
}

export async function updateUserProfileInDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	data: UserProfileUpdate,
): Promise<void> {
	await db.update(userProfile).set(data).where(eq(userProfile.userId, userId));
}

type BirthdayDateCondition = { type: 'single'; value: number } | { type: 'range'; begin: number; end: number };

function birthdayDateConditionSql(condition: BirthdayDateCondition): SQL {
	if (condition.type === 'single') {
		return sql`get_birthday_date("followeeProfile"."birthday") BETWEEN ${condition.value} AND ${condition.value}`;
	}

	if (condition.begin <= condition.end) {
		return sql`get_birthday_date("followeeProfile"."birthday") BETWEEN ${condition.begin} AND ${condition.end}`;
	}

	return sql`(
		get_birthday_date("followeeProfile"."birthday") BETWEEN ${condition.begin} AND 1231
		OR get_birthday_date("followeeProfile"."birthday") BETWEEN 101 AND ${condition.end}
	)`;
}

export async function listFollowingUsersByBirthdayDateFromDatabase(
	db: MiDrizzleDatabase,
	followerId: MiUser['id'],
	condition: BirthdayDateCondition,
	options: {
		limit: number;
		offset: number;
	},
): Promise<{ userId: MiUser['id']; birthdayDate: number }[]> {
	const result = await db.execute<{ user_id: MiUser['id']; birthday_date: string | number }>(sql`
		SELECT "following"."followeeId" AS "user_id",
			get_birthday_date("followeeProfile"."birthday") AS "birthday_date"
		FROM "following"
		INNER JOIN "user_profile" AS "followeeProfile" ON "followeeProfile"."userId" = "following"."followeeId"
		WHERE "following"."followerId" = ${followerId}
			AND ${birthdayDateConditionSql(condition)}
		ORDER BY "birthday_date" ASC
		OFFSET ${options.offset}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => ({
		userId: row.user_id,
		birthdayDate: Number(row.birthday_date),
	}));
}

/**
 * 設定用の秘密鍵を本番の秘密鍵にして、2 要素認証を有効にする。設定用の秘密鍵は 1 度しか使えない。
 * 確認コードを調べている間に、別の要求が使ったか設定をやり直していたら、何も変えずに false を返す。
 */
export async function enableTwoFactorInDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	tempSecret: NonNullable<MiUserProfile['twoFactorTempSecret']>,
	backupCodes: string[],
): Promise<boolean> {
	const updated = await db
		.update(userProfile)
		.set({
			twoFactorSecret: tempSecret,
			twoFactorTempSecret: null,
			twoFactorBackupSecret: backupCodes,
			twoFactorEnabled: true,
		})
		.where(and(eq(userProfile.userId, userId), eq(userProfile.twoFactorTempSecret, tempSecret)))
		.returning({ userId: userProfile.userId });
	return updated.length > 0;
}

export async function unsetUserMfaInDatabase(db: MiDrizzleDatabase, userId: MiUser['id']): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.delete(userSecurityKey).where(eq(userSecurityKey.userId, userId));

		await tx
			.update(userProfile)
			.set({
				twoFactorSecret: null,
				twoFactorTempSecret: null,
				twoFactorBackupSecret: null,
				twoFactorEnabled: false,
				usePasswordLessLogin: false,
			})
			.where(eq(userProfile.userId, userId));
	});
}
