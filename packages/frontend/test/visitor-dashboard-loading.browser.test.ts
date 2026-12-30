/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { nextTick } from 'vue';

// vi.mock の factory は、そのモジュールが初めて import されたときに動く。
const { loaded, api, clientOptions } = vi.hoisted(() => ({
	loaded: [] as string[],
	api: vi.fn(),
	clientOptions: { showActivitiesForVisitor: true },
}));
vi.mock('@/instance.js', async () => {
	const { meta } = await import('@/stories/fakes.js');
	return { instance: { ...meta(), clientOptions } };
});
vi.mock('@/features/chart/components/MkDataChart.vue', () => {
	loaded.push('chart');
	return {
		default: {
			props: ['height', 'loading'],
			template: `<div data-testid="chart" :style="{ height: height + 'px' }">{{ loading }}</div>`,
		},
	};
});
vi.mock('@/features/auth/components/MkSigninDialog.vue', () => {
	loaded.push('signin');
	return { default: { name: 'SigninDialog', template: '<div />' } };
});
vi.mock('@/features/auth/components/MkSignupDialog.vue', () => {
	loaded.push('signup');
	return { default: { name: 'SignupDialog', template: '<div />' } };
});
vi.mock('@/features/note/components/MkStreamingNotesTimeline.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@/utility/misskey-api.js', () => ({
	misskeyApi: api,
	misskeyApiGet: api,
	prepareMisskeyApiRequest: () => {
		throw new Error('Unexpected mutation');
	},
}));

import MkLazy from '@/components/global/MkLazy.vue';
import MkVisitorDashboard from '@/features/auth/components/MkVisitorDashboard.vue';
import { i18n } from '@/i18n.js';
import { popups } from '@/os.js';

beforeEach(() => {
	popups.value = [];
	api.mockReset();
	api.mockImplementation(async (endpoint: string) =>
		endpoint === 'stats' ? { originalUsersCount: 1, originalNotesCount: 1 } : { read: [1, 2, 3] },
	);
});

afterEach(() => {
	cleanup();
	document.body.style.paddingTop = '';
	window.scrollTo(0, 0);
	popups.value = [];
});

function renderDashboard(showActivitiesForVisitor: boolean) {
	clientOptions.showActivitiesForVisitor = showActivitiesForVisitor;
	return render(MkVisitorDashboard, {
		global: { components: { MkLazy }, stubs: { MkA: true, MkNumber: true } },
	});
}

async function settle() {
	for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
	await nextTick();
}

// 一度読んだモジュールは読み直されない。テストの順序に依存しないよう、読まない条件から順に 1 つの流れで確かめる。
test('グラフは画面に入ってから、ログインと登録のダイアログはボタンを押してから読む', async () => {
	// グラフを隠す設定では、グラフも数値も読まない。
	const hidden = renderDashboard(false);
	await settle();
	expect(loaded).toEqual([]);
	expect(api).not.toHaveBeenCalled();
	hidden.unmount();

	// グラフが画面の外にある間は、数値だけを先に取る。
	document.body.style.paddingTop = '3000px';
	const view = renderDashboard(true);
	await settle();
	expect(loaded).toEqual([]);
	expect(api).toHaveBeenCalledWith('charts/active-users', { limit: 30, span: 'day' });

	// 画面に入ると読み、読み込みの前後で高さが変わらない。
	const dashboard = view.container.firstElementChild!;
	// サーバーのアイコンも、読み込むと高さが変わる。グラフだけの変化を見るために、先に読み終える。
	await dashboard.querySelector('img')!.decode();
	const before = dashboard.getBoundingClientRect().height;
	dashboard.scrollIntoView({ block: 'end' });
	const chart = await view.findByTestId('chart');
	await vi.waitFor(() => expect(chart.textContent).toBe('false'));
	expect(loaded).toEqual(['chart']);
	expect(chart.getBoundingClientRect().height).toBe(240);
	expect(dashboard.getBoundingClientRect().height).toBe(before);

	for (const [module, label, component] of [
		['signin', 'login', 'SigninDialog'],
		['signup', 'joinThisServer', 'SignupDialog'],
	] as const) {
		expect(loaded).not.toContain(module);
		await fireEvent.click(view.getByRole('button', { name: i18n.ts[label] }));
		await vi.waitFor(() => expect((popups.value.at(-1)?.component as { name?: string }).name).toBe(component));
		expect(loaded).toContain(module);
		expect(popups.value.at(-1)!.props).toMatchObject({ autoSet: true });
	}
});
