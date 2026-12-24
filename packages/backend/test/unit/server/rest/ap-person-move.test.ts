/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import {
	createUserWithProfileAndPublickeyInDatabase,
	fetchUserByIdOrFailFromDatabase,
	fetchUserByUriFromDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import { createFollowingInDatabase } from '@/core/user/following-store.js';
import { eq, sql } from 'drizzle-orm';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { genId } from '@/misc/id/gen-id.js';
import { handleQueueAccountMove } from '@/server/rest/account/account-move.js';
import type { DbJobMap } from '@/core/queue/types.js';
import { updatePerson } from '@/server/rest/activitypub/ap-person.js';
import type { UpdatePersonDependencies } from '@/server/rest/activitypub/ap-person.js';
import type { MiRemoteUser } from '@/models/User.js';
import { packUserDetailedNotMe, packUserDetailedNotMeMany } from '@/server/rest/user/user.js';
import { listUserMemoTextsByUserIdFromDatabase, upsertUserMemoInDatabase } from '@/core/user/user-memo-store.js';
import { countDatabaseQueries } from '../../../query-counter.js';

/**
 * `person`のJSONを固定で返すローカルHTTPフィクスチャ。`getPerson`は遅延評価するクロージャで、
 * 呼び出し側がサーバー起動後にmovedTo等の値を確定させてから中身を差し替えられるようにする。
 */
function actorFixtureServer(getPerson: () => Record<string, unknown>): Promise<{ server: Server; host: string }> {
	return new Promise((resolve, reject) => {
		const server = createServer((req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/activity+json' });
			res.end(JSON.stringify(getPerson()));
		});
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			const address = server.address() as AddressInfo;
			resolve({ server, host: `127.0.0.1:${address.port}` });
		});
	});
}

