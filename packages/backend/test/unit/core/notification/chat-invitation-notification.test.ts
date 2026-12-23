/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import type { ChatDependencies } from '@/core/chat/chat-packing.js';
import { createChatRoomInDatabase, joinChatRoomFromInvitationInDatabase } from '@/core/chat/chat-room-store.js';
import type { NotificationsListDependencies } from '@/core/notification/notification-packing.js';
import { createNotifierNotification } from '@/core/notification/notifier-notification.js';
import { createFollowingInDatabase } from '@/core/user/following-store.js';
import { createMutingInDatabase } from '@/core/user/muting-store.js';
import { createUserListMembershipInDatabase } from '@/core/user/user-list-membership-store.js';
import { createUserListInDatabase } from '@/core/user/user-list-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiChatRoomsInvitationsCreate } from '@/server/rest/chat/chat.js';
import { handleApiINotifications, notificationsParamDef } from '@/server/rest/notification/notifications-list.js';
import { parseApiParams } from '@/server/rest/validation.js';
import { observeNotifications } from './notification-observer.js';

let runtime: RuntimeDependencies;
let observer: ReturnType<typeof observeNotifications>;

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
	observer = observeNotifications(runtime);
});
afterAll(async () => {
	await runtime.dispose();
});

async function invite(
	config: 'all' | 'never' | 'following' | 'list',
	options: { listed?: boolean; muted?: boolean; follows?: boolean } = {},
) {
	const listId = genId();
	const [owner, invitee] = await Promise.all([
		observer.createNotifiee({}),
		observer.createNotifiee({
			chatRoomInvitationReceived: (config === 'list'
				? { type: 'list', userListId: listId }
				: { type: config }) as NonNullable<MiUserProfile['notificationRecieveConfig']['follow']>,
		}),
	]);
	const room = await createChatRoomInDatabase(runtime.db, {
		id: genId(),
		name: '雑談',
		description: 'あ'.repeat(1024),
		ownerId: owner.id,
	});
	if (config === 'list') {
		await createUserListInDatabase(runtime.db, { id: listId, userId: invitee.id, name: 'list' });
		if (options.listed) {
			await createUserListMembershipInDatabase(runtime.db, {
				id: genId(),
				userId: owner.id,
				userListId: listId,
				userListUserId: invitee.id,
			});
		}
	}
	if (options.muted) {
		await createMutingInDatabase(runtime.db, { id: genId(), muterId: invitee.id, muteeId: owner.id });
	}
	if (options.follows) {
		await createFollowingInDatabase(runtime.db, { id: genId(), followerId: invitee.id, followeeId: owner.id });
	}
	const invitation = await handleApiChatRoomsInvitationsCreate(observer.deps as unknown as ChatDependencies, owner, {
		roomId: room.id,
		userId: invitee.id,
	});
	return { owner, invitee, room, invitation };
}

async function listed(user: MiLocalUser) {
	return await handleApiINotifications(
		observer.deps as unknown as NotificationsListDependencies,
		user,
		parseApiParams(notificationsParamDef, { markAsRead: false }),
	);
}

test('招待を受信設定とミュートに従い、一覧の API と同じ形で配信・Push・未読を 1 回ずつ出す', async () => {
	const [accepted, rejected] = await Promise.all([
		Promise.all([invite('all'), invite('list', { listed: true }), invite('following', { follows: true })]),
		Promise.all([invite('never'), invite('list'), invite('following'), invite('all', { muted: true })]),
	]);
	// 未読の知らせは保存から 2 秒後に出る。
	await delay(2500);

	for (const { owner, invitee, room, invitation } of accepted) {
		const [notification, ...rest] = await listed(invitee);
		expect(rest).toEqual([]);
		expect(notification).toMatchObject({
			type: 'chatRoomInvitationReceived',
			userId: owner.id,
			user: { id: owner.id },
			invitation: { id: invitation.id, room: { id: room.id, name: '雑談', invitationExists: true } },
		});
		expect(observer.streamed(invitee.id, 'notification')).toEqual([notification]);
		expect(observer.streamed(invitee.id, 'unreadNotification')).toEqual([notification]);

		const pushed = observer.pushed(invitee.id);
		expect(pushed).toMatchObject([
			{
				type: 'notification',
				body: {
					id: notification!['id'],
					type: 'chatRoomInvitationReceived',
					user: { id: owner.id },
					invitation: { roomId: room.id, room: { name: '雑談', owner: { id: owner.id } } },
				},
			},
		]);
		// Push サービスが受け付ける本文の上限。説明が最長のルームでも収まる。
		expect(pushed[0]!.bytes).toBeLessThanOrEqual(4096);
	}
	for (const { invitee } of rejected) {
		expect(await runtime.redis.xlen(`notificationTimeline:${invitee.id}`)).toBe(0);
		expect(observer.streamed(invitee.id, 'notification')).toEqual([]);
		expect(observer.streamed(invitee.id, 'unreadNotification')).toEqual([]);
		expect(observer.pushed(invitee.id)).toEqual([]);
	}

	// 参加すると招待が消え、一覧からも除かれる。
	const { invitee, room, invitation } = accepted[0]!;
	await joinChatRoomFromInvitationInDatabase(
		runtime.db,
		{ id: genId(), roomId: room.id, userId: invitee.id },
		invitation.id,
		50,
	);
	expect(await listed(invitee)).toEqual([]);
});

test('知らせる前に招待が消えていれば、中身の欠けた通知を配信も Push もしない', async () => {
	const [owner, invitee] = await Promise.all([observer.createNotifiee({}), observer.createNotifiee({})]);

	await createNotifierNotification(observer.deps as unknown as NotificationsListDependencies, invitee.id, owner, {
		type: 'chatRoomInvitationReceived',
		invitationId: genId(),
	});

	expect(await listed(invitee)).toEqual([]);
	expect(observer.streamed(invitee.id, 'notification')).toEqual([]);
	expect(observer.pushed(invitee.id)).toEqual([]);
});
