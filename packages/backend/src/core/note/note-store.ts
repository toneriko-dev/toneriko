/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	and,
	asc,
	count,
	desc,
	eq,
	getTableColumns,
	gt,
	inArray,
	isNotNull,
	isNull,
	lt,
	or,
	sql,
	getTableName,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { defineCachedQueryPlan, defineQueryPlan } from '@/db/prepared.js';
import { note } from '@/db/schema/note.js';
import { denyListLikePatterns } from '@/misc/host-list.js';
import type { NoteInsert, NoteRow } from '@/db/schema/note.js';
import { driveFile } from '@/db/schema/drive-file.js';
import { poll } from '@/db/schema/poll.js';
import type { PollInsert } from '@/db/schema/poll.js';
import { user as userTable } from '@/db/schema/user.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import {
	createInlineDbOutboxInsert,
	MAX_PREPARED_INLINE_JOB_ROWS,
	prepareInlineDbOutboxJobs,
} from '@/core/queue/queue-outbox-store.js';
import { isAllUgcHiddenFromVisitor } from '@/core/note/visitor-visibility.js';
import type { VisitorVisibilityMeta } from '@/core/note/visitor-visibility.js';
import type { InlineDbOutboxJob } from '@/core/queue/queue-outbox-store.js';
import type { DbNotePostCreateJobData } from '@/core/queue/types.js';
import { following } from '@/db/schema/following.js';
import { cacheVersion } from '@/db/schema/cache-version.js';
import { followerForNoteDeliverySelection } from '@/core/user/following-store.js';
import type { FollowerForNoteDelivery } from '@/core/user/following-store.js';
import { channel as channelTable } from '@/db/schema/channel.js';
import type { ChannelRow } from '@/db/schema/channel.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { EntityNotFoundError } from '@/misc/db-errors.js';
import type { MiNote } from '@/models/Note.js';
import type { MiChannel } from '@/models/Channel.js';
import type { MiRemoteUser, MiUser } from '@/models/User.js';
import { deserializeUser } from '@/core/user/user-store.js';
import { sqlLikeEscape } from '@/misc/sql-like-escape.js';
import { estimateRows } from '@/db/estimate.js';
import { parseId } from '@/misc/id/parse-id.js';
import { uuidv7LowerBoundAt } from '@/misc/id/uuidv7.js';
import { PER_NOTE_REACTION_USER_PAIR_CACHE_MAX } from '@/const.js';

function deserializeNote(row: NoteRow): MiNote {
	return {
		...row,
		reply: null,
		renote: null,
		user: null,
		channel: null,
	} as MiNote;
}

function deserializeChannelForNote(row: ChannelRow): MiChannel {
	return {
		...row,
		user: null,
		banner: null,
	} as MiChannel;
}

function noteColumn(alias: string, column: keyof NoteRow): SQL {
	return sql.raw(`"${alias}"."${column}"`);
}

function quoteContentCondition(alias: string): SQL {
	return sql`(
		${noteColumn(alias, 'text')} IS NOT NULL
		OR ${noteColumn(alias, 'cw')} IS NOT NULL
		OR ${noteColumn(alias, 'replyId')} IS NOT NULL
		OR ${noteColumn(alias, 'hasPoll')} = TRUE
		OR ${noteColumn(alias, 'fileIds')} != '{}'
	)`;
}

function quoteCondition(alias: string): SQL {
	return sql`(
		${noteColumn(alias, 'renoteId')} IS NOT NULL
		AND ${quoteContentCondition(alias)}
	)`;
}

function pureRenoteCondition(alias: string): SQL {
	return sql`(
		${noteColumn(alias, 'renoteId')} IS NOT NULL
		AND NOT (${quoteContentCondition(alias)})
	)`;
}

/** 未ログインの閲覧者がありうる一覧は、サーバー設定も渡さないと呼び出せないようにする。 */
type NoteViewer = { me: { id: MiUser['id'] } } | ({ me: { id: MiUser['id'] } | null } & VisitorVisibilityMeta);

/** 未ログインの閲覧者に設定で見せない投稿者の投稿を、一覧から除く条件。ログイン中なら空。 */
function visitorNoteConditions(viewer: NoteViewer): SQL[] {
	if (viewer.me != null || !('ugcVisibilityForVisitor' in viewer) || viewer.ugcVisibilityForVisitor === 'all') {
		return [];
	}
	return [viewer.ugcVisibilityForVisitor === 'local' ? sql`"note"."userHost" IS NULL` : sql`FALSE`];
}

function noteVisibilityCondition(viewer: NoteViewer, alias = 'note'): SQL {
	const { me } = viewer;
	const visibility = noteColumn(alias, 'visibility');
	if (me == null) {
		// 'local' はここでは絞らない。返信・リノート・クリップなど、ノートに付随して出る一覧にも使うため、
		// 投稿者のホストで絞る一覧だけが visitorNoteConditions を併用する。
		if ('ugcVisibilityForVisitor' in viewer && isAllUgcHiddenFromVisitor(viewer)) {
			return sql`FALSE`;
		}
		return sql`(${visibility} = 'public' OR ${visibility} = 'home')`;
	}

	return sql`(
		(${visibility} = 'public' OR ${visibility} = 'home')
		OR ${noteColumn(alias, 'userId')} = ${me.id}
		OR ARRAY[${me.id}]::varchar[] <@ ${noteColumn(alias, 'visibleUserIds')}
		OR (
			${visibility} = 'followers'
			AND (
				ARRAY[${me.id}]::varchar[] <@ ${noteColumn(alias, 'mentions')}
				OR ${noteColumn(alias, 'userId')} IN (SELECT "followeeId" FROM "following" WHERE "followerId" = ${me.id})
				OR ${noteColumn(alias, 'replyUserId')} = ${me.id}
			)
		)
	)`;
}

function blockedHostCondition(alias: string, blockedHosts: string[]): SQL {
	// ホストとして読めない項目は除かれるので、一覧が空でなくてもパターンが空になりうる。空の ARRAY[] は
	// PostgreSQL が型を決められずに失敗するため、パターンの数で判定する。
	const patterns = denyListLikePatterns(blockedHosts);
	if (patterns.length === 0) {
		return sql`TRUE`;
	}
	return sql`(
		${noteColumn(alias, 'userId')} IS NULL
		OR ${noteColumn(alias, 'userHost')} IS NULL
		OR ${noteColumn(alias, 'userHost')} NOT ILIKE ALL(ARRAY[${sql.join(
			patterns.map((pattern) => sql`${pattern}`),
			sql`, `,
		)}])
	)`;
}

/**
 * ホストの判定には非正規化済みの replyUserId/replyUserHost (renote も同様) を使い、
 * 返信・リノート先の行を追加取得しない。fanout-timeline.ts も同じ列で判定する。
 */
function blockedRelatedHostCondition(idColumn: keyof NoteRow, hostColumn: keyof NoteRow, blockedHosts: string[]): SQL {
	const patterns = denyListLikePatterns(blockedHosts);
	if (patterns.length === 0) {
		return sql`TRUE`;
	}
	return sql`(
		${noteColumn('note', idColumn)} IS NULL
		OR ${noteColumn('note', hostColumn)} IS NULL
		OR ${noteColumn('note', hostColumn)} NOT ILIKE ALL(ARRAY[${sql.join(
			patterns.map((pattern) => sql`${pattern}`),
			sql`, `,
		)}])
	)`;
}

function suspendedUserCondition(): SQL {
	return sql`
		"user"."isSuspended" = FALSE
		AND ("replyUser"."id" IS NULL OR "replyUser"."isSuspended" = FALSE)
		AND ("renoteUser"."id" IS NULL OR "renoteUser"."isSuspended" = FALSE)
	`;
}

function mutedUserCondition(alias: string, me: { id: MiUser['id'] }): SQL {
	return sql`
		(
			${noteColumn(alias, 'userId')} IS NULL
			OR ${noteColumn(alias, 'userId')} NOT IN (SELECT "muteeId" FROM "muting" WHERE "muterId" = ${me.id})
		)
		AND (
			${noteColumn(alias, 'replyUserId')} IS NULL
			OR ${noteColumn(alias, 'replyUserId')} NOT IN (SELECT "muteeId" FROM "muting" WHERE "muterId" = ${me.id})
		)
		AND (
			${noteColumn(alias, 'renoteUserId')} IS NULL
			OR ${noteColumn(alias, 'renoteUserId')} NOT IN (SELECT "muteeId" FROM "muting" WHERE "muterId" = ${me.id})
		)
		AND (
			${noteColumn(alias, 'userHost')} IS NULL
			OR NOT ((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = ${me.id})::jsonb ? ${noteColumn(alias, 'userHost')})
		)
		AND (
			${noteColumn(alias, 'replyUserHost')} IS NULL
			OR NOT ((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = ${me.id})::jsonb ? ${noteColumn(alias, 'replyUserHost')})
		)
		AND (
			${noteColumn(alias, 'renoteUserHost')} IS NULL
			OR NOT ((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = ${me.id})::jsonb ? ${noteColumn(alias, 'renoteUserHost')})
		)
	`;
}

function blockedUserCondition(alias: string, me: { id: MiUser['id'] }): SQL {
	return sql`
		(
			${noteColumn(alias, 'userId')} IS NULL
			OR ${noteColumn(alias, 'userId')} NOT IN (SELECT "blockerId" FROM "blocking" WHERE "blockeeId" = ${me.id})
		)
		AND (
			${noteColumn(alias, 'replyUserId')} IS NULL
			OR ${noteColumn(alias, 'replyUserId')} NOT IN (SELECT "blockerId" FROM "blocking" WHERE "blockeeId" = ${me.id})
		)
		AND (
			${noteColumn(alias, 'renoteUserId')} IS NULL
			OR ${noteColumn(alias, 'renoteUserId')} NOT IN (SELECT "blockerId" FROM "blocking" WHERE "blockeeId" = ${me.id})
		)
	`;
}

function mutedUserRenotesCondition(me: { id: MiUser['id'] }): SQL {
	return sql`NOT (
		${pureRenoteCondition('note')}
		AND "note"."userId" IN (SELECT "muteeId" FROM "renote_muting" WHERE "muterId" = ${me.id})
	)`;
}

function baseNoteFilteringCondition(me: { id: MiUser['id'] } | null, blockedHosts: string[]): SQL {
	const conditions: SQL[] = [noteHostAndSuspensionFilteringCondition(blockedHosts)];

	if (me != null) {
		conditions.push(
			mutedUserCondition('note', me),
			blockedUserCondition('note', me),
			mutedUserCondition('renote', me),
			blockedUserCondition('renote', me),
		);
	}

	return sql.join(
		conditions.map((condition) => sql`(${condition})`),
		sql` AND `,
	);
}

function noteHostAndSuspensionFilteringCondition(blockedHosts: string[]): SQL {
	return sql.join(
		[
			blockedHostCondition('note', blockedHosts),
			blockedRelatedHostCondition('replyUserId', 'replyUserHost', blockedHosts),
			blockedRelatedHostCondition('renoteUserId', 'renoteUserHost', blockedHosts),
			suspendedUserCondition(),
		].map((condition) => sql`(${condition})`),
		sql` AND `,
	);
}

