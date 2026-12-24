/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createNoteNotification } from '@/core/note/note-creation-service.js';
import { createNoteInDatabase, createNoteWithPollInDatabase } from '@/core/note/note-store.js';
import { createPollVoteInDatabase } from '@/core/note/poll-vote-store.js';
import type { NotificationsListDependencies } from '@/core/notification/notification-packing.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiNote } from '@/models/Note.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { handleQueueEndedPollNotification } from '@/queue/handlers/ended-poll-notification.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiINotifications, notificationsParamDef } from '@/server/rest/notification/notifications-list.js';
import { parseApiParams } from '@/server/rest/validation.js';
import { observeNotifications } from './notification-observer.js';

// 指定した受信者について最初の組み立てだけを、指定したノートについて判定に使う読み出しを失敗させる。
const packing = vi.hoisted(() => ({ failOnceFor: new Set<string>(), failHintsFor: new Set<string>() }));
vi.mock('@/core/note/note-packing.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('@/core/note/note-packing.js')>();
	return {
		...original,
		createPackNoteHintsForUsers: async (...args: Parameters<typeof original.createPackNoteHintsForUsers>) => {
			if (args[1].some((note) => packing.failHintsFor.has(note.id))) throw new Error('failed to read');
			return await original.createPackNoteHintsForUsers(...args);
		},
	};
});
vi.mock('@/core/notification/notification-packing.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('@/core/notification/notification-packing.js')>();
	return {
		...original,
		packNotification: async (...args: Parameters<typeof original.packNotification>) =>
			packing.failOnceFor.delete(args[2]) ? null : await original.packNotification(...args),
	};
});

const WORD = '辛い食べ物';

let runtime: RuntimeDependencies;
let observer: ReturnType<typeof observeNotifications>;
let author: MiUser;

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
	observer = observeNotifications(runtime);
	const id = genId();
	author = await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
		user: { id, username: `author${id}`, usernameLower: `author${id}` },
		profile: { userId: id },
	});
});
afterAll(async () => {
	await runtime.dispose();
});

async function createNote(user: MiUser, values: Partial<MiNote> = {}): Promise<string> {
	const id = genId();
	await createNoteInDatabase(runtime.db, {
		id,
		userId: user.id,
		userHost: null,
		text: '普通の投稿',
		visibility: 'public',
		...values,
	} as Parameters<typeof createNoteInDatabase>[1]);
	return id;
}

const receiver = (profile: Partial<Pick<MiUserProfile, 'mutedWords' | 'hardMutedWords'>>) =>
	observer.createNotifiee({}, profile);

async function notify(user: MiUser, type: Parameters<typeof createNoteNotification>[3], noteId: string, extra = {}) {
	await createNoteNotification(observer.deps, user.id, author.id, type, { noteId, ...extra });
}

/** 一覧・配信・未読・Push に出た数。未読の知らせは保存から 2 秒後に出るので、呼ぶ前に待つ。 */
async function counts(user: MiLocalUser) {
	const listed = await handleApiINotifications(
		observer.deps as unknown as NotificationsListDependencies,
		user,
		parseApiParams(notificationsParamDef, { markAsRead: false }),
	);
	return [
		listed.length,
		observer.streamed(user.id, 'notification').length,
		observer.streamed(user.id, 'unreadNotification').length,
		observer.pushed(user.id).length,
	];
}

const NONE = [0, 0, 0, 0];
const ONCE = [1, 1, 1, 1];

