/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/vue';
import { preferState } from './fixtures.js';
import { channel } from '@/stories/fakes.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import { i18n } from '@/i18n.js';
import ChannelColumn from '@/ui/deck/channel-column.vue';

const { misskeyApi } = vi.hoisted(() => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/misskey-api.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/utility/misskey-api.js')>()),
	misskeyApi,
}));
vi.mock('@/deck.js', () => ({ updateColumn: vi.fn() }));
vi.mock('@/ui/deck/column.vue', () => ({ default: { template: '<div><slot></slot></div>' } }));
vi.mock('@/features/note/components/MkStreamingNotesTimeline.vue', () => ({ default: { template: '<div></div>' } }));
vi.mock('@/features/post-composer/post.js', () => ({ post: vi.fn() }));
vi.mock('@/features/post-composer/components/MkPostForm.vue', () => ({
	default: {
		props: { channel: Object, fixed: Boolean, autofocus: Boolean },
		template:
			'<form :data-channel="channel.id" :data-fixed="String(fixed)" :data-autofocus="String(autofocus)"></form>',
	},
}));

function renderColumn(channelId: string) {
	return render(ChannelColumn, {
		props: { column: column(channelId), isStacked: false },
		global: { components, directives },
	});
}

function column(channelId: string) {
	return { id: 'column', type: 'channel' as const, name: 'Column', width: 300, channelId };
}

beforeEach(() => {
	misskeyApi.mockReset();
	preferState['showFixedPostFormInChannel'] = true;
});

afterEach(() => {
	cleanup();
	preferState['showFixedPostFormInChannel'] = false;
});

test('keeps the post button and loads nothing while the setting is off', () => {
	preferState['showFixedPostFormInChannel'] = false;
	const result = renderColumn('a');
	expect(result.getByRole('button')).toBeTruthy();
	expect(result.container.querySelector('form')).toBeNull();
	expect(misskeyApi).not.toHaveBeenCalled();
});

test('shows the form of the channel without taking focus, in place of the button', async () => {
	misskeyApi.mockResolvedValue({ ...channel('a'), isArchived: false });
	const result = renderColumn('a');
	expect(result.queryByRole('button')).toBeNull();
	await waitFor(() => expect(result.container.querySelector('form')).not.toBeNull());
	expect(result.container.querySelector('form')?.dataset).toMatchObject({
		channel: 'a',
		fixed: 'true',
		autofocus: 'false',
	});
	expect(result.queryByRole('button')).toBeNull();
});

test('explains that the channel is archived instead of showing the form', async () => {
	misskeyApi.mockResolvedValue({ ...channel('a'), isArchived: true });
	const result = renderColumn('a');
	await result.findByText(i18n.ts.thisChannelArchived);
	expect(result.container.querySelector('form')).toBeNull();
	expect(result.queryByRole('button')).toBeNull();
});

test('falls back to the post button when the channel cannot be loaded', async () => {
	vi.spyOn(console, 'error').mockImplementation(() => {});
	misskeyApi.mockRejectedValue(new TypeError('Failed to fetch'));
	const result = renderColumn('a');
	await result.findByRole('button');
	expect(result.container.querySelector('form')).toBeNull();
});

test('does not post to the previous channel after the column is switched', async () => {
	const first = Promise.withResolvers<unknown>();
	misskeyApi.mockImplementation((_endpoint: string, { channelId }: { channelId: string }) =>
		channelId === 'a' ? first.promise : Promise.resolve({ ...channel('b'), isArchived: false }),
	);
	const result = renderColumn('a');
	await result.rerender({ column: column('b') });
	await waitFor(() => expect(result.container.querySelector('form')?.dataset['channel']).toBe('b'));
	first.resolve({ ...channel('a'), isArchived: false });
	await first.promise;
	await result.rerender({ isStacked: true });
	expect(result.container.querySelector('form')?.dataset['channel']).toBe('b');
});