function blockedHostConditionExcludeAuthor(blockedHosts: string[]): SQL {
	const patterns = denyListLikePatterns(blockedHosts);
	if (patterns.length === 0) {
		return sql`TRUE`;
	}
	const nonBlockedHost = (column: SQL): SQL =>
		sql`${column} NOT ILIKE ALL(ARRAY[${sql.join(
			patterns.map((pattern) => sql`${pattern}`),
			sql`, `,
		)}])`;
	const instanceSuspension = (idColumn: keyof NoteRow, hostColumn: keyof NoteRow): SQL => sql`(
		${noteColumn('note', idColumn)} IS NULL
		OR "note"."userId" = ${noteColumn('note', idColumn)}
		OR ${noteColumn('note', hostColumn)} IS NULL
		OR ${nonBlockedHost(noteColumn('note', hostColumn))}
	)`;

	return sql`
		${instanceSuspension('replyUserId', 'replyUserHost')}
		AND ${instanceSuspension('renoteUserId', 'renoteUserHost')}
	`;
}

function suspendedUserConditionExcludeAuthor(): SQL {
	return sql`
		(
			"replyUser"."id" IS NULL
			OR "user"."id" = "replyUser"."id"
			OR "replyUser"."isSuspended" = FALSE
		)
		AND (
			"renoteUser"."id" IS NULL
			OR "user"."id" = "renoteUser"."id"
			OR "renoteUser"."isSuspended" = FALSE
		)
	`;
}

function mutedUserConditionExcludeUser(alias: string, me: { id: MiUser['id'] }, excludeUserId: MiUser['id']): SQL {
	const mutingQuery = sql`SELECT "muteeId" FROM "muting" WHERE "muterId" = ${me.id} AND "muteeId" != ${excludeUserId}`;

	return sql`
		(
			${noteColumn(alias, 'userId')} IS NULL
			OR ${noteColumn(alias, 'userId')} NOT IN (${mutingQuery})
		)
		AND (
			${noteColumn(alias, 'replyUserId')} IS NULL
			OR ${noteColumn(alias, 'replyUserId')} NOT IN (${mutingQuery})
		)
		AND (
			${noteColumn(alias, 'renoteUserId')} IS NULL
			OR ${noteColumn(alias, 'renoteUserId')} NOT IN (${mutingQuery})
		)
		AND (
			${noteColumn(alias, 'userHost')} IS NULL
			OR NOT ((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = ${me.id})::jsonb ? ${noteColumn(alias, 'userHost')})
		)
		AND (
			${noteColumn(alias, 'replyUserHost')} IS NULL
			OR NOT ((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = ${me.id})::jsonb ? ${noteColumn(alias, 'replyUserHost')})
		)
		AND (
			${noteColumn(alias, 'renoteUserHost')} IS NULL
			OR NOT ((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = ${me.id})::jsonb ? ${noteColumn(alias, 'renoteUserHost')})
		)
	`;
}

function userTimelineFilteringCondition(
	me: { id: MiUser['id'] } | null,
	blockedHosts: string[],
	authorId: MiUser['id'],
): SQL {
	const conditions: SQL[] = [blockedHostConditionExcludeAuthor(blockedHosts), suspendedUserConditionExcludeAuthor()];

	if (me != null) {
		conditions.push(
			mutedUserConditionExcludeUser('note', me, authorId),
			blockedUserCondition('note', me),
			mutedUserConditionExcludeUser('renote', me, authorId),
			blockedUserCondition('renote', me),
		);
	}

	return sql.join(
		conditions.map((condition) => sql`(${condition})`),
		sql` AND `,
	);
}

function clipNoteFilteringCondition(me: { id: MiUser['id'] } | null, blockedHosts: string[]): SQL {
	const conditions: SQL[] = [
		blockedHostCondition('note', blockedHosts),
		blockedRelatedHostCondition('replyUserId', 'replyUserHost', blockedHosts),
		blockedRelatedHostCondition('renoteUserId', 'renoteUserHost', blockedHosts),
	];

	if (me != null) {
		conditions.push(
			mutedUserCondition('note', me),
			blockedUserCondition('note', me),
			mutedUserCondition('renote', me),
			blockedUserCondition('renote', me),
		);
	}

	return sql.join(
		conditions.map((condition) => sql`(${condition})`),
		sql` AND `,
	);
}

function mutedNoteThreadCondition(me: { id: MiUser['id'] }): SQL {
	const mutedQuery = sql`SELECT "threadId" FROM "note_thread_muting" WHERE "userId" = ${me.id}`;

	return sql`
		"note"."id" NOT IN (${mutedQuery})
		AND (
			"note"."threadId" IS NULL
			OR "note"."threadId" NOT IN (${mutedQuery})
		)
	`;
}

function notePaginationCondition(options: { sinceId?: MiNote['id'] | null; untilId?: MiNote['id'] | null }): SQL {
	if (options.sinceId && options.untilId) {
		return sql`"note"."id" > ${options.sinceId} AND "note"."id" < ${options.untilId}`;
	}

	if (options.sinceId) {
		return sql`"note"."id" > ${options.sinceId}`;
	}

	if (options.untilId) {
		return sql`"note"."id" < ${options.untilId}`;
	}

	return sql`TRUE`;
}

function notePaginationOrder(options: { sinceId?: MiNote['id'] | null; untilId?: MiNote['id'] | null }): SQL {
	return options.sinceId && !options.untilId ? sql.raw('ASC') : sql.raw('DESC');
}

const noteColumnKeys = Object.keys(getTableColumns(note)) as (keyof NoteInsert)[];

// updatedAt は null を取る timestamp。drizzle の timestamp 変換は placeholder の null で toISOString を呼んで落ちるため、
// 変換を通さず ISO 文字列か null を timestamptz として渡す。
function notePlaceholder(key: keyof NoteInsert, name: string): unknown {
	return key === 'updatedAt' ? sql`${sql.placeholder(name)}::timestamptz` : sql.placeholder(name);
}

function notePlanValue(key: keyof NoteInsert, value: unknown): unknown {
	return key === 'updatedAt' && value instanceof Date ? value.toISOString() : value;
}

const noteInsertPlaceholders = Object.fromEntries(
	noteColumnKeys.map((key) => [key, notePlaceholder(key, key)]),
) as unknown as NoteInsert;

const noteInsertPlan = defineQueryPlan((db) => ({
	query: db.insert(note).values(noteInsertPlaceholders),
	metadata: { type: 'insert', tables: [getTableName(note)] },
	mutationTables: [note],
}));

/** 全列が揃う場合だけ固定形を使い、欠けた列の DEFAULT は通常の builder に任せる。 */
export async function createNoteInDatabase(db: MiDrizzleDatabase, values: NoteInsert): Promise<void> {
	if (noteColumnKeys.every((key) => values[key] !== undefined)) {
		await noteInsertPlan.execute(
			db,
			Object.fromEntries(noteColumnKeys.map((key) => [key, notePlanValue(key, values[key])])),
		);
		return;
	}
	await db.insert(note).values(values);
}

/**
 * アンテナ一覧キャッシュの世代 (listActiveAntennasFromDatabaseCachedByVersion)。投稿を書き込む文と
 * post-create の snapshot を読む文に同乗させ、照合のための往復を増やさない。行が無ければ null。
 */
const antennasCacheVersionSql = sql<
	number | null
>`(select ${cacheVersion.version} from ${cacheVersion} where ${cacheVersion.key} = 'antennas')`;

const noteCreationPlaceholders = Object.fromEntries(
	noteColumnKeys.map((key) => [key, notePlaceholder(key, `note_${key}`)]),
) as unknown as NoteInsert;

function noteCreationPlan(rowCount: number) {
	return defineQueryPlan((db) => {
		// FK確認を伴うnote挿入を先行させ、著者行の更新とのロック順を維持する。
		const insertedNote = db
			.$with('inserted_note')
			.as(db.insert(note).values(noteCreationPlaceholders).returning({ userId: note.userId }));
		const writes =
			rowCount > 0
				? [insertedNote, db.$with('enqueued_jobs').as(createInlineDbOutboxInsert(db, rowCount))]
				: [insertedNote];
		const selection = {
			...getTableColumns(userTable),
			// 投稿行と同じ snapshot で読む。この後に読むアンテナ一覧は、この世代以上に新しい。
			antennasVersion: antennasCacheVersionSql,
		};
		return {
			query: db
				.with(...writes)
				.update(userTable)
				.set({
					updatedAt: sql`${sql.param(sql.placeholder('updatedAt'), userTable.updatedAt)}`,
					notesCount: sql`${userTable.notesCount} + 1`,
				})
				.where(eq(userTable.id, sql`(select ${insertedNote.userId} from ${insertedNote})`))
				.returning(selection),
			selection,
			metadata: { type: 'insert', tables: [getTableName(note), getTableName(userTable), getTableName(queueOutbox)] },
			mutationTables: [note, userTable, queueOutbox],
		};
	});
}

const noteCreationPlans = Array.from({ length: MAX_PREPARED_INLINE_JOB_ROWS + 1 }, (_, rowCount) =>
	noteCreationPlan(rowCount),
);

/** 追加の集計・poll等は呼び出し元のtransactionに残し、基本3書き込みの往復だけをまとめる。 */
export async function createNoteWithAuthorAndInlineJobsInDatabase(
	db: MiDrizzleDatabase,
	noteValues: Required<NoteInsert>,
	dataList: DbNotePostCreateJobData[],
	opts: Parameters<typeof prepareInlineDbOutboxJobs>[2],
): Promise<{ author: MiUser; jobs: InlineDbOutboxJob[]; antennasVersion: number | null }> {
	const { jobs, values } = prepareInlineDbOutboxJobs('notePostCreate', dataList, opts);
	for (const key of noteColumnKeys) values[`note_${key}`] = notePlanValue(key, noteValues[key]);
	const plan = noteCreationPlans[dataList.length] ?? noteCreationPlan(dataList.length);
	const [row] = await plan.execute(db, values);
	if (row == null) throw new EntityNotFoundError('MiUser', { id: noteValues.userId });
	const { antennasVersion, ...author } = row;
	return { author: deserializeUser(author), jobs, antennasVersion };
}

export async function createNoteWithPollInDatabase(
	db: MiDrizzleDatabase,
	noteValues: NoteInsert,
	pollValues: PollInsert,
): Promise<void> {
	await db.transaction(async (tx) => {
		await createNoteInDatabase(tx, noteValues);

		await tx.insert(poll).values(pollValues);
	});
}

const noteByIdPlan = defineCachedQueryPlan((db) => {
	const selection = getTableColumns(note);
	return {
		query: db
			.select(selection)
			.from(note)
			.where(eq(note.id, sql.placeholder('id')))
			.limit(1),
		selection,
		metadata: { type: 'select', tables: [getTableName(note)] },
	};
});

export async function fetchNoteByIdFromDatabase(db: MiDrizzleDatabase, id: MiNote['id']): Promise<MiNote | null> {
	const [row] = await noteByIdPlan.execute(db, { id });

	return row ? deserializeNote(row) : null;
}

