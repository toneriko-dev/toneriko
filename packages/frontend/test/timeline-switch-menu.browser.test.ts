/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import type { MenuItem } from '@/types/menu.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import { DI } from '@/di.js';
import { i18n } from '@/i18n.js';
import { popups } from '@/os.js';
import { antennasCache, userListsCache } from '@/query/account-caches.js';
import AntennaTimeline from '@/pages/antenna-timeline.vue';
import UserListTimeline from '@/pages/user-list-timeline.vue';

const { misskeyApi } = vi.hoisted(() => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi,
}));
vi.mock('@/features/note/components/MkStreamingNotesTimeline.vue', () => ({ default: { template: '<div></div>' } }));

type MenuButton = Extract<MenuItem, { type?: 'button' }>;

const cases = [
	{
		name: 'antenna',
		page: AntennaTimeline,
		cache: antennasCache,
		props: (id: string) => ({ antennaId: id }),
		path: '/timeline/antenna/:antennaId',
		manage: { text: () => i18n.ts.manageAntennas, path: '/my/antennas' },
	},
	{
		name: 'list',
		page: UserListTimeline,
		cache: userListsCache,
		props: (id: string) => ({ listId: id }),
		path: '/timeline/list/:listId',
		manage: { text: () => i18n.ts.manageLists, path: '/my/lists' },
	},
];

describe.each(cases)('$name timeline switcher', ({ page, cache, props, path, manage }) => {
	const push = vi.fn();

	function renderPage() {
		return render(page as never, {
			props: props('a') as never,
			global: {
				components,
				directives,
				provide: { [DI.router as symbol]: { push } },
				stubs: {
					PageWithHeader: {
						props: ['actions'],
						template:
							'<div><button v-for="a in actions" :key="a.text" @click="a.handler"><i>{{ a.text }}</i></button></div>',
					},
				},
			},
		});
	}

	beforeEach(() => {
		push.mockReset();
		popups.value = [];
		misskeyApi.mockReset().mockResolvedValue({ id: 'a', name: 'A' });
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	test('marks the current one and moves to another in the same router', async () => {
		vi.spyOn(cache, 'fetch').mockResolvedValue([
			{ id: 'a', name: 'A' },
			{ id: 'b', name: 'B', hasUnreadNote: true },
		] as never);
		const result = renderPage();
		// 中のアイコンを押しても、メニューの基準はボタンになる。
		await fireEvent.click(result.getByText(i18n.ts.switch));
		const { items, anchorElement: anchor } = await vi.waitFor(() => {
			const menu = popups.value.find((popup) => 'items' in popup.props);
			expect(menu).toBeDefined();
			return menu!.props as { items: MenuButton[]; anchorElement: HTMLElement };
		});
		expect(anchor.tagName).toBe('BUTTON');
		expect(items[0]).toMatchObject({ text: 'A', active: true, indicate: false });
		expect(items[1]).toMatchObject({ text: 'B', active: false, indicate: true });

		items[1]!.action({} as PointerEvent);
		expect(push).toHaveBeenLastCalledWith(path, { params: props('b') });
		const last = items.at(-1)!;
		expect(last.text).toBe(manage.text());
		last.action({} as PointerEvent);
		expect(push).toHaveBeenLastCalledWith(manage.path);
	});

	test('can still switch when the current one cannot be loaded', async () => {
		misskeyApi.mockReset().mockReturnValue(new Promise(() => {}));
		const result = renderPage();
		expect(result.getByText(i18n.ts.switch)).toBeTruthy();
		expect(result.queryByText(i18n.ts.settings)).toBeNull();
	});

	test('tells the user when the choices cannot be loaded', async () => {
		vi.spyOn(cache, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
		const result = renderPage();
		await fireEvent.click(result.getByText(i18n.ts.switch));
		await vi.waitFor(() => expect(popups.value).toHaveLength(1));
		expect(popups.value[0]!.props).toMatchObject({ type: 'error', text: i18n.ts.serverIsDead });
	});
});
