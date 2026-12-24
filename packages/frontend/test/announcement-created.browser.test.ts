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

type Listener = (event: { announcement: object }) => void;

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, Listener>() }));
vi.mock('@/i.js', () => {
	const me = { id: 'me', createdAt: new Date().toISOString(), policies: {}, unreadAnnouncements: [] };
	return { $i: me, ensureSignin: () => me, iAmModerator: false, iAmAdmin: false };
});
vi.mock('@/boot/common.js', () => ({ common: async () => ({ isClientUpdated: false }) }));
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

test('遅れて届いた作成の知らせは、終了日時を過ぎていればダイアログを開かない', async () => {
	expect(store.realtimeMode).toBe(true);
	await mainBoot(createApp(defineComponent({ template: '<div></div>' })), () => {});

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
