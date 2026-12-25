/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import './fixtures.js';
import { refreshCurrentAccount, updateCurrentAccountPartial } from '@/accounts.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import MkAnnouncementDialog from '@/features/announcement/components/MkAnnouncementDialog.vue';
import MkStreamingNotificationsTimeline from '@/features/notification/components/MkStreamingNotificationsTimeline.vue';
import { i18n } from '@/i18n.js';
import { popups } from '@/os.js';
import Announcement from '@/pages/announcement.vue';
import Announcements from '@/pages/announcements.vue';
import FollowRequests from '@/pages/follow-requests.vue';
import '@/router.js';

const { me, api } = vi.hoisted(() => {
	const me: Record<string, unknown> = {
		id: 'me',
		username: 'me',
		token: 'token',
		notesCount: 0,
		isLocked: true,
		policies: {},
	};
	// 設定などの保存先は、取り込んだ時点で選んでいるアカウントを確かめる。
	window.localStorage.setItem('account', JSON.stringify(me));
	return {
		me,
		// 設定の読み込みも、取り込んだ時点で API を呼ぶ。
		api: vi.fn<(endpoint: string, params: object) => Promise<unknown>>(async () => ({})),
	};
});
vi.mock('@/i.js', () => ({ $i: me, ensureSignin: () => me, iAmModerator: false, iAmAdmin: false }));
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi: api,
	prepareMisskeyApiRequest: (endpoint: string, params: object) => ({
		accountId: 'me',
		execute: async () => await api(endpoint, params),
	}),
}));
vi.mock('@/stream.js', () => {
	const connection = { on: () => {}, dispose: () => {}, send: () => {} };
	return { useStream: () => ({ ...connection, useChannel: () => connection }) };
});

const global = {
	components,
	directives: { ...directives, panel: {}, 'user-preview': {} },
	stubs: {
		PageWithHeader: { template: '<div><slot></slot></div>' },
		MkAvatar: true,
		MkUserName: true,
		MkLoading: true,
	},
};

const announcement = (id: string, autoArchiveAt: string | null = null) => ({
	id,
	createdAt: new Date(0).toISOString(),
	updatedAt: null,
	title: id,
	text: 'text',
	imageUrl: null,
	icon: 'info' as const,
	display: 'dialog' as const,
	needConfirmationToRead: false,
	silence: false,
	forYou: false,
	isActive: true,
	autoArchiveAt,
	isRead: false,
	reactions: {},
	myReaction: null,
});

