/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, asc, count, desc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { registrationTicket } from '@/db/schema/registration-ticket.js';
import type { RegistrationTicketInsert, RegistrationTicketRow } from '@/db/schema/registration-ticket.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { acquireAdvisoryTransactionLockInDatabase } from '@/misc/db-advisory-lock.js';
import type { MiUser } from '@/models/User.js';
import { pushIdPaginationConditions } from '@/db/id-pagination.js';

export type RegistrationTicketOrder = 'asc' | 'desc';

export async function fetchRegistrationTicketByIdFromDatabase(
	db: MiDrizzleDatabase,
	id: RegistrationTicketRow['id'],
): Promise<RegistrationTicketRow | null> {
	const [row] = await db.select().from(registrationTicket).where(eq(registrationTicket.id, id)).limit(1);

	return row ?? null;
}

/** 未使用で、期限内の招待コード。確認待ちの登録に結び付いていても、登録が終わるまでは未使用として扱う。 */
function usableRegistrationTicketCondition(code: RegistrationTicketRow['code']) {
	return and(
		eq(registrationTicket.code, code),
		isNull(registrationTicket.usedById),
		or(isNull(registrationTicket.expiresAt), gt(registrationTicket.expiresAt, new Date())),
	);
}

export async function isRegistrationTicketUsableInDatabase(
	db: MiDrizzleDatabase,
	code: RegistrationTicketRow['code'],
): Promise<boolean> {
	const [row] = await db
		.select({ id: registrationTicket.id })
		.from(registrationTicket)
		.where(usableRegistrationTicketCondition(code))
		.limit(1);

	return row != null;
}

/**
 * 招待コードを確認待ちの登録に結び付ける。前の確認待ちに結び付いていれば付け替えるので、
 * 途中でやめた登録やメールが届かなかった登録が、招待コードを使えないままにすることはない。
 */
export async function linkRegistrationTicketToPendingUserInDatabase(
	db: MiDrizzleDatabase,
	code: RegistrationTicketRow['code'],
	pendingUserId: NonNullable<RegistrationTicketRow['pendingUserId']>,
): Promise<boolean> {
	const linked = await db
		.update(registrationTicket)
		.set({ pendingUserId })
		.where(usableRegistrationTicketCondition(code))
		.returning({ id: registrationTicket.id });

	return linked.length > 0;
}

/**
 * 招待コードを使用済みにする。同時に使われても、true になるのは 1 回だけ。
 * 確認待ちの登録からは期限を見ない。期限は登録を申し込んだときに確かめてあり、確認の期限のほうが先に来る。
 */
export async function consumeRegistrationTicketInDatabase(
	db: MiDrizzleDatabase,
	target: { code: RegistrationTicketRow['code'] } | { pendingUserId: string },
	usedById: MiUser['id'],
): Promise<boolean> {
	const consumed = await db
		.update(registrationTicket)
		.set({ usedById, usedAt: new Date(), pendingUserId: null })
		.where(
			'code' in target
				? usableRegistrationTicketCondition(target.code)
				: and(eq(registrationTicket.pendingUserId, target.pendingUserId), isNull(registrationTicket.usedById)),
		)
		.returning({ id: registrationTicket.id });

	return consumed.length > 0;
}

export async function countRegistrationTicketsCreatedSinceFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		createdById: MiUser['id'];
		sinceId: string;
	},
): Promise<number> {
	const [row] = await db
		.select({ count: count() })
		.from(registrationTicket)
		.where(and(eq(registrationTicket.createdById, options.createdById), gt(registrationTicket.id, options.sinceId)));

	return row?.count ?? 0;
}

export async function createRegistrationTicketInDatabase(
	db: MiDrizzleDatabase,
	data: RegistrationTicketInsert,
): Promise<RegistrationTicketRow> {
	const [row] = await db.insert(registrationTicket).values(data).returning();

	if (row == null) {
		throw new Error('Failed to create registration ticket');
	}

	return row;
}