const notePostCreateSnapshotPlan = defineCachedQueryPlan((db) => {
	const followerFields = Object.entries(followerForNoteDeliverySelection).flatMap(([key, column]) => [
		sql`${key}::text`,
		sql`${column}`,
	]);
	const antennasCacheVersion = alias(cacheVersion, 'antennas_cache_version');
	const selection = {
		note: getTableColumns(note),
		user: getTableColumns(userTable),
		rolesVersion: sql<number>`coalesce(${cacheVersion.version}, 0)`,
		antennasVersion: antennasCacheVersion.version,
		// 本文や著者行をフォロワー人数ぶん複製せず、同じsnapshotで配送先を取得する。
		followers: sql<FollowerForNoteDelivery[]>`(
			select coalesce(jsonb_agg(jsonb_build_object(${sql.join(followerFields, sql`, `)})), '[]'::jsonb)
			from ${following} where ${following.followeeId} = ${note.userId}
		)`,
	};
	return {
		query: db
			.select(selection)
			.from(note)
			.innerJoin(userTable, eq(userTable.id, note.userId))
			.leftJoin(cacheVersion, eq(cacheVersion.key, 'roles'))
			.leftJoin(antennasCacheVersion, eq(antennasCacheVersion.key, 'antennas'))
			.where(eq(note.id, sql.placeholder('id')))
			.limit(1),
		selection,
		metadata: {
			type: 'select',
			tables: [getTableName(note), getTableName(userTable), getTableName(following), getTableName(cacheVersion)],
		},
	};
});

export async function fetchNotePostCreateSnapshotFromDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
): Promise<{
	note: MiNote;
	user: MiUser;
	followers: FollowerForNoteDelivery[];
	rolesVersion: number;
	antennasVersion: number | null;
} | null> {
	const [row] = await notePostCreateSnapshotPlan.execute(db, { id });
	if (row == null) return null;
	const user = deserializeUser(row.user);
	return {
		note: deserializeNote(row.note),
		user,
		followers: row.followers,
		rolesVersion: row.rolesVersion,
		antennasVersion: row.antennasVersion,
	};
}

export async function fetchNoteByIdAndUserIdFromDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	userId: MiUser['id'],
): Promise<MiNote | null> {
	const [row] = await db
		.select()
		.from(note)
		.where(and(eq(note.id, id), eq(note.userId, userId)))
		.limit(1);

	return row ? deserializeNote(row) : null;
}

export async function fetchNoteByIdOrFailFromDatabase(db: MiDrizzleDatabase, id: MiNote['id']): Promise<MiNote> {
	const found = await fetchNoteByIdFromDatabase(db, id);

	if (found == null) {
		throw new EntityNotFoundError('MiNote', { id });
	}

	return found;
}

const noteByIdsPlan = defineCachedQueryPlan((db) => {
	const selection = getTableColumns(note);
	return {
		query: db
			.select(selection)
			.from(note)
			.where(sql`${note.id} = ANY(${sql.placeholder('ids')})`),
		selection,
		metadata: { type: 'select', tables: [getTableName(note)] },
	};
});

export async function listNotesByIdsFromDatabase(db: MiDrizzleDatabase, ids: MiNote['id'][]): Promise<MiNote[]> {
	if (ids.length === 0) {
		return [];
	}

	// IN (...) は件数ぶんプレースホルダが増えて SQL の形が変わるため、
	// 形を固定できる = ANY(配列1個) にして組み立て済みを使い回す
	const rows = await noteByIdsPlan.execute(db, { ids });

	return rows.map((row) => deserializeNote(row));
}

export async function listNotesByUserIdAndRenoteIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	renoteId: MiNote['id'],
): Promise<MiNote[]> {
	const rows = await db
		.select()
		.from(note)
		.where(and(eq(note.userId, userId), eq(note.renoteId, renoteId)));

	return rows.map((row) => deserializeNote(row));
}

export async function countNotesByUserIdFromDatabase(db: MiDrizzleDatabase, userId: MiUser['id']): Promise<number> {
	const [row] = await db.select({ value: count() }).from(note).where(eq(note.userId, userId));

	return row?.value ?? 0;
}

export async function countNotesByUserHostFromDatabase(
	db: MiDrizzleDatabase,
	userHost: MiNote['userHost'],
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(note)
		.where(userHost == null ? isNull(note.userHost) : eq(note.userHost, userHost));

	return row?.value ?? 0;
}

export async function countNotesByUserIdAndChannelIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	channelId: NonNullable<MiNote['channelId']>,
): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(note)
		.where(and(eq(note.userId, userId), eq(note.channelId, channelId)));

	return row?.value ?? 0;
}

export async function listNotesByUserIdWithPaginationFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiNote['id'] | null;
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [eq(note.userId, userId)];

	if (options.sinceId) {
		conditions.push(gt(note.id, options.sinceId));
	}

	const rows = await db
		.select()
		.from(note)
		.where(and(...conditions))
		.orderBy(asc(note.id))
		.limit(options.limit);

	return rows.map((row) => deserializeNote(row));
}

export async function deleteNotesByIdsFromDatabase(db: MiDrizzleDatabase, ids: MiNote['id'][]): Promise<void> {
	if (ids.length === 0) {
		return;
	}

	await db.delete(note).where(inArray(note.id, ids));
}

/** 行を削除したら true。並行した削除で既に消えていれば false。 */
export async function deleteNoteAndDecrementParentRepliesCountFromDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	userId: MiUser['id'],
): Promise<boolean> {
	return await db.transaction(async (tx) => {
		const [deleted] = await tx
			.delete(note)
			.where(and(eq(note.id, id), eq(note.userId, userId)))
			.returning({ replyId: note.replyId });

		if (deleted == null) return false;
		if (deleted.replyId != null) {
			await tx
				.update(note)
				.set({ repliesCount: sql`${note.repliesCount} - 1` })
				.where(eq(note.id, deleted.replyId));
		}
		return true;
	});
}

/**
 * リモートで編集されたノートの内容を書き換える。受け取った編集が保存済みより新しいときだけ書き、書き換えた行を返す。
 * 古い編集や、同じ編集の二重配送は null (判定と書き込みを 1 文にして、順番が前後した配送でも古い内容に戻さない)。
 */
export async function updateRemoteNoteContentInDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	userId: MiUser['id'],
	values: Pick<
		MiNote,
		| 'text'
		| 'cw'
		| 'visibility'
		| 'fileIds'
		| 'attachedFileTypes'
		| 'emojis'
		| 'tags'
		| 'mentions'
		| 'mentionedRemoteUsers'
	> & { updatedAt: Date },
): Promise<MiNote | null> {
	const [row] = await db
		.update(note)
		.set(values)
		.where(
			and(eq(note.id, id), eq(note.userId, userId), or(isNull(note.updatedAt), lt(note.updatedAt, values.updatedAt))),
		)
		.returning();
	return row == null ? null : deserializeNote(row);
}

export async function incrementNoteRepliesCountInDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	amount: number,
): Promise<void> {
	await db
		.update(note)
		.set({ repliesCount: sql`${note.repliesCount} + ${amount}` })
		.where(eq(note.id, id));
}

export async function incrementNoteRenoteCountInDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	amount: number,
): Promise<void> {
	await db
		.update(note)
		.set({ renoteCount: sql`${note.renoteCount} + ${amount}` })
		.where(eq(note.id, id));
}

export async function incrementNoteReactionInDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	reaction: string,
	pairToAppend: string,
): Promise<void> {
	await db
		.update(note)
		.set({
			reactions: sql`jsonb_set(${note.reactions}, ARRAY[${reaction}]::text[], (COALESCE(${note.reactions}->>${reaction}, '0')::int + 1)::text::jsonb)`,
			reactionAndUserPairCache: sql`CASE WHEN cardinality(${note.reactionAndUserPairCache}) < ${PER_NOTE_REACTION_USER_PAIR_CACHE_MAX} THEN array_append(${note.reactionAndUserPairCache}, ${pairToAppend}) ELSE ${note.reactionAndUserPairCache} END`,
		})
		.where(eq(note.id, id));
}

export async function decrementNoteReactionInDatabase(
	db: MiDrizzleDatabase,
	id: MiNote['id'],
	reaction: string,
	pairToRemove: string,
): Promise<void> {
	await db
		.update(note)
		.set({
			reactions: sql`jsonb_set(${note.reactions}, ARRAY[${reaction}]::text[], (COALESCE(${note.reactions}->>${reaction}, '0')::int - 1)::text::jsonb)`,
			reactionAndUserPairCache: sql`array_remove(${note.reactionAndUserPairCache}, ${pairToRemove})`,
		})
		.where(eq(note.id, id));
}

export async function listRemoteUsersWhoRenotedOrRepliedNoteFromDatabase(
	db: MiDrizzleDatabase,
	noteId: MiNote['id'],
): Promise<MiRemoteUser[]> {
	// 返信・リノート 1 件ごとではなく、投稿者 1 人につき 1 行にする (同じ人の多数の返信で行が膨らまない)。
	const rows = await db
		.select()
		.from(userTable)
		.where(
			inArray(
				userTable.id,
				db
					.selectDistinct({ id: note.userId })
					.from(note)
					.where(and(or(eq(note.renoteId, noteId), eq(note.replyId, noteId)), isNotNull(note.userHost))),
			),
		);

	return rows.map((row) => deserializeUser(row) as MiRemoteUser);
}

export async function fetchNoteByUriAndUserIdFromDatabase(
	db: MiDrizzleDatabase,
	uri: NonNullable<MiNote['uri']>,
	userId: MiUser['id'],
): Promise<MiNote | null> {
	const [row] = await db
		.select()
		.from(note)
		.where(and(eq(note.uri, uri), eq(note.userId, userId)))
		.limit(1);

	return row ? deserializeNote(row) : null;
}

export async function fetchNoteByUriFromDatabase(
	db: MiDrizzleDatabase,
	uri: NonNullable<MiNote['uri']>,
): Promise<MiNote | null> {
	const [row] = await db.select().from(note).where(eq(note.uri, uri)).limit(1);

	return row ? deserializeNote(row) : null;
}

export async function listPublicFeedNotesByUserIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	limit: number,
): Promise<MiNote[]> {
	const rows = await db
		.select()
		.from(note)
		.where(and(eq(note.userId, userId), isNull(note.renoteId), inArray(note.visibility, ['public', 'home'])))
		.orderBy(desc(note.id))
		.limit(limit);

	return rows.map((row) => deserializeNote(row));
}

export async function listActivityPubOutboxNotesByUserIdFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	options: {
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		eq(note.userId, userId),
		inArray(note.visibility, ['public', 'home']),
		eq(note.localOnly, false),
	];

	if (options.sinceId && options.untilId) {
		conditions.push(gt(note.id, options.sinceId));
		conditions.push(sql`${note.id} < ${options.untilId}`);
	} else if (options.sinceId) {
		conditions.push(gt(note.id, options.sinceId));
	} else if (options.untilId) {
		conditions.push(sql`${note.id} < ${options.untilId}`);
	}

	const rows = await db
		.select()
		.from(note)
		.where(and(...conditions))
		.orderBy(options.sinceId && !options.untilId ? asc(note.id) : desc(note.id))
		.limit(options.limit);

	return rows.map((row) => deserializeNote(row));
}

