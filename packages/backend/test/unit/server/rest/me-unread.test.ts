/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createAnnouncementInDatabase, updateAnnouncementInDatabase } from '@/core/announcement/announcement-store.js';
import { toXListId } from '@/core/notification/notification.js';
import { countUnreadNotifications } from '@/core/notification/unread-notifications.js';
import { createFollowRequestInDatabase } from '@/core/user/follow-request-store.js';
import { createMutingInDatabase } from '@/core/user/muting-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import type { AnnouncementInsert } from '@/db/schema/announcement.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiIReadAnnouncement } from '@/server/rest/announcement/announcements.js';
import { markAllApiNotificationsAsRead } from '@/server/rest/notification/notification.js';
import {
	acceptAllFollowRequests,
	createFollowRequestWithSideEffects,
	handleApiFollowingRequestsAccept,
	handleApiFollowingRequestsCancel,
	handleApiFollowingRequestsReject,
} from '@/server/rest/user/following.js';
import { packMeDetailed, packUserDetailed } from '@/server/rest/user/user.js';

let runtime: RuntimeDependencies;
let me: MiLocalUser;
let other: MiLocalUser;

async function createUser(profile: { mutedInstances?: string[] } = {}, isLocked = false): Promise<MiLocalUser> {
	const id = genId();
	return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
		user: { id, username: `u${id}`, usernameLower: `u${id}`, isLocked },
		profile: { userId: id, ...profile },
	})) as MiLocalUser;
}

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
});
afterAll(async () => {
	await runtime.dispose();
});
beforeEach(async () => {
	[me, other] = await Promise.all([createUser({}, true), createUser()]);
});

const pack = async (user = me) => await packMeDetailed(runtime, user, { includeSecrets: false });

describe('お知らせ', () => {
	const createdIds: string[] = [];

	const announce = async (values: Partial<AnnouncementInsert> = {}) => {
		const announcement = await createAnnouncementInDatabase(runtime.db, {
			id: genId(),
			title: 'title',
			text: 'text',
			userId: me.id,
			...values,
		});
		createdIds.push(announcement.id);
		return announcement;
	};

	// 全体向けのお知らせは、同じ DB を使うほかの検査にも届く。
	afterAll(async () => {
		await Promise.all(createdIds.map((id) => updateAnnouncementInDatabase(runtime.db, id, { isActive: false })));
	});

	const unreadIds = async (user = me) => {
		const { hasUnreadAnnouncement, unreadAnnouncements } = await pack(user);
		expect(hasUnreadAnnouncement).toBe(unreadAnnouncements.length > 0);
		return unreadAnnouncements.map(({ id }) => id).filter((id) => createdIds.includes(id));
	};

	test('自分に届いていて続いている未読だけを、新しい順に返す', async () => {
		const personal = await announce();
		const global = await announce({ userId: null, display: 'banner' });
		const scheduled = await announce({ autoArchiveAt: new Date(Date.now() + 60_000) });
		await announce({ autoArchiveAt: new Date(Date.now() - 1000) });
		await announce({ isActive: false });
		await announce({ silence: true });
		await announce({ userId: other.id });

		expect(await unreadIds()).toEqual([scheduled.id, global.id, personal.id]);
		expect((await pack()).unreadAnnouncements).toMatchObject([
			{ id: scheduled.id, forYou: true, isRead: false, isActive: true },
			{ id: global.id, forYou: false, display: 'banner' },
			{ id: personal.id, forYou: true },
		]);

		await handleApiIReadAnnouncement(runtime, me, { announcementId: global.id });
		expect(await unreadIds()).toEqual([scheduled.id, personal.id]);
	});

	test('今いる人向けのお知らせは、後から登録した人に出さない', async () => {
		const { id } = await announce({ userId: null, forExistingUsers: true });
		expect(await unreadIds()).toContain(id);
		expect(await unreadIds(await createUser())).not.toContain(id);
	});
});

