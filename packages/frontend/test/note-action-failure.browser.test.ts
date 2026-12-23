/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defineComponent, inject, ref } from 'vue';
import type * as Misskey from 'misskey-js';
import type { MenuItem } from '@/types/menu.js';

const { post, pickReaction } = vi.hoisted(() => ({ post: vi.fn(), pickReaction: vi.fn() }));
vi.mock('@/i.js', () => ({
	$i: { id: 'me', token: 'token', username: 'me', policies: {}, pinnedNoteIds: [], mutedWords: [], hardMutedWords: [] },
	iAmModerator: false,
	iAmAdmin: false,
	ensureSignin: () => ({ id: 'me' }),
}));
vi.mock('@/features/post-composer/post.js', () => ({ post }));
vi.mock('@/features/auth/please-login.js', () => ({ pleaseLogin: async () => true }));
vi.mock('@/features/user/show-moved-dialog.js', () => ({ showMovedDialog: () => {} }));
vi.mock('@/features/sound/sound.js', () => ({ playMisskeySfx: () => {} }));
vi.mock('@/features/emoji-picker/reaction-picker.js', () => ({ reactionPicker: { show: pickReaction } }));

import MkNote from '@/features/note/components/MkNote.vue';
import MkNoteDetailed from '@/features/note/components/MkNoteDetailed.vue';
import MkReaction from '@/features/note/components/MkReactionsViewer.Reaction.vue';
import { DI } from '@/di.js';
import { directives } from '@/directives/index.js';
import { globalEvents } from '@/events.js';
import { getNoteMenu } from '@/features/note/get-note-menu.js';
import { noteEvents } from '@/features/note/useNoteCapture.js';
import { i18n } from '@/i18n.js';
import { popups } from '@/os.js';
import { note as fakeNote } from '@/stories/fakes.js';

const mutationEndpoints = ['notes/delete', 'notes/reactions/create', 'notes/reactions/delete'] as const;
type Endpoint = (typeof mutationEndpoints)[number];
const isMutation = (endpoint: string): endpoint is Endpoint => mutationEndpoints.some((x) => x === endpoint);

const apiError = { error: { code: 'NO_SUCH_NOTE', id: 'error-id', message: 'No such note.', kind: 'client' } };
const failures = {
	サーバーの拒否: {
		respond: async () => new Response(JSON.stringify(apiError), { status: 400 }),
		dialog: () => ({ type: 'error', text: 'No such note.\nerror-id' }),
	},
	通信の切断: {
		respond: async (): Promise<Response> => {
			throw new TypeError('Failed to fetch');
		},
		dialog: () => ({ type: 'error', title: i18n.ts.somethingHappened, text: i18n.ts.serverIsDead }),
	},
};
const failureNames = Object.keys(failures) as (keyof typeof failures)[];

let mutations: Endpoint[] = [];
let respond: (endpoint: Endpoint) => Promise<Response>;
const originalFetch = window.fetch;
const deleted = vi.fn();
const reacted = vi.fn();
const unreacted = vi.fn();

beforeEach(() => {
	mutations = [];
	popups.value = [];
	post.mockReset();
	pickReaction.mockReset();
	for (const listener of [deleted, reacted, unreacted]) listener.mockReset();
	globalEvents.on('noteDeleted', deleted);
	noteEvents.on('reacted:note', reacted);
	noteEvents.on('unreacted:note', unreacted);
	window.fetch = (async (input: RequestInfo | URL) => {
		const endpoint = new URL(String(input), location.href).pathname.replace('/api/', '');
		// 表示中の投稿が、リアクション数などを定期的に取り直す。
		if (endpoint === 'notes/state') return new Response('[]');
		if (!isMutation(endpoint)) throw new Error(`Unexpected request: ${endpoint}`);
		mutations.push(endpoint);
		return respond(endpoint);
	}) as typeof window.fetch;
});

