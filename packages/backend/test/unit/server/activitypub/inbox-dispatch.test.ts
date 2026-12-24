/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import type { DbJobMap, DeliverJobData } from '@/core/queue/types.js';
import { handleQueueAccountMove } from '@/server/rest/account/account-move.js';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import {
	createUserWithProfileAndPublickeyInDatabase,
	fetchUserByIdOrFailFromDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import {
	createFollowingInDatabase,
	fetchFollowingByFollowerIdAndFolloweeIdFromDatabase,
} from '@/core/user/following-store.js';
import { createFollowRequestInDatabase, fetchFollowRequestFromDatabase } from '@/core/user/follow-request-store.js';
import { fetchBlockingByBlockerIdAndBlockeeIdFromDatabase } from '@/core/user/blocking-store.js';
import { createNoteInDatabase, fetchNoteByIdFromDatabase, fetchNoteByUriFromDatabase } from '@/core/note/note-store.js';
import { fetchNoteReactionByUserAndNoteFromDatabase } from '@/core/note/note-reaction-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { performActivity, performOneActivity } from '@/server/activitypub/inbox-dispatch.js';
import type { InboxDispatchDependencies } from '@/server/activitypub/inbox-dispatch.js';
import type { MiRemoteUser, MiUser } from '@/models/User.js';
import type { IAccept, IFollow, IMove, IObject, IUpdate } from '@/core/activitypub/type.js';
import { createNoteFromAp } from '@/server/rest/activitypub/ap-note.js';
import { unfollow } from '@/server/rest/account/account-blocking.js';
import { StatusError } from '@/misc/status-error.js';

const userRead = vi.hoisted(() => ({ failingId: null as string | null, failures: 0 }));

vi.mock('@/core/user/user-store.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('@/core/user/user-store.js')>();
	return {
		...original,
		fetchUserByIdFromDatabase: async (...args: Parameters<typeof original.fetchUserByIdFromDatabase>) => {
			if (args[1] === userRead.failingId) {
				userRead.failures++;
				throw new Error('connection terminated');
			}
			return await original.fetchUserByIdFromDatabase(...args);
		},
	};
});

function asRemote(user: MiUser): MiRemoteUser {
	return user as MiRemoteUser;
}

async function createTestLocalUser(
	deps: InboxDispatchDependencies,
	prefix: string,
	options: { isLocked?: boolean; isSuspended?: boolean } = {},
): Promise<MiUser> {
	const id = genId();
	return await createUserWithProfileAndPublickeyInDatabase(deps.db, {
		user: {
			id,
			username: `${prefix}${id}`,
			usernameLower: `${prefix}${id}`.toLowerCase(),
			isLocked: options.isLocked,
			isSuspended: options.isSuspended,
		},
		profile: { userId: id },
	});
}

async function createTestRemoteUser(deps: InboxDispatchDependencies, prefix: string, host: string): Promise<MiUser> {
	const id = genId();
	return await createUserWithProfileAndPublickeyInDatabase(deps.db, {
		user: {
			id,
			username: `${prefix}${id}`,
			usernameLower: `${prefix}${id}`.toLowerCase(),
			host,
			uri: `https://${host}/users/${id}`,
			inbox: `https://${host}/users/${id}/inbox`,
			// lastFetchedAt を「直近」にしておき、validateAlsoKnownAs 等の
			// 「10秒以上古ければ再取得」ロジックによる実ネットワークフェッチ (テスト環境では
			// 到達不能なダミードメインへの接続になる) をスキップさせる。
			lastFetchedAt: new Date(),
		},
		profile: { userId: id },
	});
}

function localUserUri(deps: InboxDispatchDependencies, user: MiUser): string {
	return `${deps.config.instance.url}/users/${user.id}`;
}