export async function listChildNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		noteId: MiNote['id'];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${notePaginationCondition(options)}
			AND (
				"note"."replyId" = ${options.noteId}
				OR (
					"note"."renoteId" = ${options.noteId}
					AND ${quoteContentCondition('note')}
				)
			)
			AND ${noteVisibilityCondition(options)}
			AND ${baseNoteFilteringCondition(options.me, options.blockedHosts)}
		ORDER BY "note"."id" ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listMentionNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		me: { id: MiUser['id'] };
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		visibility?: string | null;
		following: boolean;
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`(
			ARRAY[${options.me.id}]::varchar[] <@ "note"."mentions"
			OR ARRAY[${options.me.id}]::varchar[] <@ "note"."visibleUserIds"
		)`,
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		mutedNoteThreadCondition(options.me),
	];

	if (options.visibility) {
		conditions.push(sql`"note"."visibility" = ${options.visibility}`);
	}

	if (options.following) {
		conditions.push(sql`(
			"note"."userId" IN (SELECT "followeeId" FROM "following" WHERE "followerId" = ${options.me.id})
			OR "note"."userId" = ${options.me.id}
		)`);
	}

	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${sql.join(
			conditions.map((condition) => sql`(${condition})`),
			sql` AND `,
		)}
		ORDER BY CONCAT("note"."id") ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listReplyNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		replyId: MiNote['id'];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${notePaginationCondition(options)}
			AND "note"."replyId" = ${options.replyId}
			AND ${noteVisibilityCondition(options)}
			AND ${baseNoteFilteringCondition(options.me, options.blockedHosts)}
		ORDER BY "note"."id" ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listRenoteNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		renoteId: MiNote['id'];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${notePaginationCondition(options)}
			AND "note"."renoteId" = ${options.renoteId}
			AND ${noteVisibilityCondition(options)}
			AND ${baseNoteFilteringCondition(options.me, options.blockedHosts)}
		ORDER BY "note"."id" ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

function hasFilesCondition(): SQL {
	return sql`${note.fileIds} != '{}'`;
}

/**
 * true でのみ絞るタイムラインの `withFiles` と異なり、false はファイルのない投稿だけを選ぶ。
 * 未指定なら呼び出し側で条件を追加しない。
 */
function fileCountCondition(withFiles: boolean): SQL {
	return withFiles ? sql`${note.fileIds} != '{}'` : sql`${note.fileIds} = '{}'`;
}

function flagIndex(flag: boolean | undefined): number {
	return flag === undefined ? 0 : flag ? 2 : 1;
}

function createPublicNotesPlan(shape: {
	hasSinceId: boolean;
	hasUntilId: boolean;
	local: boolean;
	reply: boolean | undefined;
	renote: boolean | undefined;
	withFiles: boolean | undefined;
	poll: boolean | undefined;
}) {
	return defineQueryPlan((db) => {
		const conditions: SQL[] = [eq(note.visibility, 'public'), eq(note.localOnly, false)];
		if (shape.hasSinceId) {
			conditions.push(gt(note.id, sql.placeholder('sinceId')));
		}
		if (shape.hasUntilId) {
			conditions.push(lt(note.id, sql.placeholder('untilId')));
		}
		if (shape.local) {
			conditions.push(isNull(note.userHost));
		}
		if (shape.reply !== undefined) {
			conditions.push(shape.reply ? isNotNull(note.replyId) : isNull(note.replyId));
		}
		if (shape.renote !== undefined) {
			conditions.push(shape.renote ? isNotNull(note.renoteId) : isNull(note.renoteId));
		}
		if (shape.withFiles !== undefined) {
			conditions.push(fileCountCondition(shape.withFiles));
		}
		if (shape.poll !== undefined) {
			conditions.push(eq(note.hasPoll, shape.poll));
		}
		const selection = getTableColumns(note);
		return {
			query: db
				.select(selection)
				.from(note)
				.where(and(...conditions))
				.orderBy(shape.hasSinceId && !shape.hasUntilId ? asc(note.id) : desc(note.id))
				.limit(sql.placeholder('limit')),
			selection,
			metadata: { type: 'select', tables: [getTableName(note)] },
		};
	});
}

// 2^3 × 3^4 = 648 形状に限る。ID・limit・認証状態はこの Map に保持しない。
const publicNotesPlans = new Map<number, ReturnType<typeof createPublicNotesPlan>>();

export async function listPublicNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		local?: boolean;
		reply?: boolean;
		renote?: boolean;
		withFiles?: boolean;
		poll?: boolean;
	},
): Promise<MiNote[]> {
	if (options.me == null && isAllUgcHiddenFromVisitor(options)) return [];
	const local = options.local === true || (options.me == null && options.ugcVisibilityForVisitor === 'local');

	// SQL の形状だけを有限の key にし、limit と since/until の値は実行時に渡す。
	const hasSinceId = options.sinceId != null;
	const hasUntilId = options.untilId != null;
	const key =
		Number(hasSinceId) +
		2 * Number(hasUntilId) +
		4 * Number(local) +
		8 *
			(flagIndex(options.reply) +
				3 * flagIndex(options.renote) +
				9 * flagIndex(options.withFiles) +
				27 * flagIndex(options.poll));

	let plan = publicNotesPlans.get(key);
	if (plan === undefined) {
		plan = createPublicNotesPlan({
			hasSinceId,
			hasUntilId,
			local,
			reply: options.reply,
			renote: options.renote,
			withFiles: options.withFiles,
			poll: options.poll,
		});
		publicNotesPlans.set(key, plan);
	}
	const rows = await plan.execute(db, {
		limit: options.limit,
		sinceId: options.sinceId,
		untilId: options.untilId,
	});

	return rows.map((row) => deserializeNote(row));
}

export async function listNotesByAttachedFileIdFromDatabase(
	db: MiDrizzleDatabase,
	fileId: MiNote['fileIds'][number],
	options: {
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
	},
): Promise<MiNote[]> {
	const rows = await db
		.select()
		.from(note)
		.where(and(notePaginationCondition(options), sql`ARRAY[${fileId}]::varchar[] <@ ${note.fileIds}`))
		.orderBy(options.sinceId && !options.untilId ? asc(note.id) : desc(note.id))
		.limit(options.limit);

	return rows.map((row) => deserializeNote(row));
}

