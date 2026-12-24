/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { h, Suspense, toHandlers } from 'vue';
import './fixtures.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import { i18n } from '@/i18n.js';
import { popups } from '@/os.js';
import AdminUser from '@/pages/admin-user.vue';
import '@/router.js';
import { toDatetimeLocalValue } from '@/utility/datetime-local.js';

type Params = Record<string, unknown>;

// サーバーの代わりに、保存したお知らせを持つ。
const { server, call } = vi.hoisted(() => {
	const server: { announcements: Record<string, unknown>[] } = { announcements: [] };
	const user = { id: 'user', username: 'user', host: null, name: null, emojis: {}, avatarDecorations: [], roles: [] };
	const call = async (endpoint: string, params: Record<string, unknown>): Promise<unknown> => {
		switch (endpoint) {
			case 'users/show':
				return user;
			case 'admin/show-user':
				return {
					isModerator: false,
					isSilenced: false,
					isSuspended: false,
					moderationNote: '',
					roles: [],
					policies: {},
				};
			case 'admin/announcements/list':
				return server.announcements.map((announcement) => ({ ...announcement }));
			case 'admin/announcements/create':
				server.announcements.unshift({ ...params, id: 'created', isActive: true, reads: 0, autoArchiveAt: null });
				return server.announcements[0];
			case 'admin/announcements/update': {
				const { autoArchiveAt, ...rest } = params;
				Object.assign(
					server.announcements.find(({ id }) => id === params['id'])!,
					rest,
					{
						autoArchiveAt: autoArchiveAt == null ? null : new Date(autoArchiveAt as number).toISOString(),
					},
				);
				return {};
			}
			case 'admin/announcements/delete':
				server.announcements = server.announcements.filter(({ id }) => id !== params['id']);
				return {};
			default:
				return {};
		}
	};
	return { server, call };
});
vi.mock('@/i.js', () => {
	const me = { id: 'me', policies: {} };
	return { $i: me, ensureSignin: () => me, iAmModerator: true, iAmAdmin: false };
});
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi: async (endpoint: string, params: Params = {}) => await call(endpoint, params),
	prepareMisskeyApiRequest: (endpoint: string, params: Params) => ({
		accountId: 'me',
		execute: async () => await call(endpoint, params),
	}),
}));

const windowStub = { template: '<div class="editor"><slot></slot></div>', methods: { close() {} } };
const global = {
	components,
	directives: { ...directives, panel: {} },
	stubs: { PageWithHeader: { template: '<div><slot></slot></div>' }, MkWindow: windowStub },
};

beforeEach(() => {
	popups.value = [];
	server.announcements = [
		{
			id: 'announcement',
			title: 'title',
			text: 'text',
			icon: 'info',
			display: 'dialog',
			needConfirmationToRead: false,
			isActive: true,
			autoArchiveAt: null,
			reads: 0,
		},
	];
});
afterEach(cleanup);

async function openPage() {
	// testing-library は外側の要素を除くので、Suspense の描画先になる要素を残す。
	const { container } = render(
		{
			render: () =>
				h('div', [h(Suspense, null, { default: () => h(AdminUser, { userId: 'user', initialTab: 'announcements' }) })]),
		},
		{ global },
	);
	await waitFor(() => expect(container.textContent).toContain('title'));
	return container;
}

const findByText = (root: Element, selector: string, text: string) =>
	[...root.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.trim() === text);

const titleInput = (editor: Element) => editor.querySelector('input:not([type])')!;

/** 開いた編集画面を描画し、edit で書き換えてから label のボタンを押して、閉じるまでを行う。 */
async function submitEditor(label: string, edit: (editor: Element) => Promise<void> = async () => {}) {
	const editor = await waitFor(() => {
		const popup = popups.value.find(({ props }) => 'user' in props);
		assert(popup != null);
		return popup;
	});
	const { container, unmount } = render(
		{ render: () => h(editor.component, { ...editor.props, ...toHandlers(editor.events) }) },
		{ global },
	);
	await edit(container);
	const button = findByText(container, 'button', label);
	assert(button != null, label);
	await fireEvent.click(button);
	return { unmount };
}

test('読み直さずに続けて編集しても、終了日時が残る', async () => {
	const container = await openPage();
	const end = '2100-01-02T03:04';
	const open = async (title: string) => {
		popups.value = [];
		const item = await waitFor(() => {
			const element = findByText(container, 'span', title);
			assert(element != null);
			return element;
		});
		await fireEvent.click(item);
	};

	await open('title');
	const first = await submitEditor(i18n.ts.update, async (editor) => {
		await fireEvent.update(editor.querySelector('input[type="datetime-local"]')!, end);
		await fireEvent.update(titleInput(editor), 'edited');
	});
	await waitFor(() => expect(container.textContent).toContain('edited'));
	first.unmount();

	await open('edited');
	await submitEditor(i18n.ts.update, async (editor) => {
		expect(editor.querySelector<HTMLInputElement>('input[type="datetime-local"]')!.value).toBe(end);
		await fireEvent.update(editor.querySelector('textarea')!, 'edited text');
	});
	await waitFor(() => expect(server.announcements[0]).toMatchObject({ text: 'edited text' }));
	expect(toDatetimeLocalValue(server.announcements[0]!['autoArchiveAt'] as string)).toBe(end);
});

test('作成したお知らせが一覧に出て、消したお知らせは一覧から消える', async () => {
	const container = await openPage();
	await fireEvent.click(findByText(container, 'button', i18n.ts.createNew)!);
	const created = await submitEditor(i18n.ts.create, async (editor) => {
		await fireEvent.update(titleInput(editor), 'new title');
	});
	await waitFor(() => expect(findByText(container, 'span', 'new title')).toBeDefined());
	created.unmount();

	popups.value = [];
	await fireEvent.click(findByText(container, 'span', 'title')!);
	await submitEditor(i18n.ts.delete);
	const confirm = await waitFor(() => {
		const popup = popups.value.find(({ props }) => props['type'] === 'warning');
		assert(popup != null);
		return popup;
	});
	(confirm.events['done'] as (result: object) => void)({ canceled: false });
	await waitFor(() => {
		expect(findByText(container, 'span', 'new title')).toBeDefined();
		expect(findByText(container, 'span', 'title')).toBeUndefined();
	});
});
