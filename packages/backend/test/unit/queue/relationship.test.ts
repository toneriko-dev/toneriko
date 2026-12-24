/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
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
import {
	createBlockingInDatabase,
	fetchBlockingByBlockerIdAndBlockeeIdFromDatabase,
} from '@/core/user/blocking-store.js';
import {
	acceptAllFollowRequests,
	acceptFollowRequest,
	FollowConditionChangedError,
	handleApiFollowingCreate,
	insertFollowingWithSideEffects,
} from '@/server/rest/user/following.js';
import {
	fetchUserProfileByUserIdOrFailFromDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import { genId } from '@/misc/id/gen-id.js';
import {
	handleQueueRelationshipBlock,
	handleQueueRelationshipFollow,
	handleQueueRelationshipUnblock,
	handleQueueRelationshipUnfollow,
} from '@/queue/handlers/relationship.js';
import type { QueueRelationshipDependencies } from '@/queue/handlers/relationship.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { DeliverQueue } from '@/core/queue/queues.js';
import type { DeliverJobData } from '@/core/queue/types.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';

async function createTestUser(
	deps: QueueRelationshipDependencies,
	options: { isLocked?: boolean; createdAt?: number } = {},
): Promise<MiUser> {
	const id = genId(options.createdAt);
	return await createUserWithProfileAndPublickeyInDatabase(deps.db, {
		user: {
			id,
			username: `honoqueuerel${id}`,
			usernameLower: `honoqueuerel${id}`.toLowerCase(),
			isLocked: options.isLocked,
		},
		profile: { userId: id },
	});
}

async function createTestRemoteUser(
	deps: QueueRelationshipDependencies,
	host: string,
	createdAt?: number,
): Promise<MiUser> {
	const id = genId(createdAt);
	return await createUserWithProfileAndPublickeyInDatabase(deps.db, {
		user: {
			id,
			username: `honoqueuerelremote${id}`,
			usernameLower: `honoqueuerelremote${id}`.toLowerCase(),
			host,
			uri: `https://${host}/users/${id}`,
			inbox: `https://${host}/users/${id}/inbox`,
			// 取得したばかりの相手は、引っ越しの確認で取り直さない。
			lastFetchedAt: new Date(),
		},
		profile: { userId: id },
	});
}

/** 配送ジョブの content は JSON 文字列で持つ。 */
function activityType(content: string): unknown {
	return (JSON.parse(content) as { type?: unknown }).type;
}

/** 直接 deliver queue に積まれた配送を記録する。 */
function recordDeliverQueue(): { queue: DeliverQueue; jobs: DeliverJobData[] } {
	const jobs: DeliverJobData[] = [];
	const add = vi.fn(async (_name: string, data: DeliverJobData) => {
		jobs.push(data);
	});
	return { queue: { add } as unknown as DeliverQueue, jobs };
}

describe('hono-queue-relationship', () => {
	let runtime: RuntimeDependencies;
	let deps: QueueRelationshipDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		deps = { ...runtime, logger: runtime.loggerService.getLogger('test-relationship') };
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	/** outbox 経由で登録された、指定した inbox 宛ての配送の activity type。 */
	async function outboxActivityTypesTo(inbox: string): Promise<unknown[]> {
		const rows = await runtime.db.select().from(queueOutbox);
		return rows.flatMap((row) => {
			const raw = row.data;
			if (typeof raw !== 'object' || raw === null || !('data' in raw)) return [];
			const data = raw.data as Partial<DeliverJobData>;
			if (data.to !== inbox) return [];
			return typeof data.content === 'string' ? [activityType(data.content)] : [];
		});
	}

	test('handleQueueRelationshipUnfollow はフォロー関係を削除しカウントを減らす', async () => {
		const follower = await createTestUser(deps);
		const followee = await createTestUser(deps);
		const counts = async () => {
			const [a, b] = await Promise.all([
				fetchUserByIdOrFailFromDatabase(deps.db, follower.id),
				fetchUserByIdOrFailFromDatabase(deps.db, followee.id),
			]);
			return { following: a.followingCount, followers: b.followersCount };
		};

		// フォローの経路で集計を進めてから解除し、集計が戻ることを見る。
		expect(await handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true })).toBe('ok');
		expect(await counts()).toEqual({ following: 1, followers: 1 });

		const result = await handleQueueRelationshipUnfollow(deps, { from: follower, to: followee, silent: true });
		expect(result).toBe('ok');

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
		expect(following).toBeNull();
		expect(await counts()).toEqual({ following: 0, followers: 0 });

		// 解除済みへの再実行は、関係も集計も変えない。
		expect(await handleQueueRelationshipUnfollow(deps, { from: follower, to: followee, silent: true })).toBe('ok');
		expect(await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id)).toBeNull();
		expect(await counts()).toEqual({ following: 0, followers: 0 });
	});

	test('handleQueueRelationshipBlock はフォロー解除・フォローリクエスト取消・ブロック作成を行う', async () => {
		const blocker = await createTestUser(deps);
		const blockee = await createTestUser(deps);

		await createFollowRequestInDatabase(deps.db, {
			id: genId(),
			followerId: blockee.id,
			followeeId: blocker.id,
		});
		expect(await handleQueueRelationshipBlock(deps, { from: blocker, to: blockee, silent: true })).toBe('ok');
		expect(await fetchFollowRequestFromDatabase(deps.db, blockee.id, blocker.id)).toBeNull();
		expect(await handleQueueRelationshipUnblock(deps, { from: blocker, to: blockee, silent: true })).toBe('ok');
		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id)).toBeNull();

		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: blocker.id,
			followeeId: blockee.id,
		});
		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: blockee.id,
			followeeId: blocker.id,
		});

		const result = await handleQueueRelationshipBlock(deps, { from: blocker, to: blockee, silent: true });
		expect(result).toBe('ok');

		const [followingA, followingB, blocking] = await Promise.all([
			fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, blocker.id, blockee.id),
			fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, blockee.id, blocker.id),
			fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id),
		]);

		expect(followingA).toBeNull();
		expect(followingB).toBeNull();
		expect(blocking).not.toBeNull();
		expect(blocking!.blockerId).toBe(blocker.id);
		expect(blocking!.blockeeId).toBe(blockee.id);
	});

	test('handleQueueRelationshipUnblock はブロックを削除する', async () => {
		const blocker = await createTestUser(deps);
		const blockee = await createTestUser(deps);

		await handleQueueRelationshipBlock(deps, { from: blocker, to: blockee, silent: true });
		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id)).not.toBeNull();

		const result = await handleQueueRelationshipUnblock(deps, { from: blocker, to: blockee, silent: true });
		expect(result).toBe('ok');

		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id)).toBeNull();

		expect(await handleQueueRelationshipUnblock(deps, { from: blocker, to: blockee, silent: true })).toBe(
			'skip: not blocking',
		);
		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, blocker.id, blockee.id)).toBeNull();
	});

	test('handleQueueRelationshipFollow はローカル同士なら即フォロー関係を作る', async () => {
		const follower = await createTestUser(deps);
		const followee = await createTestUser(deps);

		const result = await handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true });
		expect(result).toBe('ok');

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
		expect(following).not.toBeNull();
	});

	test('handleQueueRelationshipFollow は鍵アカウントに対してフォローリクエストを作る', async () => {
		const follower = await createTestUser(deps);
		const followee = await createTestUser(deps, { isLocked: true });

		const result = await handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true });
		expect(result).toBe('ok: follow request created');

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
		expect(following).toBeNull();

		const request = await fetchFollowRequestFromDatabase(deps.db, follower.id, followee.id);
		expect(request).not.toBeNull();
	});

	test('handleQueueRelationshipFollow はリモートフォロワーが既にフォロー済みならAcceptを配送するだけ', async () => {
		const follower = await createTestRemoteUser(deps, 'honoqueuerel-remote-a.example.com');
		const followee = await createTestUser(deps);

		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: follower.id,
			followeeId: followee.id,
		});

		const direct = recordDeliverQueue();
		const result = await handleQueueRelationshipFollow(
			{ ...deps, deliverQueue: direct.queue },
			{ from: follower, to: followee, silent: true },
		);
		expect(result).toBe('ok: already following');

		// Accept は outbox に 1 件だけ登録し、他の配送はしない。
		expect(await outboxActivityTypesTo(follower.inbox!)).toEqual(['Accept']);
		expect(direct.jobs).toEqual([]);
	});

	test('handleQueueRelationshipFollow はブロックされていればRejectを配送して終了する', async () => {
		const follower = await createTestRemoteUser(deps, 'honoqueuerel-remote-b.example.com');
		const followee = await createTestUser(deps);

		await createBlockingInDatabase(deps.db, {
			id: genId(),
			blockerId: followee.id,
			blockeeId: follower.id,
		});

		const direct = recordDeliverQueue();
		const result = await handleQueueRelationshipFollow(
			{ ...deps, deliverQueue: direct.queue },
			{ from: follower, to: followee, silent: true },
		);
		expect(result).toBe('rejected: blocked');

		expect(await outboxActivityTypesTo(follower.inbox!)).toEqual(['Reject']);

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
		expect(following).toBeNull();
	});

	test('handleQueueRelationshipFollow はリモートフォロワー側のブロックを外してからフォローを作る', async () => {
		// リモートの Undo Block が届かないまま相手がフォローしてきたとき、残っている相手側のブロックを消す。
		const follower = await createTestRemoteUser(deps, 'honoqueuerel-remote-unblock.example.com');
		const followee = await createTestUser(deps);

		await createBlockingInDatabase(deps.db, {
			id: genId(),
			blockerId: follower.id,
			blockeeId: followee.id,
		});

		await handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true });

		expect(await fetchBlockingByBlockerIdAndBlockeeIdFromDatabase(deps.db, follower.id, followee.id)).toBeNull();
		expect(await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id)).not.toBeNull();
	});

	test('handleQueueRelationshipFollow はローカルフォロワーがブロックされていれば例外を投げる', async () => {
		const follower = await createTestUser(deps);
		const followee = await createTestUser(deps);

		await createBlockingInDatabase(deps.db, {
			id: genId(),
			blockerId: followee.id,
			blockeeId: follower.id,
		});

		await expect(handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true })).rejects.toThrow();
	});

	test('handleQueueRelationshipFollow は既にローカルからフォロー済みなら例外を投げる', async () => {
		const follower = await createTestUser(deps);
		const followee = await createTestUser(deps);

		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: follower.id,
			followeeId: followee.id,
		});

		await expect(handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true })).rejects.toThrow();
	});

	test('handleQueueRelationshipFollow はリモート同士のフォローを拒否する', async () => {
		const follower = await createTestRemoteUser(deps, 'honoqueuerel-remote-c.example.com');
		const followee = await createTestRemoteUser(deps, 'honoqueuerel-remote-d.example.com');

		await expect(handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true })).rejects.toThrow();
	});

	test('handleQueueRelationshipFollow はautoAcceptFollowedが有効ならフォロー中の相手からのフォローを自動承認する', async () => {
		const followee = await createTestUser(deps, { isLocked: true });
		await updateUserProfileInDatabase(deps.db, followee.id, { autoAcceptFollowed: true });
		const follower = await createTestUser(deps);

		await createFollowingInDatabase(deps.db, {
			id: genId(),
			followerId: followee.id,
			followeeId: follower.id,
		});

		const result = await handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true });
		expect(result).toBe('ok');

		const following = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id);
		expect(following).not.toBeNull();
	});

	describe('作られたばかりのアカウントからのフォローの承認制', () => {
		const HOUR = 60 * 60 * 1000;
		const followBy = {
			ジョブ: async (follower: MiUser, followee: MiUser) => {
				await handleQueueRelationshipFollow(deps, { from: follower, to: followee, silent: true });
			},
			API: async (follower: MiUser, followee: MiUser) => {
				await handleApiFollowingCreate(deps, follower as MiLocalUser, { userId: followee.id });
			},
		};

		/** フォローの結果。申請なら request、成立なら following。 */
		async function resultOf(follower: MiUser, followee: MiUser): Promise<string[]> {
			const [following, request] = await Promise.all([
				fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(deps.db, follower.id, followee.id),
				fetchFollowRequestFromDatabase(deps.db, follower.id, followee.id),
			]);
			return [...(following == null ? [] : ['following']), ...(request == null ? [] : ['request'])];
		}

		async function createFollowee(local: number | null, remote: number | null, autoAcceptFollowed = false) {
			const followee = await createTestUser(deps, { createdAt: Date.now() - 100 * HOUR });
			await updateUserProfileInDatabase(deps.db, followee.id, {
				followApprovalLocalSeconds: local,
				followApprovalRemoteSeconds: remote,
				autoAcceptFollowed,
			});
			return followee;
		}

		test.each([
			{ via: 'ジョブ', from: 'local', age: 1, local: 7200, remote: null, result: 'request' },
			{ via: 'ジョブ', from: 'local', age: 3, local: 7200, remote: null, result: 'following' },
			{ via: 'ジョブ', from: 'local', age: 1, local: null, remote: 7200, result: 'following' },
			{ via: 'ジョブ', from: 'local', age: 0, local: 0, remote: 7200, result: 'following' },
			{ via: 'API', from: 'local', age: 1, local: 7200, remote: null, result: 'request' },
			{ via: 'API', from: 'local', age: 3, local: 7200, remote: null, result: 'following' },
			{ via: 'API', from: 'local', age: 1, local: null, remote: 7200, result: 'following' },
			{ via: 'ジョブ', from: 'remote', age: 1, local: null, remote: 7200, result: 'request' },
			{ via: 'ジョブ', from: 'remote', age: 3, local: null, remote: 7200, result: 'following' },
			{ via: 'ジョブ', from: 'remote', age: 1, local: 7200, remote: null, result: 'following' },
		] as const)(
			'$from の $age 時間前のアカウントは、期間がローカル $local 秒、リモート $remote 秒なら $result になる ($via)',
			async ({ via, from, age, local, remote, result }) => {
				const followee = await createFollowee(local, remote);
				const createdAt = Date.now() - age * HOUR;
				const follower =
					from === 'local'
						? await createTestUser(deps, { createdAt })
						: await createTestRemoteUser(deps, 'new-account.example.com', createdAt);
				await followBy[via](follower, followee);
				expect(await resultOf(follower, followee)).toEqual([result]);
			},
		);

		test.each(['ジョブ', 'API'] as const)(
			'自分がフォローしている相手は、自動で承認する設定のときだけ承認する (%s)',
			async (via) => {
				for (const autoAcceptFollowed of [true, false]) {
					const followee = await createFollowee(7200, null, autoAcceptFollowed);
					const follower = await createTestUser(deps);
					await createFollowingInDatabase(deps.db, {
						id: genId(),
						followerId: followee.id,
						followeeId: follower.id,
					});
					await followBy[via](follower, followee);
					expect(await resultOf(follower, followee)).toEqual([autoAcceptFollowed ? 'following' : 'request']);
				}
			},
		);

		test.each(['ジョブ', 'API'] as const)(
			'引っ越す前からのフォロワーは、引っ越し先が新しくても承認する (%s)',
			async (via) => {
				const followee = await createFollowee(7200, null);
				const [old, stranger] = [await createTestUser(deps), await createTestUser(deps)];
				await createFollowingInDatabase(deps.db, { id: genId(), followerId: old.id, followeeId: followee.id });
				for (const [source, result] of [
					[old, 'following'],
					[stranger, 'request'],
				] as const) {
					const { id } = await createTestUser(deps);
					const uriOf = (userId: string) => `${runtime.config.instance.url}/users/${userId}`;
					await updateUserInDatabase(deps.db, source.id, { movedToUri: uriOf(id) });
					await updateUserInDatabase(deps.db, id, { alsoKnownAs: uriOf(source.id) });
					const follower = await fetchUserByIdOrFailFromDatabase(deps.db, id);
					await followBy[via](follower, followee);
					expect(await resultOf(follower, followee)).toEqual([result]);
				}
			},
		);

		describe('承認を待っている同じ Follow が、期間の後にもう一度届いたとき', () => {
			/** 期間が 2 時間の利用者へ、1 時間前に見つけたアカウントから requestId の Follow が届き、期間が過ぎた状態にする。 */
			async function createPending(options: { autoAcceptFollowed?: boolean; isLocked?: boolean } = {}) {
				const followee = await createFollowee(null, 7200, options.autoAcceptFollowed);
				if (options.isLocked) await updateUserInDatabase(deps.db, followee.id, { isLocked: true });
				const follower = await createTestRemoteUser(deps, 'new-account.example.com', Date.now() - HOUR);
				const requestId = `${follower.uri}/follows/1`;
				const receive = async (id = requestId) =>
					await handleQueueRelationshipFollow(deps, {
						from: { id: follower.id },
						to: { id: followee.id },
						requestId: id,
					});
				const fetchRequest = async () => await fetchFollowRequestFromDatabase(deps.db, follower.id, followee.id);
				expect(await receive()).toBe('ok: follow request created');
				const pending = await fetchRequest();
				vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * HOUR });
				return { followee, follower, receive, fetchRequest, pending };
			}

			const countAccepts = async (follower: MiUser) =>
				(await deps.db.select().from(queueOutbox)).filter(({ data }) => {
					const text = JSON.stringify(data);
					return text.includes('Accept') && text.includes(follower.uri!);
				}).length;

			afterEach(() => {
				vi.useRealTimers();
			});

			test('同じ申請が残り、承認を送らない', async () => {
				const { followee, follower, receive, fetchRequest, pending } = await createPending();
				expect(await receive()).toBe('ok: follow request already pending');
				expect(await receive()).toBe('ok: follow request already pending');
				expect(await fetchRequest()).toEqual(pending);
				expect(await resultOf(follower, followee)).toEqual(['request']);
				expect(await countAccepts(follower)).toBe(0);
			});

			test('判定の後に申請が保存されても、保存する時点で読み直して残す', async () => {
				const { followee, follower, pending } = await createPending();
				await expect(
					insertFollowingWithSideEffects(deps, follower, followee, {
						followeeProfile: await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, followee.id),
						requestId: pending!.requestId!,
					}),
				).rejects.toBeInstanceOf(FollowConditionChangedError);
				expect(await resultOf(follower, followee)).toEqual(['request']);
			});

			test('別の ID の新しい Follow は承認する', async () => {
				const { followee, follower, receive } = await createPending();
				expect(await receive(`${follower.uri}/follows/2`)).toBe('ok');
				expect(await resultOf(follower, followee)).toEqual(['following']);
				expect(await countAccepts(follower)).toBe(1);
			});

			test('本人が承認すると成立し、その後に届いても成立したまま', async () => {
				const { followee, follower, receive } = await createPending();
				await acceptFollowRequest(deps, followee, follower);
				expect(await receive()).toBe('ok: follow activity already accepted');
				expect(await resultOf(follower, followee)).toEqual(['following']);
				expect(await countAccepts(follower)).toBe(1);
			});

			test('鍵を外したときの一括の承認では、先に同じ Follow が届いても成立する', async () => {
				const { followee, follower, receive } = await createPending({ isLocked: true });
				await updateUserInDatabase(deps.db, followee.id, { isLocked: false });
				expect(await receive()).toBe('ok: follow request already pending');
				await acceptAllFollowRequests(
					deps,
					(await fetchUserByIdOrFailFromDatabase(deps.db, followee.id)) as MiLocalUser,
				);
				expect(await resultOf(follower, followee)).toEqual(['following']);
			});

			test('フォローしている相手を自動で承認する設定なら、フォローした後に届くと成立する', async () => {
				const { followee, follower, receive } = await createPending({ autoAcceptFollowed: true });
				await createFollowingInDatabase(deps.db, { id: genId(), followerId: followee.id, followeeId: follower.id });
				expect(await receive()).toBe('ok');
				expect(await resultOf(follower, followee)).toEqual(['following']);
			});

			test.each([
				{ name: 'フォロワーなら成立する', isFollower: true, status: 'ok', result: 'following', accepts: 1 },
				{
					name: 'フォロワーでなければ申請のまま',
					isFollower: false,
					status: 'ok: follow request already pending',
					result: 'request',
					accepts: 0,
				},
			])(
				'鍵付きの利用者への申請中に引っ越しを確認できるようになり、引っ越す前のアカウントが$name',
				async ({ isFollower, status, result, accepts }) => {
					const { followee, follower, receive } = await createPending({ isLocked: true });
					const old = await createTestRemoteUser(deps, 'old-account.example.com');
					if (isFollower) {
						await createFollowingInDatabase(deps.db, { id: genId(), followerId: old.id, followeeId: followee.id });
					}
					// 取得したばかりの相手は、引っ越しの確認で取り直さない。
					const lastFetchedAt = new Date();
					await updateUserInDatabase(deps.db, old.id, { movedToUri: follower.uri, lastFetchedAt });
					await updateUserInDatabase(deps.db, follower.id, { alsoKnownAs: old.uri, lastFetchedAt });

					expect(await receive()).toBe(status);
					expect(await resultOf(follower, followee)).toEqual([result]);
					expect(await countAccepts(follower)).toBe(accepts);
				},
			);

			test('承認制をやめた後に届くと成立する', async () => {
				const { followee, follower, receive } = await createPending();
				await updateUserProfileInDatabase(deps.db, followee.id, { followApprovalRemoteSeconds: null });
				expect(await receive()).toBe('ok');
				expect(await resultOf(follower, followee)).toEqual(['following']);
			});
		});

		test('設定を変えても、成立しているフォローは残る', async () => {
			const followee = await createFollowee(null, null);
			const follower = await createTestRemoteUser(deps, 'new-account.example.com');
			await followBy['ジョブ'](follower, followee);
			await updateUserProfileInDatabase(deps.db, followee.id, { followApprovalRemoteSeconds: 7200 });
			await followBy['ジョブ'](follower, followee);
			expect(await resultOf(follower, followee)).toEqual(['following']);
		});
	});
});
