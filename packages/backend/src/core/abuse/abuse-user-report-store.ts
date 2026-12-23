/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { and, asc, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { abuseUserReport } from '@/db/schema/abuse-user-report.js';
import type { AbuseUserReportInsert, AbuseUserReportRow } from '@/db/schema/abuse-user-report.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { AbuseReportResolveType, MiAbuseUserReport } from '@/models/AbuseUserReport.js';
import type { MiUser } from '@/models/User.js';
import { pushIdPaginationConditions } from '@/db/id-pagination.js';

export type AbuseUserReportOrder = 'asc' | 'desc';

function deserializeAbuseUserReport(row: AbuseUserReportRow): MiAbuseUserReport {
	return {
		...row,
		targetUser: null,
		reporter: null,
		assignee: null,
	} as MiAbuseUserReport;
}

export async function fetchAbuseUserReportByIdFromDatabase(
	db: MiDrizzleDatabase,
	id: MiAbuseUserReport['id'],
): Promise<MiAbuseUserReport | null> {
	const [row] = await db.select().from(abuseUserReport).where(eq(abuseUserReport.id, id)).limit(1);

	return row == null ? null : deserializeAbuseUserReport(row);
}

export async function fetchAbuseUserReportByIdOrFailFromDatabase(
	db: MiDrizzleDatabase,
	id: MiAbuseUserReport['id'],
): Promise<MiAbuseUserReport> {
	const report = await fetchAbuseUserReportByIdFromDatabase(db, id);

	if (report == null) {
		throw new Error(`Abuse user report ${id} not found`);
	}

	return report;
}

export async function createAbuseUserReportInDatabase(
	db: MiDrizzleDatabase,
	data: AbuseUserReportInsert,
): Promise<MiAbuseUserReport> {
	const [row] = await db.insert(abuseUserReport).values(data).returning();

	if (row == null) {
		throw new Error('Failed to create abuse user report');
	}

	return deserializeAbuseUserReport(row);
}

export async function resolveAbuseUserReportInDatabase(
	db: MiDrizzleDatabase,
	id: MiAbuseUserReport['id'],
	params: {
		assigneeId: MiUser['id'];
		resolvedAs: AbuseReportResolveType | null;
	},
): Promise<void> {
	await db
		.update(abuseUserReport)
		.set({
			resolved: true,
			assigneeId: params.assigneeId,
			resolvedAs: params.resolvedAs,
		})
		.where(eq(abuseUserReport.id, id));
}

/** 転送済みにしたら true。先に転送済みになっていれば何も変えず false を返す。 */
export async function markAbuseUserReportForwardedInDatabase(
	db: MiDrizzleDatabase,
	id: MiAbuseUserReport['id'],
): Promise<boolean> {
	const updated = await db
		.update(abuseUserReport)
		.set({ forwarded: true })
		.where(and(eq(abuseUserReport.id, id), eq(abuseUserReport.forwarded, false)))
		.returning({ id: abuseUserReport.id });
	return updated.length > 0;
}

export async function updateAbuseUserReportModerationNoteInDatabase(
	db: MiDrizzleDatabase,
	id: MiAbuseUserReport['id'],
	moderationNote: MiAbuseUserReport['moderationNote'] | undefined,
): Promise<void> {
	await db.update(abuseUserReport).set({ moderationNote }).where(eq(abuseUserReport.id, id));
}

export async function listAbuseUserReportsFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		limit: number;
		order: AbuseUserReportOrder;
		sinceId?: string | null;
		untilId?: string | null;
		state?: string | null;
		reporterOrigin?: 'combined' | 'local' | 'remote';
		targetUserOrigin?: 'combined' | 'local' | 'remote';
	},
): Promise<MiAbuseUserReport[]> {
	const conditions: SQL[] = [];
	pushIdPaginationConditions(conditions, abuseUserReport.id, options.sinceId, options.untilId);

	switch (options.state) {
		case 'resolved':
			conditions.push(eq(abuseUserReport.resolved, true));
			break;
		case 'unresolved':
			conditions.push(eq(abuseUserReport.resolved, false));
			break;
	}

	switch (options.reporterOrigin) {
		case 'local':
			conditions.push(isNull(abuseUserReport.reporterHost));
			break;
		case 'remote':
			conditions.push(isNotNull(abuseUserReport.reporterHost));
			break;
	}

	switch (options.targetUserOrigin) {
		case 'local':
			conditions.push(isNull(abuseUserReport.targetUserHost));
			break;
		case 'remote':
			conditions.push(isNotNull(abuseUserReport.targetUserHost));
			break;
	}

	const rows = await db
		.select()
		.from(abuseUserReport)
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.orderBy(options.order === 'asc' ? asc(abuseUserReport.id) : desc(abuseUserReport.id))
		.limit(options.limit);

	return rows.map(deserializeAbuseUserReport);
}