afterEach(() => {
	cleanup();
	window.fetch = originalFetch;
	globalEvents.off('noteDeleted', deleted);
	noteEvents.off('reacted:note', reacted);
	noteEvents.off('unreacted:note', unreacted);
	popups.value = [];
});

function popupsOf(type: string) {
	return popups.value.filter((p) => p.props['type'] === type);
}

async function expectFailure(name: keyof typeof failures) {
	await vi.waitFor(() => expect(popupsOf('error')).toHaveLength(1));
	expect(popupsOf('error')[0]!.props).toMatchObject(failures[name].dialog());
}

async function acceptConfirm() {
	await vi.waitFor(() => expect(popupsOf('warning')).toHaveLength(1));
	const [dialog] = popupsOf('warning');
	(dialog!.events['done'] as (result: unknown) => void)({ canceled: false, result: true });
	popups.value = popups.value.filter((p) => p !== dialog);
}

function note(overrides: Partial<Misskey.entities.Note> = {}): Misskey.entities.Note {
	const base = fakeNote('note');
	return { ...base, userId: 'me', user: { ...base.user, id: 'me', host: null, avatarUrl: '' }, ...overrides };
}

function runMenu(items: MenuItem[], text: string) {
	const item = items.find((x) => 'text' in x && x.text === text);
	(item as unknown as { action: () => void }).action();
}

describe('投稿のメニューからの削除', () => {
	const openMenu = () => getNoteMenu({ note: note(), translation: ref(null), translating: ref(false) }).menu;

	test('削除して編集は、削除の成功を待ってから編集を開く', async () => {
		const response = Promise.withResolvers<Response>();
		respond = () => response.promise;
		runMenu(openMenu(), i18n.ts.deleteAndEdit);
		await acceptConfirm();
		await vi.waitFor(() => expect(mutations).toEqual(['notes/delete']));
		expect(post).not.toHaveBeenCalled();
		expect(deleted).not.toHaveBeenCalled();

		response.resolve(new Response(null, { status: 204 }));
		await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
		expect(post.mock.calls[0]![0]).toMatchObject({ initialNote: { id: 'note', text: 'some note' } });
		expect(deleted).toHaveBeenCalledExactlyOnceWith('note');
		expect(popupsOf('error')).toHaveLength(0);
	});

	test.each(
		failureNames.flatMap((name) => (['deleteAndEdit', 'delete'] as const).map((action) => [action, name] as const)),
	)('%s が%sで失敗すると、失敗を表示して投稿を残し、再送も編集もしない', async (action, name) => {
		respond = failures[name].respond;
		runMenu(openMenu(), i18n.ts[action]);
		await acceptConfirm();
		await expectFailure(name);
		expect(mutations).toEqual(['notes/delete']);
		expect(post).not.toHaveBeenCalled();
		expect(deleted).not.toHaveBeenCalled();
	});
});

describe('リアクションのボタン', () => {
	const renderReaction = (myReaction: string | null) =>
		render(MkReaction, {
			props: { noteId: 'note', reaction: '👍', reactionEmojis: {}, myReaction, count: 1, isInitial: true },
			global: { directives, stubs: { MkReactionIcon: true } },
		});

	test.each(failureNames)('追加が%sで失敗すると表示する', async (name) => {
		respond = failures[name].respond;
		await fireEvent.click(renderReaction(null).getByRole('button'));
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/create']);
		expect(reacted).not.toHaveBeenCalled();
	});

	test.each(failureNames)('取消が%sで失敗すると表示する', async (name) => {
		respond = failures[name].respond;
		await fireEvent.click(renderReaction('👍').getByRole('button'));
		await acceptConfirm();
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/delete']);
		expect(unreacted).not.toHaveBeenCalled();
	});

	test.each(failureNames)('変更の途中で追加が%sで失敗すると、取消だけを反映して表示する', async (name) => {
		respond = async (endpoint) =>
			endpoint === 'notes/reactions/delete' ? new Response(null, { status: 204 }) : failures[name].respond();
		await fireEvent.click(renderReaction('❤').getByRole('button'));
		await acceptConfirm();
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/delete', 'notes/reactions/create']);
		expect(unreacted).toHaveBeenCalledOnce();
		expect(reacted).not.toHaveBeenCalled();
	});
});