export async function listFeaturedNotesByIdsFromDatabase(
	db: MiDrizzleDatabase,
	ids: MiNote['id'][],
	options: {
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	if (ids.length === 0) {
		return [];
	}

	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE "note"."id" IN (${sql.join(
			ids.map((id) => sql`${id}`),
			sql`, `,
		)})
			AND ${joinConditions([baseNoteFilteringCondition(null, options.blockedHosts), ...visitorNoteConditions(options)])}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listVisibleNotesByIdsFromDatabase(
	db: MiDrizzleDatabase,
	ids: MiNote['id'][],
	options: {
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	if (ids.length === 0) {
		return [];
	}

	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE "note"."id" IN (${sql.join(
			ids.map((id) => sql`${id}`),
			sql`, `,
		)})
			AND ${noteVisibilityCondition(options)}
			AND ${noteHostAndSuspensionFilteringCondition(options.blockedHosts)}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listVisibleNotesWithUsersByIdsFromDatabase(
	db: MiDrizzleDatabase,
	ids: MiNote['id'][],
	me: { id: MiUser['id'] },
): Promise<(MiNote & { user: MiUser })[]> {
	if (ids.length === 0) {
		return [];
	}

	const rows = await db
		.select({
			note,
			user: userTable,
		})
		.from(note)
		.innerJoin(userTable, eq(userTable.id, note.userId))
		.where(and(inArray(note.id, ids), noteVisibilityCondition({ me })));

	return rows.map((row) => ({
		...deserializeNote(row.note),
		user: deserializeUser(row.user),
	}));
}

const noteHydratedByIdsPlan = defineCachedQueryPlan((db) => {
	const replyNote = alias(note, 'reply');
	const renoteNote = alias(note, 'renote');
	const replyUser = alias(userTable, 'replyUser');
	const renoteUser = alias(userTable, 'renoteUser');
	const selection = {
		note,
		user: userTable,
		reply: replyNote,
		renote: renoteNote,
		replyUser,
		renoteUser,
		channel: channelTable,
	};
	return {
		query: db
			.select(selection)
			.from(note)
			.innerJoin(userTable, eq(userTable.id, note.userId))
			.leftJoin(replyNote, eq(replyNote.id, note.replyId))
			.leftJoin(renoteNote, eq(renoteNote.id, note.renoteId))
			.leftJoin(replyUser, eq(replyUser.id, note.replyUserId))
			.leftJoin(renoteUser, eq(renoteUser.id, note.renoteUserId))
			.leftJoin(channelTable, eq(channelTable.id, note.channelId))
			.where(sql`${note.id} = ANY(${sql.placeholder('ids')})`),
		selection,
		metadata: { type: 'select', tables: [getTableName(note), getTableName(userTable), getTableName(channelTable)] },
		joinsNotNullableMap: {
			[getTableName(note)]: true,
			[getTableName(channelTable)]: false,
			[getTableName(renoteUser)]: false,
			[getTableName(replyUser)]: false,
			[getTableName(renoteNote)]: false,
			[getTableName(replyNote)]: false,
			[getTableName(userTable)]: true,
		},
	};
});

export async function listHydratedNotesByIdsFromDatabase(
	db: MiDrizzleDatabase,
	ids: MiNote['id'][],
): Promise<MiNote[]> {
	if (ids.length === 0) {
		return [];
	}

	const rows = await noteHydratedByIdsPlan.execute(db, { ids });

	return rows.map((row) => {
		const hydrated = deserializeNote(row.note);
		hydrated.user = deserializeUser(row.user);
		hydrated.reply = row.reply == null ? null : deserializeNote(row.reply);
		if (hydrated.reply != null && row.replyUser != null) {
			hydrated.reply.user = deserializeUser(row.replyUser);
		}
		hydrated.renote = row.renote == null ? null : deserializeNote(row.renote);
		if (hydrated.renote != null && row.renoteUser != null) {
			hydrated.renote.user = deserializeUser(row.renoteUser);
		}
		hydrated.channel = row.channel == null ? null : deserializeChannelForNote(row.channel);
		return hydrated;
	});
}

/**
 * 3 文字以上連続する Unicode の文字・数字を、LIKE パターンから trigram を抽出できる目安にする。
 * 抽出できない語は IDX_NOTE_TEXT_TRGM を使えず、一致が無いと主キーの走査が全件に及ぶ。
 */
const TRIGRAM_RUN = /[\p{L}\p{N}]{3}/u;

/** trigram の取れない検索が 1 ページで走査する投稿数。一致が無いときの 1 ページの走査時間を、この件数で抑える。 */
const UNTRIGRAMMABLE_SEARCH_WINDOW = 100_000;

/** trigram の取れる語の本文検索で、経路を分ける件数。テストは小さな値を渡して、少ない投稿で各経路を通す。 */
export type NoteTextSearchTuning = {
	/**
	 * trigram の取れる語でも、一致件数の見積もりは統計の標本次第で大きく外れる。1 万件前後に一致する語を
	 * 約 25 件と見積もると、一致全件のヒープ読みと結合・可視性判定の後に並べ替えるので遅い。先にこの件数 × 1 ページの件数だけ新しい順に読んで探し (窓)、1 ページ分そろえばそれを返す。
	 */
	windowPerResult: number;
	/**
	 * 窓でそろわなかった語の探し方を分ける、全体の一致件数の見積もり。窓を抜けた語は、主キーを逆に辿ると
	 * 一致の位置次第で、trigram index で一致を集めて並べると一致の件数次第で費用が決まる。
	 * - 一致が古い時期に固まった語: 逆に辿ると遅く、集めて並べると速い
	 * - 全体では多いが直近の投稿に無い語: 逆に辿ると速く、集めて並べると遅い
	 * 見積もりは多い語ではよく合い、少ない語では外れるが、少ない語はどちらにしても集めて並べる側なので
	 * 判断を変えない。この件数までなら並べる費用は小さく収まる。この件数以上の語は、窓の外を範囲に区切って探す。
	 */
	denseTermEstimatedMatches: number;
	/**
	 * 窓の外を区切る最初の範囲の時間幅の下限 (ms)。窓の投稿が同じ時刻に集中していても、範囲の数が
	 * 表の時間幅の対数で収まるようにする。
	 */
	minimumRangeSpanMs: number;
	/**
	 * 範囲の一致の id を一度に集める件数。範囲の一致は件数によらず全て読んでから並べるので、届いて同じ範囲を
	 * 続けて引くたびに、trigram index の bitmap (一致の多い語では約 10 万件で 10ms 前後) とヒープを読み直す。
	 * 読み直すときは件数を RANGE_GROWTH 倍にして、読み直しの回数を範囲の一致件数の対数に抑える。
	 */
	rangeMatchBatch: number;
};

export const defaultNoteTextSearchTuning: NoteTextSearchTuning = {
	windowPerResult: 500,
	denseTermEstimatedMatches: 50_000,
	minimumRangeSpanMs: 60_000,
	rangeMatchBatch: 1_000,
};

/**
 * 窓の外を範囲に区切って探す検索が、合計の時間の上限 (timeLimitMs) を超えた。範囲ごとの問い合わせは
 * statement_timeout より短くても、回数が重なると接続を長く握るので、全体で打ち切る。
 */
export class NoteSearchTimedOutError extends Error {
	constructor() {
		super('Note text search exceeded its time limit');
		this.name = 'NoteSearchTimedOutError';
	}
}

/** 本文の LIKE に一致する投稿数のプランナーの見積もり。 */
async function estimateNoteTextMatches(db: MiDrizzleDatabase, pattern: string): Promise<number> {
	return await estimateRows(db, sql`SELECT 1 FROM "note" WHERE LOWER("note"."text") LIKE ${pattern}`);
}

type NoteSearchBoundsOptions = {
	sinceId?: MiNote['id'] | null;
	untilId?: MiNote['id'] | null;
	rangeStartId?: MiNote['id'] | null;
	rangeEndId?: MiNote['id'] | null;
};

/** ページの起点と、検索の期間指定 (rangeStartId / rangeEndId) で決まる id の範囲。 */
function noteSearchBounds(options: NoteSearchBoundsOptions): SQL[] {
	const bounds = [notePaginationCondition(options)];
	if (options.rangeStartId) bounds.push(sql`"note"."id" > ${options.rangeStartId}`);
	if (options.rangeEndId) bounds.push(sql`"note"."id" < ${options.rangeEndId}`);
	return bounds;
}

function joinConditions(conditions: SQL[]): SQL {
	return sql.join(
		conditions.map((condition) => sql`(${condition})`),
		sql` AND `,
	);
}

/**
 * ページの起点から並び順に size 件を読む副問い合わせ。窓の外は次のページの起点から探す。境界の id を
 * 先に数えると一致の多い語でも毎回窓全体を読むため、外側の LIMIT で読み取りを止められる並び順付きの
 * 副問い合わせにする。
 */
function noteSearchWindow(options: NoteSearchBoundsOptions, size: number): SQL {
	return sql`(SELECT * FROM "note" WHERE ${sql.join(noteSearchBounds(options), sql` AND `)} ORDER BY "note"."id" ${notePaginationOrder(options)} LIMIT ${size})`;
}

export async function searchNotesByTextFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		query: string;
		usePgroonga: boolean;
		/** 本文の trigram index (IDX_NOTE_TEXT_TRGM) があるか。無ければ trigram の取れない語と同じく走査の範囲を区切る。 */
		useTextIndex: boolean;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		userId?: MiNote['userId'] | null;
		channelId?: MiNote['channelId'] | null;
		host?: string | null;
		rangeStartId?: MiNote['id'] | null;
		rangeEndId?: MiNote['id'] | null;
		withFiles?: boolean | null;
		withSensitiveFiles?: boolean | null;
		withReplies?: boolean | null;
		withQuotes?: boolean | null;
		withCw?: boolean | null;
		visibility?: MiNote['visibility'] | null;
		/**
		 * 窓の外を範囲に区切って探すときの、合計の時間の上限 (ms)。超えると NoteSearchTimedOutError。
		 * 1 文で探す経路の statement_timeout と同じ値を渡す。
		 */
		timeLimitMs?: number | null;
	},
	tuning: NoteTextSearchTuning = defaultNoteTextSearchTuning,
): Promise<MiNote[]> {
	// 必ず空になる条件のまま流すと、一致の多い語で表の端まで範囲を広げて探し続ける。
	if (options.me == null && isAllUgcHiddenFromVisitor(options)) return [];

	const conditions: SQL[] = [
		notePaginationCondition(options),
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
	];
	// 投稿の行だけで判定できる条件。一致の id を先に集める問い合わせにも同じものを載せ、集める件数を減らす。
	const noteRowConditions: SQL[] = [];

	if (options.userId) {
		conditions.push(sql`"note"."userId" = ${options.userId}`);
	} else if (options.channelId) {
		conditions.push(sql`"note"."channelId" = ${options.channelId}`);
	}

	let source = sql`"note"`;
	let denseTermWindowSize: number | undefined;
	let textPattern: string | undefined;
	if (options.usePgroonga) {
		conditions.push(sql`"note"."text" &@~ ${options.query}`);
	} else {
		if (options.useTextIndex && TRIGRAM_RUN.test(options.query)) {
			textPattern = `%${sqlLikeEscape(options.query.toLowerCase())}%`;
			const textCondition = sql`LOWER("note"."text") LIKE ${textPattern}`;
			conditions.push(textCondition);
			noteRowConditions.push(textCondition);
			if (options.userId == null && options.channelId == null) {
				denseTermWindowSize = Math.min(options.limit * tuning.windowPerResult, UNTRIGRAMMABLE_SEARCH_WINDOW);
			}
		} else {
			// index が使えない (trigram の取れない語か、index を持たない設定) ときは、1 ページで読む件数を区切る。
			// LIKE のままだとプランナーが trigram index の全件読みを約 100 行と見積もって選び、窓が
			// 走査範囲にならない。index に掛からない strpos にして主キーの範囲走査へ寄せる。
			conditions.push(sql`STRPOS(LOWER("note"."text"), ${options.query.toLowerCase()}) > 0`);
			if (options.userId == null && options.channelId == null) {
				source = noteSearchWindow(options, UNTRIGRAMMABLE_SEARCH_WINDOW);
			}
		}
	}

	const pushNoteRowCondition = (condition: SQL) => {
		conditions.push(condition);
		noteRowConditions.push(condition);
	};

	for (const condition of visitorNoteConditions(options)) pushNoteRowCondition(condition);

	if (options.host) {
		if (options.host === '.') {
			pushNoteRowCondition(sql`"note"."userHost" IS NULL`);
		} else {
			pushNoteRowCondition(sql`"note"."userHost" = ${options.host}`);
		}
	}

	if (options.rangeStartId) {
		conditions.push(sql`"note"."id" > ${options.rangeStartId}`);
	}

	if (options.rangeEndId) {
		conditions.push(sql`"note"."id" < ${options.rangeEndId}`);
	}

	if (options.withFiles != null) {
		pushNoteRowCondition(
			// fileIds != '{}' は並列 Seq Scan になるため、cardinality で判定する。
			options.withFiles ? sql`cardinality("note"."fileIds") > 0` : sql`cardinality("note"."fileIds") = 0`,
		);
	}

	if (options.withSensitiveFiles != null) {
		const hasSensitiveFiles = sql`EXISTS (
			SELECT 1
			FROM ${driveFile}
			WHERE ${driveFile.id} = ANY("note"."fileIds")
			AND ${driveFile.isSensitive} = TRUE
		)`;
		pushNoteRowCondition(options.withSensitiveFiles ? hasSensitiveFiles : sql`NOT (${hasSensitiveFiles})`);
	}

	if (options.withReplies != null) {
		pushNoteRowCondition(options.withReplies ? sql`"note"."replyId" IS NOT NULL` : sql`"note"."replyId" IS NULL`);
	}

	const isQuote = quoteCondition('note');
	if (options.withQuotes != null) {
		pushNoteRowCondition(options.withQuotes ? isQuote : sql`NOT (${isQuote})`);
	}

	if (options.withCw != null) {
		pushNoteRowCondition(options.withCw ? sql`"note"."cw" IS NOT NULL` : sql`"note"."cw" IS NULL`);
	}

	if (options.visibility != null) {
		pushNoteRowCondition(sql`"note"."visibility" = ${options.visibility}`);
	}

	if (denseTermWindowSize == null || textPattern == null) {
		return await executeTimelineNoteQuery(db, conditions, options, source);
	}

	const startedAt = Date.now();
	const matchConditions = [...noteSearchBounds(options), ...noteRowConditions];

	// 窓の中で 1 ページ分そろえば、それが起点から最新の一致そのもの。
	const recent = await executeTimelineNoteQuery(
		db,
		conditions,
		options,
		noteSearchWindow(options, denseTermWindowSize),
	);
	if (recent.length >= options.limit) return recent;
	// 見積もりが少ない語は、並び順を index で出せない式にして trigram index で一致を集めてから並べる。
	// 主キーで出せる形のままだと、プランナーは一致を全体に均等と見て逆に辿り、一致が古い時期に固まった語で
	// 大量の行を読み捨てる。並べる値は同じ文字列なので順序は変わらない。
	if ((await estimateNoteTextMatches(db, textPattern)) < tuning.denseTermEstimatedMatches) {
		return await executeTimelineNoteQuery(db, conditions, options, source, { sortWithoutIdIndex: true });
	}
	const ranged = await searchDenseTermBeyondWindow(db, conditions, matchConditions, options, {
		windowSize: denseTermWindowSize,
		recent,
		minimumSpanMs: tuning.minimumRangeSpanMs,
		matchBatch: tuning.rangeMatchBatch,
		deadline: options.timeLimitMs != null ? startedAt + options.timeLimitMs : Number.POSITIVE_INFINITY,
	});
	return ranged ?? (await executeTimelineNoteQuery(db, conditions, options, source));
}

/**
 * 範囲の時間幅を広げる倍率。範囲ごとに trigram index の bitmap を作り直す費用 (一致の多い語で 10ms 前後) と、
 * 最後の範囲で必要より古い一致まで読む量の釣り合いで決める。
 */
const RANGE_GROWTH = 4;

/**
 * 窓でそろわなかった一致の多い語を、窓の外を古い側へ RANGE_GROWTH 倍ずつ広げた id の範囲ごとに探す。
 * 主キーを逆に辿ると、一致の無い直近の投稿まで 1 行ずつヒープを読む。範囲ごとに trigram index と主キーの
 * bitmap を重ねると、範囲内で一致を含むページだけを読む。範囲は新しい側から順に重ならずに並ぶので、
 * 範囲ごとに新しい順でそろえた結果をつなげると、全体を新しい順に並べたものと同じになる。
 * 古い側から進むページ (sinceId だけの指定) は扱わず null を返す。
 */
async function searchDenseTermBeyondWindow(
	db: MiDrizzleDatabase,
	conditions: SQL[],
	matchConditions: SQL[],
	options: NoteSearchBoundsOptions & { limit: number },
	{
		windowSize,
		recent,
		minimumSpanMs,
		matchBatch,
		deadline,
	}: { windowSize: number; recent: MiNote[]; minimumSpanMs: number; matchBatch: number; deadline: number },
): Promise<MiNote[] | null> {
	if (options.sinceId && !options.untilId) return null;

	const bounds = joinConditions(noteSearchBounds(options));
	// 窓の幅 (時刻) と表の最も古い投稿。範囲の大きさと終わりを決めるだけで、どこから探すかには使わない。
	const window = (
		await db.execute<{ newest: MiNote['id'] | null; oldest: MiNote['id'] | null; floor: MiNote['id'] | null }>(sql`
			SELECT max("id") AS "newest", min("id") AS "oldest",
				(SELECT "note"."id" FROM "note" WHERE ${bounds} ORDER BY "note"."id" ASC LIMIT 1) AS "floor"
			FROM (SELECT "note"."id" FROM "note" WHERE ${bounds} ORDER BY "note"."id" DESC LIMIT ${windowSize}) AS "scanned"
		`)
	).rows[0];
	if (window?.newest == null || window.oldest == null || window.floor == null) return recent;

	// 窓の下端を数え直すと、窓を読んだ後に窓の中の投稿が消えたときに古い側へずれ、ずれた分を誰も判定しない。
	// 範囲は窓で見つけた最後の一致のすぐ下 (無ければ窓の上端) から探し、窓の範囲も探し直す。窓で見つけた一致は
	// それより新しいので二度数えず、窓の後に増えた投稿も、窓の一致より古いものだけが後ろにつながる。
	let upper: MiNote['id'] | null = recent.at(-1)?.id ?? null;
	if (upper != null && window.floor >= upper) return recent;
	const floorTime = parseId(window.floor).date.getTime();
	// 時計の狂ったサーバーから届いた投稿などで id の時刻が未来にあっても、窓の幅と範囲の起点が膨らんで
	// 最初の範囲が表全体にならないよう、現在時刻で抑える。範囲の上端は id そのもので区切るので結果は変わらない。
	const now = Date.now();
	let upperTime = Math.min(parseId(upper ?? window.newest).date.getTime(), now);
	const windowSpan =
		Math.min(parseId(window.newest).date.getTime(), now) - Math.min(parseId(window.oldest).date.getTime(), now);
	// 範囲は id の先頭の時刻で区切る。時刻を読めない id があれば、範囲に区切らない。
	if (!Number.isFinite(floorTime) || !Number.isFinite(upperTime) || !Number.isFinite(windowSpan)) return null;
	// 窓の中の一致は 1 ページに足りなかったので、窓と同じ幅の範囲も一致が少ないことが多い。最初の範囲を窓の
	// RANGE_GROWTH 倍にして (窓の範囲も含む)、範囲ごとに trigram index の bitmap を作り直す回数を減らす。
	let span = Math.max(windowSpan * RANGE_GROWTH, minimumSpanMs);

	const results = [...recent];
	// 主キーの逆走査と全表走査を禁じ、trigram index と主キーの範囲の bitmap から読ませる。プランナーは一致が
	// 表全体に均等にあると見積もるので、許すと直近に一致の無い語でも範囲の行を全て読む計画を選ぶ。
	// 設定はこのトランザクションの中だけで効く。集めた id から 1 ページを作る問い合わせは、結合と可視性の
	// 判定に主キーの index を使うので、その前に戻す (別の接続で流すと、プールが 1 本のとき待ち合わせになる)。
	return await db.transaction(async (tx) => {
		const bitmapScansOnly = (on: boolean) =>
			tx.execute(
				on
					? sql`SELECT set_config('enable_indexscan', 'off', true), set_config('enable_indexonlyscan', 'off', true), set_config('enable_seqscan', 'off', true)`
					: sql`SELECT set_config('enable_indexscan', 'on', true), set_config('enable_indexonlyscan', 'on', true), set_config('enable_seqscan', 'on', true)`,
			);
		const need = () => options.limit - results.length;
		// 集めた一致の id。新しい順に並ぶ。1 ページ分以上たまるか探し終えたら、先頭から可視性などを判定して results へ移す。
		const pending: MiNote['id'][] = [];
		// 一度に判定する件数は残りの件数のこの倍。ミュートや可視性で落ちる一致が多いと増やす。
		let factor = 4;
		const checkDeadline = () => {
			if (Date.now() >= deadline) throw new NoteSearchTimedOutError();
		};
		const settle = async () => {
			if (pending.length === 0) return;
			await bitmapScansOnly(false);
			while (pending.length > 0 && need() > 0) {
				checkDeadline();
				const requested = need();
				const batch = pending.splice(0, requested * factor);
				const found = await executeTimelineNoteQuery(tx, [...conditions, sql`"note"."id" = ANY(${sql.param(batch)})`], {
					...options,
					limit: requested,
				});
				if (found.length < requested) factor *= 4;
				results.push(...found);
			}
			await bitmapScansOnly(true);
		};
		await bitmapScansOnly(true);
		for (;;) {
			const lowerTime = upperTime - span;
			const lower = lowerTime > floorTime ? uuidv7LowerBoundAt(lowerTime) : null;
			let rangeUpper = upper;
			let batch = matchBatch;
			for (;;) {
				checkDeadline();
				const ids = await listTextMatchIdsInRange(tx, matchConditions, rangeUpper, lower, batch);
				pending.push(...ids);
				if (pending.length >= need()) {
					await settle();
					if (results.length >= options.limit) return results;
				}
				// 範囲の一致を集めきった。届いたときは、集めた最後の id から同じ範囲を続ける。
				if (ids.length < batch) break;
				rangeUpper = ids.at(-1)!;
				batch *= RANGE_GROWTH;
			}
			if (lower == null) {
				await settle();
				return results;
			}
			upper = lower;
			upperTime = lowerTime;
			span *= RANGE_GROWTH;
		}
	});
}

/** [lower, upper) の範囲で本文が一致する投稿の id を新しい順に limit 件。null の端は検索の期間とページの起点で決まる。 */
async function listTextMatchIdsInRange(
	db: MiDrizzleDatabase,
	matchConditions: SQL[],
	upper: MiNote['id'] | null,
	lower: MiNote['id'] | null,
	limit: number,
): Promise<MiNote['id'][]> {
	const range: SQL[] = [];
	if (upper != null) range.push(sql`"note"."id" < ${upper}`);
	if (lower != null) range.push(sql`"note"."id" >= ${lower}`);
	const result = await db.execute<{ id: MiNote['id'] }>(sql`
		SELECT "note"."id" FROM "note"
		WHERE ${joinConditions([...matchConditions, ...range])}
		ORDER BY "note"."id" DESC
		LIMIT ${limit}
	`);
	return result.rows.map((row) => row.id);
}

/**
 * 結合順・別名・ORDER BY の式はクエリプランに影響するため、共通化だけを理由に変えない。
 * source は読み取り範囲を副問い合わせで限る検索だけが差し替える。sortWithoutIdIndex も検索専用。
 */
async function executeTimelineNoteQuery(
	db: MiDrizzleDatabase,
	conditions: SQL[],
	options: { sinceId?: MiNote['id'] | null; untilId?: MiNote['id'] | null; limit: number },
	source: SQL = sql`"note"`,
	{ sortWithoutIdIndex = false }: { sortWithoutIdIndex?: boolean } = {},
): Promise<MiNote[]> {
	const sortKey = sortWithoutIdIndex ? sql`("note"."id" || '')` : sql`"note"."id"`;
	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM ${source} AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${sql.join(
			conditions.map((condition) => sql`(${condition})`),
			sql` AND `,
		)}
		ORDER BY ${sortKey} ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listFilteredTimelineNotesByIdsFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		ids: MiNote['id'][];
		me: { id: MiUser['id'] };
		blockedHosts: string[];
		publicOnly?: boolean;
		mutingChannelIds?: string[];
	},
): Promise<MiNote[]> {
	if (options.ids.length === 0) {
		return [];
	}

	const conditions: SQL[] = [
		sql`"note"."id" IN (${sql.join(
			options.ids.map((id) => sql`${id}`),
			sql`, `,
		)})`,
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
	];

	if (options.publicOnly) {
		conditions.push(sql`"note"."visibility" = 'public'`);
	}

	if (options.mutingChannelIds && options.mutingChannelIds.length > 0) {
		const channelIds = sql.join(
			options.mutingChannelIds.map((id) => sql`${id}`),
			sql`, `,
		);
		conditions.push(sql`("note"."channelId" IS NULL OR "note"."channelId" NOT IN (${channelIds}))`);
		conditions.push(sql`("note"."renoteChannelId" IS NULL OR "note"."renoteChannelId" NOT IN (${channelIds}))`);
	}

	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${sql.join(
			conditions.map((condition) => sql`(${condition})`),
			sql` AND `,
		)}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listNotesByTagSearchFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		tagQuery: string[][];
		reply?: boolean | null;
		renote?: boolean | null;
		withFiles?: boolean;
		poll?: boolean | null;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const tagConditions = options.tagQuery.map((tags) => {
		const andConditions = tags.map((tag) => sql`ARRAY[${tag}]::varchar[] <@ "note"."tags"`);
		return sql`(${sql.join(andConditions, sql` AND `)})`;
	});
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`(${sql.join(tagConditions, sql` OR `)})`,
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		...visitorNoteConditions(options),
	];

	if (options.reply != null) {
		conditions.push(options.reply ? isNotNull(note.replyId) : isNull(note.replyId));
	}

	if (options.renote != null) {
		conditions.push(options.renote ? isNotNull(note.renoteId) : isNull(note.renoteId));
	}

	if (options.withFiles) {
		conditions.push(hasFilesCondition());
	}

	if (options.poll != null) {
		conditions.push(eq(note.hasPoll, options.poll));
	}

	return await executeTimelineNoteQuery(db, conditions, options);
}

