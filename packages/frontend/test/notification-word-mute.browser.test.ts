/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import type * as Misskey from 'misskey-js';
import './fixtures.js';
import '@/router.js';
import { note, userDetailed } from '@/stories/fakes.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import MkNotification from '@/features/notification/components/MkNotification.vue';

vi.mock('@/i.js', () => {
	const $i = { id: 'me', mutedWords: [['cat']], hardMutedWords: [['dog']], policies: {} };
	return { $i, ensureSignin: () => $i, iAmModerator: false, iAmAdmin: false };
});

vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi: vi.fn(async () => ({})),
}));

afterEach(cleanup);

function renderText(type: 'note' | 'renote', values: object) {
	const notification = {
		id: 'notification',
		createdAt: '2026-01-01T00:00:00Z',
		type,
		user: userDetailed(),
		userId: 'other',
		note: { ...note(), userId: 'other', cw: null, ...values },
	} as unknown as Misskey.entities.Notification;
	return render(MkNotification, { props: { notification }, global: { components, directives } }).container.innerHTML;
}

test('ワードミュートに合うノートの通知に、本文を出さない', () => {
	expect(renderText('note', { text: 'a cat here' })).not.toContain('a cat here');
	expect(renderText('note', { text: 'plain text' })).toContain('plain text');
});

test('自分のノートへの通知は本文を出し、引用先が合うときは引用先の本文ごと出さない', () => {
	const mine = { ...note(), userId: 'me', cw: null, text: 'my cat' };
	const renote = (renoted: object) => renderText('renote', { text: null, renoteId: 'mine', renote: renoted });
	expect(renote(mine)).toContain('my cat');
	const quoted = { ...note(), userId: 'other', cw: null, text: 'their dog' };
	expect(renote({ ...mine, renoteId: 'theirs', renote: quoted })).not.toContain('their dog');
});

test('引用先の引用先が合うときも、要約を本文にも title にも出さない', () => {
	const inner = { ...note(), userId: 'other', cw: null, text: 'deep cat' };
	const middle = { ...note(), userId: 'other', cw: null, text: 'middle', renoteId: 'inner', renote: inner };
	expect(renderText('note', { text: 'outer', renoteId: 'middle', renote: middle })).not.toContain('deep cat');
});