describe('updatePerson の引っ越し 処理', () => {
	let runtime: RuntimeDependencies;
	let deps: UpdatePersonDependencies;
	const servers: Server[] = [];

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		deps = { ...runtime, logger: runtime.loggerService.getLogger('test-ap-person-move') };
		runtime.meta.federation = 'all';
		// 署名済みGETだと本物のシステムアカウント鍵での署名が必要になり、テストフィクスチャの
		// 構築が煩雑になるため、既存のe2eテストと同様に平文GETへ倒す。
		runtime.meta.signToActivityPubGet = false;
	});

	afterEach(async () => {
		await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	const listPendingMoves = async (srcId: string) =>
		await deps.db
			.select()
			.from(queueOutbox)
			.where(sql`${queueOutbox.data} ->> 'srcId' = ${srcId}`);

	/** worker の代わりに、予定した引き継ぎを行う。成功した予定だけを消す。 */
	async function runPendingMoves(srcId: string): Promise<void> {
		for (const row of await listPendingMoves(srcId)) {
			await handleQueueAccountMove(deps, `outbox-${row.id}`, row.data as DbJobMap['accountMove']);
			await deps.db.delete(queueOutbox).where(eq(queueOutbox.id, row.id));
		}
	}

	async function createLocalUser(prefix: string): Promise<{ id: string }> {
		const id = genId();
		await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: { id, username: `${prefix}${id}`, usernameLower: `${prefix}${id}`.toLowerCase() },
			profile: { userId: id },
		});
		return { id };
	}

	test('一覧のメモは表示対象と閲覧者を限定し、更新・欠損・重複順序を維持する', async () => {
		const viewer = await createLocalUser('memoviewer');
		const otherViewer = await createLocalUser('othermemoviewer');
		const target = await createLocalUser('memotarget');
		const unrelated = await createLocalUser('memounrelated');
		const absent = await createLocalUser('memoabsent');
		const memoId = genId();
		await upsertUserMemoInDatabase(deps.db, {
			id: memoId,
			userId: viewer.id,
			targetUserId: target.id,
			memo: '日本語メモ',
		});
		await upsertUserMemoInDatabase(deps.db, {
			id: genId(),
			userId: viewer.id,
			targetUserId: unrelated.id,
			memo: '一覧外',
		});
		await upsertUserMemoInDatabase(deps.db, {
			id: genId(),
			userId: otherViewer.id,
			targetUserId: target.id,
			memo: '別の閲覧者',
		});
		expect(await listUserMemoTextsByUserIdFromDatabase(deps.db, viewer.id, [target.id, absent.id, target.id])).toEqual(
			new Map([[target.id, '日本語メモ']]),
		);
		const counter = countDatabaseQueries(deps.db);
		try {
			expect(await listUserMemoTextsByUserIdFromDatabase(deps.db, viewer.id, [])).toEqual(new Map());
			expect(counter.count()).toBe(0);
		} finally {
			counter.restore();
		}
		const ids = [absent.id, target.id, target.id];
		const packed = await packUserDetailedNotMeMany(deps, ids, viewer);
		expect(packed.map((item) => ({ id: item!.id, memo: item!['memo'] }))).toEqual([
			{ id: absent.id, memo: null },
			{ id: target.id, memo: '日本語メモ' },
			{ id: target.id, memo: '日本語メモ' },
		]);
		await upsertUserMemoInDatabase(deps.db, { id: memoId, userId: viewer.id, targetUserId: target.id, memo: '' });
		expect(await packUserDetailedNotMeMany(deps, [target.id], viewer)).toMatchObject([{ memo: '' }]);
	});

	test('移行先と別名の一覧取得は件数・順序・欠損を維持し、人数分のDB照会を行わない', async () => {
		const local = await createLocalUser('batchlocal');
		const localUri = `${deps.config.instance.url}/users/${local.id}`;
		const remoteId = genId();
		const remoteUri = `https://migration.example/users/${remoteId}`;
		await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: {
				id: remoteId,
				username: `target${remoteId}`,
				usernameLower: `target${remoteId}`,
				host: 'migration.example',
				uri: remoteUri,
			},
			profile: { userId: remoteId },
		});
		const missingUri = `https://migration.example/users/${genId()}`;
		const sources = await Promise.all(
			Array.from({ length: 20 }, async (_, index) => {
				const id = genId();
				return await createUserWithProfileAndPublickeyInDatabase(deps.db, {
					user: {
						id,
						username: `source${id}`,
						usernameLower: `source${id}`,
						movedToUri: [remoteUri, localUri, missingUri, null][index % 4]!,
						alsoKnownAs:
							index % 3 === 0 ? null : index % 3 === 1 ? '' : [remoteUri, localUri, remoteUri, missingUri].join(','),
					},
					profile: { userId: id },
				});
			}),
		);
		const input = [...sources].reverse().concat(sources[0]!);
		const expected = await Promise.all(input.map((source) => packUserDetailedNotMe(deps, source)));
		await packUserDetailedNotMeMany(deps, [sources[0]!]);
		const queries = countDatabaseQueries(deps.db);
		try {
			await packUserDetailedNotMeMany(deps, [sources[0]!]);
			const singleCount = queries.count();
			queries.reset();
			const packed = await packUserDetailedNotMeMany(deps, input);
			expect(packed).toEqual(expected);
			expect(packed.map((entry) => entry!.id)).toEqual(input.map((entry) => entry.id));
			expect(queries.count()).toBe(singleCount);
		} finally {
			queries.restore();
		}
	});

	test('一覧取得の後で登録された移行先と別名を次の取得で解決する', async () => {
		const sourceId = genId();
		const targetId = genId();
		const uri = `https://migration.example/users/${targetId}`;
		const source = await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: {
				id: sourceId,
				username: `late${sourceId}`,
				usernameLower: `late${sourceId}`,
				movedToUri: uri,
				alsoKnownAs: uri,
			},
			profile: { userId: sourceId },
		});
		expect(await packUserDetailedNotMeMany(deps, [source])).toMatchObject([{ movedTo: null, alsoKnownAs: [] }]);
		await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: {
				id: targetId,
				username: `target${targetId}`,
				usernameLower: `target${targetId}`,
				host: 'migration.example',
				uri,
			},
			profile: { userId: targetId },
		});
		expect(await packUserDetailedNotMeMany(deps, [source])).toMatchObject([
			{ movedTo: targetId, alsoKnownAs: [targetId] },
		]);
	});

	test('movedToが新規に検知され、dstがsrcをalsoKnownAsで承認していれば、未知のdstを新規作成しフォロワーの移行ジョブを積む', async () => {
		const dstFixture = await actorFixtureServer(() => ({
			'@context': 'https://www.w3.org/ns/activitystreams',
			id: `http://${dstFixture.host}/users/dst`,
			type: 'Person',
			preferredUsername: 'dst',
			inbox: `http://${dstFixture.host}/users/dst/inbox`,
			alsoKnownAs: [`http://${srcFixture.host}/users/src`],
		}));
		servers.push(dstFixture.server);
		const dstUri = `http://${dstFixture.host}/users/dst`;

		const srcFixture = await actorFixtureServer(() => ({
			'@context': 'https://www.w3.org/ns/activitystreams',
			id: `http://${srcFixture.host}/users/src`,
			type: 'Person',
			preferredUsername: 'src',
			inbox: `http://${srcFixture.host}/users/src/inbox`,
			movedTo: dstUri,
		}));
		servers.push(srcFixture.server);
		const srcUri = `http://${srcFixture.host}/users/src`;

		const srcId = genId();
		const srcUser = (await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: {
				id: srcId,
				username: 'honomovesrc',
				usernameLower: 'honomovesrc',
				host: srcFixture.host,
				uri: srcUri,
				inbox: `${srcUri}/inbox`,
				lastFetchedAt: new Date(0),
			},
			profile: { userId: srcId },
		})) as MiRemoteUser;

		const follower = await createLocalUser('honomovefollower');
		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: follower.id,
			followeeId: srcUser.id,
			followerHost: null,
			followeeHost: srcFixture.host,
		});

		await updatePerson(deps, srcUri, srcUser);
		await runPendingMoves(srcUser.id);

		const updatedSrc = await fetchUserByIdOrFailFromDatabase(deps.db, srcUser.id);
		expect(updatedSrc.movedToUri).toBe(dstUri);
		expect(updatedSrc.movedAt).not.toBeNull();

		const dstUser = await fetchUserByUriFromDatabase(deps.db, dstUri);
		expect(dstUser).not.toBeNull();

		const jobs = await deps.relationshipQueue.getJobs(['waiting', 'delayed']);
		const followJob = jobs.find(
			(j) => j.name === 'follow' && (j.data as { from: { id: string } }).from.id === follower.id,
		);
		expect(followJob).toBeDefined();
		expect((followJob!.data as { to: { id: string } }).to.id).toBe(dstUser!.id);
	});

	test('dstがsrcをalsoKnownAsで承認していない場合は移行処理をスキップする', async () => {
		const dstFixture = await actorFixtureServer(() => ({
			'@context': 'https://www.w3.org/ns/activitystreams',
			id: `http://${dstFixture.host}/users/noackdst`,
			type: 'Person',
			preferredUsername: 'noackdst',
			inbox: `http://${dstFixture.host}/users/noackdst/inbox`,
		}));
		servers.push(dstFixture.server);
		const dstUri = `http://${dstFixture.host}/users/noackdst`;

		const srcFixture = await actorFixtureServer(() => ({
			'@context': 'https://www.w3.org/ns/activitystreams',
			id: `http://${srcFixture.host}/users/noacksrc`,
			type: 'Person',
			preferredUsername: 'noacksrc',
			inbox: `http://${srcFixture.host}/users/noacksrc/inbox`,
			movedTo: dstUri,
		}));
		servers.push(srcFixture.server);
		const srcUri = `http://${srcFixture.host}/users/noacksrc`;

		const srcId = genId();
		const srcUser = (await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: {
				id: srcId,
				username: 'honomovenoacksrc',
				usernameLower: 'honomovenoacksrc',
				host: srcFixture.host,
				uri: srcUri,
				inbox: `${srcUri}/inbox`,
				lastFetchedAt: new Date(0),
			},
			profile: { userId: srcId },
		})) as MiRemoteUser;

		const follower = await createLocalUser('honomovenoackfollower');
		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: follower.id,
			followeeId: srcUser.id,
			followerHost: null,
			followeeHost: srcFixture.host,
		});

		await updatePerson(deps, srcUri, srcUser);
		await runPendingMoves(srcUser.id);

		const updatedSrc = await fetchUserByIdOrFailFromDatabase(deps.db, srcUser.id);
		expect(updatedSrc.movedToUri).toBe(dstUri);

		const jobs = await deps.relationshipQueue.getJobs(['waiting', 'delayed']);
		const followJob = jobs.find(
			(j) => j.name === 'follow' && (j.data as { from: { id: string } }).from.id === follower.id,
		);
		expect(followJob).toBeUndefined();
	});

	describe('途中の失敗と同時実行', () => {
		async function createMovingUser() {
			const destination = await createLocalUser('movedst');
			const dstUri = `${deps.config.instance.url}/users/${destination.id}`;
			const fixture = await actorFixtureServer(() => ({
				'@context': 'https://www.w3.org/ns/activitystreams',
				id: `http://${fixture.host}/users/src`,
				type: 'Person',
				preferredUsername: 'src',
				inbox: `http://${fixture.host}/users/src/inbox`,
				movedTo: dstUri,
			}));
			servers.push(fixture.server);
			const srcUri = `http://${fixture.host}/users/src`;
			await updateUserInDatabase(deps.db, destination.id, { alsoKnownAs: srcUri });
			const id = genId();
			await createUserWithProfileAndPublickeyInDatabase(deps.db, {
				user: {
					id,
					username: `src${id}`,
					usernameLower: `src${id}`,
					host: fixture.host,
					uri: srcUri,
					inbox: `${srcUri}/inbox`,
				},
				profile: { userId: id },
			});
			const follower = await createLocalUser('movefollower');
			await createFollowingInDatabase(deps.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: id,
				followerHost: null,
				followeeHost: fixture.host,
			});
			return {
				srcUri,
				dstUri,
				fetchSource: async () => (await fetchUserByIdOrFailFromDatabase(deps.db, id)) as MiRemoteUser,
				countFollowJobs: async () =>
					(await deps.relationshipQueue.getJobs(['waiting', 'delayed'])).filter(
						(job) => job.name === 'follow' && job.data.from.id === follower.id && job.data.to.id === destination.id,
					).length,
				id,
			};
		}

		test('引っ越しを保存した直後に止まっても、予定が残る', async () => {
			const { id, srcUri, dstUri, fetchSource, countFollowJobs } = await createMovingUser();
			const publishInternalEvent = () => {
				throw new Error('stopped');
			};
			await expect(updatePerson({ ...deps, publishInternalEvent }, srcUri, await fetchSource())).rejects.toThrow(
				'stopped',
			);

			expect((await fetchSource()).movedToUri).toBe(dstUri);
			await runPendingMoves(id);
			expect(await countFollowJobs()).toBe(1);
		});

		/** 応答を差し替えられる、リモートの移行先と移行元。 */
		async function createRemoteMove() {
			const destination = { status: 200 };
			const server = createServer((req, res) => {
				const uri = `http://${req.headers.host}${req.url}`;
				const isDestination = req.url === '/users/dst';
				res.writeHead(isDestination ? destination.status : 200, { 'Content-Type': 'application/activity+json' });
				res.end(
					JSON.stringify({
						'@context': 'https://www.w3.org/ns/activitystreams',
						id: uri,
						type: 'Person',
						preferredUsername: req.url!.split('/').at(-1),
						inbox: `${uri}/inbox`,
						...(isDestination
							? { alsoKnownAs: [`http://${req.headers.host}/users/src`] }
							: { movedTo: `http://${req.headers.host}/users/dst` }),
					}),
				);
			});
			servers.push(server);
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
			const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
			const id = genId();
			const srcUri = `http://${host}/users/src`;
			await createUserWithProfileAndPublickeyInDatabase(deps.db, {
				user: { id, username: `src${id}`, usernameLower: `src${id}`, host, uri: srcUri, inbox: `${srcUri}/inbox` },
				profile: { userId: id },
			});
			const follower = await createLocalUser('retryfollower');
			await createFollowingInDatabase(deps.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: id,
				followerHost: null,
				followeeHost: host,
			});
			return {
				id,
				destination,
				srcUri,
				dstUri: `http://${host}/users/dst`,
				fetchSource: async () => (await fetchUserByIdOrFailFromDatabase(deps.db, id)) as MiRemoteUser,
				countFollowJobs: async () =>
					(await deps.relationshipQueue.getJobs(['waiting', 'delayed'])).filter(
						(job) => job.name === 'follow' && job.data.from.id === follower.id,
					).length,
			};
		}

		test.each([500, 429])('移行先が一時的に %i を返しても、予定の再実行で引き継ぐ', async (status) => {
			const { id, destination, srcUri, dstUri, fetchSource, countFollowJobs } = await createRemoteMove();
			destination.status = status;
			await updatePerson(deps, srcUri, await fetchSource());
			expect((await fetchSource()).movedToUri).toBe(dstUri);
			await expect(runPendingMoves(id)).rejects.toThrow();
			expect(await countFollowJobs()).toBe(0);

			destination.status = 200;
			await runPendingMoves(id);
			expect(await countFollowJobs()).toBe(1);
		});

		test('移行先の取得を待つ間に届いた新しい内容を、再実行で古い内容に戻さない', async () => {
			const { id, destination, srcUri, dstUri, fetchSource, countFollowJobs } = await createRemoteMove();
			const person = (name: string, isLocked: boolean) => ({
				'@context': 'https://www.w3.org/ns/activitystreams',
				id: srcUri,
				type: 'Person',
				preferredUsername: 'src',
				inbox: `${srcUri}/inbox`,
				movedTo: dstUri,
				name,
				manuallyApprovesFollowers: isLocked,
			});
			destination.status = 503;
			await updatePerson(deps, srcUri, await fetchSource(), [], person('古い名前', false));
			await expect(runPendingMoves(id)).rejects.toThrow();
			destination.status = 200;
			await updatePerson(deps, srcUri, await fetchSource(), [], person('新しい名前', true));

			await runPendingMoves(id);

			expect(await fetchSource()).toMatchObject({ name: '新しい名前', isLocked: true, movedToUri: dstUri });
			expect(await countFollowJobs()).toBe(1);
		});

		test('移行先が存在しなければ、引っ越しだけを保存する', async () => {
			const { id, destination, srcUri, dstUri, fetchSource, countFollowJobs } = await createRemoteMove();
			destination.status = 404;
			await updatePerson(deps, srcUri, await fetchSource());
			await runPendingMoves(id);
			expect((await fetchSource()).movedToUri).toBe(dstUri);
			expect(await listPendingMoves(id)).toEqual([]);
			expect(await countFollowJobs()).toBe(0);
		});

		test('Update と Move を同時に処理しても、後続の処理は 1 回だけになる', async () => {
			const { id, srcUri, dstUri, fetchSource, countFollowJobs } = await createMovingUser();
			const source = await fetchSource();

			await Promise.all([updatePerson(deps, srcUri, source), updatePerson(deps, srcUri, source)]);

			expect(await listPendingMoves(id)).toHaveLength(1);
			await runPendingMoves(id);
			expect((await fetchSource()).movedToUri).toBe(dstUri);
			expect(await countFollowJobs()).toBe(1);
		});
	});
});