export async function listClipNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		clipId: string;
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		searchWords?: string[];
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`"clipNote"."clipId" = ${options.clipId}`,
		noteVisibilityCondition(options),
		clipNoteFilteringCondition(options.me, options.blockedHosts),
	];

	for (const word of options.searchWords ?? []) {
		conditions.push(sql`("note"."text" ILIKE ${`%${word}%`} OR "note"."cw" ILIKE ${`%${word}%`})`);
	}

	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "clip_note" AS "clipNote" ON "clipNote"."noteId" = "note"."id"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${sql.join(
			conditions.map((condition) => sql`(${condition})`),
			sql` AND `,
		)}
		ORDER BY "note"."id" ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function listGlobalTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		withFiles: boolean;
		withRenotes: boolean;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`"note"."visibility" = 'public'`,
		isNull(note.channelId),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		...visitorNoteConditions(options),
	];

	if (options.me != null) {
		conditions.push(mutedUserRenotesCondition(options.me));
	}

	if (options.withFiles) {
		conditions.push(hasFilesCondition());
	}

	if (!options.withRenotes) {
		conditions.push(sql`NOT (${pureRenoteCondition('note')})`);
	}

	return await executeTimelineNoteQuery(db, conditions, options);
}

export async function listLocalTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		withFiles: boolean;
		withReplies: boolean;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
		mutedChannelIds?: string[];
		withRenotes: boolean;
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`"note"."visibility" = 'public'`,
		isNull(note.userHost),
		isNull(note.channelId),
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
	];

	if (options.me != null) {
		conditions.push(mutedUserRenotesCondition(options.me));
	}

	if (options.mutedChannelIds && options.mutedChannelIds.length > 0) {
		conditions.push(sql`(
			"note"."renoteChannelId" IS NULL
			OR "note"."renoteChannelId" NOT IN (${sql.join(
				options.mutedChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
		)`);
	}

	if (options.withFiles) {
		conditions.push(hasFilesCondition());
	}

	if (!options.withReplies) {
		conditions.push(sql`(
			"note"."replyId" IS NULL
			OR (
				"note"."replyId" IS NOT NULL
				AND "note"."replyUserId" = "note"."userId"
			)
		)`);
	}

	if (!options.withRenotes) {
		conditions.push(sql`NOT (${pureRenoteCondition('note')})`);
	}

	return await executeTimelineNoteQuery(db, conditions, options);
}

