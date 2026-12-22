/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import './fixtures.js';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';
import MkRemoteEmojiEditDialog from '@/features/custom-emoji/components/MkRemoteEmojiEditDialog.vue';

afterEach(cleanup);

test('リモートの絵文字の画像は、メディアプロキシを通して表示する', () => {
	const url = 'https://remote.example/emoji.webp';
	const { getAllByAltText } = render(MkRemoteEmojiEditDialog, {
		props: { emoji: { id: '1', name: 'party', host: 'remote.example', license: null, url } },
		global: { directives, components },
	});

	const sources = getAllByAltText('party').map((img) => new URL(img.getAttribute('src')!, location.href));
	expect(sources).toHaveLength(4);
	for (const source of sources) {
		expect(source.host).not.toBe('remote.example');
		expect(source.searchParams.get('url')).toBe(url);
	}
});