describe('通知', () => {
	const PAST = 10_000;

	async function store(notification: Record<string, unknown>, ageMs = PAST) {
		const id = genId(Date.now() - ageMs);
		await runtime.redis.xadd(
			`notificationTimeline:${me.id}`,
			toXListId(id),
			'data',
			JSON.stringify({ id, createdAt: new Date().toISOString(), ...notification }),
		);
	}

	test('既読にした後の通知だけを数える', async () => {
		expect(await pack()).toMatchObject({ hasUnreadNotification: false, unreadNotificationsCount: 0 });
		await store({ type: 'login' });
		await store({ type: 'follow', notifierId: other.id });
		expect(await pack()).toMatchObject({ hasUnreadNotification: true, unreadNotificationsCount: 2 });

		await markAllApiNotificationsAsRead(runtime, me.id, false);
		expect(await pack()).toMatchObject({ hasUnreadNotification: false, unreadNotificationsCount: 0 });
		await store({ type: 'login' }, PAST / 2);
		expect(await pack()).toMatchObject({ hasUnreadNotification: true, unreadNotificationsCount: 1 });
	});

	test('一覧に出ない通知は数えない', async () => {
		await store({ type: 'login' });
		await store({ type: 'groupInvited', notifierId: other.id });
		await store({ type: 'follow', notifierId: genId() });
		await store({ type: 'follow', notifierId: other.id });
		await store({ type: 'receiveFollowRequest', notifierId: other.id });
		expect(await countUnreadNotifications(runtime, me.id)).toBe(2);

		await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: me.id });
		expect(await countUnreadNotifications(runtime, me.id)).toBe(3);

		await createMutingInDatabase(runtime.db, { id: genId(), muterId: me.id, muteeId: other.id });
		expect(await countUnreadNotifications(runtime, me.id)).toBe(1);
	});

	test('未読の知らせがこれから流れる通知は、二重に数えないよう含めない', async () => {
		await store({ type: 'login' }, 0);
		expect(await countUnreadNotifications(runtime, me.id)).toBe(0);
	});
});

test('未読のチャットがあるかを返す', async () => {
	const key = `newChatMessagesExists:${me.id}`;
	expect((await pack()).hasUnreadChatMessages).toBe(false);
	await runtime.redis.sadd(key, `user:${other.id}`);
	expect((await pack()).hasUnreadChatMessages).toBe(true);
	await runtime.redis.srem(key, `user:${other.id}`);
	expect((await pack()).hasUnreadChatMessages).toBe(false);
});

describe('届いたフォロー申請', () => {
	const publishMainStream = vi.fn();
	const deps = () => ({ ...runtime, publishMainStream });

	/** 本人の画面へ最後に知らせた印。 */
	const published = () =>
		publishMainStream.mock.calls
			.filter(([userId, type]) => userId === me.id && type === 'meUpdated')
			.map(([, , body]) => (body as { hasPendingReceivedFollowRequest: boolean }).hasPendingReceivedFollowRequest);

	beforeEach(async () => {
		publishMainStream.mockReset();
		await createFollowRequestWithSideEffects(deps(), other, me);
	});

	test('届くと、受け取った人だけに印が付き、画面にも知らせる', async () => {
		expect(published()).toEqual([true]);
		expect((await pack()).hasPendingReceivedFollowRequest).toBe(true);
		expect((await pack(other)).hasPendingReceivedFollowRequest).toBe(false);
	});

	test.each([
		['承認', async () => await handleApiFollowingRequestsAccept(deps(), me, { userId: other.id })],
		['拒否', async () => await handleApiFollowingRequestsReject(deps(), me, { userId: other.id })],
		['取り下げ', async () => await handleApiFollowingRequestsCancel(deps(), other, { userId: me.id })],
	])('%sすると印が消え、画面にも知らせる', async (_, answer) => {
		await answer();
		expect(published()).toEqual([true, false]);
		expect((await pack()).hasPendingReceivedFollowRequest).toBe(false);
	});

	test('ほかの申請が残っていれば、印も残る', async () => {
		await createFollowRequestWithSideEffects(deps(), await createUser(), me);
		await handleApiFollowingRequestsAccept(deps(), me, { userId: other.id });
		expect(published()).toEqual([true, true, true]);
	});

	test('申請がなければ、拒否しても知らせない', async () => {
		await handleApiFollowingRequestsReject(deps(), me, { userId: (await createUser()).id });
		expect(published()).toEqual([true]);
	});

	test('鍵を外したときの一括の承認では、最後に 1 回だけ知らせる', async () => {
		await createFollowRequestWithSideEffects(deps(), await createUser(), me);
		const { updateUserInDatabase } = await import('@/core/user/user-store.js');
		await updateUserInDatabase(runtime.db, me.id, { isLocked: false });
		await acceptAllFollowRequests(deps(), me);
		expect(published()).toEqual([true, true, false]);
	});
});

test('本人以外への応答には出さない', async () => {
	await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: me.id });
	const forOther = await packUserDetailed(runtime, me, other);
	for (const key of [
		'hasUnreadAnnouncement',
		'unreadAnnouncements',
		'hasUnreadNotification',
		'unreadNotificationsCount',
		'hasUnreadChatMessages',
		'hasPendingReceivedFollowRequest',
	]) {
		expect(forOther).not.toHaveProperty(key);
	}
	expect(await packMeDetailed(runtime, me, { includeSecrets: false, includeUnread: false })).toMatchObject({
		hasPendingReceivedFollowRequest: false,
	});
});