describe.each([
	['MkNote', MkNote],
	['MkNoteDetailed', MkNoteDetailed],
] as const)('%s', (_name, component) => {
	let reactFromMfm: ((reaction: string) => void) | undefined;
	// 本文の絵文字から反応する操作は、本文の描画部品が受け取る関数を通る。
	const Mfm = defineComponent({
		setup() {
			reactFromMfm = inject(DI.mfmEmojiReactCallback, undefined);
			return () => null;
		},
	});
	const renderNote = (overrides: Partial<Misskey.entities.Note> = {}) =>
		render(component as typeof MkNote, {
			props: { note: note(overrides) },
			global: {
				directives,
				components: { Mfm },
				stubs: {
					MkA: { template: '<a><slot /></a>' },
					MkAvatar: true,
					MkTime: true,
					MkUserName: true,
					MkAcct: true,
					MkEllipsis: true,
					MkLoading: true,
					MkCustomEmoji: true,
					MkEmoji: true,
					I18n: { template: '<span><slot name="user" /></span>' },
				},
			},
		});
	const footerButton = (view: ReturnType<typeof renderNote>, icon: string) =>
		view.container.querySelector(`footer button:has(.${icon})`)!;

	test.each(failureNames)('リアクションの追加が%sで失敗すると表示し、反応済みにしない', async (name) => {
		respond = failures[name].respond;
		pickReaction.mockImplementation((_el, _note, chosen: (reaction: string) => void) => chosen('👍'));
		const view = renderNote();
		await fireEvent.click(footerButton(view, 'ti-plus'));
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/create']);
		expect(footerButton(view, 'ti-plus')).not.toBeNull();
		expect(footerButton(view, 'ti-minus')).toBeNull();
	});

	test.each(failureNames)('いいねだけの投稿への追加が%sで失敗すると表示し、反応済みにしない', async (name) => {
		respond = failures[name].respond;
		const view = renderNote({ reactionAcceptance: 'likeOnly' });
		await fireEvent.click(footerButton(view, 'ti-heart'));
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/create']);
		expect(footerButton(view, 'ti-heart')).not.toBeNull();
		expect(footerButton(view, 'ti-heart-filled')).toBeNull();
	});

	test.each(failureNames)('本文の絵文字からの追加が%sで失敗すると表示する', async (name) => {
		respond = failures[name].respond;
		renderNote();
		reactFromMfm!('👍');
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/create']);
	});

	test.each(failureNames)('リアクションの取消が%sで失敗すると表示し、反応済みのまま残す', async (name) => {
		respond = failures[name].respond;
		const view = renderNote({ reactions: { '👍': 1 }, reactionCount: 1, myReaction: '👍' });
		await fireEvent.click(footerButton(view, 'ti-minus'));
		await expectFailure(name);
		expect(mutations).toEqual(['notes/reactions/delete']);
		expect(footerButton(view, 'ti-minus')).not.toBeNull();
	});

	test.each(failureNames)('リノートの解除が%sで失敗すると表示し、投稿を残す', async (name) => {
		respond = failures[name].respond;
		const view = renderNote({ text: null, renoteId: 'target', renote: { ...note(), id: 'target' } });
		await fireEvent.click(view.container.querySelector('button:has(.ti-dots)')!, { detail: 0 });
		await vi.waitFor(() => expect(popups.value.some((p) => 'items' in p.props)).toBe(true));
		runMenu(popups.value.find((p) => 'items' in p.props)!.props['items'] as MenuItem[], i18n.ts.unrenote);
		await expectFailure(name);
		expect(mutations).toEqual(['notes/delete']);
		expect(deleted).not.toHaveBeenCalled();
	});
});