export async function createRegistrationTicketWithinLimitInDatabase(
	db: MiDrizzleDatabase,
	data: RegistrationTicketInsert & { createdById: MiUser['id'] },
	options: {
		sinceId: string;
		limit: number;
	},
): Promise<RegistrationTicketRow | null> {
	return await db.transaction(async (tx) => {
		await acquireAdvisoryTransactionLockInDatabase(tx, 'invitation-limit', data.createdById);
		const count = await countRegistrationTicketsCreatedSinceFromDatabase(tx, {
			createdById: data.createdById,
			sinceId: options.sinceId,
		});
		if (count >= options.limit) {
			return null;
		}

		const [row] = await tx.insert(registrationTicket).values(data).returning();
		if (row == null) {
			throw new Error('Failed to create registration ticket');
		}
		return row;
	});
}

export async function createRegistrationTicketsInDatabase(
	db: MiDrizzleDatabase,
	data: RegistrationTicketInsert[],
): Promise<RegistrationTicketRow[]> {
	if (data.length === 0) {
		return [];
	}

	const rows = await db.insert(registrationTicket).values(data).returning();
	const rowById = new Map(rows.map((row) => [row.id, row]));

	return data.map((ticket) => {
		const row = rowById.get(ticket.id);
		if (row == null) {
			throw new Error(`Failed to create registration ticket ${ticket.id}`);
		}
		return row;
	});
}

export async function deleteRegistrationTicketFromDatabase(
	db: MiDrizzleDatabase,
	id: RegistrationTicketRow['id'],
): Promise<void> {
	await db.delete(registrationTicket).where(eq(registrationTicket.id, id));
}

/**
 * invite/list 向け。自分が作成した招待コードをページネーションして列挙する。
 */
export async function listRegistrationTicketsCreatedByFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		createdById: MiUser['id'];
		limit: number;
		order: RegistrationTicketOrder;
		sinceId?: string | null;
		untilId?: string | null;
	},
): Promise<RegistrationTicketRow[]> {
	const conditions: SQL[] = [eq(registrationTicket.createdById, options.createdById)];
	pushIdPaginationConditions(conditions, registrationTicket.id, options.sinceId, options.untilId);

	return await db
		.select()
		.from(registrationTicket)
		.where(and(...conditions))
		.orderBy(options.order === 'asc' ? asc(registrationTicket.id) : desc(registrationTicket.id))
		.limit(options.limit);
}

/**
 * admin/invite/list 向け。unused/used/expired/all のフィルタと createdAt/usedAt ソートで一覧を返す。
 */
export async function listRegistrationTicketsForAdminFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		limit: number;
		offset: number;
		type: 'unused' | 'used' | 'expired' | 'all';
		sort?: '+createdAt' | '-createdAt' | '+usedAt' | '-usedAt';
	},
): Promise<RegistrationTicketRow[]> {
	const conditions: SQL[] = [];

	switch (options.type) {
		case 'unused':
			conditions.push(isNull(registrationTicket.usedById));
			break;
		case 'used':
			conditions.push(isNotNull(registrationTicket.usedById));
			break;
		case 'expired':
			conditions.push(lt(registrationTicket.expiresAt, new Date()));
			break;
	}

	let orderBy: SQL;
	switch (options.sort) {
		case '+createdAt':
			orderBy = desc(registrationTicket.id);
			break;
		case '-createdAt':
			orderBy = asc(registrationTicket.id);
			break;
		case '+usedAt':
			orderBy = sql`${registrationTicket.usedAt} DESC NULLS LAST`;
			break;
		case '-usedAt':
			orderBy = sql`${registrationTicket.usedAt} ASC NULLS FIRST`;
			break;
		default:
			orderBy = desc(registrationTicket.id);
			break;
	}

	return await db
		.select()
		.from(registrationTicket)
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.orderBy(orderBy)
		.limit(options.limit)
		.offset(options.offset);
}
