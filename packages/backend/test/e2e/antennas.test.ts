/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
	api,
	failedApiCall,
	POLL,
	post,
	role,
	signup,
	successfulApiCall,
	testPaginationConsistency,
	uploadFile,
	userList,
} from '../utils.js';
import type * as misskey from 'misskey-js';
import { DEFAULT_POLICIES, openTestDatabase, updateAntennaInDatabase } from '../fixtures.js';
import type { TestDatabase } from '../fixtures.js';

const compareBy =
	<T extends { id: string }>(selector: (s: T) => string = (s: T): string => s.id) =>
	(a: T, b: T): number => {
		return selector(a).localeCompare(selector(b));
	};

describe('アンテナ', () => {
	type User = misskey.entities.SignupResponse;
	type Note = misskey.entities.Note;

	const defaultParam = {
		caseSensitive: false,
		excludeKeywords: [['']],
		keywords: [['keyword']],
		name: 'test',
		src: 'all' as const,
		userListId: null,
		users: [''],
		withFile: false,
		withReplies: false,
		excludeBots: false,
	};

	let root: User;
	let alice: User;
	let bob: User;
	let carol: User;

	let alicePost: Note;
	let aliceList: misskey.entities.UserList;
	let bobFile: misskey.entities.DriveFile;
	let bobList: misskey.entities.UserList;

	let userNotExplorable: User;
	let userLocking: User;
	let userSilenced: User;
	let userSuspended: User;
	let userDeletedBySelf: User;
	let userDeletedByAdmin: User;
	let userFollowingAlice: User;
	let userFollowedByAlice: User;
	let userBlockingAlice: User;
	let userBlockedByAlice: User;
	let userMutingAlice: User;
	let userMutedByAlice: User;

	let testChannel: misskey.entities.Channel;
	let testMutedChannel: misskey.entities.Channel;

	let database: TestDatabase;

	beforeAll(
		async () => {
			database = openTestDatabase();
			root = await signup({ username: 'root' });
			alice = await signup({ username: 'alice' });
			alicePost = await post(alice, { text: 'test' });
			aliceList = await userList(alice, {});
			bob = await signup({ username: 'bob' });
			aliceList = await userList(alice, {});
			bobFile = (await uploadFile(bob)).body!;
			bobList = await userList(bob);
			carol = await signup({ username: 'carol' });
			await api('users/lists/push', { listId: aliceList.id, userId: bob.id }, alice);
			await api('users/lists/push', { listId: aliceList.id, userId: carol.id }, alice);

			userNotExplorable = await signup({ username: 'userNotExplorable' });
			await post(userNotExplorable, { text: 'test' });
			await api('i/update', { isExplorable: false }, userNotExplorable);
			userLocking = await signup({ username: 'userLocking' });
			await post(userLocking, { text: 'test' });
			await api('i/update', { isLocked: true }, userLocking);
			userSilenced = await signup({ username: 'userSilenced' });
			await post(userSilenced, { text: 'test' });
			const roleSilenced = await role(root, {}, { canPublicNote: { priority: 0, useDefault: false, value: false } });
			await api('admin/roles/assign', { userId: userSilenced.id, roleId: roleSilenced.id }, root);
			userSuspended = await signup({ username: 'userSuspended' });
			await post(userSuspended, { text: 'test' });
			await successfulApiCall({
				endpoint: 'i/update',
				parameters: { description: '#user_testuserSuspended' },
				user: userSuspended,
			});
			await api('admin/suspend-user', { userId: userSuspended.id }, root);
			userDeletedBySelf = await signup({ username: 'userDeletedBySelf', password: 'userDeletedBySelf' });
			await post(userDeletedBySelf, { text: 'test' });
			await api('i/delete-account', { password: 'userDeletedBySelf' }, userDeletedBySelf);
			userDeletedByAdmin = await signup({ username: 'userDeletedByAdmin' });
			await post(userDeletedByAdmin, { text: 'test' });
			await api('admin/delete-account', { userId: userDeletedByAdmin.id }, root);
			userFollowedByAlice = await signup({ username: 'userFollowedByAlice' });
			await post(userFollowedByAlice, { text: 'test' });
			await api('following/create', { userId: userFollowedByAlice.id }, alice);
			userFollowingAlice = await signup({ username: 'userFollowingAlice' });
			await post(userFollowingAlice, { text: 'test' });
			await api('following/create', { userId: alice.id }, userFollowingAlice);
			userBlockingAlice = await signup({ username: 'userBlockingAlice' });
			await post(userBlockingAlice, { text: 'test' });
			await api('blocking/create', { userId: alice.id }, userBlockingAlice);
			userBlockedByAlice = await signup({ username: 'userBlockedByAlice' });
			await post(userBlockedByAlice, { text: 'test' });
			await api('blocking/create', { userId: userBlockedByAlice.id }, alice);
			userMutingAlice = await signup({ username: 'userMutingAlice' });
			await post(userMutingAlice, { text: 'test' });
			await api('mute/create', { userId: alice.id }, userMutingAlice);
			userMutedByAlice = await signup({ username: 'userMutedByAlice' });
			await post(userMutedByAlice, { text: 'test' });
			await api('mute/create', { userId: userMutedByAlice.id }, alice);

			testChannel = (await api('channels/create', { name: 'test' }, root)).body;
			testMutedChannel = (await api('channels/create', { name: 'test-muted' }, root)).body;
			await api('channels/mute/create', { channelId: testMutedChannel.id }, alice);
		},
		1000 * 60 * 10,
	);

	afterAll(async () => {
		await database.close();
	});

	beforeEach(async () => {
		// テスト間で影響し合わないように毎回全部消す。
		for (const user of [alice, bob]) {
			const list = await api('antennas/list', {}, user);
			for (const antenna of list.body) {
				await api('antennas/delete', { antennaId: antenna.id }, user);
			}
		}
	});

	test('が上限いっぱいまで作成できること', async () => {
		const response = await Promise.all(
			[...Array(DEFAULT_POLICIES.antennaLimit)].map(() =>
				successfulApiCall({
					endpoint: 'antennas/create',
					parameters: { ...defaultParam },
					user: alice,
				}),
			),
		);

		const expected = await successfulApiCall({ endpoint: 'antennas/list', parameters: {}, user: alice });
		expect(response.sort(compareBy((s) => s.id))).toStrictEqual(expected.sort(compareBy((s) => s.id)));

		await failedApiCall(
			{
				endpoint: 'antennas/create',
				parameters: { ...defaultParam },
				user: alice,
			},
			{
				status: 400,
				code: 'TOO_MANY_ANTENNAS',
				id: 'faf47050-e8b5-438c-913c-db2b1576fde4',
			},
		);
	});

	test('の対象ユーザーは 1000 件まで受け付け、作成と更新のどちらでも超えたら断る', async () => {
		const users = Array.from({ length: 1000 }, (_, i) => `@user${i}@${'h'.repeat(50)}.example`);
		const antenna = await successfulApiCall({
			endpoint: 'antennas/create',
			parameters: { ...defaultParam, src: 'users', users },
			user: alice,
		});
		expect(antenna.users).toStrictEqual(users);

		const invalidParam = { status: 400, code: 'INVALID_PARAM', id: '3d81ceae-475f-4600-b2a8-2bc116157532' };
		for (const rejected of [[...users, '@one@more.example'], ['a'.repeat(643)]]) {
			const parameters = { ...defaultParam, src: 'users' as const, users: rejected };
			await failedApiCall({ endpoint: 'antennas/create', parameters, user: alice }, invalidParam);
			await failedApiCall(
				{ endpoint: 'antennas/update', parameters: { ...parameters, antennaId: antenna.id }, user: alice },
				invalidParam,
			);
		}
	});

	test('を作成するとき他人のリストを指定したらエラーになる', async () => {
		await failedApiCall(
			{
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, src: 'list', userListId: bobList.id },
				user: alice,
			},
			{
				status: 400,
				code: 'NO_SUCH_USER_LIST',
				id: '95063e93-a283-4b8b-9aa5-bcdb8df69a7f',
			},
		);
	});

	test('を作成するとき src=list でリストを指定しないとエラーになる', async () => {
		// userListId の無い src='list' アンテナはいずれにもマッチしない。
		await failedApiCall(
			{
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, src: 'list', userListId: null },
				user: alice,
			},
			{
				status: 400,
				code: 'INVALID_PARAM',
				id: '3d81ceae-475f-4600-b2a8-2bc116157532',
			},
		);
	});

	test('を src=list に変更するときリストを指定しないとエラーになる', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		await failedApiCall(
			{
				endpoint: 'antennas/update',
				parameters: { antennaId: antenna.id, ...defaultParam, src: 'list', userListId: null },
				user: alice,
			},
			{
				status: 400,
				code: 'INVALID_PARAM',
				id: '3d81ceae-475f-4600-b2a8-2bc116157532',
			},
		);
	});

	test('は src=list のまま userListId を省略しても紐付けが残る', async () => {
		const antenna = await successfulApiCall({
			endpoint: 'antennas/create',
			parameters: { ...defaultParam, src: 'list', userListId: aliceList.id },
			user: alice,
		});
		const response = await successfulApiCall({
			endpoint: 'antennas/update',
			parameters: { antennaId: antenna.id, name: 'renamed' },
			user: alice,
		});
		expect(response.name).toBe('renamed');
		expect(response.src).toBe('list');
		expect(response.userListId).toBe(aliceList.id);
	});

	test('を src=list 以外に変更するとリストの紐付けが外れる', async () => {
		const antenna = await successfulApiCall({
			endpoint: 'antennas/create',
			parameters: { ...defaultParam, src: 'list', userListId: aliceList.id },
			user: alice,
		});
		expect(antenna.userListId).toBe(aliceList.id);
		const response = await successfulApiCall({
			endpoint: 'antennas/update',
			parameters: { antennaId: antenna.id, ...defaultParam, src: 'all' },
			user: alice,
		});
		expect(response.src).toBe('all');
		expect(response.userListId).toBeNull();
	});

	test('非既定値と複数キーワードグループの作成・更新を保持する', async () => {
		const createParameters = {
			name: 'x'.repeat(100),
			src: 'users' as const,
			userListId: null,
			keywords: [['a', 'b', 'c'], ['x'], ['y'], ['z']],
			excludeKeywords: [['d', 'e'], ['w']],
			users: [alice.username, bob.username, carol.username],
			caseSensitive: true,
			localOnly: true,
			excludeBots: true,
			withReplies: true,
			withFile: true,
			excludeNotesInSensitiveChannel: true,
		};
		const created = await successfulApiCall({
			endpoint: 'antennas/create',
			parameters: createParameters,
			user: alice,
		});
		expect(created).toStrictEqual({ ...created, ...createParameters });

		const updateParameters = {
			name: 'y',
			src: 'list' as const,
			userListId: aliceList.id,
			keywords: [['x']],
			excludeKeywords: [['y']],
			users: [alice.username],
			caseSensitive: false,
			localOnly: false,
			excludeBots: false,
			withReplies: false,
			withFile: false,
			excludeNotesInSensitiveChannel: false,
		};
		const updated = await successfulApiCall({
			endpoint: 'antennas/update',
			parameters: { antennaId: created.id, ...updateParameters },
			user: alice,
		});
		expect(updated).toStrictEqual({ ...updated, ...updateParameters });
	});

	test('を作成する時キーワードが指定されていないとエラーになる', async () => {
		await failedApiCall(
			{
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[]], excludeKeywords: [[]] },
				user: alice,
			},
			{
				status: 400,
				code: 'EMPTY_KEYWORD',
				id: '53ee222e-1ddd-4f9a-92e5-9fb82ddb463a',
			},
		);
	});

	test('は他人のものは変更できない', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		await failedApiCall(
			{
				endpoint: 'antennas/update',
				parameters: { antennaId: antenna.id, ...defaultParam },
				user: bob,
			},
			{
				status: 400,
				code: 'NO_SUCH_ANTENNA',
				id: '10c673ac-8852-48eb-aa1f-f5b67f069290',
			},
		);
	});

	test('を変更するとき他人のリストを指定したらエラーになる', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		await failedApiCall(
			{
				endpoint: 'antennas/update',
				parameters: { antennaId: antenna.id, ...defaultParam, src: 'list', userListId: bobList.id },
				user: alice,
			},
			{
				status: 400,
				code: 'NO_SUCH_USER_LIST',
				id: '1c6b35c9-943e-48c2-81e4-2844989407f7',
			},
		);
	});
	test('を変更する時キーワードが指定されていないとエラーになる', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		await failedApiCall(
			{
				endpoint: 'antennas/update',
				parameters: { ...defaultParam, antennaId: antenna.id, keywords: [[]], excludeKeywords: [[]] },
				user: alice,
			},
			{
				status: 400,
				code: 'EMPTY_KEYWORD',
				id: '721aaff6-4e1b-4d88-8de6-877fae9f68c4',
			},
		);
	});

	test('は他人のものをID指定で表示できない', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		await failedApiCall(
			{
				endpoint: 'antennas/show',
				parameters: { antennaId: antenna.id },
				user: bob,
			},
			{
				status: 400,
				code: 'NO_SUCH_ANTENNA',
				id: 'c06569fb-b025-4f23-b22d-1fcd20d2816b',
			},
		);
	});

	test('作成したアンテナを表示・所有者の一覧で取得し、削除すると一覧が空になる', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		expect(antenna).toMatchObject({
			caseSensitive: false,
			excludeKeywords: [['']],
			excludeNotesInSensitiveChannel: false,
			hasUnreadNote: false,
			isActive: true,
			keywords: [['keyword']],
			name: 'test',
			src: 'all',
			userListId: null,
			users: [''],
			withFile: false,
			withReplies: false,
			excludeBots: false,
			localOnly: false,
			notify: false,
		});
		await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: bob });
		const shown = await successfulApiCall({
			endpoint: 'antennas/show',
			parameters: { antennaId: antenna.id },
			user: alice,
		});
		expect(shown).toStrictEqual(antenna);
		const response = await successfulApiCall({
			endpoint: 'antennas/list',
			parameters: {},
			user: alice,
		});
		const expected = [{ ...antenna }];
		expect(response).toStrictEqual(expected);
		const deleted = await successfulApiCall({
			endpoint: 'antennas/delete',
			parameters: { antennaId: antenna.id },
			user: alice,
		});
		expect(deleted).toBeNull();
		expect(await successfulApiCall({ endpoint: 'antennas/list', parameters: {}, user: alice })).toStrictEqual([]);
	});

	test('は他人のものを削除できない', async () => {
		const antenna = await successfulApiCall({ endpoint: 'antennas/create', parameters: defaultParam, user: alice });
		await failedApiCall(
			{
				endpoint: 'antennas/delete',
				parameters: { antennaId: antenna.id },
				user: bob,
			},
			{
				status: 400,
				code: 'NO_SUCH_ANTENNA',
				id: 'b34dcf9d-348f-44bb-99d0-6c9314cfe2df',
			},
		);
		const list = await successfulApiCall({ endpoint: 'antennas/list', parameters: {}, user: alice });
		expect(list.map((a) => a.id).includes(antenna.id)).toBe(true);
	});

	describe('のノート', () => {
		// アンテナへの振り分けは非同期のため、期待件数が揃うまで待つ。
		// (期待0件の場合は「流れ込まないこと」を見るので、短い猶予を置いてから読む)。
		const waitForAntennaNotes = async (user: typeof alice, antennaId: string, expectedCount: number) => {
			if (expectedCount === 0) {
				await new Promise((resolve) => setTimeout(resolve, 300));
			} else {
				// 期待件数がデフォルト limit の 10 を超える場合も全件取得する。
				await vi.waitFor(
					async () => {
						const counted = await successfulApiCall({
							endpoint: 'antennas/notes',
							parameters: { antennaId, limit: Math.max(expectedCount, 10) },
							user,
						});
						expect(counted.length).toBeGreaterThanOrEqual(expectedCount);
					},
					{ ...POLL, timeout: 10_000 },
				);
			}
			return await successfulApiCall({ endpoint: 'antennas/notes', parameters: { antennaId }, user });
		};

		test('を取得できること。', async () => {
			const keyword = 'キーワード';
			await post(bob, { text: `test ${keyword} beforehand` });
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: alice,
			});
			const note = await post(bob, { text: `test ${keyword}` });
			const response = await waitForAntennaNotes(alice, antenna.id, 1);
			const expected = [note];
			expect(response).toStrictEqual(expected);
		});

		test('followersノートは投稿者をフォローしている所有者のアンテナだけに入る', async () => {
			const keyword = 'followers antenna keyword';
			const followerAntenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: alice,
			});
			const strangerAntenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: bob,
			});
			const note = await post(userFollowedByAlice, { text: keyword, visibility: 'followers' });

			const followerNotes = await waitForAntennaNotes(alice, followerAntenna.id, 1);
			const strangerNotes = await waitForAntennaNotes(bob, strangerAntenna.id, 0);
			expect(followerNotes).toStrictEqual([note]);
			expect(strangerNotes).toStrictEqual([]);
		});

		test('から指定したノートだけ削除でき、ノート本体や他人のアンテナには影響しないこと。', async () => {
			const keyword = 'キーワード';
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: alice,
			});
			const otherAntenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: bob,
			});
			const remainingNote = await post(bob, { text: `test ${keyword} remaining` });
			const removedNote = await post(bob, { text: `test ${keyword} removed` });

			// 振り分け完了前に remove-note すると lrem が空振りし、後から追加され直すため、両ノートの到達を待ってから削除する。
			await waitForAntennaNotes(alice, antenna.id, 2);
			await waitForAntennaNotes(bob, otherAntenna.id, 2);

			await successfulApiCall({
				endpoint: 'antennas/remove-note',
				parameters: { antennaId: antenna.id, noteId: removedNote.id },
				user: alice,
			});

			const response = await successfulApiCall({
				endpoint: 'antennas/notes',
				parameters: { antennaId: antenna.id },
				user: alice,
			});
			expect(response).toStrictEqual([remainingNote]);

			const note = await successfulApiCall({
				endpoint: 'notes/show',
				parameters: { noteId: removedNote.id },
				user: alice,
			});
			expect(note).toStrictEqual(removedNote);

			const otherResponse = await successfulApiCall({
				endpoint: 'antennas/notes',
				parameters: { antennaId: otherAntenna.id },
				user: bob,
			});
			expect(otherResponse).toStrictEqual([removedNote, remainingNote]);
		});

		test('新しいノートがミュートで全部落ちても、古いノートでページを埋める', async () => {
			const keyword = `ミュート越し${Date.now().toString(36)}`;
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: alice,
			});
			const olderNotes = [];
			for (let i = 0; i < 5; i++) olderNotes.push(await post(bob, { text: `${keyword} older ${i}` }));
			for (let i = 0; i < 10; i++) await post(carol, { text: `${keyword} newer ${i}` });
			await waitForAntennaNotes(alice, antenna.id, 15);

			await successfulApiCall({ endpoint: 'mute/create', parameters: { userId: carol.id }, user: alice });
			try {
				const response = await successfulApiCall({
					endpoint: 'antennas/notes',
					parameters: { antennaId: antenna.id, limit: 5 },
					user: alice,
				});
				expect(response.map((note) => note.id)).toEqual(olderNotes.map((note) => note.id).reverse());
			} finally {
				await successfulApiCall({ endpoint: 'mute/delete', parameters: { userId: carol.id }, user: alice });
			}
		});

		test('から存在しないノートを削除しても成功すること。', async () => {
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: defaultParam,
				user: alice,
			});

			await successfulApiCall({
				endpoint: 'antennas/remove-note',
				parameters: { antennaId: antenna.id, noteId: 'doesnotexist' },
				user: alice,
			});
		});

		test('から他人のアンテナを指定してノートを削除できないこと。', async () => {
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: defaultParam,
				user: alice,
			});

			await failedApiCall(
				{
					endpoint: 'antennas/remove-note',
					parameters: { antennaId: antenna.id, noteId: alicePost.id },
					user: bob,
				},
				{
					status: 400,
					code: 'NO_SUCH_ANTENNA',
					id: '850926e0-fd3b-49b6-b69a-b28a5dbd82fe',
				},
			);
		});

		const keyword = 'キーワード';
		test.each([
			{
				label: '全体から',
				parameters: () => ({ src: 'all' }),
				posts: [
					{ note: (): Promise<Note> => post(alice, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(userFollowedByAlice, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(carol, { text: `test ${keyword}` }), included: true },
				],
			},
			{
				// ホーム指定は自分とフォロー中ユーザーの投稿だけにマッチする。
				label: 'ホーム指定で',
				parameters: () => ({ src: 'home' }),
				posts: [
					{ note: (): Promise<Note> => post(alice, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(userFollowedByAlice, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }) },
					{ note: (): Promise<Note> => post(carol, { text: `test ${keyword}` }) },
				],
			},
			{
				label: 'フォロワー限定投稿とDM投稿を含む',
				parameters: () => ({}),
				posts: [
					{
						note: (): Promise<Note> => post(userFollowedByAlice, { text: `${keyword}`, visibility: 'public' }),
						included: true,
					},
					{
						note: (): Promise<Note> => post(userFollowedByAlice, { text: `${keyword}`, visibility: 'home' }),
						included: true,
					},
					{
						note: (): Promise<Note> => post(userFollowedByAlice, { text: `${keyword}`, visibility: 'followers' }),
						included: true,
					},
					{
						note: (): Promise<Note> =>
							post(bob, { text: `${keyword}`, visibility: 'specified', visibleUserIds: [alice.id] }),
						included: true,
					},
				],
			},
			{
				label: 'フォロワー限定投稿とDM投稿を含まない',
				parameters: () => ({}),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, visibility: 'public' }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, visibility: 'home' }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, visibility: 'followers' }) },
					{
						note: (): Promise<Note> =>
							post(bob, { text: `${keyword}`, visibility: 'specified', visibleUserIds: [carol.id] }),
					},
				],
			},
			{
				label: 'ブロックしているユーザーのノートは含む',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userBlockedByAlice, { text: `${keyword}` }), included: true }],
			},
			{
				label: 'ブロックされているユーザーのノートは含まない',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userBlockingAlice, { text: `${keyword}` }) }],
			},
			{
				label: 'ミュートしているユーザーのノートは含まない',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userMutedByAlice, { text: `${keyword}` }) }],
			},
			{
				label: 'ミュートされているユーザーのノートは含む',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userMutingAlice, { text: `${keyword}` }), included: true }],
			},
			{
				label: '「見つけやすくする」がOFFのユーザーのノートも含まれる',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userNotExplorable, { text: `${keyword}` }), included: true }],
			},
			{
				label: '鍵付きユーザーのノートも含まれる',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userLocking, { text: `${keyword}` }), included: true }],
			},
			{
				label: 'サイレンスのノートも含まれる',
				parameters: () => ({}),
				posts: [{ note: (): Promise<Note> => post(userSilenced, { text: `${keyword}` }), included: true }],
			},
			{
				label: '削除ユーザーのノートも含まれる',
				parameters: () => ({}),
				posts: [
					{ note: (): Promise<Note> => post(userDeletedBySelf, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(userDeletedByAdmin, { text: `${keyword}` }), included: true },
				],
			},
			{
				label: 'ユーザー指定で',
				parameters: () => ({ src: 'users', users: [`@${bob.username}`, `@${carol.username}`] }),
				posts: [
					{ note: (): Promise<Note> => post(alice, { text: `test ${keyword}` }) },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(carol, { text: `test ${keyword}` }), included: true },
				],
			},
			{
				label: 'リスト指定で',
				parameters: () => ({ src: 'list', userListId: aliceList.id }),
				posts: [
					{ note: (): Promise<Note> => post(alice, { text: `test ${keyword}` }) },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(carol, { text: `test ${keyword}` }), included: true },
				],
			},
			{
				label: 'CWにもマッチする',
				parameters: () => ({ keywords: [[keyword]] }),
				posts: [{ note: (): Promise<Note> => post(bob, { text: 'test', cw: `cw ${keyword}` }), included: true }],
			},
			{
				label: 'キーワード1つ',
				parameters: () => ({ keywords: [[keyword]] }),
				posts: [
					{ note: (): Promise<Note> => post(alice, { text: 'test' }) },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(carol, { text: 'test' }) },
				],
			},
			{
				label: 'キーワード3つ(AND)',
				parameters: () => ({ keywords: [['A', 'B', 'C']] }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: 'test A C' }) },
					{ note: (): Promise<Note> => post(bob, { text: 'test A B' }) },
					{ note: (): Promise<Note> => post(bob, { text: 'test B C' }) },
					{ note: (): Promise<Note> => post(bob, { text: 'test A B C' }), included: true },
				],
			},
			{
				label: 'キーワード3つ(OR)',
				parameters: () => ({ keywords: [['A'], ['B'], ['C']] }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: 'test' }) },
					{ note: (): Promise<Note> => post(bob, { text: 'test A' }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: 'test B' }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: 'test C' }), included: true },
				],
			},
			{
				label: '除外ワード3つ(AND)',
				parameters: () => ({ excludeKeywords: [['A', 'B', 'C']] }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} A C` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} A B` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} B C` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} B C A` }) },
				],
			},
			{
				label: '除外ワード3つ(OR)',
				parameters: () => ({ excludeKeywords: [['A'], ['B'], ['C']] }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} A` }) },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} B` }) },
					{ note: (): Promise<Note> => post(bob, { text: `test ${keyword} C` }) },
				],
			},
			{
				label: 'キーワード1つ(大文字小文字区別する)',
				parameters: () => ({ keywords: [['KEYWORD']], caseSensitive: true }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: 'keyword' }) },
					{ note: (): Promise<Note> => post(bob, { text: 'kEyWoRd' }) },
					{ note: (): Promise<Note> => post(bob, { text: 'KEYWORD' }), included: true },
				],
			},
			{
				label: 'キーワード1つ(大文字小文字区別しない)',
				parameters: () => ({ keywords: [['KEYWORD']], caseSensitive: false }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: 'keyword' }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: 'kEyWoRd' }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: 'KEYWORD' }), included: true },
				],
			},
			{
				label: '除外ワード1つ(大文字小文字区別する)',
				parameters: () => ({ excludeKeywords: [['KEYWORD']], caseSensitive: true }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword} keyword` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword} kEyWoRd` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword} KEYWORD` }) },
				],
			},
			{
				label: '除外ワード1つ(大文字小文字区別しない)',
				parameters: () => ({ excludeKeywords: [['KEYWORD']], caseSensitive: false }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}` }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword} keyword` }) },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword} kEyWoRd` }) },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword} KEYWORD` }) },
				],
			},
			{
				label: '添付ファイルを問わない',
				parameters: () => ({ withFile: false }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, fileIds: [bobFile.id] }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}` }), included: true },
				],
			},
			{
				label: '添付ファイル付きのみ',
				parameters: () => ({ withFile: true }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, fileIds: [bobFile.id] }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}` }) },
				],
			},
			{
				label: 'リプライ以外',
				parameters: () => ({ withReplies: false }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, replyId: alicePost.id }) },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}` }), included: true },
				],
			},
			{
				label: 'リプライも含む',
				parameters: () => ({ withReplies: true }),
				posts: [
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}`, replyId: alicePost.id }), included: true },
					{ note: (): Promise<Note> => post(bob, { text: `${keyword}` }), included: true },
				],
			},
			{
				label: 'チャンネルノートも含む',
				parameters: () => ({ src: 'all' }),
				posts: [
					{
						note: (): Promise<Note> => post(bob, { text: `test ${keyword}`, channelId: testChannel.id }),
						included: true,
					},
				],
			},
			{
				label: 'ミュートしてるチャンネルは含まない',
				parameters: () => ({ src: 'all' }),
				posts: [{ note: (): Promise<Note> => post(bob, { text: `test ${keyword}`, channelId: testMutedChannel.id }) }],
			},
		])('が取得できること（$label）', async ({ parameters, posts }) => {
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]], ...parameters() },
				user: alice,
			});

			const notes = await posts.reduce(
				async (prev, current) => {
					const p = await prev;
					const n = await current.note();
					if (current.included) {
						return p.concat(n);
					}
					return p;
				},
				Promise.resolve([] as Note[]),
			);

			const expected = notes.reverse();

			const response = await waitForAntennaNotes(alice, antenna.id, expected.length);
			expect(response.map(({ userId, id, text }) => ({ userId, id, text }))).toStrictEqual(
				expected.map(({ userId, id, text }) => ({ userId, id, text })),
			);
		});

		test('が取得できること（センシティブチャンネルのノートを除く）', async () => {
			const keyword = 'キーワード';
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]], excludeNotesInSensitiveChannel: true },
				user: alice,
			});
			const nonSensitiveChannel = await successfulApiCall({
				endpoint: 'channels/create',
				parameters: { name: 'test', isSensitive: false },
				user: alice,
			});
			const sensitiveChannel = await successfulApiCall({
				endpoint: 'channels/create',
				parameters: { name: 'test', isSensitive: true },
				user: alice,
			});

			const noteInLocal = await post(bob, { text: `test ${keyword}` });
			const noteInNonSensitiveChannel = await post(bob, { text: `test ${keyword}`, channelId: nonSensitiveChannel.id });
			await post(bob, { text: `test ${keyword}`, channelId: sensitiveChannel.id });

			const response = await waitForAntennaNotes(alice, antenna.id, 2);
			const expected = [noteInNonSensitiveChannel, noteInLocal];
			expect(response).toStrictEqual(expected);
		});

		// 日付指定の Pagination は検証しない。sinceDate/untilDate は genId(date) を境界 ID に変換するため、
		// その時刻ちょうどに作成されたレコードの包含が下位ビットの乱数次第で非決定的になる (上流の既知仕様、
		// https://github.com/misskey-dev/misskey/issues/10476 系)。
		test.each([{ label: 'ID指定', offsetBy: 'id' }] as const)(
			'が取得でき、$labelのPaginationに一貫性があること',
			async ({ offsetBy }) => {
				const antenna = await successfulApiCall({
					endpoint: 'antennas/create',
					parameters: { ...defaultParam, keywords: [[keyword]] },
					user: alice,
				});
				const notes = await [...Array(30)].reduce(
					async (prev, current, index) => {
						const p = await prev;
						const n = await post(alice, { text: `${keyword} (${index})` });
						return [n].concat(p);
					},
					Promise.resolve([] as Note[]),
				);

				await waitForAntennaNotes(alice, antenna.id, 30);

				await testPaginationConsistency(
					notes,
					async (paginationParam) => {
						return successfulApiCall({
							endpoint: 'antennas/notes',
							parameters: { antennaId: antenna.id, ...paginationParam },
							user: alice,
						});
					},
					offsetBy,
					'desc',
				);
			},
		);

		// サーバーはアンテナ一覧をプロセス内に持つ。別プロセス (このテスト) から DB へ直接書いた条件の変更も、
		// 次の投稿の照合に使われること。
		test('の条件を別プロセスから DB で書き換えると、次の投稿から新しい条件で照合する', async () => {
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [['cachedbefore']] },
				user: alice,
			});
			const first = await post(bob, { text: 'cachedbefore 1' });
			expect(await waitForAntennaNotes(alice, antenna.id, 1)).toStrictEqual([first]);

			await updateAntennaInDatabase(database, antenna.id, { keywords: [['cachedafter']] });
			await post(bob, { text: 'cachedbefore 2' });
			const matched = await post(bob, { text: 'cachedafter 3' });
			expect(await waitForAntennaNotes(alice, antenna.id, 2)).toStrictEqual([matched, first]);

			await updateAntennaInDatabase(database, antenna.id, { isActive: false });
			// notes/create はアンテナへの振り分けを終えてから応答する。
			await post(bob, { text: 'cachedafter 4' });
			expect(await waitForAntennaNotes(alice, antenna.id, 0)).toStrictEqual([matched, first]);
		});

		// 7 日未使用で無効になったアンテナは過去ノートを取得できないが、取得時に再び有効になる。
		// https://github.com/misskey-dev/misskey/issues/10476
		test('を取得したときActiveに戻る', async () => {
			const antenna = await successfulApiCall({
				endpoint: 'antennas/create',
				parameters: { ...defaultParam, keywords: [[keyword]] },
				user: alice,
			});
			await updateAntennaInDatabase(database, antenna.id, { isActive: false, lastUsedAt: new Date(0) });

			await successfulApiCall({ endpoint: 'antennas/notes', parameters: { antennaId: antenna.id }, user: alice });

			// isActive の書き戻しは非同期のため、反映されるまで待つ。
			await vi.waitFor(
				async () => {
					const shown = await successfulApiCall({
						endpoint: 'antennas/show',
						parameters: { antennaId: antenna.id },
						user: alice,
					});
					expect(shown.isActive).toBe(true);
				},
				{ ...POLL, timeout: 10_000 },
			);
		});
	});
});
