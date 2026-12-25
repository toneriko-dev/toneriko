/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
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
import { handleApiI } from '@/server/rest/account/i.js';
import { handleApiIReadAnnouncement } from '@/server/rest/announcement/announcements.js';
import { handleApiINotifications, notificationsParamDef } from '@/server/rest/notification/notifications-list.js';
import { parseApiParams } from '@/server/rest/validation.js';
import { markAllApiNotificationsAsRead } from '@/server/rest/notification/notification.js';
import { handleApiFollowingRequestsReject } from '@/server/rest/user/following.js';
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

const pack = async (user = me, deps = runtime) => await handleApiI(deps, user, null);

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
		// 同じ相手がほかの人へ送った申請は、自分に届いた申請とは関係がない。
		const another = await createUser();
		await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: another.id });
		expect(await countUnreadNotifications(runtime, me.id)).toBe(2);
		const list = await handleApiINotifications(
			runtime,
			me,
			parseApiParams(notificationsParamDef, { markAsRead: false }),
		);
		expect(list.map(({ type }) => type).toSorted()).toEqual(['follow', 'login']);

		await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: me.id });
		expect(await countUnreadNotifications(runtime, me.id)).toBe(3);

		await createMutingInDatabase(runtime.db, { id: genId(), muterId: me.id, muteeId: other.id });
		expect(await countUnreadNotifications(runtime, me.id)).toBe(1);
	});

	test('壊れた通知があっても、ほかの通知を数える', async () => {
		await store({ type: 'login' });
		for (const data of ['{', 'null']) {
			await runtime.redis.xadd(`notificationTimeline:${me.id}`, toXListId(genId(Date.now() - PAST / 2)), 'data', data);
		}
		expect(await pack()).toMatchObject({ hasUnreadNotification: true, unreadNotificationsCount: 1 });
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

test('フォロー申請が届いているかを返し、答えると消える', async () => {
	await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: me.id });
	expect((await pack()).hasPendingReceivedFollowRequest).toBe(true);
	expect((await pack(other)).hasPendingReceivedFollowRequest).toBe(false);
	await handleApiFollowingRequestsReject(runtime, me, { userId: other.id });
	expect((await pack()).hasPendingReceivedFollowRequest).toBe(false);
});

test('Valkey を読めなければ、その項目だけを無いものとして返す', async () => {
	await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: me.id });
	const fail = async () => await Promise.reject(new Error('Command timed out'));
	const redis = Object.assign(Object.create(runtime.redis), { get: fail, xrange: fail, exists: fail });
	expect(await pack(me, { ...runtime, redis })).toMatchObject({
		id: me.id,
		hasUnreadNotification: false,
		unreadNotificationsCount: 0,
		hasUnreadChatMessages: false,
		hasPendingReceivedFollowRequest: true,
	});
});

test('`i` のほかの応答では、自分の情報でも未読を返さない', async () => {
	await createFollowRequestInDatabase(runtime.db, { id: genId(), followerId: other.id, followeeId: me.id });
	await runtime.redis.sadd(`newChatMessagesExists:${me.id}`, `user:${other.id}`);
	for (const packed of [
		await packUserDetailed(runtime, me, me),
		await packMeDetailed(runtime, me, { includeSecrets: true }),
	]) {
		expect(packed).toMatchObject({ hasPendingReceivedFollowRequest: false, hasUnreadChatMessages: false });
	}
	expect(await packUserDetailed(runtime, me, other)).not.toHaveProperty('hasPendingReceivedFollowRequest');
	await runtime.redis.del(`newChatMessagesExists:${me.id}`);
});
