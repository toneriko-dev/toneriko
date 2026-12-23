/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { PushNotificationDataMap } from '@/types.js';
import { createEmptyNotification, createNotification } from '@/scripts/create-notification.js';

vi.mock('@/scripts/get-account-from-id.js', () => ({ getAccountFromId: vi.fn() }));
vi.mock('@/scripts/operations.js', () => ({ cli: { request: vi.fn() } }));
vi.mock('@/scripts/lang.js', () => ({
	swLang: {
		i18n: Promise.resolve({
			ts: {
				markAllAsRead: 'すべて既読にする',
				notificationSettings: '通知の設定',
				_notification: { chatRoomInvitationReceived: '招待されました', testNotification: '通知テスト' },
			},
		}),
	},
}));

type Shown = { title: string; tag: string | undefined; options: NotificationOptions; close: () => void };

let shown: Shown[];
let counts: number[];
const show = (title: string, options: NotificationOptions = {}) => {
	const notification: Shown = {
		title,
		tag: options.tag,
		options,
		close: () => {
			shown = shown.filter((other) => other !== notification);
			counts.push(shown.length);
		},
	};
	shown = [...shown.filter((other) => options.tag == null || other.tag !== options.tag), notification];
	counts.push(shown.length);
};
const showNotification = vi.fn(async (title: string, options?: NotificationOptions) => show(title, options));

beforeEach(() => {
	shown = [];
	counts = [];
	vi.useFakeTimers();
	vi.stubGlobal('origin', 'https://example.test');
	vi.stubGlobal('registration', {
		showNotification,
		getNotifications: async ({ tag }: { tag?: string } = {}) => shown.filter((n) => tag == null || n.tag === tag),
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function push(body: unknown) {
	return { type: 'notification', body, userId: 'me', dateTime: Date.now() } as PushNotificationDataMap['notification'];
}

async function settle(display: Promise<void>) {
	await vi.runAllTimersAsync();
	await display;
}

test('ルームへの招待を、招待の内容で表示する', async () => {
	const data = push({
		type: 'chatRoomInvitationReceived',
		invitation: { roomId: 'room', room: { name: '雑談', owner: { avatarUrl: 'https://example.test/a.png' } } },
	});

	await settle(createNotification(data));

	expect(shown).toMatchObject([
		{
			title: '招待されました',
			options: { body: '雑談', icon: 'https://example.test/a.png', data },
		},
	]);
});

test('本物の通知を表示した後に、残っている汎用の通知だけを閉じ、表示を 0 件にしない', async () => {
	await settle(createEmptyNotification());
	expect(shown.map((n) => n.tag)).toEqual(['read_notification']);

	await settle(createNotification(push({ type: 'test' })));
	expect(shown.map((n) => n.title)).toEqual(['通知テスト']);

	show('アンテナ', { tag: 'antenna:a' });
	await settle(createEmptyNotification());
	await settle(createNotification(push({ type: 'test' })));
	expect(shown.map((n) => n.title)).toEqual(['通知テスト', 'アンテナ', '通知テスト']);
	expect(Math.min(...counts)).toBeGreaterThan(0);
});

test('続けて届いた通知の表示が終わるまで、汎用の通知を閉じない', async () => {
	await settle(createEmptyNotification());
	const first = createNotification(push({ type: 'test' }));
	await vi.advanceTimersByTimeAsync(900);
	const second = createNotification(push({ type: 'test' }));
	await vi.advanceTimersByTimeAsync(200);
	await first;
	expect(shown.map((n) => n.title)).toContain('example.test');

	await settle(second);
	expect(shown.map((n) => n.title)).toEqual(['通知テスト', '通知テスト']);
});

test('本物の通知が先に閉じられ、汎用の通知だけになったら閉じない', async () => {
	const display = createNotification(push({ type: 'test' }));
	await vi.advanceTimersByTimeAsync(500);
	show('example.test', { tag: 'read_notification' });
	shown.find((n) => n.tag == null)!.close();

	await settle(display);

	expect(shown.map((n) => n.title)).toEqual(['example.test']);
});

test('本物の通知を表示できなければ、汎用の通知を閉じない', async () => {
	show('example.test', { tag: 'read_notification' });
	showNotification.mockRejectedValueOnce(new Error('denied'));

	await expect(createNotification(push({ type: 'test' }))).rejects.toThrow('denied');
	await vi.runAllTimersAsync();

	expect(shown.map((n) => n.title)).toEqual(['example.test']);
});

test('汎用の通知を出した後は、ブラウザが自動で出した通知だけを閉じる', async () => {
	show('自動の通知', { tag: 'user_visible_auto_notification' });

	await settle(createEmptyNotification());

	expect(shown.map((n) => n.tag)).toEqual(['read_notification']);
});
