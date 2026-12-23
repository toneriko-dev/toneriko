/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { listUserListTimelineNotesFromDatabase } from '@/core/note/note-store.js';
import { blocking } from '@/db/schema/blocking.js';
import { channel } from '@/db/schema/channel.js';
import { following } from '@/db/schema/following.js';
import { muting } from '@/db/schema/muting.js';
import { note } from '@/db/schema/note.js';
import type { NoteInsert } from '@/db/schema/note.js';
import { renoteMuting } from '@/db/schema/renote-muting.js';
import { userListMembership } from '@/db/schema/user-list-membership.js';
import { userList } from '@/db/schema/user-list.js';
import { userProfile } from '@/db/schema/user-profile.js';
import { user } from '@/db/schema/user.js';
import { genId } from '@/misc/id/gen-id.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';

type Options = Parameters<typeof listUserListTimelineNotesFromDatabase>[1];

/** 結果の列を決定的にするための疑似乱数 (mulberry32)。 */
function createRandom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe('リストのタイムラインの DB 読み取り', () => {
	let runtime: RuntimeDependencies;
	let me: string;
	let mutedChannelId: string;
	let noteIds: string[];
	const noteIdAt = (index: number) => noteIds.at(index)!;
	const userIds: string[] = [];
	const lists: Record<string, string> = {};

	async function createUsers(
		count: number,
		values: { host?: string; isSuspended?: boolean } = {},
	): Promise<{ id: string; host: string | null }[]> {
		const rows = Array.from({ length: count }, () => {
			const id = genId();
			return { id, username: `ul${id}`, usernameLower: `ul${id}`, host: null, ...values };
		});
		await runtime.db.insert(user).values(rows);
		userIds.push(...rows.map((row) => row.id));
		await runtime.db.insert(userProfile).values(rows.map((row) => ({ userId: row.id })));
		return rows;
	}

	async function createList(name: string, members: { id: string }[]): Promise<void> {
		const id = genId();
		await runtime.db.insert(userList).values({ id, userId: me, name });
		if (members.length > 0) {
			await runtime.db.insert(userListMembership).values(
				members.map((member, i) => ({
					id: genId(),
					userId: member.id,
					userListId: id,
					userListUserId: me,
					withReplies: i % 2 === 0,
				})),
			);
		}
		lists[name] = id;
	}

	async function insertNotes(rows: NoteInsert[]): Promise<void> {
		for (let i = 0; i < rows.length; i += 500) {
			await runtime.db.insert(note).values(rows.slice(i, i + 500));
		}
	}

	/** 該当する投稿をすべて並べてから切る、読み方を工夫しない SQL。結果の基準に使う。 */
	async function listReferenceIds(options: Options): Promise<string[]> {
		const meId = options.me.id;
		const pureRenote = sql`(n."renoteId" IS NOT NULL AND n."text" IS NULL AND n."cw" IS NULL
			AND n."replyId" IS NULL AND n."hasPoll" = FALSE AND n."fileIds" = '{}')`;
		const muted = sql`(SELECT "muteeId" FROM "muting" WHERE "muterId" = ${meId})`;
		const blockers = sql`(SELECT "blockerId" FROM "blocking" WHERE "blockeeId" = ${meId})`;
		const mutedHosts = sql`(SELECT jsonb_array_elements_text("mutedInstances") FROM "user_profile" WHERE "userId" = ${meId})`;
		const unrelatedTo = (alias: string) => {
			const column = (name: string) => sql.raw(`${alias}."${name}"`);
			return sql.join(
				['userId', 'replyUserId', 'renoteUserId'].flatMap((name) => [
					sql`(${column(name)} IS NULL OR (${column(name)} NOT IN ${muted} AND ${column(name)} NOT IN ${blockers}))`,
					sql`(${column(name.replace('Id', 'Host'))} IS NULL OR ${column(name.replace('Id', 'Host'))} NOT IN ${mutedHosts})`,
				]),
				sql` AND `,
			);
		};
		const ascending = options.sinceId != null && options.untilId == null;
		const result = await runtime.db.execute<{ id: string }>(sql`
			SELECT n."id"
			FROM "note" n
			INNER JOIN "user_list_membership" m ON m."userId" = n."userId" AND m."userListId" = ${options.listId}
			LEFT JOIN "note" r ON r."id" = n."renoteId"
			WHERE n."channelId" IS NULL
				AND (${options.sinceId ?? null}::varchar IS NULL OR n."id" > ${options.sinceId ?? null}::varchar)
				AND (${options.untilId ?? null}::varchar IS NULL OR n."id" < ${options.untilId ?? null}::varchar)
				AND (n."replyId" IS NULL OR n."replyUserId" IN (n."userId", ${meId}) OR m."withReplies")
				AND (
					n."visibility" IN ('public', 'home')
					OR n."userId" = ${meId}
					OR ${meId} = ANY(n."visibleUserIds")
					OR (n."visibility" = 'followers' AND (
						${meId} = ANY(n."mentions")
						OR n."replyUserId" = ${meId}
						OR n."userId" IN (SELECT "followeeId" FROM "following" WHERE "followerId" = ${meId})
					))
				)
				AND NOT EXISTS (
					SELECT 1 FROM "user" u
					WHERE u."id" IN (n."userId", n."replyUserId", n."renoteUserId") AND u."isSuspended"
				)
				AND NOT (COALESCE(ARRAY[n."userHost", n."replyUserHost", n."renoteUserHost"] && ${sql.param(options.blockedHosts)}::varchar[], FALSE))
				AND ${unrelatedTo('n')}
				AND ${unrelatedTo('r')}
				AND NOT (${pureRenote} AND n."userId" IN (SELECT "muteeId" FROM "renote_muting" WHERE "muterId" = ${meId}))
				AND (n."renoteChannelId" IS NULL OR n."renoteChannelId" != ALL(${sql.param(options.mutedChannelIds)}::varchar[]))
				AND (${options.includeMyRenotes} OR NOT (${pureRenote} AND n."userId" = ${meId}))
				AND (${options.includeRenotedMyNotes} OR NOT (${pureRenote} AND n."renoteUserId" = ${meId}))
				AND (${options.includeLocalRenotes} OR NOT (${pureRenote} AND n."renoteUserHost" IS NULL))
				AND (${options.withRenotes} OR NOT ${pureRenote})
				AND (NOT ${options.withFiles} OR n."fileIds" != '{}')
			ORDER BY n."id" ${sql.raw(ascending ? 'ASC' : 'DESC')}
			LIMIT ${options.limit}
		`);
		return result.rows.map((row) => row.id);
	}

	function optionsFor(listName: string, values: Partial<Options> = {}): Options {
		return {
			listId: lists[listName]!,
			me: { id: me },
			mutedChannelIds: [mutedChannelId],
			limit: 10,
			includeMyRenotes: true,
			includeRenotedMyNotes: true,
			includeLocalRenotes: true,
			withRenotes: true,
			withFiles: false,
			blockedHosts: ['blocked.example'],
			...values,
		};
	}

	async function listIds(options: Options): Promise<string[]> {
		return (await listUserListTimelineNotesFromDatabase(runtime.db, options)).map((row) => row.id);
	}

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());

		const [meUser] = await createUsers(1);
		me = meUser!.id;
		const active = await createUsers(8);
		const sparse = await createUsers(40);
		const dormant = await createUsers(40);
		const outsiders = await createUsers(4);
		const [suspended] = await createUsers(1, { isSuspended: true });
		const [remote] = await createUsers(1, { host: 'remote.example' });
		const [blockedHost] = await createUsers(1, { host: 'blocked.example' });
		const [mutedHost] = await createUsers(1, { host: 'muted.example' });
		const [mutee, blocker, renoteMutee, followee] = await createUsers(4);

		mutedChannelId = genId();
		await runtime.db.insert(channel).values({ id: mutedChannelId, userId: outsiders[0]!.id, name: 'muted' });
		await runtime.db.insert(muting).values({ id: genId(), muterId: me, muteeId: mutee!.id });
		await runtime.db.insert(blocking).values({ id: genId(), blockerId: blocker!.id, blockeeId: me });
		await runtime.db.insert(renoteMuting).values({ id: genId(), muterId: me, muteeId: renoteMutee!.id });
		await runtime.db.insert(following).values({ id: genId(), followerId: me, followeeId: followee!.id });
		await runtime.db.execute(
			sql`UPDATE "user_profile" SET "mutedInstances" = '["muted.example"]'::jsonb WHERE "userId" = ${me}`,
		);

		const special = [suspended!, remote!, blockedHost!, mutedHost!, mutee!, blocker!, renoteMutee!, followee!, meUser!];
		const everyone = [...active, ...special, ...sparse, ...dormant, ...outsiders];
		await createList('empty', []);
		await createList('no-notes', await createUsers(3));
		await createList('single', active.slice(0, 1));
		await createList('active', [...active, ...special]);
		await createList('sparse', sparse);
		await createList('dormant', dormant);
		// 標本ではよく当たるのに、ミュートで全部除かれる投稿者と、古い投稿しかない人の組み合わせ。
		// 新しい順にたどっても件数が集まらず、メンバーごとに読み直す経路を通る。
		await createList('muted-and-dormant', [mutee!, ...dormant]);
		await createList('everyone', everyone);

		const random = createRandom(20261223);
		const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
		const startedAt = Date.now() - 4000 * 1000;
		const rows: NoteInsert[] = [];
		for (let i = 0; i < 4000; i++) {
			const kind = random();
			// 前半は dormant も投稿し、後半は outsiders の投稿が多い。
			const author =
				kind < 0.25
					? pick(active)
					: kind < 0.5
						? pick(special)
						: kind < 0.515
							? pick(sparse)
							: i < 1200 && kind < 0.55
								? pick(dormant)
								: pick(outsiders);
			const target = rows.length > 0 && random() < 0.45 ? rows[Math.floor(random() * rows.length)]! : null;
			const isReply = target != null && random() < 0.5;
			const isRenote = target != null && !isReply;
			const isPureRenote = isRenote && random() < 0.7;
			const visibility = pick(['public', 'public', 'public', 'home', 'followers', 'specified'] as const);
			const hasFiles = !isPureRenote && random() < 0.2;
			rows.push({
				id: genId(startedAt + i * 1000),
				userId: author.id,
				userHost: author.host,
				visibility,
				text: isPureRenote ? null : 'x',
				fileIds: hasFiles ? [genId()] : [],
				channelId: random() < 0.05 ? mutedChannelId : null,
				visibleUserIds: visibility === 'specified' && random() < 0.4 ? [me] : [],
				mentions: random() < 0.1 ? [me] : [],
				...(isReply && { replyId: target.id, replyUserId: target.userId, replyUserHost: target.userHost }),
				...(isRenote && {
					renoteId: target.id,
					renoteUserId: target.userId,
					renoteUserHost: target.userHost,
					renoteChannelId: target.channelId ?? null,
				}),
			});
		}
		await insertNotes(rows);
		noteIds = rows.map((row) => row.id);
	});

	afterAll(async () => {
		// 件数が多いので、同じ DB を使う他のテストに残さない。投稿・リスト・所属は利用者と一緒に消える。
		await runtime.db.delete(user).where(inArray(user.id, userIds));
		await runtime.dispose();
	});

	const listNames = [
		'empty',
		'no-notes',
		'single',
		'active',
		'sparse',
		'dormant',
		'muted-and-dormant',
		'everyone',
	] as const;

	test.each(listNames)('%s: ページの指定によらず、全件を並べて切った結果と一致する', async (name) => {
		const pages: Partial<Options>[] = [
			{},
			{ untilId: noteIdAt(3000) },
			{ untilId: noteIdAt(1300) },
			{ untilId: noteIdAt(40) },
			{ sinceId: noteIdAt(0) },
			{ sinceId: noteIdAt(1000) },
			{ sinceId: noteIdAt(3700) },
			{ sinceId: noteIdAt(-1) },
			{ sinceId: noteIdAt(200), untilId: noteIdAt(3500) },
			{ sinceId: noteIdAt(1000), untilId: noteIdAt(1100) },
		];
		for (const page of pages) {
			for (const withFiles of [false, true]) {
				for (const limit of [1, 10, 100]) {
					const options = optionsFor(name, { ...page, withFiles, limit });
					expect(await listIds(options), JSON.stringify({ page, withFiles, limit })).toEqual(
						await listReferenceIds(options),
					);
				}
			}
		}
	});

	test.each(['single', 'active', 'sparse', 'dormant', 'muted-and-dormant'] as const)(
		'%s: 2 ページ目以降を両方向にたどっても、抜けも重複も無い',
		async (name) => {
			const all = await listReferenceIds(optionsFor(name, { limit: 10_000 }));
			expect(all.length).toBeGreaterThan(0);

			const collect = async (cursorKey: 'untilId' | 'sinceId', first?: string) => {
				const ids: string[] = [];
				let cursor = first ?? null;
				for (;;) {
					const page = await listIds(optionsFor(name, { limit: 30, [cursorKey]: cursor }));
					ids.push(...page);
					if (page.length < 30) {
						return ids;
					}
					cursor = page.at(-1)!;
				}
			};

			expect(await collect('untilId')).toEqual(all);
			expect(await collect('sinceId', '0')).toEqual(all.toReversed());
		},
	);

	test.each([
		{ withRenotes: false },
		{ includeMyRenotes: false },
		{ includeRenotedMyNotes: false },
		{ includeLocalRenotes: false },
		{ mutedChannelIds: [] },
		{ blockedHosts: [] },
	] satisfies Partial<Options>[])('絞り込みの指定 %j でも一致する', async (values) => {
		for (const name of ['active', 'sparse', 'everyone'] as const) {
			const pages: Partial<Options>[] = [{}, { untilId: noteIdAt(2500) }, { sinceId: noteIdAt(500) }];
			for (const page of pages) {
				const options = optionsFor(name, { ...values, ...page, limit: 50 });
				expect(await listIds(options), JSON.stringify({ name, page })).toEqual(await listReferenceIds(options));
			}
		}
	});

	test('メンバーの投稿が増えても、読む投稿の行数は増えない', async () => {
		const members = await createUsers(100);
		const [outsider] = await createUsers(1);
		await createList('large', members);
		// メンバーの投稿は全体の 1/10。
		await runtime.db.execute(sql`
			INSERT INTO "note" ("id", "userId", "visibility", "text")
			SELECT
				${genId().slice(0, 12)} || lpad(to_hex(i), 20, '0'),
				CASE WHEN i % 10 = 0 THEN (${sql.param(members.map((member) => member.id))}::varchar[])[1 + (i / 10) % 100] ELSE ${outsider!.id} END,
				'public',
				'x'
			FROM generate_series(1, 40000) AS i
		`);
		await runtime.db.execute(sql`ANALYZE "note"`);
		await runtime.db.execute(sql`ANALYZE "user_list_membership"`);

		const readRows = await runtime.db.transaction(async (tx) => {
			await tx.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
			const count = async () => {
				const result = await tx.execute<{ count: string | number }>(sql`
					SELECT COALESCE(seq_tup_read, 0) + COALESCE(idx_tup_fetch, 0) AS "count"
					FROM pg_stat_xact_user_tables WHERE relname = 'note'
				`);
				return Number(result.rows[0]!.count);
			};
			const before = await count();
			const notes = await listUserListTimelineNotesFromDatabase(tx, optionsFor('large', { limit: 20 }));
			expect(notes).toHaveLength(20);
			return (await count()) - before;
		});

		// 投稿はメンバーだけで 4,000 件ある。
		expect(readRows).toBeLessThan(3000);
	});
});