beforeEach(() => {
	popups.value = [];
	api.mockReset().mockResolvedValue({});
	Object.assign(me, {
		hasUnreadAnnouncement: true,
		unreadAnnouncements: [announcement('a'), announcement('b')],
		hasPendingReceivedFollowRequest: true,
		hasUnreadNotification: true,
		unreadNotificationsCount: 3,
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

async function press(container: Element, label: string) {
	const button = await waitFor(() => {
		const element = [...container.querySelectorAll('button')].find((x) => x.textContent?.includes(label));
		assert(element != null && !element.disabled, label);
		return element;
	});
	await fireEvent.click(button);
}

const unread = () => ({
	marked: me['hasUnreadAnnouncement'],
	ids: (me['unreadAnnouncements'] as { id: string }[]).map(({ id }) => id),
});

test('お知らせをすべて読むと、メニューの印が消える', async () => {
	const dialog = render(MkAnnouncementDialog, {
		props: { announcement: announcement('a') },
		global: {
			...global,
			stubs: { MkModal: { template: '<div><slot></slot></div>', methods: { close() {} } }, Mfm: true },
		},
	});
	await press(dialog.container, i18n.ts.close);
	expect(unread()).toEqual({ marked: true, ids: ['b'] });
	dialog.unmount();

	api.mockResolvedValue([announcement('b')]);
	await press(render(Announcements, { global }).container, i18n.ts.gotIt);
	expect(unread()).toEqual({ marked: false, ids: [] });
});

test('残りの未読が終わったお知らせだけなら、印を消す', async () => {
	me['unreadAnnouncements'] = [announcement('a'), announcement('b', new Date(Date.now() - 1).toISOString())];
	api.mockResolvedValue(announcement('a'));
	await press(render(Announcement, { props: { announcementId: 'a' }, global }).container, i18n.ts.gotIt);
	await waitFor(() => expect(unread()).toEqual({ marked: false, ids: ['b'] }));
});

test('届いた申請に答えると、残りがなくなったときに印が消える', async () => {
	const user = (id: string) => ({ id, username: id, name: id, host: null });
	let requests = ['x', 'y'].map((id) => ({ id, follower: user(id), followee: user('me') }));
	api.mockImplementation(async (endpoint, params) => {
		if (endpoint === 'following/requests/list') return requests.map((request) => ({ ...request }));
		if (endpoint === 'following/requests/accept' || endpoint === 'following/requests/reject') {
			requests = requests.filter(({ id }) => id !== (params as { userId: string }).userId);
		}
		return {};
	});
	const { container } = render(FollowRequests, { global });
	await press(container, i18n.ts.accept);
	await waitFor(() => expect(container.querySelectorAll('.user')).toHaveLength(1));
	expect(me['hasPendingReceivedFollowRequest']).toBe(true);

	await press(container, i18n.ts.reject);
	const confirm = await waitFor(() => {
		const popup = popups.value.find(({ props }) => props['type'] === 'question');
		assert(popup != null);
		return popup;
	});
	(confirm.events['done'] as (result: object) => void)({ canceled: false });
	await waitFor(() => expect(me['hasPendingReceivedFollowRequest']).toBe(false));
});

test('通知の一覧を開くと、未読の印と数が消える', async () => {
	api.mockResolvedValue([{ id: 'n', createdAt: new Date().toISOString(), type: 'login' }]);
	render(MkStreamingNotificationsTimeline, { global: { ...global, stubs: { ...global.stubs, XNotification: true } } });
	await waitFor(() => expect(me).toMatchObject({ hasUnreadNotification: false, unreadNotificationsCount: 0 }));
});

test('通知の一覧を読み込めなければ、未読の印を残す', async () => {
	api.mockRejectedValue(new Error('failed'));
	render(MkStreamingNotificationsTimeline, { global });
	await waitFor(() => expect(api).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(me).toMatchObject({ hasUnreadNotification: true, unreadNotificationsCount: 3 });
});

const unreadNotifications = (count: number) => ({
	hasUnreadNotification: count > 0,
	unreadNotificationsCount: count,
});

test.each([
	{ name: '既読', changed: 0, received: 3 },
	{ name: '新着', changed: 1, received: 0 },
])('自分の情報の応答を待つ間に $name があれば、通知の数を戻さない', async ({ changed, received }) => {
	const response = Promise.withResolvers<Response>();
	vi.stubGlobal('fetch', async () => await response.promise);
	const refreshed = refreshCurrentAccount();
	updateCurrentAccountPartial(unreadNotifications(changed));
	const account = { ...me, ...unreadNotifications(received), name: 'new name', hasUnreadChatMessages: true };
	response.resolve(Response.json(account));
	await refreshed;
	expect(me).toMatchObject({ ...unreadNotifications(changed), name: 'new name', hasUnreadChatMessages: true });

	vi.stubGlobal('fetch', async () => Response.json({ ...me, ...unreadNotifications(5) }));
	await refreshCurrentAccount();
	expect(me).toMatchObject(unreadNotifications(5));
});

test('通知の一覧を読み込む間に届いた新着の印は、消さない', async () => {
	const response = Promise.withResolvers<object[]>();
	api.mockReturnValue(response.promise);
	const { container } = render(MkStreamingNotificationsTimeline, {
		global: { ...global, stubs: { ...global.stubs, XNotification: { template: '<p>loaded</p>' } } },
	});
	await waitFor(() => expect(api).toHaveBeenCalled());
	updateCurrentAccountPartial(unreadNotifications(0));
	updateCurrentAccountPartial(unreadNotifications(1));
	response.resolve([{ id: 'n', createdAt: new Date().toISOString(), type: 'login' }]);
	await waitFor(() => expect(container.textContent).toContain('loaded'));
	expect(me).toMatchObject(unreadNotifications(1));
});
