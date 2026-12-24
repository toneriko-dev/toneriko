/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { nextTick } from 'vue';
import './fixtures.js';
import { searchIndexes } from 'search-index:settings';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import MkFollowButton from '@/features/user/components/MkFollowButton.vue';
import { i18n } from '@/i18n.js';
import { popups } from '@/os.js';
import Privacy from '@/pages/settings/privacy.vue';

const { me, misskeyApi, listeners } = vi.hoisted(() => ({
	me: {
		id: 'me',
		policies: {},
		isLocked: false,
		autoAcceptFollowed: true,
		noCrawle: false,
		preventAiLearning: false,
		isExplorable: true,
		hideOnlineStatus: false,
		publicReactions: true,
		followingVisibility: 'public',
		followersVisibility: 'public',
		chatScope: 'mutual',
		followApprovalLocalSeconds: null as number | null,
		followApprovalRemoteSeconds: null as number | null,
	},
	// 設定の読み込みも、取り込んだ時点で API を呼ぶ。
	misskeyApi: vi.fn<(endpoint: string, params: object) => Promise<unknown>>(async () => ({})),
	listeners: new Map<string, (user: object) => void>(),
}));
vi.mock('@/i.js', () => ({ $i: me, ensureSignin: () => me, iAmModerator: false }));
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi,
}));
vi.mock('@/features/auth/please-login.js', () => ({ pleaseLogin: async () => true }));
vi.mock('@/stream.js', () => ({
	useStream: () => ({
		useChannel: () => ({
			on: (type: string, listener: (user: object) => void) => listeners.set(type, listener),
			dispose: () => {},
		}),
	}),
}));

const global = { components, directives: { ...directives, panel: {} } };

beforeEach(() => {
	misskeyApi.mockReset().mockResolvedValue({});
	popups.value = [];
	Object.assign(me, { isLocked: false, followApprovalLocalSeconds: null, followApprovalRemoteSeconds: null });
});
afterEach(cleanup);

/** 見出しが label の選択欄を開き、選択肢の一覧を返す。 */
async function openSelect(container: Element, label: string) {
	const heading = [...container.querySelectorAll('*')].findLast((element) => element.textContent?.trim() === label);
	const field = heading?.closest('[class*="root"], div')?.parentElement?.querySelector('select, [tabindex]');
	assert(field != null, label);
	await fireEvent.mouseDown(field);
	return await waitFor(() => {
		const items = popups.value.map(({ props }) => props['items']).find(Array.isArray);
		assert(items != null);
		return items as { text: string; action: () => void }[];
	});
}

test('選んだ期間を保存し、フォロー中の相手を自動で承認する設定を使えるようにする', async () => {
	const { container } = render(Privacy, { global });
	const autoAccept = [...container.querySelectorAll('[inert]')].find((element) =>
		element.textContent?.includes(i18n.ts.autoAcceptFollowed),
	);
	assert(autoAccept != null);

	const items = await openSelect(container, i18n.ts.followApprovalRemote);
	expect(items.map(({ text }) => text)).toEqual([
		i18n.ts.off,
		i18n.ts.oneHour,
		i18n.ts.oneDay,
		i18n.ts.threeDays,
		i18n.ts.oneWeek,
		i18n.ts.oneMonth,
	]);
	items.find(({ text }) => text === i18n.ts.oneWeek)!.action();
	await waitFor(() =>
		expect(misskeyApi).toHaveBeenCalledWith(
			'i/update',
			expect.objectContaining({ followApprovalLocalSeconds: null, followApprovalRemoteSeconds: 604_800 }),
		),
	);
	expect(autoAccept.hasAttribute('inert')).toBe(false);
});

test('選択肢に無い期間も、ほかの設定の保存で変えない', async () => {
	me.followApprovalLocalSeconds = 7200;
	const { container } = render(Privacy, { global });
	const items = await openSelect(container, i18n.ts.followApprovalLocal);
	expect(items.at(-1)!.text).toBe(i18n.ts.custom);
	await fireEvent.click(container.querySelector('input[type="checkbox"]')!);
	await waitFor(() =>
		expect(misskeyApi).toHaveBeenCalledWith('i/update', expect.objectContaining({ followApprovalLocalSeconds: 7200 })),
	);
});

test('設定の検索に、見出しと説明が入っている', () => {
	const index = JSON.stringify(searchIndexes);
	for (const text of [
		i18n.ts.followApprovalLocal,
		i18n.ts.followApprovalLocalDescription,
		i18n.ts.followApprovalRemote,
		i18n.ts.followApprovalRemoteDescription,
	]) {
		expect(index).toContain(text);
	}
});

test('鍵の無いローカルの相手への申請は、許可待ちと表示する', async () => {
	const user = { id: 'other', username: 'other', host: null, isLocked: false, isFollowing: false };
	const { container } = render(MkFollowButton, { props: { user: user as never, full: true }, global });
	const button = container.querySelector('button')!;
	await fireEvent.click(button);
	await waitFor(() => expect(button.textContent).toContain(i18n.ts.followRequestPending));
	listeners.get('follow')!({ ...user, isFollowing: true, hasPendingFollowRequestFromYou: false });
	await nextTick();
	expect(button.textContent).toContain(i18n.ts.youFollowing);
});

test('成立の知らせが応答より先に届いても、フォロー中と表示する', async () => {
	const user = { id: 'other', username: 'other', host: null, isLocked: false, isFollowing: false };
	misskeyApi.mockImplementation(async () => {
		listeners.get('follow')!({ ...user, isFollowing: true, hasPendingFollowRequestFromYou: false });
		return {};
	});
	const { container } = render(MkFollowButton, { props: { user: user as never, full: true }, global });
	const button = container.querySelector('button')!;
	await fireEvent.click(button);
	await waitFor(() => expect(button.textContent).toContain(i18n.ts.youFollowing));
});