export async function listChannelTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		channelId: NonNullable<MiNote['channelId']>;
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
		mutedChannelIds?: string[];
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		notePaginationCondition(options),
		eq(note.channelId, options.channelId),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		...visitorNoteConditions(options),
	];

	if (options.mutedChannelIds && options.mutedChannelIds.length > 0) {
		const channelIds = sql.join(
			options.mutedChannelIds.map((id) => sql`${id}`),
			sql`, `,
		);
		conditions.push(sql`"note"."channelId" NOT IN (${channelIds})`);
		conditions.push(sql`(
			"note"."renoteChannelId" IS NULL
			OR "note"."renoteChannelId" NOT IN (${channelIds})
		)`);
	}

	return await executeTimelineNoteQuery(db, conditions, options);
}

export async function listUserTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		userId: MiUser['id'];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		withChannelNotes: boolean;
		withFiles: boolean;
		withRenotes: boolean;
		/** false なら他人への返信を除く (fanout の userTimeline に入れない投稿と同じ)。 */
		withReplies: boolean;
		me: { id: MiUser['id'] } | null;
		ugcVisibilityForVisitor: VisitorVisibilityMeta['ugcVisibilityForVisitor'];
		blockedHosts: string[];
		mutingChannelIds: string[];
	},
): Promise<MiNote[]> {
	const isSelf = options.me != null && options.me.id === options.userId;
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`"note"."userId" = ${options.userId}`,
		noteVisibilityCondition(options),
		...visitorNoteConditions(options),
		userTimelineFilteringCondition(options.me, options.blockedHosts, options.userId),
	];

	if (options.withChannelNotes) {
		if (options.mutingChannelIds.length > 0) {
			conditions.push(sql`(
				"note"."channelId" IS NULL
				OR "note"."channelId" NOT IN (${sql.join(
					options.mutingChannelIds.map((id) => sql`${id}`),
					sql`, `,
				)})
			)`);
		}

		if (!isSelf) {
			conditions.push(sql`(
				"note"."channelId" IS NULL
				OR "channel"."isSensitive" = FALSE
			)`);
		}
	} else {
		conditions.push(sql`"note"."channelId" IS NULL`);
	}

	if (options.mutingChannelIds.length > 0) {
		conditions.push(sql`(
			"note"."renoteChannelId" IS NULL
			OR "note"."renoteChannelId" NOT IN (${sql.join(
				options.mutingChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
		)`);
	}

	// リノートは note 自体のチャンネルが NULL なので withChannelNotes の分岐に入れてはいけない
	// (withChannelNotes: false でもセンシティブチャンネル投稿のリノートは本文ごと出てしまう)
	if (!isSelf) {
		conditions.push(sql`(
			"note"."renoteChannelId" IS NULL
			OR "renoteChannel"."isSensitive" = FALSE
		)`);
	}

	if (options.withFiles) {
		conditions.push(hasFilesCondition());
	}

	if (!options.withReplies) {
		conditions.push(sql`("note"."replyId" IS NULL OR "note"."replyUserId" = "note"."userId")`);
	}

	if (!options.withRenotes) {
		conditions.push(sql`(
			"note"."userId" != ${options.userId}
			OR NOT (${pureRenoteCondition('note')})
		)`);
	}

	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM "note" AS "note"
		INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
		LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
		LEFT JOIN "channel" AS "channel" ON "channel"."id" = "note"."channelId"
		LEFT JOIN "channel" AS "renoteChannel" ON "renoteChannel"."id" = "note"."renoteChannelId"
		LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
		LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
		WHERE ${sql.join(
			conditions.map((condition) => sql`(${condition})`),
			sql` AND `,
		)}
		ORDER BY "note"."id" ${notePaginationOrder(options)}
		LIMIT ${options.limit}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

/** フォローを起点にするタイムライン (home / hybrid / userList) の共通の絞り込み。 */
function renoteAndFileConditions(options: {
	me: { id: MiUser['id'] };
	includeMyRenotes: boolean;
	includeRenotedMyNotes: boolean;
	includeLocalRenotes: boolean;
	withFiles: boolean;
	withRenotes: boolean;
}): SQL[] {
	const conditions: SQL[] = [];

	if (!options.includeMyRenotes) {
		conditions.push(sql`(
			"note"."userId" != ${options.me.id}
			OR NOT (${pureRenoteCondition('note')})
		)`);
	}

	if (!options.includeRenotedMyNotes) {
		conditions.push(sql`(
			"note"."renoteUserId" != ${options.me.id}
			OR NOT (${pureRenoteCondition('note')})
		)`);
	}

	if (!options.includeLocalRenotes) {
		conditions.push(sql`(
			"note"."renoteUserHost" IS NOT NULL
			OR NOT (${pureRenoteCondition('note')})
		)`);
	}

	if (!options.withRenotes) {
		conditions.push(sql`NOT (${pureRenoteCondition('note')})`);
	}

	if (options.withFiles) {
		conditions.push(hasFilesCondition());
	}

	return conditions;
}

export async function listHomeTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		me: { id: MiUser['id'] };
		followeeIds: MiUser['id'][];
		followingChannelIds: string[];
		mutingChannelIds: string[];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		includeMyRenotes: boolean;
		includeRenotedMyNotes: boolean;
		includeLocalRenotes: boolean;
		withFiles: boolean;
		withRenotes: boolean;
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const conditions: SQL[] = [
		notePaginationCondition(options),
		sql`(
			"note"."replyId" IS NULL
			OR (
				"note"."replyId" IS NOT NULL
				AND "note"."replyUserId" = "note"."userId"
			)
		)`,
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		mutedUserRenotesCondition(options.me),
	];

	// フォロー数が多いユーザーで IN ($1,...,$N) のプレースホルダ展開が数万個に膨らむのを避けるため、
	// 配列1パラメータの = ANY() で渡す。
	const meOrFolloweeIds = [options.me.id, ...options.followeeIds];

	// フォロー中の人が、ミュートしたチャンネルのノートをチャンネルの外でリノートしたものを除く。
	// DB から読んだ分は後段の絞り込み (fanout-timeline の isChannelRelated) を通らないので、ここで除く。
	const excludeMutedChannelRenotes = () => {
		if (options.mutingChannelIds.length > 0) {
			conditions.push(sql`(
				"note"."renoteChannelId" IS NULL
				OR "note"."renoteChannelId" NOT IN (${sql.join(
					options.mutingChannelIds.map((id) => sql`${id}`),
					sql`, `,
				)})
			)`);
		}
	};

	if (options.followeeIds.length > 0 && options.followingChannelIds.length > 0) {
		conditions.push(sql`(
			(
				"note"."userId" = ANY(${sql.param(meOrFolloweeIds)})
				AND "note"."channelId" IS NULL
			)
			OR "note"."channelId" IN (${sql.join(
				options.followingChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
		)`);
		excludeMutedChannelRenotes();
	} else if (options.followeeIds.length > 0) {
		conditions.push(sql`
			"note"."channelId" IS NULL
			AND "note"."userId" = ANY(${sql.param(meOrFolloweeIds)})
		`);
		excludeMutedChannelRenotes();
	} else if (options.followingChannelIds.length > 0) {
		conditions.push(sql`(
			"note"."channelId" IN (${sql.join(
				options.followingChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
			OR "note"."userId" = ${options.me.id}
		)`);
	} else {
		conditions.push(sql`
			"note"."channelId" IS NULL
			AND "note"."userId" = ${options.me.id}
		`);
	}

	conditions.push(...renoteAndFileConditions(options));

	return await executeTimelineNoteQuery(db, conditions, options);
}

export async function listHybridTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		me: { id: MiUser['id'] };
		followeeIds: MiUser['id'][];
		followingChannelIds: string[];
		mutingChannelIds: string[];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		includeMyRenotes: boolean;
		includeRenotedMyNotes: boolean;
		includeLocalRenotes: boolean;
		withFiles: boolean;
		withRenotes: boolean;
		withReplies: boolean;
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	// ID ごとのプレースホルダー生成を避けるため、followeeIds は配列 1 パラメータで渡す。
	const meOrFolloweeIds = [options.me.id, ...options.followeeIds];
	const conditions: SQL[] = [
		notePaginationCondition(options),
		options.followeeIds.length > 0
			? sql`(
				"note"."userId" = ANY(${sql.param(meOrFolloweeIds)})
				OR (
					"note"."visibility" = 'public'
					AND "note"."userHost" IS NULL
				)
			)`
			: sql`(
				"note"."userId" = ${options.me.id}
				OR (
					"note"."visibility" = 'public'
					AND "note"."userHost" IS NULL
				)
			)`,
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		mutedUserRenotesCondition(options.me),
	];

	if (options.followingChannelIds.length > 0) {
		conditions.push(sql`(
			"note"."channelId" IN (${sql.join(
				options.followingChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
			OR "note"."channelId" IS NULL
		)`);
	} else {
		conditions.push(sql`"note"."channelId" IS NULL`);
	}

	if (options.mutingChannelIds.length > 0) {
		conditions.push(sql`(
			"note"."renoteChannelId" IS NULL
			OR "note"."renoteChannelId" NOT IN (${sql.join(
				options.mutingChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
		)`);
	}

	if (!options.withReplies) {
		conditions.push(sql`(
			"note"."replyId" IS NULL
			OR (
				"note"."replyId" IS NOT NULL
				AND "note"."replyUserId" = "note"."userId"
			)
		)`);
	}

	// 自分もフォロー先も書いていない followers 限定のノートへの返信を除く。fanout 経路の noteFilter と同じ判定で、
	// DB から読んだ分はその絞り込みを通らないのでここで除く。返信先の公開範囲は note に写していないので、
	// 返信先の行を主キーで引いて見る。
	conditions.push(sql`(
		"note"."replyId" IS NULL
		OR "note"."replyUserId" = ANY(${sql.param(meOrFolloweeIds)})
		OR NOT EXISTS (
			SELECT 1 FROM "note" AS "replyTarget"
			WHERE "replyTarget"."id" = "note"."replyId"
				AND "replyTarget"."visibility" = 'followers'
		)
	)`);

	conditions.push(...renoteAndFileConditions(options));

	return await executeTimelineNoteQuery(db, conditions, options);
}

