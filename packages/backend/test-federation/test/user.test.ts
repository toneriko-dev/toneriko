import { describe, test, beforeAll } from 'vitest';
import assert, { rejects, strictEqual } from 'node:assert';
import { Person } from '@fedify/vocab';
import { isAPIError } from 'misskey-js/api.js';
import type * as Misskey from 'misskey-js';
import {
	createAccount,
	assertUserProfile,
	deliveryBarrier,
	fetchActivityPubObject,
	fetchAdmin,
	hostKind,
	resolveRemoteUser,
	waitFor,
} from './utils.js';
import type { LoginUser } from './utils.js';

const [aAdmin, bAdmin] = await Promise.all([fetchAdmin('a.test'), fetchAdmin('b.test')]);

function getAt<T>(values: readonly T[], index: number): T {
	const value = values[index];
	assert(value);
	return value;
}

describe('User', () => {
	describe('Profile', () => {
		describe('Consistency of profile', () => {
			let alice: LoginUser;
			let aliceWatcher: LoginUser;
			let aliceWatcherInB: LoginUser;

			beforeAll(async () => {
				alice = await createAccount('a.test');
				[aliceWatcher, aliceWatcherInB] = await Promise.all([createAccount('a.test'), createAccount('b.test')]);
			});

			test('Check consistency', async () => {
				const aliceInA = await aliceWatcher.client.request('users/show', { userId: alice.id });
				const resolved = await resolveRemoteUser('a.test', aliceInA.id, aliceWatcherInB);
				const aliceInB = await aliceWatcherInB.client.request('users/show', { userId: resolved.id });

				assertUserProfile(aliceInB, aliceInA);
			});

			test('Fedify can parse the actor document', async () => {
				const uri = `https://a.test/users/${alice.id}`;
				const localUser = await aliceWatcher.client.request('users/show', { userId: alice.id });
				const actor = await fetchActivityPubObject(uri);

				assert(actor instanceof Person);
				strictEqual(actor.id?.href, uri);
				strictEqual(actor.preferredUsername, alice.username);
				strictEqual(actor.inboxId?.href, `${uri}/inbox`);
				strictEqual(actor.outboxId?.href, `${uri}/outbox`);
				strictEqual(actor.followersId?.href, `${uri}/followers`);
				strictEqual(actor.followingId?.href, `${uri}/following`);
				if (actor.published != null) {
					strictEqual(actor.published.epochMilliseconds, Date.parse(localUser.createdAt));
				}

				const publicKey = await actor.getPublicKey();
				assert(publicKey != null);
				strictEqual(publicKey.ownerId?.href, uri);
			});
		});

		describe('ffVisibility is federated', () => {
			let alice: LoginUser, bob: LoginUser;
			let bobInA: Misskey.entities.UserDetailedNotMe, aliceInB: Misskey.entities.UserDetailedNotMe;

			beforeAll(async () => {
				[alice, bob] = await Promise.all([createAccount('a.test'), createAccount('b.test')]);

				[bobInA, aliceInB] = await Promise.all([
					resolveRemoteUser('b.test', bob.id, alice),
					resolveRemoteUser('a.test', alice.id, bob),
				]);

				await Promise.all([
					alice.client.request('following/create', { userId: bobInA.id }),
					bob.client.request('following/create', { userId: aliceInB.id }),
				]);
				await deliveryBarrier('a.test');
			});

			test('Visibility set public by default', async () => {
				for (const user of await Promise.all([
					alice.client.request('users/show', { userId: bobInA.id }),
					bob.client.request('users/show', { userId: aliceInB.id }),
				])) {
					strictEqual(user.followersVisibility, 'public');
					strictEqual(user.followingVisibility, 'public');
				}
			});
		});
	});

	describe('Follow requests', () => {
		let alice: LoginUser, bob: LoginUser;
		let bobInA: Misskey.entities.UserDetailedNotMe, aliceInB: Misskey.entities.UserDetailedNotMe;

		beforeAll(async () => {
			[alice, bob] = await Promise.all([createAccount('a.test'), createAccount('b.test')]);

			[bobInA, aliceInB] = await Promise.all([
				resolveRemoteUser('b.test', bob.id, alice),
				resolveRemoteUser('a.test', alice.id, bob),
			]);

			await alice.client.request('i/update', { isLocked: true });
		});

		describe('Send follow request from Bob to Alice and cancel', () => {
			describe('Bob sends follow request to Alice', () => {
				beforeAll(async () => {
					await bob.client.request('following/create', { userId: aliceInB.id });
					await deliveryBarrier('b.test');
				});

				test('Alice should have a request', async () => {
					const requests = await alice.client.request('following/requests/list', {});
					strictEqual(requests.length, 1);
					strictEqual(getAt(requests, 0).followee.id, alice.id);
					strictEqual(getAt(requests, 0).follower.id, bobInA.id);
				});
			});

			describe('Alice cancels it', () => {
				beforeAll(async () => {
					await bob.client.request('following/requests/cancel', { userId: aliceInB.id });
					await deliveryBarrier('b.test');
				});

				test('Alice should have no requests', async () => {
					const requests = await alice.client.request('following/requests/list', {});
					strictEqual(requests.length, 0);
				});
			});
		});

		describe('Send follow request from Bob to Alice and reject', () => {
			beforeAll(async () => {
				await bob.client.request('following/create', { userId: aliceInB.id });
				await deliveryBarrier('b.test');

				await alice.client.request('following/requests/reject', { userId: bobInA.id });
				await deliveryBarrier('a.test');
			});

			test('Bob should have no requests', async () => {
				await rejects(
					async () => await bob.client.request('following/requests/cancel', { userId: aliceInB.id }),
					(err: any) => {
						strictEqual(err.code, 'FOLLOW_REQUEST_NOT_FOUND');
						return true;
					},
				);
			});

			test("Bob doesn't follow Alice", async () => {
				const following = await bob.client.request('users/following', { userId: bob.id });
				strictEqual(following.length, 0);
			});
		});
	});

	describe('Deletion', () => {
		describe('Check Delete consistency', () => {
			let alice: LoginUser, bob: LoginUser;
			let bobInA: Misskey.entities.UserDetailedNotMe, aliceInB: Misskey.entities.UserDetailedNotMe;

			beforeAll(async () => {
				[alice, bob] = await Promise.all([createAccount('a.test'), createAccount('b.test')]);

				[bobInA, aliceInB] = await Promise.all([
					resolveRemoteUser('b.test', bob.id, alice),
					resolveRemoteUser('a.test', alice.id, bob),
				]);
			});

			test('Bob follows Alice, and Alice deleted themself', async () => {
				await bob.client.request('following/create', { userId: aliceInB.id });
				await deliveryBarrier('b.test');

				const followers = await alice.client.request('users/followers', { userId: alice.id });
				strictEqual(followers.length, 1);

				await alice.client.request('i/delete-account', { password: alice.password });

				// Delete の配送は非同期の outbox ディスパッチャを経由するため、フォロー解除の反映まで待つ。
				await waitFor(async () => {
					try {
						return (await bob.client.request('users/following', { userId: bob.id })).length === 0;
					} catch (error) {
						// 本家は、一覧を読む間に相手の行が消えると 500 を返す。まだ消えている途中とみなし、期限まで確かめ直す。
						if (
							hostKind('b.test') === 'upstream' &&
							isAPIError(error, 'users/following') &&
							error.status === 500 &&
							error.code === 'INTERNAL_ERROR'
						) {
							return false;
						}
						throw error;
					}
				});

				await rejects(
					async () => await bob.client.request('following/create', { userId: aliceInB.id }),
					(err: any) => {
						strictEqual(err.code, 'NO_SUCH_USER');
						return true;
					},
				);
			});
		});

		describe('Deletion of remote user for moderation', () => {
			let alice: LoginUser, bob: LoginUser;
			let bobInA: Misskey.entities.UserDetailedNotMe, aliceInB: Misskey.entities.UserDetailedNotMe;

			beforeAll(async () => {
				[alice, bob] = await Promise.all([createAccount('a.test'), createAccount('b.test')]);

				[bobInA, aliceInB] = await Promise.all([
					resolveRemoteUser('b.test', bob.id, alice),
					resolveRemoteUser('a.test', alice.id, bob),
				]);
			});

			test('Bob follows Alice, then Alice gets deleted in B server', async () => {
				await bob.client.request('following/create', { userId: aliceInB.id });
				await deliveryBarrier('b.test');

				const followers = await alice.client.request('users/followers', { userId: alice.id });
				strictEqual(followers.length, 1);

				await bAdmin.client.request('admin/delete-account', { userId: aliceInB.id });
				await deliveryBarrier('b.test');

				const deletedAlice = await bob.client.request('users/show', { userId: aliceInB.id });
				strictEqual(deletedAlice.id, aliceInB.id);

				const following = await bob.client.request('users/following', { userId: bob.id });
				strictEqual(following.length, 1);
				await rejects(
					async () => await bob.client.request('following/create', { userId: aliceInB.id }),
					(err: any) => {
						strictEqual(err.code, 'ALREADY_FOLLOWING');
						return true;
					},
				);
			});

			test('Alice tries to follow Bob, but it is not processed', async () => {
				await alice.client.request('following/create', { userId: bobInA.id });
				await deliveryBarrier('a.test');

				const following = await alice.client.request('users/following', { userId: alice.id });
				strictEqual(following.length, 0);

				const followers = await bob.client.request('users/followers', { userId: bob.id });
				strictEqual(followers.length, 0);
			});
		});
	});

	describe('Suspension', () => {
		describe('Check suspend/unsuspend consistency', () => {
			let alice: LoginUser, bob: LoginUser;
			let bobInA: Misskey.entities.UserDetailedNotMe, aliceInB: Misskey.entities.UserDetailedNotMe;

			beforeAll(async () => {
				[alice, bob] = await Promise.all([createAccount('a.test'), createAccount('b.test')]);

				[bobInA, aliceInB] = await Promise.all([
					resolveRemoteUser('b.test', bob.id, alice),
					resolveRemoteUser('a.test', alice.id, bob),
				]);
			});

			test('Bob follows Alice, and Alice gets suspended, there is no following relation, and Bob fails to follow again', async () => {
				await bob.client.request('following/create', { userId: aliceInB.id });
				await deliveryBarrier('b.test');

				const followers = await alice.client.request('users/followers', { userId: alice.id });
				strictEqual(followers.length, 1);

				await aAdmin.client.request('admin/suspend-user', { userId: alice.id });
				await deliveryBarrier('a.test');

				const following = await bob.client.request('users/following', { userId: bob.id });
				strictEqual(following.length, 0);

				await rejects(
					async () => await bob.client.request('following/create', { userId: aliceInB.id }),
					(err: any) => {
						strictEqual(err.code, 'NO_SUCH_USER');
						return true;
					},
				);
			});

			test('Alice gets unsuspended, Bob succeeds in following Alice', async () => {
				await aAdmin.client.request('admin/unsuspend-user', { userId: alice.id });
				await deliveryBarrier('a.test');

				// 削除済みマークが残った行への following/create は拒否される。
				await rejects(
					async () => await bob.client.request('following/create', { userId: aliceInB.id }),
					(err: any) => {
						strictEqual(err.code, 'NO_SUCH_USER');
						return true;
					},
				);

				// 凍結解除後は再解決に成功し、解決したユーザーへのフォローも可能になる。
				const resolved = await resolveRemoteUser('a.test', alice.id, bob);
				strictEqual(resolved.username, aliceInB.username);

				await bob.client.request('following/create', { userId: resolved.id });
				await deliveryBarrier('b.test');

				const following = await bob.client.request('users/following', { userId: bob.id });
				strictEqual(following.length, 1);
			});

			// Alice からのフォローでリモートユーザーの存在を再確認する。
			test('Alice can follow Bob', async () => {
				await alice.client.request('following/create', { userId: bobInA.id });
				await deliveryBarrier('a.test');

				const bobFollowers = await bob.client.request('users/followers', { userId: bob.id });
				strictEqual(bobFollowers.length, 1);
				const renewedaliceInB = getAt(bobFollowers, 0).follower;
				assert(renewedaliceInB != null);
				assert(aliceInB.username === renewedaliceInB.username);
				assert(aliceInB.host === renewedaliceInB.host);

				const resolved = await resolveRemoteUser('a.test', alice.id, bob);
				strictEqual(resolved.id, renewedaliceInB.id);
			});
		});
	});
});
