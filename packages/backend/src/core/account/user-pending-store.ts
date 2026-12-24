/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { eq, lt } from 'drizzle-orm';
import { userPending } from '@/db/schema/user-pending.js';
import type { UserPendingInsert, UserPendingRow } from '@/db/schema/user-pending.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { MiUserPending } from '@/models/UserPending.js';

function deserializeUserPending(row: UserPendingRow): MiUserPending {
	return row as MiUserPending;
}

export async function createUserPendingInDatabase(
	db: MiDrizzleDatabase,
	data: UserPendingInsert,
): Promise<MiUserPending> {
	const [row] = await db.insert(userPending).values(data).returning();

	if (!row) {
		throw new Error('Pending user row was not created');
	}

	return deserializeUserPending(row);
}

/** 確認待ちの登録の期限。確認メールの文面と、画面の文言 (_signup.emailSent) にも同じ値を書いている。 */
const USER_PENDING_EXPIRY_MS = 1000 * 60 * 30;

export function isUserPendingExpired(pending: MiUserPending): boolean {
	return Date.now() - parseId(pending.id).date.getTime() > USER_PENDING_EXPIRY_MS;
}

export async function fetchUserPendingByCodeFromDatabase(
	db: MiDrizzleDatabase,
	code: string,
): Promise<MiUserPending | null> {
	const [row] = await db.select().from(userPending).where(eq(userPending.code, code)).limit(1);

	return row ? deserializeUserPending(row) : null;
}

/** 消したら true。同じ確認コードが同時に使われても、true になるのは 1 回だけ。 */
export async function deleteUserPendingFromDatabase(db: MiDrizzleDatabase, id: MiUserPending['id']): Promise<boolean> {
	const deleted = await db.delete(userPending).where(eq(userPending.id, id)).returning({ id: userPending.id });

	return deleted.length > 0;
}

export async function deleteExpiredUserPendingsFromDatabase(db: MiDrizzleDatabase): Promise<void> {
	await db.delete(userPending).where(lt(userPending.id, genId(Date.now() - USER_PENDING_EXPIRY_MS)));
}
