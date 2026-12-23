/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import type { NotificationsListDependencies } from '@/core/notification/notification-packing.js';
import { createFollowRequestInDatabase } from '@/core/user/follow-request-store.js';
import { createMutingInDatabase } from '@/core/user/muting-store.js';
import { createUserListMembershipInDatabase } from '@/core/user/user-list-membership-store.js';
import { createUserListInDatabase } from '@/core/user/user-list-store.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiINotifications, notificationsParamDef } from '@/server/rest/notification/notifications-list.js';
import { createFollowRequestWithSideEffects, insertFollowingWithSideEffects } from '@/server/rest/user/following.js';
import { parseApiParams } from '@/server/rest/validation.js';
import { observeNotifications } from './notification-observer.js';

type FollowingNotificationType = 'follow' | 'receiveFollowRequest' | 'followRequestAccepted';

let runtime: RuntimeDependencies;
let observer: ReturnType<typeof observeNotifications>;

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
	observer = observeNotifications(runtime);
});
afterAll(async () => {
	await runtime.dispose();
});

async function trigger(type: FollowingNotificationType, notifiee: MiUser, notifier: MiUser) {
	const { deps } = observer;
	if (type === 'receiveFollowRequest') {
		await createFollowRequestWithSideEffects(deps, notifier, notifiee);
		return;
	}
	const [follower, followee] = type === 'follow' ? [notifier, notifiee] : [notifiee, notifier];
	if (type === 'followRequestAccepted') {
		await createFollowRequestInDatabase(runtime.db, {
			id: genId(),
			followerId: follower.id,
			followeeId: followee.id,
		});
	}
	await insertFollowingWithSideEffects(deps, follower, followee, {
		followeeProfile: await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, followee.id),
		awaitNotification: true,
	});
}

async function listed(user: MiLocalUser) {
	return await handleApiINotifications(
		observer.deps as unknown as NotificationsListDependencies,
		user,
		parseApiParams(notificationsParamDef, { markAsRead: false }),
	);
}

describe.concurrent.each(['follow', 'receiveFollowRequest', 'followRequestAccepted'] as const)('%s の通知', (type) => {
	async function setUp(
		config: { type: 'all' | 'never' | 'list'; member?: boolean },
		options: { muted?: boolean; notifierHost?: string; mutedInstances?: string[] } = {},
	) {
		const notifierId = genId();
		const notifier = await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id: notifierId,
				username: `notifier${notifierId}`,
				usernameLower: `notifier${notifierId}`,
				...(options.notifierHost == null
					? {}
					: {
							host: options.notifierHost,
							uri: `https://${options.notifierHost}/users/${notifierId}`,
							inbox: `https://${options.notifierHost}/inbox`,
						}),
			},
			profile: { userId: notifierId, followedMessage: 'よろしく' },
		});
		const listId = genId();
		const receiveConfig = (
			config.type === 'list' ? { type: 'list', userListId: listId } : { type: config.type }
		) as NonNullable<MiUserProfile['notificationRecieveConfig']['follow']>;
		const notifiee = await observer.createNotifiee(
			{ [type]: receiveConfig },
			{ mutedInstances: options.mutedInstances ?? [] },
		);
		if (config.type === 'list') {
			await createUserListInDatabase(runtime.db, { id: listId, userId: notifiee.id, name: 'list' });
			if (config.member) {
				await createUserListMembershipInDatabase(runtime.db, {
					id: genId(),
					userId: notifier.id,
					userListId: listId,
					userListUserId: notifiee.id,
				});
			}
		}
		if (options.muted) {
			await createMutingInDatabase(runtime.db, { id: genId(), muterId: notifiee.id, muteeId: notifier.id });
		}
		await trigger(type, notifiee, notifier);
		return { notifiee, notifier };
	}

	test('受信設定とミュートに従い、一覧の API と同じ形で配信・Push・未読を 1 回ずつ出す', async () => {
		const [accepted, rejected] = await Promise.all([
			Promise.all([setUp({ type: 'all' }), setUp({ type: 'list', member: true })]),
			Promise.all([
				setUp({ type: 'never' }),
				setUp({ type: 'list', member: false }),
				setUp({ type: 'all' }, { muted: true }),
			]),
		]);
		// 未読の知らせは保存から 2 秒後に出る。
		await delay(2500);

		for (const { notifiee, notifier } of accepted) {
			const [notification, ...rest] = await listed(notifiee);
			expect(rest).toEqual([]);
			expect(notification).toMatchObject({
				type,
				userId: notifier.id,
				user: { id: notifier.id },
				...(type === 'followRequestAccepted' ? { message: 'よろしく' } : {}),
			});
			expect(observer.streamed(notifiee.id, 'notification')).toEqual([notification]);
			expect(observer.streamed(notifiee.id, 'unreadNotification')).toEqual([notification]);
			const pushed = observer.pushed(notifiee.id);
			expect(pushed.map((event) => event.type)).toEqual(['notification']);
			expect(pushed[0]!.body).toEqual(JSON.parse(JSON.stringify(notification)));
		}
		for (const { notifiee } of rejected) {
			expect(await listed(notifiee)).toEqual([]);
			expect(await runtime.redis.xlen(`notificationTimeline:${notifiee.id}`)).toBe(0);
			expect(observer.streamed(notifiee.id, 'notification')).toEqual([]);
			expect(observer.streamed(notifiee.id, 'unreadNotification')).toEqual([]);
			expect(observer.pushed(notifiee.id)).toEqual([]);
		}
	}, 15_000);

	test('ミュートしたサーバーの相手は、一覧に出ないので知らせも出さない', async () => {
		const { notifiee } = await setUp(
			{ type: 'all' },
			{ notifierHost: 'muted.example.test', mutedInstances: ['muted.example.test'] },
		);
		await delay(2500);

		expect(await listed(notifiee)).toEqual([]);
		expect(observer.streamed(notifiee.id, 'notification')).toEqual([]);
		expect(observer.streamed(notifiee.id, 'unreadNotification')).toEqual([]);
		expect(observer.pushed(notifiee.id)).toEqual([]);
	}, 15_000);
});