describe('hono-ap-inbox performOneActivity', () => {
	let runtime: RuntimeDependencies;
	let deps: InboxDispatchDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		deps = { ...runtime, logger: runtime.loggerService.getLogger('test-ap-inbox') };
		// 新規テスト DB の meta.federation はデフォルトで 'none' で、isFederationAllowedUri が全ホストを拒否し
		// updatePerson 経由の再取得が "Instance is blocked" で失敗するため、全許可へ上書きする。
		runtime.meta.federation = 'all';
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	describe('他サーバーのノートの取得', () => {
		const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';

		/** 取得先の応答を差し替える。URI ごとに、応答へ足す項目を渡す。 */
		function serveNotes(author: MiUser, extraOf: (uri: string) => Record<string, unknown>) {
			const getActivityJson = vi.fn(async (uri: string) => ({
				'@context': 'https://www.w3.org/ns/activitystreams',
				type: 'Note',
				id: uri,
				attributedTo: author.uri,
				content: 'remote note',
				to: [PUBLIC],
				...extraOf(uri),
			}));
			return {
				getActivityJson,
				deps: {
					...deps,
					meta: { ...deps.meta, signToActivityPubGet: false },
					httpRequestService: Object.assign(Object.create(deps.httpRequestService), { getActivityJson }),
				} as InboxDispatchDependencies,
			};
		}

		const announce = async (target: InboxDispatchDependencies, actor: MiUser, object: string) => {
			const id = `https://${actor.host}/activities/${genId()}`;
			const result = await performOneActivity(
				target,
				asRemote(actor),
				{ type: 'Announce', id, actor: actor.uri!, object, to: [PUBLIC] } as IObject,
				new Set(),
			);
			return { result, note: await fetchNoteByUriFromDatabase(deps.db, id) };
		};

		async function createLocalNote(user: MiUser, values: Record<string, unknown> = {}): Promise<string> {
			const id = genId();
			await createNoteInDatabase(deps.db, {
				id,
				userId: user.id,
				userHost: null,
				text: 'local note',
				visibility: 'public',
				...values,
			} as Parameters<typeof createNoteInDatabase>[1]);
			return id;
		}

		test('Announce: URI だけで示された未取得のノートを取り込み、リノートを作る', async () => {
			const actor = await createTestRemoteUser(deps, 'announcer', 'announce-unseen.example.com');
			const uri = `https://${actor.host}/notes/${genId()}`;
			const remote = serveNotes(actor, () => ({}));

			const { note } = await announce(remote.deps, actor, uri);
			const target = await fetchNoteByUriFromDatabase(deps.db, uri);
			expect(target?.text).toBe('remote note');
			expect(note?.renoteId).toBe(target?.id);
			expect(remote.getActivityJson).toHaveBeenCalledExactlyOnceWith(uri, undefined, expect.anything());
		});

		test('Announce: リノート先の取り込みが一時的に失敗したら再試行の対象にし、回復したら 1 件だけ作る', async () => {
			const actor = await createTestRemoteUser(deps, 'announcer', `announce-retry-${genId()}.example.com`);
			const id = `https://${actor.host}/activities/${genId()}`;
			const uri = `https://${actor.host}/notes/${genId()}`;
			const parentUri = `https://${actor.host}/notes/${genId()}`;
			const remote = serveNotes(actor, (requested) => (requested === uri ? { inReplyTo: parentUri } : {}));
			const respond = remote.getActivityJson.getMockImplementation()!;
			const failParentWith = (status: number) =>
				remote.getActivityJson.mockImplementation(async (requested) => {
					if (requested === parentUri) throw new StatusError('parent failed', status);
					return await respond(requested);
				});
			const deliver = async () =>
				await performOneActivity(
					remote.deps,
					asRemote(actor),
					{ type: 'Announce', id, actor: actor.uri!, object: uri, to: [PUBLIC] } as IObject,
					new Set(),
				);

			for (const status of [429, 503]) {
				failParentWith(status);
				await expect(deliver()).rejects.toMatchObject({ statusCode: status });
				expect(await fetchNoteByUriFromDatabase(deps.db, id)).toBeNull();
			}

			remote.getActivityJson.mockImplementation(respond);
			await deliver();
			await deliver();
			const target = await fetchNoteByUriFromDatabase(deps.db, uri);
			expect(target?.replyId).toBe((await fetchNoteByUriFromDatabase(deps.db, parentUri))?.id);
			expect((await fetchNoteByUriFromDatabase(deps.db, id))?.renoteId).toBe(target?.id);
		});

		test('Announce: 引用はリノートし、引用でないリノートはリノートしない', async () => {
			const author = await createTestLocalUser(deps, 'announced');
			const actor = await createTestRemoteUser(deps, 'announcer', 'announce-renote.example.com');
			const original = await createLocalNote(author);
			const relation = { renoteId: original, renoteUserId: author.id };
			const quote = await createLocalNote(author, relation);
			const renote = await createLocalNote(author, { ...relation, text: null });
			const uriOf = (id: string) => `${deps.config.instance.url}/notes/${id}`;

			expect((await announce(deps, actor, uriOf(quote))).note?.renoteId).toBe(quote);
			expect(await announce(deps, actor, uriOf(renote))).toStrictEqual({
				result: 'skip: cannot renote a pure renote',
				note: null,
			});
		});

		test('Create: 引用が続くときは、返信などと合わせた取得数の上限で止め、そこまでを引用つきで取り込む', async () => {
			const actor = await createTestRemoteUser(deps, 'quoter', `quote-chain-${genId()}.example.com`);
			const uriOf = (index: number) => `https://${actor.host}/notes/${index}`;
			const remote = serveNotes(actor, (uri) => {
				const index = Number(uri.split('/').at(-1));
				if (index > 400) throw new Error('too many requests');
				return { _misskey_quote: uriOf(index + 1) };
			});

			const note = await createNoteFromAp(remote.deps, uriOf(1), asRemote(actor), new Set(), true);
			expect(remote.getActivityJson).toHaveBeenCalledTimes(257);
			expect(note?.renoteId).toBe((await fetchNoteByUriFromDatabase(deps.db, uriOf(2)))?.id);
			expect((await fetchNoteByUriFromDatabase(deps.db, uriOf(257)))?.renoteId).toBeNull();
		});
	});

	test.each(['source', 'other', null])(
		'Move: 移行先の承認に従ってフォロワーを引き継ぎ、同じ通知では重複処理しない (別名=%s)',
		async (alias) => {
			const actor = await createTestRemoteUser(deps, 'movesource', 'move-cache.example.com');
			const destination = await createTestLocalUser(deps, 'movedestination');
			const destinationUri = localUserUri(deps, destination);
			await updateUserInDatabase(deps.db, destination.id, {
				alsoKnownAs:
					alias === 'source' ? actor.uri : alias === 'other' ? 'https://move-cache.example.com/users/other' : null,
			});
			const follower = await createTestLocalUser(deps, 'movefollower');
			await createFollowingInDatabase(deps.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: actor.id,
				followerHost: null,
				followeeHost: actor.host,
			});
			const moveDeps = {
				...deps,
				meta: { ...deps.meta, signToActivityPubGet: false },
				httpRequestService: Object.assign(Object.create(deps.httpRequestService), {
					getActivityJson: vi.fn().mockResolvedValue({
						'@context': 'https://www.w3.org/ns/activitystreams',
						type: 'Person',
						id: actor.uri,
						preferredUsername: actor.username,
						inbox: actor.inbox,
					}),
				}),
			};
			const activity: IMove = {
				type: 'Move',
				actor: actor.uri!,
				object: actor.uri!,
				target: destinationUri,
			};
			await performOneActivity(moveDeps, asRemote(actor), activity, new Set());
			const movedActor = asRemote(await fetchUserByIdOrFailFromDatabase(deps.db, actor.id));
			expect(movedActor.movedToUri).toBe(destinationUri);
			expect(movedActor.movedAt).not.toBeNull();
			const getFollowTargets = async () => {
				const jobs = await deps.relationshipQueue.getJobs(['waiting', 'delayed']);
				return jobs
					.filter((job) => job.name === 'follow' && job.data.from.id === follower.id)
					.map((job) => job.data.to.id);
			};
			expect(await getFollowTargets()).toEqual(alias === 'source' ? [destination.id] : []);
			if (alias === 'source') {
				await performOneActivity(moveDeps, movedActor, activity, new Set());
				expect(await getFollowTargets()).toEqual([destination.id]);
				expect((await fetchUserByIdOrFailFromDatabase(deps.db, actor.id)).movedAt).toEqual(movedActor.movedAt);
			}
		},
	);

	test.each([200, 503])(
		'Move: しばらく取得していない actor でも、中間キャッシュの古い内容で引っ越しを取り消さない (移行先=%i)',
		async (status) => {
			const actor = await createTestRemoteUser(deps, 'stalemove', 'stale-move.example.com');
			const target = `https://stale-move-target.example.com/users/${genId()}`;
			const follower = await createTestLocalUser(deps, 'stalefollower');
			await createFollowingInDatabase(deps.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: actor.id,
				followerHost: null,
				followeeHost: actor.host,
			});
			let targetStatus = status;
			const getActivityJson = vi.fn(async (url: string) => {
				if (url === target && targetStatus !== 200) throw new StatusError('unavailable', targetStatus);
				// 移行元の応答は、引っ越しの前の内容のままにする。
				return {
					'@context': 'https://www.w3.org/ns/activitystreams',
					type: 'Person',
					id: url,
					preferredUsername: url === target ? `target${status}` : actor.username,
					inbox: `${url}/inbox`,
					...(url === target ? { alsoKnownAs: [actor.uri] } : {}),
				};
			});
			const moveDeps = {
				...deps,
				meta: { ...deps.meta, signToActivityPubGet: false },
				httpRequestService: Object.assign(Object.create(deps.httpRequestService), { getActivityJson }),
			};
			await performActivity(moveDeps, asRemote({ ...actor, lastFetchedAt: null }), {
				id: `https://${actor.host}/moves/${genId()}`,
				type: 'Move',
				actor: actor.uri!,
				object: actor.uri!,
				target,
			} as IMove);
			// 取り直しは応答を待たずに始まるので、始まっていれば終わるだけの時間を置く。
			await new Promise((resolve) => setTimeout(resolve, 200));

			expect(getActivityJson.mock.calls.filter(([url]) => url === actor.uri)).toHaveLength(1);
			expect((await fetchUserByIdOrFailFromDatabase(deps.db, actor.id)).movedToUri).toBe(target);
			targetStatus = 200;
			const isPending = sql`${queueOutbox.data} ->> 'srcId' = ${actor.id}`;
			const pending = await deps.db.select().from(queueOutbox).where(isPending);
			expect(pending).toHaveLength(status === 200 ? 0 : 1);
			for (const row of pending) {
				await handleQueueAccountMove(moveDeps, `outbox-${row.id}`, row.data as DbJobMap['accountMove']);
			}
			await deps.db.delete(queueOutbox).where(isPending);
			const jobs = await deps.relationshipQueue.getJobs(['waiting', 'delayed']);
			expect(jobs.filter((job) => job.name === 'follow' && job.data.from.id === follower.id)).toHaveLength(1);
		},
	);

	test('Update: 適用した後の読み直しに失敗しても、処理の結果を返し、actor を取り直さない', async () => {
		const actor = await createTestRemoteUser(deps, 'staleupdate', 'stale-update.example.com');
		const staleActor = asRemote({ ...actor, lastFetchedAt: null });
		await updateUserInDatabase(deps.db, actor.id, { lastFetchedAt: null });
		const unavailable = new StatusError('unavailable', 503);
		const getActivityJson = vi.fn().mockRejectedValue(unavailable);
		const error = vi.fn();
		const updateDeps = {
			...deps,
			logger: Object.assign(Object.create(deps.logger), { error }),
			meta: { ...deps.meta, signToActivityPubGet: false },
			httpRequestService: Object.assign(Object.create(deps.httpRequestService), { getActivityJson }),
		};
		const update = (object: IUpdate['object']): IUpdate => ({
			type: 'Update',
			id: `https://${actor.host}/updates/${genId()}`,
			actor: actor.uri!,
			object,
		});
		userRead.failingId = actor.id;
		userRead.failures = 0;
		try {
			await expect(
				performActivity(
					updateDeps,
					staleActor,
					update({
						type: 'Person',
						id: actor.uri!,
						preferredUsername: actor.username,
						name: 'updated name',
						inbox: actor.inbox!,
					} as IObject),
				),
			).resolves.toBe('ok: Person updated');
			// 取り直しは応答を待たずに始まるので、始まっていれば呼び出しが残るだけの時間を置く。
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(userRead.failures).toBe(1);
			expect(error).toHaveBeenCalledTimes(1);
			expect(getActivityJson).not.toHaveBeenCalled();
			expect((await fetchUserByIdOrFailFromDatabase(deps.db, actor.id)).name).toBe('updated name');

			// 活動そのものの失敗は、受信ジョブの再試行に任せる。
			await expect(performActivity(updateDeps, staleActor, update(`${actor.uri}/notes/1`))).rejects.toBe(unavailable);
			expect(userRead.failures).toBe(1);
		} finally {
			userRead.failingId = null;
		}
	});

	test.each([403, 404, 410])('Create: 返信元が HTTP %i でも宛先付き返信を保存する', async (status) => {
		const actor = await createTestRemoteUser(deps, 'replyactor', 'private-reply.example.com');
		const recipient = await createTestLocalUser(deps, 'replyrecipient');
		const parentUri = `https://${actor.host}/notes/${genId()}`;
		const replyUri = `https://${actor.host}/notes/${genId()}`;
		const getActivityJson = vi.fn().mockRejectedValue(new StatusError('unavailable parent', status));
		const noteDeps = {
			...deps,
			meta: { ...deps.meta, signToActivityPubGet: false },
			httpRequestService: Object.assign(Object.create(deps.httpRequestService), { getActivityJson }),
		};
		const reply = await createNoteFromAp(
			noteDeps,
			{
				type: 'Note',
				id: replyUri,
				attributedTo: actor.uri!,
				content: 'visible reply',
				to: [localUserUri(deps, recipient)],
				inReplyTo: {
					type: 'Note',
					id: parentUri,
					attributedTo: actor.uri!,
					content: 'private parent body',
					to: [],
				},
			},
			asRemote(actor),
			new Set(),
			true,
		);

		expect(reply).toMatchObject({
			uri: replyUri,
			text: 'visible reply',
			replyId: null,
			visibility: 'specified',
			visibleUserIds: [recipient.id],
		});
		expect(getActivityJson).toHaveBeenCalledWith(parentUri, undefined, expect.anything());
		expect(await fetchNoteByUriFromDatabase(deps.db, parentUri)).toBeNull();
	});

	test.each([429, 451, 500, 503])('Create: 返信元の HTTP %i は握りつぶさない', async (status) => {
		const actor = await createTestRemoteUser(deps, 'retryreply', 'retry-reply.example.com');
		const replyUri = `https://${actor.host}/notes/${genId()}`;
		const error = new StatusError('parent failure', status);
		const noteDeps = {
			...deps,
			meta: { ...deps.meta, signToActivityPubGet: false },
			httpRequestService: Object.assign(Object.create(deps.httpRequestService), {
				getActivityJson: vi.fn().mockRejectedValue(error),
			}),
		};
		await expect(
			createNoteFromAp(
				noteDeps,
				{
					type: 'Note',
					id: replyUri,
					attributedTo: actor.uri!,
					content: 'retry reply',
					to: ['https://www.w3.org/ns/activitystreams#Public'],
					inReplyTo: `https://${actor.host}/notes/${genId()}`,
				},
				asRemote(actor),
				new Set(),
				true,
			),
		).rejects.toBe(error);
		expect(await fetchNoteByUriFromDatabase(deps.db, replyUri)).toBeNull();
	});

	test('Create: 保存済みの非公開返信元との関連を維持する', async () => {
		const actor = await createTestRemoteUser(deps, 'knownreply', 'known-reply.example.com');
		const recipient = await createTestLocalUser(deps, 'knownrecipient');
		const parent = {
			id: genId(),
			uri: `https://${actor.host}/notes/${genId()}`,
			userId: actor.id,
			userHost: actor.host,
			text: 'known parent',
			visibility: 'specified' as const,
			visibleUserIds: [recipient.id],
		};
		await createNoteInDatabase(deps.db, parent);
		const reply = await createNoteFromAp(
			deps,
			{
				type: 'Note',
				id: `https://${actor.host}/notes/${genId()}`,
				attributedTo: actor.uri!,
				content: 'known reply',
				to: [localUserUri(deps, recipient)],
				inReplyTo: parent.uri!,
			},
			asRemote(actor),
			new Set(),
			true,
		);
		expect(reply?.replyId).toBe(parent.id);
	});

	test('Follow: リモートアクターがローカルユーザーをフォローする', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxfollow', 'hono-inbox-follow.example.com');
		const followee = await createTestLocalUser(deps, 'honoinboxfollowee');

		const activity: IObject = {
			type: 'Follow',
			id: `https://hono-inbox-follow.example.com/follows/${genId()}`,
			actor: actor.uri!,
			object: localUserUri(deps, followee),
		} as IObject;

		await performOneActivity(deps, asRemote(actor), activity, new Set());

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, actor.id, followee.id);
		expect(following).not.toBeNull();
	});

	test.each([false, true])('Follow: 凍結中のローカルユーザーは Reject を返す (locked=%s)', async (isLocked) => {
		const actor = await createTestRemoteUser(deps, 'suspendedfollow', 'suspended-follow.example.com');
		const followee = await createTestLocalUser(deps, 'suspendedfollowee', { isSuspended: true, isLocked });
		const activity: IFollow = {
			type: 'Follow',
			id: `https://${actor.host}/follows/${genId()}`,
			actor: actor.uri!,
			object: localUserUri(deps, followee),
		};
		await performOneActivity(deps, asRemote(actor), activity, new Set());
		expect(await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, actor.id, followee.id)).toBeNull();
		expect(await fetchFollowRequestFromDatabase(deps.db, actor.id, followee.id)).toBeNull();
		const rows = await deps.db
			.select()
			.from(queueOutbox)
			.where(eq(queueOutbox.orderingKey, `follow:${actor.id}:${followee.id}`));
		expect(rows).toHaveLength(1);
		const delivery = (rows[0]!.data as { data: DeliverJobData }).data;
		expect(delivery.to).toBe(actor.inbox);
		expect(JSON.parse(delivery.content)).toMatchObject({
			type: 'Reject',
			actor: localUserUri(deps, followee),
			object: { type: 'Follow', id: activity.id, actor: actor.uri, object: localUserUri(deps, followee) },
		});
	});

	test('Follow: 鍵アカウントへのフォローはフォローリクエストを作る', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxfollowlock', 'hono-inbox-follow-lock.example.com');
		const followee = await createTestLocalUser(deps, 'honoinboxfolloweelock', { isLocked: true });

		const activity: IObject = {
			type: 'Follow',
			id: `https://hono-inbox-follow-lock.example.com/follows/${genId()}`,
			actor: actor.uri!,
			object: localUserUri(deps, followee),
		} as IObject;

		await performOneActivity(deps, asRemote(actor), activity, new Set());

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, actor.id, followee.id);
		expect(following).toBeNull();

		const request = await fetchFollowRequestFromDatabase(deps.db, actor.id, followee.id);
		expect(request).not.toBeNull();
	});

	test('Accept(Follow): 承認の再配送で関係と集計を重複させず、解除後は復活させない', async () => {
		const actor = await createTestRemoteUser(deps, 'repeataccept', 'repeat-accept.example.com');
		const follower = await createTestLocalUser(deps, 'acceptfollower');
		const requestId = genId();
		await createFollowRequestInDatabase(deps.db, {
			id: requestId,
			followerId: follower.id,
			followeeId: actor.id,
		});
		const follow: IFollow = {
			type: 'Follow',
			id: `${deps.config.instance.url}/follows/${requestId}`,
			actor: localUserUri(deps, follower),
			object: actor.uri!,
		};
		const activity: IAccept = {
			type: 'Accept',
			id: `https://${actor.host}/accepts/${genId()}`,
			actor: actor.uri!,
			object: follow,
		};

		await performOneActivity(deps, asRemote(actor), activity, new Set());
		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, actor.id);
		expect(following).not.toBeNull();
		expect(await fetchFollowRequestFromDatabase(deps.db, follower.id, actor.id)).toBeNull();
		await Promise.all(
			Array.from({ length: 3 }, () =>
				performOneActivity(
					deps,
					asRemote(actor),
					{ ...activity, id: `https://${actor.host}/accepts/${genId()}` },
					new Set(),
				),
			),
		);
		expect((await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, actor.id))?.id).toBe(
			following!.id,
		);
		expect((await fetchUserByIdOrFailFromDatabase(deps.db, follower.id)).followingCount).toBe(1);
		expect((await fetchUserByIdOrFailFromDatabase(deps.db, actor.id)).followersCount).toBe(1);

		await unfollow(deps, follower, actor);
		await expect(performOneActivity(deps, asRemote(actor), activity, new Set())).rejects.toMatchObject({
			code: 'NO_FOLLOW_REQUEST',
		});
		expect(await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, actor.id)).toBeNull();
		expect((await fetchUserByIdOrFailFromDatabase(deps.db, follower.id)).followingCount).toBe(0);
		expect((await fetchUserByIdOrFailFromDatabase(deps.db, actor.id)).followersCount).toBe(0);
	});

	test('Accept(Follow): 同時に届いた承認で他方が先に関係を作っていても成功として扱い、集計を重複させない', async () => {
		// 応答喪失の再送で Accept が 2 通同時に処理されると、両方がリクエストを見つけて INSERT し、
		// 後着側が一意制約違反になる。その後着側の状態 (リクエストは残り、関係は既にある) を再現する。
		const actor = await createTestRemoteUser(deps, 'raceaccept', 'race-accept.example.com');
		const follower = await createTestLocalUser(deps, 'raceacceptfollower');
		const requestId = genId();
		await createFollowRequestInDatabase(deps.db, {
			id: requestId,
			followerId: follower.id,
			followeeId: actor.id,
		});
		const existingId = genId();
		await createFollowingInDatabase(deps.db, {
			id: existingId,
			followerId: follower.id,
			followeeId: actor.id,
			followeeHost: actor.host,
			followeeInbox: actor.inbox,
			followeeSharedInbox: actor.sharedInbox,
		});
		const follow: IFollow = {
			type: 'Follow',
			id: `${deps.config.instance.url}/follows/${requestId}`,
			actor: localUserUri(deps, follower),
			object: actor.uri!,
		};
		const activity: IAccept = {
			type: 'Accept',
			id: `https://${actor.host}/accepts/${genId()}`,
			actor: actor.uri!,
			object: follow,
		};

		await expect(performOneActivity(deps, asRemote(actor), activity, new Set())).resolves.toBe('ok');
		expect((await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, actor.id))?.id).toBe(
			existingId,
		);
		// 集計は先に INSERT した側が行う。後着側は副作用を持たない。
		expect((await fetchUserByIdOrFailFromDatabase(deps.db, follower.id)).followingCount).toBe(0);
		expect((await fetchUserByIdOrFailFromDatabase(deps.db, actor.id)).followersCount).toBe(0);
	});

	test('Undo(Follow): 既存のフォローリクエストを取り消す', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxundofollow', 'hono-inbox-undo-follow.example.com');
		const followee = await createTestLocalUser(deps, 'honoinboxundofollowee');

		await createFollowRequestInDatabase(deps.db, {
			id: genId(),
			followerId: actor.id,
			followeeId: followee.id,
		});

		const activity: IObject = {
			type: 'Undo',
			id: `https://hono-inbox-undo-follow.example.com/undo/${genId()}`,
			actor: actor.uri!,
			object: {
				type: 'Follow',
				actor: actor.uri!,
				object: localUserUri(deps, followee),
			},
		} as IObject;

		await performOneActivity(deps, asRemote(actor), activity, new Set());

		const request = await fetchFollowRequestFromDatabase(deps.db, actor.id, followee.id);
		expect(request).toBeNull();
	});

	test('Undo(Block): 既存のブロックを解除する', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxunblock', 'hono-inbox-unblock.example.com');
		const blockee = await createTestLocalUser(deps, 'honoinboxunblockee');

		const activity: IObject = {
			type: 'Block',
			id: `https://hono-inbox-unblock.example.com/blocks/${genId()}`,
			actor: actor.uri!,
			object: localUserUri(deps, blockee),
		} as IObject;
		await performOneActivity(deps, asRemote(actor), activity, new Set());
		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, actor.id, blockee.id)).not.toBeNull();

		const undoActivity: IObject = {
			type: 'Undo',
			id: `https://hono-inbox-unblock.example.com/undo/${genId()}`,
			actor: actor.uri!,
			object: {
				type: 'Block',
				actor: actor.uri!,
				object: localUserUri(deps, blockee),
			},
		} as IObject;

		await performOneActivity(deps, asRemote(actor), undoActivity, new Set());
		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, actor.id, blockee.id)).toBeNull();
	});

	test('Undo(Like): 既存のリアクションを取り消す', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxunlike', 'hono-inbox-unlike.example.com');
		const noteOwner = await createTestLocalUser(deps, 'honoinboxunlikeowner');
		const noteId = genId();
		await createNoteInDatabase(deps.db, {
			id: noteId,
			text: 'hono-ap-inbox unlike test',
			userId: noteOwner.id,
			userHost: null,
			visibility: 'public',
		});

		const likeActivity: IObject = {
			type: 'Like',
			id: `https://hono-inbox-unlike.example.com/likes/${genId()}`,
			actor: actor.uri!,
			object: `${deps.config.instance.url}/notes/${noteId}`,
		} as IObject;
		await performOneActivity(deps, asRemote(actor), likeActivity, new Set());
		expect(await fetchNoteReactionByUserAndNoteFromDatabase(deps.db, actor.id, noteId)).not.toBeNull();

		const undoActivity: IObject = {
			type: 'Undo',
			id: `https://hono-inbox-unlike.example.com/undo/${genId()}`,
			actor: actor.uri!,
			object: {
				type: 'Like',
				actor: actor.uri!,
				object: `${deps.config.instance.url}/notes/${noteId}`,
			},
		} as IObject;

		await performOneActivity(deps, asRemote(actor), undoActivity, new Set());
		expect(await fetchNoteReactionByUserAndNoteFromDatabase(deps.db, actor.id, noteId)).toBeNull();
	});

	test('Delete: リモートアクターが自分のノートを削除する', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxdelete', 'hono-inbox-delete.example.com');
		const noteId = genId();
		const noteUri = `https://hono-inbox-delete.example.com/notes/${noteId}`;
		await createNoteInDatabase(deps.db, {
			id: noteId,
			text: 'hono-ap-inbox delete test',
			userId: actor.id,
			userHost: actor.host,
			uri: noteUri,
			visibility: 'public',
		});

		const activity: IObject = {
			type: 'Delete',
			id: `https://hono-inbox-delete.example.com/deletes/${genId()}`,
			actor: actor.uri!,
			object: noteUri,
		} as IObject;

		await performOneActivity(deps, asRemote(actor), activity, new Set());
		expect(await fetchNoteByIdFromDatabase(deps.db, noteId)).toBeNull();
	});

	test('未知のアクティビティタイプは unrecognized として返す', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxunknown', 'hono-inbox-unknown.example.com');

		const activity: IObject = {
			type: 'SomeUnknownType',
			id: `https://hono-inbox-unknown.example.com/x/${genId()}`,
			actor: actor.uri!,
			object: actor.uri!,
		} as IObject;

		const result = await performOneActivity(deps, asRemote(actor), activity, new Set());
		expect(result).toContain('unrecognized activity type');
	});

	test('actorがisSuspendedの場合は何もしない', async () => {
		const actor = await createTestRemoteUser(deps, 'honoinboxsuspended', 'hono-inbox-suspended.example.com');
		const suspendedActor = { ...actor, isSuspended: true };

		const activity: IObject = {
			type: 'Follow',
			id: `https://hono-inbox-suspended.example.com/follows/${genId()}`,
			actor: actor.uri!,
			object: actor.uri!,
		} as IObject;

		const result = await performOneActivity(deps, asRemote(suspendedActor), activity, new Set());
		expect(result).toBeUndefined();
	});
});
