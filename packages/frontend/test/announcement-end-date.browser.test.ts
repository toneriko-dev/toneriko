/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { nextTick, ref } from 'vue';
import './fixtures.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import { i18n } from '@/i18n.js';
import AdminAnnouncements from '@/pages/admin/announcements.vue';
import Announcement from '@/pages/announcement.vue';
import Announcements from '@/pages/announcements.vue';
import Banner from '@/ui/common/announcements.vue';
import '@/router.js';
import { toDatetimeLocalValue } from '@/utility/datetime-local.js';

const { me, misskeyApi, mutate, clock } = vi.hoisted(() => ({
	me: { id: 'me', policies: {}, unreadAnnouncements: [] as object[] },
	// 設定の読み込みも、取り込んだ時点で API を呼ぶ。
	misskeyApi: vi.fn<(endpoint: string, params: object) => Promise<unknown>>(async () => ({})),
	mutate: vi.fn<(endpoint: string, params: Record<string, unknown>) => Promise<unknown>>(),
	clock: { now: undefined as { value: number } | undefined },
}));
vi.mock('@/i.js', () => ({ $i: me, ensureSignin: () => me, iAmModerator: true }));
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi,
	prepareMisskeyApiRequest: (endpoint: string, params: Record<string, unknown>) => ({
		accountId: 'me',
		execute: () => mutate(endpoint, params),
	}),
}));
vi.mock('@/composables/useLowresTime.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/composables/useLowresTime.js')>()),
	useLowresTime: () => clock.now,
}));

const pageStub = { template: '<div><slot></slot></div>' };
const global = { components, directives: { ...directives, panel: {} }, stubs: { PageWithHeader: pageStub } };
const END = Date.now() + 60_000;
const announcement = {
	id: 'announcement',
	createdAt: new Date(0).toISOString(),
	updatedAt: null,
	title: 'title',
	text: 'text',
	imageUrl: null,
	icon: 'info',
	display: 'banner',
	needConfirmationToRead: false,
	forExistingUsers: false,
	silence: false,
	forYou: false,
	userId: null,
	isActive: true,
	autoArchiveAt: new Date(END).toISOString(),
	isRead: false,
	reactions: {},
	myReaction: null,
	reads: 0,
};

beforeEach(() => {
	clock.now = ref(END - 1);
	misskeyApi.mockReset();
	mutate.mockReset().mockResolvedValue({});
	me.unreadAnnouncements = [announcement];
});
afterEach(cleanup);

const hasReactionPicker = (container: Element) =>
	container.querySelector(`button[aria-label="${i18n.ts.reaction}"]`) != null;

test('一覧を開いたまま終了日時を過ぎると、リアクションと既読の操作が消える', async () => {
	misskeyApi.mockResolvedValue([announcement]);
	const { container } = render(Announcements, { global });
	await waitFor(() => expect(hasReactionPicker(container)).toBe(true));
	expect(container.textContent).toContain(i18n.ts.gotIt);

	clock.now!.value = END;
	await nextTick();
	expect(hasReactionPicker(container)).toBe(false);
	expect(container.textContent).not.toContain(i18n.ts.gotIt);
	expect(container.textContent).toContain('title');
});

test('お知らせを開いたまま終了日時を過ぎると、リアクションの操作が消える', async () => {
	misskeyApi.mockResolvedValue(announcement);
	const { container } = render(Announcement, { props: { announcementId: announcement.id }, global });
	await waitFor(() => expect(hasReactionPicker(container)).toBe(true));
	clock.now!.value = END;
	await nextTick();
	expect(hasReactionPicker(container)).toBe(false);
});

test('終了日時を過ぎると、上部の帯が消える', async () => {
	const { container } = render(Banner, { global });
	expect(container.querySelectorAll('a')).toHaveLength(1);
	clock.now!.value = END;
	await nextTick();
	expect(container.querySelectorAll('a')).toHaveLength(0);
});

/** 管理の画面でお知らせを開き、終了日時の欄と、文言でボタンを押す関数を返す。 */
async function openAdmin(target: object) {
	misskeyApi.mockResolvedValue([target]);
	const { container } = render(AdminAnnouncements, { global });
	await waitFor(() => expect(container.textContent).toContain('title'));
	await fireEvent.click(container.querySelector('[data-cy-folder-header]')!);
	const input = await waitFor(() => {
		const element = container.querySelector<HTMLInputElement>('input[type="datetime-local"]');
		assert(element != null);
		return element;
	});
	const press = async (label: string) => {
		const button = [...container.querySelectorAll('button')].find((element) => element.textContent?.includes(label));
		assert(button != null, label);
		await fireEvent.click(button);
		await waitFor(() => expect(mutate).toHaveBeenCalled());
		const params = mutate.mock.lastCall![1];
		mutate.mockClear();
		return params;
	};
	return { input, press };
}

test('管理の画面では手元の時間帯で入力し、変えていない終了日時は秒まで保つ', async () => {
	const { input, press } = await openAdmin(announcement);
	expect(input.value).toBe(toDatetimeLocalValue(END));
	expect(await press(i18n.ts.save)).toMatchObject({ autoArchiveAt: END });

	await fireEvent.update(input, '2100-01-02T03:04');
	expect(await press(i18n.ts.save)).toMatchObject({ autoArchiveAt: new Date(2100, 0, 2, 3, 4).getTime() });

	await fireEvent.update(input, '');
	const params = await press(i18n.ts.save);
	expect(params).toMatchObject({ autoArchiveAt: null });
	expect(params).not.toHaveProperty('autoArchiveAtInput');
});

test('終わったお知らせを戻すと、過ぎた終了日時だけを外す', async () => {
	const past = new Date(Date.now() - 60_000).toISOString();
	const ended = await openAdmin({ ...announcement, isActive: false, autoArchiveAt: past });
	expect(await ended.press(i18n.ts.unarchive)).toMatchObject({ isActive: true, autoArchiveAt: null });
	cleanup();
	const archived = await openAdmin({ ...announcement, isActive: false });
	expect(await archived.press(i18n.ts.unarchive)).toMatchObject({ isActive: true, autoArchiveAt: END });
});