/** 読む範囲の先頭で、メンバーの投稿の割合を測るために見る投稿の数。 */
const USER_LIST_TIMELINE_SAMPLE_SIZE = 1000;

/** メンバーごとに読むときの 1 件の負担が、ID 順にたどるときの 1 件の何倍か。本文を主キーで引き直し、全条件を調べる分だけ重い。 */
const USER_LIST_TIMELINE_MEMBER_READ_COST = 5;

/** ID 順にたどる投稿の数の上限。標本の割合が外れて limit 件が集まらず、メンバーごとに読み直すときの無駄を抑える。 */
const USER_LIST_TIMELINE_MAX_WALK_SIZE = 20_000;

/**
 * リストのメンバーの投稿を ID 順に limit 件読む。
 *
 * 読み方は 2 つあり、どちらもすべての条件を件数で切る前に適用するので、返る投稿と順序は同じになる。
 * - 投稿を ID 順にたどり、メンバーのものを拾う。メンバーの投稿が多いリストで速い。
 * - メンバーごとに limit 件まで読んで合わせる。投稿がまばらなリストで、無関係な投稿を読まずに済む。
 *
 * プランナーは、ミュートなどの副問い合わせを含む条件の通過率を低く見積もり、メンバーの全投稿を読む計画を選ぶ。
 * そのため、読む範囲の先頭の標本から割合を測って選び、読む順序は副問い合わせで固定する。
 */
export async function listUserListTimelineNotesFromDatabase(
	db: MiDrizzleDatabase,
	options: {
		listId: string;
		me: { id: MiUser['id'] };
		mutedChannelIds: string[];
		limit: number;
		sinceId?: MiNote['id'] | null;
		untilId?: MiNote['id'] | null;
		includeMyRenotes: boolean;
		includeRenotedMyNotes: boolean;
		includeLocalRenotes: boolean;
		withRenotes: boolean;
		withFiles: boolean;
		blockedHosts: string[];
	},
): Promise<MiNote[]> {
	const range = notePaginationCondition(options);
	const order = notePaginationOrder(options);
	const inList = sql`"userListMemberships"."userListId" = ${options.listId}`;

	// 投稿と所属の行だけで決まる条件。標本の集計にも使う。
	const rowConditions: SQL[] = [
		sql`"note"."channelId" IS NULL`,
		sql`(
			"note"."replyId" IS NULL
			OR "note"."replyUserId" = "note"."userId"
			OR "note"."replyUserId" = ${options.me.id}
			OR "userListMemberships"."withReplies" = TRUE
		)`,
		...renoteAndFileConditions(options),
	];

	if (options.mutedChannelIds.length > 0) {
		rowConditions.push(sql`(
			"note"."renoteChannelId" IS NULL
			OR "note"."renoteChannelId" NOT IN (${sql.join(
				options.mutedChannelIds.map((id) => sql`${id}`),
				sql`, `,
			)})
		)`);
	}

	const conditions: SQL[] = [
		...rowConditions,
		noteVisibilityCondition(options),
		baseNoteFilteringCondition(options.me, options.blockedHosts),
		mutedUserRenotesCondition(options.me),
	];
	const joinConditions = (values: SQL[]) =>
		sql.join(
			values.map((condition) => sql`(${condition})`),
			sql` AND `,
		);
	const notesInRange = (size: number) => sql`(
		SELECT *
		FROM "note"
		WHERE ${range}
		ORDER BY "note"."id" ${order}
		LIMIT ${size}
	)`;

	const sample = await db.execute<Record<'members' | 'scanned' | 'matched', string | number>>(sql`
		SELECT
			(SELECT COUNT(*) FROM "user_list_membership" AS "userListMemberships" WHERE ${inList}) AS "members",
			COUNT(*) AS "scanned",
			COUNT(*) FILTER (WHERE ${joinConditions([sql`"userListMemberships"."id" IS NOT NULL`, ...rowConditions])}) AS "matched"
		FROM ${notesInRange(USER_LIST_TIMELINE_SAMPLE_SIZE)} AS "note"
		LEFT JOIN "user_list_membership" AS "userListMemberships" ON "userListMemberships"."userId" = "note"."userId" AND ${inList}
	`);
	const members = Number(sample.rows[0]?.members ?? 0);
	const matched = Number(sample.rows[0]?.matched ?? 0);
	// 読む範囲の投稿がすべて標本に入っているなら、たどった結果が limit 件に満たなくても続きは無い。
	const isRangeSampled = Number(sample.rows[0]?.scanned ?? 0) < USER_LIST_TIMELINE_SAMPLE_SIZE;
	if (members === 0 || (isRangeSampled && matched === 0)) {
		return [];
	}

	// 標本の割合から、limit 件が集まるまでにたどる投稿の数を見積もる。割合のばらつきと、標本では見ていない条件で
	// 除かれる分を見込んで 2 倍にする。
	const walkSize = isRangeSampled
		? USER_LIST_TIMELINE_SAMPLE_SIZE
		: Math.max(
				USER_LIST_TIMELINE_SAMPLE_SIZE,
				Math.ceil((2 * USER_LIST_TIMELINE_SAMPLE_SIZE * options.limit) / Math.max(matched, 1)),
			);
	const maxWalkSize = Math.min(
		USER_LIST_TIMELINE_MAX_WALK_SIZE,
		members * options.limit * USER_LIST_TIMELINE_MEMBER_READ_COST,
	);
	if (isRangeSampled || (matched > 0 && walkSize <= maxWalkSize)) {
		const walked = await db.execute<NoteRow>(sql`
			SELECT "note".*
			FROM ${notesInRange(walkSize)} AS "note"
			INNER JOIN "user_list_membership" AS "userListMemberships" ON "userListMemberships"."userId" = "note"."userId"
			INNER JOIN "user" AS "user" ON "user"."id" = "note"."userId"
			LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
			LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
			LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
			WHERE ${joinConditions([inList, ...conditions])}
			ORDER BY "note"."id" ${order}
			LIMIT ${options.limit}
		`);
		// たどる範囲を区切っているので、limit 件に足りないときは、その先に続きがありうる。
		if (isRangeSampled || walked.rows.length === options.limit) {
			return walked.rows.map((row) => deserializeNote(row));
		}
	}

	// candidate は (userId, id) の索引だけで ID 順に読めるよう、ID だけを選ぶ。OFFSET 0 は、副問い合わせが外側へ
	// 展開されて全件の並べ替えに変わるのを防ぐ。ファイル付きだけを読むときは大半が除かれるので、先に絞る。
	const result = await db.execute<NoteRow>(sql`
		SELECT "note".*
		FROM (
			SELECT "memberNote"."id"
			FROM "user_list_membership" AS "userListMemberships"
			INNER JOIN "user" AS "user" ON "user"."id" = "userListMemberships"."userId"
			CROSS JOIN LATERAL (
				SELECT "candidate"."id"
				FROM (
					SELECT "note"."id"
					FROM "note"
					WHERE "note"."userId" = "userListMemberships"."userId"
						AND ${range}
						AND ${options.withFiles ? hasFilesCondition() : sql`TRUE`}
					ORDER BY "note"."id" ${order}
					OFFSET 0
				) AS "candidate"
				CROSS JOIN LATERAL (SELECT * FROM "note" WHERE "note"."id" = "candidate"."id" OFFSET 0) AS "note"
				LEFT JOIN "note" AS "renote" ON "renote"."id" = "note"."renoteId"
				LEFT JOIN "user" AS "replyUser" ON "replyUser"."id" = "note"."replyUserId"
				LEFT JOIN "user" AS "renoteUser" ON "renoteUser"."id" = "note"."renoteUserId"
				WHERE ${joinConditions(conditions)}
				ORDER BY "candidate"."id" ${order}
				LIMIT ${options.limit}
			) AS "memberNote"
			WHERE ${inList}
			ORDER BY "memberNote"."id" ${order}
			LIMIT ${options.limit}
		) AS "page"
		INNER JOIN "note" AS "note" ON "note"."id" = "page"."id"
		ORDER BY "note"."id" ${order}
	`);

	return result.rows.map((row) => deserializeNote(row));
}

export async function adjustNotesPageCountInDatabase(
	db: MiDrizzleDatabase,
	ids: MiNote['id'][],
	delta: number,
): Promise<void> {
	if (ids.length === 0) {
		return;
	}

	await db.execute(sql`
		UPDATE "note"
		SET "pageCount" = "pageCount" + ${delta}
		WHERE "id" IN (${sql.join(
			ids.map((id) => sql`${id}`),
			sql`, `,
		)})
	`);
}

/**
 * 返信と返信先のどちらも `viewer` から見えるものだけを数える。フォロワー限定やダイレクトの返信を含めると、
 * 見えないはずのやり取りの相手が一覧から推測できてしまう。
 */
export async function listFrequentlyRepliedUsersFromDatabase(
	db: MiDrizzleDatabase,
	userId: MiUser['id'],
	limit: number,
	viewer: { me: { id: MiUser['id'] } | null } & VisitorVisibilityMeta,
): Promise<{ userId: MiUser['id']; count: number }[]> {
	const result = await db.execute<{ userId: MiUser['id']; count: string | number }>(sql`
		WITH "recent_replies" AS (
			SELECT DISTINCT "replyId"
			FROM (
				SELECT "note"."replyId"
				FROM "note"
				WHERE "note"."userId" = ${userId}
					AND "note"."replyId" IS NOT NULL
					AND ${noteVisibilityCondition(viewer)}
				ORDER BY "note"."id" DESC
				LIMIT 1000
			) AS "recent_notes"
		)
		SELECT "target"."userId" AS "userId", COUNT(*) AS "count"
		FROM "note" AS "target"
		INNER JOIN "recent_replies" ON "recent_replies"."replyId" = "target"."id"
			AND ${noteVisibilityCondition(viewer, 'target')}
		-- 他の一覧系 (users / users/recommendation) と同じくサスペンド中のユーザーは出さない。
		-- LIMIT の前に除かないと、除外した分だけ件数が減る。
		INNER JOIN "user" ON "user"."id" = "target"."userId" AND "user"."isSuspended" = FALSE
		GROUP BY "target"."userId"
		ORDER BY "count" DESC
		LIMIT ${limit}
	`);

	return result.rows.map((row) => ({
		userId: row.userId,
		count: Number(row.count),
	}));
}