describe.concurrent('ワードミュートと通知', () => {
	test('ハードワードミュートに合うノートは、一覧・配信・未読・Push のどれにも出さない', async () => {
		const muted = await Promise.all([
			...['mention', 'reply', 'quote', 'note'].map(async (type) => {
				const user = await receiver({ hardMutedWords: [[WORD]] });
				await notify(user, type as 'mention', await createNote(author, { text: `今日は${WORD}の話` }));
				return user;
			}),
			// CW、すべての語を含む組、正規表現、返信先、引用先、リノート先。
			...(
				[
					[[[WORD]], async () => ({ cw: WORD, text: '本文' })],
					[[['辛い', '', '食べ']], async () => ({ text: WORD })],
					[['/SPICY/i'], async () => ({ text: 'spicy' })],
					[[[WORD]], async () => ({ replyId: await createNote(author, { text: WORD }) })],
					[[[WORD]], async () => ({ renoteId: await createNote(author, { text: WORD }) })],
					[[[WORD]], async () => ({ renoteId: await createNote(author, { text: WORD }), text: null })],
				] as [MiUserProfile['hardMutedWords'], () => Promise<Partial<MiNote>>][]
			).map(async ([hardMutedWords, values]) => {
				const user = await receiver({ hardMutedWords });
				await notify(user, 'note', await createNote(author, await values()));
				return user;
			}),
		]);
		const kept = await Promise.all(
			(
				[
					[[[WORD]], '普通の投稿'],
					[[['辛い', '甘い']], WORD],
					[[['']], WORD],
					[['/(/'], WORD],
				] as [MiUserProfile['hardMutedWords'], string][]
			).map(async ([hardMutedWords, text]) => {
				const user = await receiver({ hardMutedWords });
				await notify(user, 'mention', await createNote(author, { text }));
				return user;
			}),
		);
		await delay(2500);

		for (const user of muted) expect(await counts(user)).toEqual(NONE);
		for (const user of kept) expect(await counts(user)).toEqual(ONCE);
	});

	test('判定に使う組み立てが一度失敗しても、配信・未読・Push には出さない', async () => {
		const user = await receiver({ hardMutedWords: [[WORD]] });
		packing.failOnceFor.add(user.id);
		await notify(user, 'mention', await createNote(author, { text: WORD }));
		await delay(2500);

		expect(packing.failOnceFor.has(user.id)).toBe(false);
		expect((await counts(user)).slice(1)).toEqual([0, 0, 0]);
	});

	test('自分のノートへの反応は、ノートがミュートした語を含んでいても知らせる', async () => {
		const user = await receiver({ hardMutedWords: [[WORD]] });
		const noteId = await createNote(user, { text: WORD });
		await notify(user, 'reaction', noteId, { reaction: '👍' });
		await delay(2500);

		expect(await counts(user)).toEqual(ONCE);
	});

	test('本人に見えないノートは、ミュートした語を含んでいても含まなくても同じに知らせる', async () => {
		const receive = async (text: string) => {
			const user = await receiver({ hardMutedWords: [[WORD]], mutedWords: [[WORD]] });
			const mine = await createNote(user);
			const hidden = { text, visibility: 'followers' as const };
			await notify(user, 'quote', await createNote(author, { ...hidden, renoteId: mine }));
			await notify(user, 'mention', await createNote(author, { renoteId: await createNote(author, hidden) }));
			return user;
		};
		const users = await Promise.all([receive(WORD), receive('普通の投稿')]);
		await delay(2500);

		const pushedTexts = users.map((user) =>
			observer
				.pushed(user.id)
				.map((event) => (event.body['note'] as { text: string }).text)
				.sort(),
		);
		expect(pushedTexts[0]).toHaveLength(2);
		expect(pushedTexts[0]).toEqual(pushedTexts[1]);
		for (const user of users) expect(await counts(user)).toEqual([2, 2, 2, 2]);
	});

	test('ソフトワードミュートに合うノートは知らせ、Push に本文を入れない', async () => {
		const [soft, plain] = await Promise.all([receiver({ mutedWords: [[WORD]] }), receiver({})]);
		const noteId = await createNote(author, { text: `今日は${WORD}の話` });
		await Promise.all([notify(soft, 'mention', noteId), notify(plain, 'mention', noteId)]);
		await delay(2500);

		for (const user of [soft, plain]) expect(await counts(user)).toEqual(ONCE);
		expect(JSON.stringify(observer.pushed(soft.id))).not.toContain(WORD);
		expect(observer.pushed(soft.id)[0]!.body).toMatchObject({ type: 'mention', note: { id: noteId } });
		expect(JSON.stringify(observer.pushed(plain.id))).toContain(WORD);
	});

	test('照合に時間のかかる正規表現を設定した利用者への通知でも、処理が止まらない', async () => {
		const user = await receiver({ hardMutedWords: ['/(a+)+$/', ...Array(15).fill('/(a|b)*a(a|b){900}c$|b$q?/')] });
		const noteId = await createNote(author, { text: `${'ab'.repeat(4000)}!` });
		await notify(user, 'mention', noteId);

		// 上限がないと 1 件の照合に数秒かかる。
		const startedAt = performance.now();
		await notify(user, 'mention', noteId);
		expect(performance.now() - startedAt).toBeLessThan(1000);
	});

	const createEndedPoll = async (voters: MiUser[]) => {
		const noteId = genId();
		await createNoteWithPollInDatabase(
			runtime.db,
			{ id: noteId, text: WORD, userId: author.id, userHost: null, visibility: 'public', hasPoll: true },
			{
				noteId,
				multiple: false,
				choices: ['a', 'b'],
				votes: [2, 0],
				noteVisibility: 'public',
				userId: author.id,
				userHost: null,
			},
		);
		for (const { id: userId } of voters) {
			await createPollVoteInDatabase(runtime.db, { id: genId(), noteId, userId, choice: 0 });
		}
		return noteId;
	};

	test('ハードワードミュートに合うアンケートの終了を、投票した人に知らせない', async () => {
		const [muted, plain] = await Promise.all([receiver({ hardMutedWords: [[WORD]] }), receiver({})]);
		const noteId = await createEndedPoll([muted, plain]);
		await handleQueueEndedPollNotification(observer.deps, { noteId });
		await delay(2500);

		expect(await counts(muted)).toEqual(NONE);
		expect(await counts(plain)).toEqual(ONCE);
	});

	test('アンケートの終了で、判定に使う読み出しが失敗しても、設定のない人には知らせる', async () => {
		const [muted, plain] = await Promise.all([receiver({ hardMutedWords: [[WORD]] }), receiver({})]);
		const noteId = await createEndedPoll([muted, plain]);
		packing.failHintsFor.add(noteId);
		await expect(handleQueueEndedPollNotification(observer.deps, { noteId })).rejects.toThrow('failed to read');
		await delay(2500);

		expect(await counts(muted)).toEqual(NONE);
		expect(await counts(plain)).toEqual(ONCE);
	});
});
