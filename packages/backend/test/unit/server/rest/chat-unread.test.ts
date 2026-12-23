/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createChatApprovalInDatabase } from '@/core/chat/chat-approval-store.js';
import type { ChatDependencies } from '@/core/chat/chat-packing.js';
import { createChatRoomInDatabase, createChatRoomMembershipInDatabase } from '@/core/chat/chat-room-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import {
	handleApiChatHistory,
	handleApiChatMessagesCreateToRoom,
	handleApiChatMessagesCreateToUser,
	handleApiChatReadAll,
	handleApiChatRoomsLeave,
	handleApiChatRoomsMute,
	readRoomChatMessage,
} from '@/server/rest/chat/chat.js';

// 未読の知らせは送信から 3 秒後に出る。
const NOTIFY_DELAY = 3000;

let runtime: RuntimeDependencies;
let deps: ChatDependencies;
const notified: { userId: string; text: string }[] = [];

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
	deps = {
		...runtime,
		publishMainStream: (userId: string, type: string, body: { text: string }) => {
			if (type === 'newChatMessage') notified.push({ userId, text: body.text });
		},
	} as unknown as ChatDependencies;
});
afterAll(async () => {
	await runtime.dispose();
});

async function createUser(): Promise<MiLocalUser> {
	const id = genId();
	return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
		user: { id, username: `unread${id}`, usernameLower: `unread${id}` },
		profile: { userId: id },
	})) as MiLocalUser;
}

async function createRoom() {
	const [owner, member] = await Promise.all([createUser(), createUser()]);
	const room = await createChatRoomInDatabase(runtime.db, { id: genId(), name: 'unread', ownerId: owner.id });
	await createChatRoomMembershipInDatabase(runtime.db, { id: genId(), roomId: room.id, userId: member.id });
	return {
		owner,
		member,
		room,
		send: async (text: string, from = owner) =>
			await handleApiChatMessagesCreateToRoom(deps, from, { text, toRoomId: room.id }),
		mute: async (mute: boolean) => await handleApiChatRoomsMute(deps, member, { roomId: room.id, mute }),
		read: async () => await readRoomChatMessage(deps, member.id, room.id),
		isRead: async () => (await handleApiChatHistory(deps, member, { limit: 10, room: true }))[0]!.isRead,
		notifiedTexts: (user = member) => notified.filter(({ userId }) => userId === user.id).map(({ text }) => text),
	};
}

describe('ルームの未読の知らせ', () => {
	test.concurrent('ミュートしなければ、続けて届いた未読をそれぞれ知らせる', async () => {
		const { send, notifiedTexts } = await createRoom();
		await send('1');
		await send('2');
		await delay(NOTIFY_DELAY + 1000);
		// 知らせは送信ごとに独立して出るので、近い時刻のものの順番は決まらない。
		expect(notifiedTexts().toSorted()).toEqual(['1', '2']);
	});

	test.concurrent('古い未読を残してミュートすると、新着を知らせず、解除すると再び知らせる', async () => {
		const { send, mute, isRead, notifiedTexts } = await createRoom();
		await send('old');
		await delay(NOTIFY_DELAY + 1000);
		await mute(true);
		await send('muted');
		await delay(NOTIFY_DELAY + 1000);
		expect(notifiedTexts()).toEqual(['old']);
		expect(await isRead()).toBe(false);

		await mute(false);
		await send('unmuted');
		await delay(NOTIFY_DELAY + 1000);
		expect(notifiedTexts()).toEqual(['old', 'unmuted']);
	});

	test.concurrent('待つ間にミュートすると知らせず、ミュートできない作成者には知らせる', async () => {
		const { send, mute, owner, member, notifiedTexts } = await createRoom();
		await send('from owner');
		await send('from member', member);
		await mute(true);
		await delay(NOTIFY_DELAY + 1000);
		expect(notifiedTexts()).toEqual([]);
		expect(notifiedTexts(owner)).toEqual(['from member']);
	});

	test.concurrent('待つ間に退出すると知らせない', async () => {
		const { send, member, room, notifiedTexts } = await createRoom();
		await send('left');
		await handleApiChatRoomsLeave(deps, member, { roomId: room.id });
		await delay(NOTIFY_DELAY + 1000);
		expect(notifiedTexts()).toEqual([]);
	});

	test.concurrent('待つ間に既読にすると、その後に届いた分だけを知らせる', async () => {
		const { send, read, notifiedTexts } = await createRoom();
		await send('read');
		await read();
		await send('unread');
		await delay(NOTIFY_DELAY + 1000);
		expect(notifiedTexts()).toEqual(['unread']);
	});
});

test.concurrent('すべて既読は、ルームと相手ごとの未読も消し、待っている知らせを止める', async () => {
	const { send, member, isRead, notifiedTexts } = await createRoom();
	const sender = await createUser();
	await createChatApprovalInDatabase(runtime.db, { id: genId(), userId: member.id, otherId: sender.id });
	const isUserRead = async () => (await handleApiChatHistory(deps, member, { limit: 10, room: false }))[0]!.isRead;
	await send('room');
	await handleApiChatMessagesCreateToUser(deps, sender, { text: 'user', toUserId: member.id });
	expect([await isRead(), await isUserRead()]).toEqual([false, false]);

	await handleApiChatReadAll(deps, member);

	expect([await isRead(), await isUserRead()]).toEqual([true, true]);
	expect(await runtime.redis.exists(`newChatMessagesExists:${member.id}`)).toBe(0);
	await delay(NOTIFY_DELAY + 1000);
	expect(notifiedTexts()).toEqual([]);

	await send('new');
	expect([await isRead(), await isUserRead()]).toEqual([false, true]);
});
