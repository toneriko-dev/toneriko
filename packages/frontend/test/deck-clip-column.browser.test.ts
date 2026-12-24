/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/vue';
import { h } from 'vue';
import type { IPaginator } from '@/utility/paginator.js';
import './fixtures.js';
import { components } from '@/components/index.js';
import MkPagination from '@/components/layout/MkPagination.vue';
import { directives } from '@/directives/index.js';
import { popups } from '@/os.js';
import ClipColumn from '@/ui/deck/clip-column.vue';

const { misskeyApi, updateColumn } = vi.hoisted(() => ({
	// 設定の読み込みも、取り込んだ時点で API を呼ぶ。
	misskeyApi: vi.fn<(endpoint: string, params: { clipId: string }) => Promise<unknown>>(async () => ({})),
	updateColumn: vi.fn(),
}));
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi,
}));
vi.mock('@/deck.js', () => ({ updateColumn }));
vi.mock('@/i.js', () => ({ $i: { id: 'me' } }));
vi.mock('@/ui/deck/column.vue', () => ({
	default: {
		props: { refresher: Function },
		template: '<div><button data-reload @click="refresher()"></button><slot></slot></div>',
	},
}));
// 取得と取り消しは本物の MkPagination と Paginator に任せ、ノートは ID だけを表示する。
vi.mock('@/features/note/components/MkNotesTimeline.vue', () => ({
	default: {
		props: ['paginator'],
		setup: (props: { paginator: IPaginator<{ id: string }> }) => () =>
			h(
				MkPagination as never,
				{ paginator: props.paginator },
				{
					default: ({ items }: { items: { id: string }[] }) =>
						h('p', { 'data-notes': '' }, items.map((item) => item.id).join()),
				},
			),
	},
}));

const column = (clipId?: string) => ({
	id: 'column',
	type: 'clip' as const,
	name: null,
	width: 300,
	...(clipId == null ? {} : { clipId }),
});
const clip = (id: string, userId = 'me') => ({ id, userId, name: `name-${id}` });

function renderColumn(clipId?: string) {
	return render(ClipColumn, {
		props: { column: column(clipId), isStacked: false },
		global: { components, directives },
	});
}
const shownNotes = (container: Element) => container.querySelector('[data-notes]')?.textContent;
const notesCalls = () => misskeyApi.mock.calls.filter(([endpoint]) => endpoint === 'clips/notes');

beforeEach(() => {
	misskeyApi.mockReset();
	updateColumn.mockReset();
});
afterEach(cleanup);

test('すばやく切り替えたとき、後から届いた前のクリップの結果で上書きしない', async () => {
	const lateNotes = Promise.withResolvers<unknown>();
	const lateClip = Promise.withResolvers<unknown>();
	misskeyApi.mockImplementation((endpoint: string, { clipId }: { clipId: string }) => {
		if (clipId === 'a') return endpoint === 'clips/show' ? lateClip.promise : lateNotes.promise;
		return Promise.resolve(endpoint === 'clips/show' ? clip(clipId) : [{ id: `note-${clipId}` }]);
	});
	const { container, rerender } = renderColumn('a');
	await rerender({ column: column('b') });
	await waitFor(() => expect(shownNotes(container)).toBe('note-b'));

	lateNotes.resolve([{ id: 'note-a' }]);
	lateClip.resolve(clip('a'));
	await new Promise((resolve) => window.setTimeout(resolve, 50));
	expect(shownNotes(container)).toBe('note-b');
	expect(updateColumn.mock.calls).toEqual([['column', { timelineNameCache: 'name-b' }]]);
});

test('更新の操作をしたときだけ読み直す', async () => {
	misskeyApi.mockImplementation(async (endpoint: string) => (endpoint === 'clips/show' ? clip('a') : [{ id: 'note' }]));
	const { container } = renderColumn('a');
	await waitFor(() => expect(shownNotes(container)).toBe('note'));
	expect(notesCalls()).toHaveLength(1);
	container.querySelector<HTMLButtonElement>('[data-reload]')!.click();
	await waitFor(() => expect(notesCalls()).toHaveLength(2));
});

test('自分のクリップと、お気に入りに入れたほかの人のクリップから選べる', async () => {
	misskeyApi.mockImplementation(async (endpoint: string) =>
		endpoint === 'clips/list' ? [clip('mine')] : [clip('mine'), clip('theirs', 'other')],
	);
	renderColumn();
	await waitFor(() => expect(popups.value).toHaveLength(1));

	const { props, events } = popups.value[0] as unknown as {
		props: { select: { items: { type?: string; items: { value: string }[] }[] } };
		events: { done: (result: unknown) => void };
	};
	const groups = props.select.items.filter((item) => item?.type === 'group');
	expect(groups.map((group) => group.items.map((item) => item.value))).toEqual([['mine'], ['theirs']]);

	events.done({ canceled: false, result: 'theirs' });
	await waitFor(() => expect(updateColumn).toHaveBeenCalled());
	expect(updateColumn).toHaveBeenCalledWith('column', { clipId: 'theirs', timelineNameCache: 'name-theirs' });
});
