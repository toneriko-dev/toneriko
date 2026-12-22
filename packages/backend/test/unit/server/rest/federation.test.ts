/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createInstanceInDatabase, listFederationInstancesFromDatabase } from '@/core/instance/instance-store.js';
import type { FederationInstancesSort } from '@/core/instance/instance-store.js';
import { createRoleInDatabase } from '@/core/role/role-store.js';
import { createFollowingInDatabase } from '@/core/user/following-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { roleAssignment } from '@/db/schema/role-assignment.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { createRedisClient, createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import {
	handleApiFederationFollowers,
	handleApiFederationFollowing,
	handleApiFederationShowInstance,
	tryLockFetchInstanceMetadata,
	unlockFetchInstanceMetadata,
} from '@/server/rest/activitypub/federation.js';

describe('federation metadata lock', () => {
	test('独立したクライアントのうち一方だけが取得でき、解除後は再取得できる', async () => {
		const config = loadConfig();
		const first = createRedisClient(config);
		const second = createRedisClient(config);
		const host = `mutex-${genId()}.example.test`;

		try {
			const results = await Promise.all([
				tryLockFetchInstanceMetadata({ redis: first }, host),
				tryLockFetchInstanceMetadata({ redis: second }, host),
			]);
			expect(results.filter((result) => result === null)).toHaveLength(1);
			// 取得したプロセスが解除前に落ちても、ロックは期限で消える。
			const ttl = await first.ttl(`fetchInstanceMetadata:mutex:v2:${host}`);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(30);
			expect(await tryLockFetchInstanceMetadata({ redis: first }, host)).not.toBeNull();
			expect(await tryLockFetchInstanceMetadata({ redis: second }, host)).not.toBeNull();

			await unlockFetchInstanceMetadata({ redis: first }, host);
			expect(await tryLockFetchInstanceMetadata({ redis: second }, host)).toBeNull();
		} finally {
			try {
				await unlockFetchInstanceMetadata({ redis: first }, host);
			} finally {
				first.disconnect();
				second.disconnect();
			}
		}
	});
});

describe('federation instances host lists', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	test('ブロック・サイレンスの絞り込みと表示は、ポートや下位ドメインが違っても同じホスト名を該当にする', async () => {
		const base = `listed-${genId()}.example`;
		const hosts = [`${base}:8443`, `sub.${base}:8443`];
		for (const host of hosts) {
			await createInstanceInDatabase(runtime.db, { id: genId(), host, firstRetrievedAt: new Date() });
		}
		const list = (filter: { blocked?: boolean; silenced?: boolean }) =>
			listFederationInstancesFromDatabase(runtime.db, {
				host: base,
				blockedHosts: [base],
				silencedHosts: [base],
				limit: 10,
				offset: 0,
				sort: null as unknown as FederationInstancesSort,
				...filter,
			}).then((rows) => rows.map((row) => row.host).sort());

		expect(await list({ blocked: true })).toEqual([...hosts].sort());
		expect(await list({ blocked: false })).toEqual([]);
		expect(await list({ silenced: true })).toEqual([...hosts].sort());
		expect(await list({ silenced: false })).toEqual([]);

		const deps = {
			...runtime,
			meta: { ...runtime.meta, blockedHosts: [base], silencedHosts: [base], mediaSilencedHosts: [base] },
		};
		const ported = await handleApiFederationShowInstance(deps, null, { host: hosts[0]! });
		expect(ported).toMatchObject({ isBlocked: true, isSilenced: true, isMediaSilenced: true });
		// メディアサイレンスは投稿・リアクション・ドライブでの適用と同じく下位ドメインを含めない。
		const subdomain = await handleApiFederationShowInstance(deps, null, { host: hosts[1]! });
		expect(subdomain).toMatchObject({ isBlocked: true, isSilenced: true, isMediaSilenced: false });
	});
});

describe('federation/followers と federation/following の公開範囲', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	async function createUser(
		host: string | null,
		profile: Partial<Pick<MiUserProfile, 'followersVisibility' | 'followingVisibility'>> = {},
	): Promise<MiUser> {
		const id = genId();
		return await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username: `ffhost${id}`, usernameLower: `ffhost${id}`, host },
			profile: { userId: id, ...profile },
		});
	}

	const follow = async (follower: MiUser, followee: MiUser) =>
		await createFollowingInDatabase(runtime.db, {
			id: genId(),
			followerId: follower.id,
			followerHost: follower.host,
			followeeId: followee.id,
			followeeHost: followee.host,
		});

	// もう一方の設定には逆の値を入れ、読む設定を取り違えると落ちるようにしている。
	test.each([
		['followers', 'followersVisibility', 'followingVisibility'],
		['following', 'followingVisibility', 'followersVisibility'],
	] as const)('%s は一覧の持ち主の公開範囲に従う', async (kind, setting, otherSetting) => {
		const host = `ffhost-${genId()}.example`;
		const [viewer, moderator, partner] = [await createUser(null), await createUser(null), await createUser(null)];
		await assignRole(moderator);
		const owners = {
			public: await createUser(host, { [setting]: 'public', [otherSetting]: 'private' }),
			followersOnly: await createUser(host, { [setting]: 'followers', [otherSetting]: 'public' }),
			followedByViewer: await createUser(host, { [setting]: 'followers', [otherSetting]: 'private' }),
			private: await createUser(host, { [setting]: 'private', [otherSetting]: 'public' }),
		};
		for (const owner of Object.values(owners)) {
			await (kind === 'followers' ? follow(partner, owner) : follow(owner, partner));
		}
		const viewerFollowing = await follow(viewer, owners.followedByViewer);

		const handler = kind === 'followers' ? handleApiFederationFollowers : handleApiFederationFollowing;
		const list = async (me: MiUser | null) => {
			const items = await handler(runtime, me as MiLocalUser | null, { host, limit: 100 });
			return items
				.filter((item) => item.id !== viewerFollowing.id)
				.map((item) => (kind === 'followers' ? item.followeeId : item.followerId))
				.sort();
		};
		const ids = (...names: (keyof typeof owners)[]) => names.map((name) => owners[name].id).sort();

		expect(await list(null)).toEqual(ids('public'));
		expect(await list(viewer)).toEqual(ids('public', 'followedByViewer'));
		expect(await list(owners.private)).toEqual(ids('public', 'private'));
		expect(await list(moderator)).toEqual(ids('public', 'followersOnly', 'followedByViewer', 'private'));
	});

	async function assignRole(user: MiUser): Promise<void> {
		const role = await createRoleInDatabase(runtime.db, {
			id: genId(),
			updatedAt: new Date(),
			lastUsedAt: new Date(),
			name: 'moderator',
			description: '',
			isModerator: true,
		} as Parameters<typeof createRoleInDatabase>[1]);
		await runtime.db.insert(roleAssignment).values({ id: genId(), userId: user.id, roleId: role.id });
	}
});
