/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { createApp, defineComponent } from 'vue';
import './fixtures.js';
import { mainBoot } from '@/boot/main-boot.js';
import { popups } from '@/os.js';
import { store } from '@/store.js';

type Listener = (event: object) => void;

const { listeners, me, refresh } = vi.hoisted(() => ({
	listeners: new Map<string, Listener>(),
	me: { id: 'me', createdAt: new Date().toISOString(), policies: {}, unreadAnnouncements: [] as object[] },
	refresh: Promise.withResolvers<void>(),
}));
vi.mock('@/i.js', () => ({ $i: me, ensureSignin: () => me, iAmModerator: false, iAmAdmin: false }));
vi.mock('@/accounts.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/accounts.js')>()),
	updateCurrentAccountPartial: (values: object) => Object.assign(me, values),
}));
vi.mock('@/boot/common.js', () => ({
	common: async () => ({ isClientUpdated: false, accountRefreshed: refresh.promise }),
}));
vi.mock('@/boot/initialize-sw.js', () => ({ initializeSw: () => {} }));
vi.mock('@/features/emoji-picker/reaction-picker.js', () => ({ reactionPicker: { init: () => {} } }));
vi.mock('@/features/emoji-picker/emoji-picker.js', () => ({ emojiPicker: { init: () => {} } }));
vi.mock('@/stream.js', () => {
	const connect = (channel: string) => ({
		on: (type: string, listener: Listener) => listeners.set(`${channel}:${type}`, listener),
		useChannel: (name: string) => connect(name),
		send: () => {},
	});
	return { useStream: () => connect('broadcast') };
});

afterEach(() => {
	vi.useRealTimers();
	popups.value = [];
});

test('取り直した未読のダイアログを開き、遅れて届いた作成の知らせは、終了日時を過ぎていれば開かない', async () => {
	me.unreadAnnouncements = [{ id: 'cached', display: 'dialog', isActive: true, autoArchiveAt: null }];
	expect(store.realtimeMode).toBe(true);
	await mainBoot(createApp(defineComponent({ template: '<div></div>' })), () => {});

	// 手元に残っていた未読ではなく、取り直した未読だけを開く。
	const openedIds = () =>
		popups.value.flatMap(({ props }) => (props['announcement'] as { id: string } | undefined)?.id ?? []);
	expect(openedIds()).toEqual([]);
	me.unreadAnnouncements = [{ id: 'fresh', display: 'dialog', isActive: true, autoArchiveAt: null }];
	refresh.resolve();
	await vi.waitFor(() => expect(openedIds()).toEqual(['fresh']));

	const end = Date.now() + 60_000;
	const announcement = { id: 'a', display: 'dialog', isActive: true, autoArchiveAt: new Date(end).toISOString() };
	const opened = () =>
		popups.value.filter(({ props }) => (props['announcement'] as { id: string } | undefined)?.id === 'a').length;
	vi.useFakeTimers({ toFake: ['Date'] });
	for (const channel of ['broadcast', 'main']) {
		const receive = listeners.get(`${channel}:announcementCreated`)!;
		popups.value = [];
		vi.setSystemTime(end);
		receive({ announcement });
		expect(opened()).toBe(0);
		vi.setSystemTime(end - 1);
		receive({ announcement });
		expect(opened()).toBe(1);
	}
});

test('自分の情報の配信からは未読を取り込まず、未読の知らせで印を変える', async () => {
	await mainBoot(createApp(defineComponent({ template: '<div></div>' })), () => {});
	const none = {
		hasUnreadAnnouncement: false,
		unreadAnnouncements: [],
		hasUnreadChatMessages: false,
		hasUnreadNotification: false,
		unreadNotificationsCount: 0,
		hasPendingReceivedFollowRequest: false,
	};
	const unread = {
		...none,
		hasUnreadAnnouncement: true,
		unreadAnnouncements: [{ id: 'a' }],
		hasUnreadChatMessages: true,
	};
	Object.assign(me, none, unread);
	const receive = (type: string, body: object = {}) => listeners.get(`main:${type}`)!(body);

	receive('unreadNotification');
	receive('receiveFollowRequest');
	receive('meUpdated', { ...none, name: 'new name' });
	expect(me).toMatchObject({
		...unread,
		name: 'new name',
		hasUnreadNotification: true,
		unreadNotificationsCount: 1,
		hasPendingReceivedFollowRequest: true,
	});

	receive('readAllAnnouncements');
	receive('readAllNotifications');
	receive('meUpdated', { hasUnreadNotification: true, unreadNotificationsCount: 2 });
	expect(me).toMatchObject({ ...none, hasUnreadChatMessages: true, hasPendingReceivedFollowRequest: true });
});
