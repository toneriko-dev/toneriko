/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { MAX_PAGE_BLOCK_DEPTH, MAX_PAGE_BLOCKS } from '@/const.js';
import { checkPageContent, scanPageContent } from '@/core/page/page-content.js';

type Block = Record<string, unknown>;

const images = (count: number): Block[] =>
	Array.from({ length: count }, (_, i) => ({ type: 'image', fileId: `f${i}` }));

/** 最も深いブロックが depth 段目に来る本文を作る。 */
function nest(depth: number, deepest: Block): Block[] {
	let blocks = [deepest];
	for (let i = 1; i < depth; i++) {
		blocks = [{ type: 'section', title: 'a', children: blocks }];
	}
	return blocks;
}

describe('checkPageContent', () => {
	test('入れ子を含めた件数が上限までなら受け付ける', () => {
		expect(checkPageContent([])).toBe('ok');
		expect(checkPageContent(images(MAX_PAGE_BLOCKS))).toBe('ok');
		expect(checkPageContent([{ type: 'section', children: images(MAX_PAGE_BLOCKS - 1) }])).toBe('ok');
		expect(checkPageContent(images(MAX_PAGE_BLOCKS + 1))).toBe('too-many-blocks');
		expect(checkPageContent([{ type: 'section', children: images(MAX_PAGE_BLOCKS) }])).toBe('too-many-blocks');
	});

	test('深さの上限を超える本文と、最も深い位置のセクションを拒否する', () => {
		expect(checkPageContent(nest(MAX_PAGE_BLOCK_DEPTH, { type: 'text' }))).toBe('ok');
		expect(checkPageContent(nest(MAX_PAGE_BLOCK_DEPTH + 1, { type: 'text' }))).toBe('too-many-blocks');
		expect(checkPageContent(nest(MAX_PAGE_BLOCK_DEPTH, { type: 'section', children: [] }))).toBe('too-many-blocks');
	});

	test('形の崩れたブロックを拒否する', () => {
		expect(checkPageContent([{ type: 'section', children: null }, { type: 'text' }])).toBe('ok');
		for (const children of ['x', {}, [null], [1], [[]]]) {
			expect(checkPageContent([{ type: 'section', children }])).toBe('invalid');
		}
	});
});

describe('scanPageContent', () => {
	test('画像のファイルを重複なしで出現順に集める', () => {
		const result = scanPageContent([
			{ type: 'image', fileId: 'b' },
			{
				type: 'section',
				children: [{ type: 'image', fileId: 'a' }, { type: 'image', fileId: 'b' }, { type: 'image' }],
			},
		]);
		expect(result).toStrictEqual({ attachedFileIds: ['b', 'a'], legacyInputs: [], truncated: false });
	});

	test('上限を超える本文は途中で打ち切り、そのことを伝える', () => {
		const wide = scanPageContent(images(MAX_PAGE_BLOCKS + 1));
		expect(wide.attachedFileIds).toHaveLength(MAX_PAGE_BLOCKS);
		expect(wide.truncated).toBe(true);
		expect(scanPageContent(images(MAX_PAGE_BLOCKS)).truncated).toBe(false);

		const deep = scanPageContent(nest(MAX_PAGE_BLOCK_DEPTH + 1, { type: 'image', fileId: 'a' }));
		expect(deep).toStrictEqual({ attachedFileIds: [], legacyInputs: [], truncated: true });
	});

	test('変換できる旧形式の入力ブロックだけを集め、形の崩れたブロックは無視する', () => {
		const text = { type: 'input', inputType: 'text' };
		const number = { type: 'input', inputType: 'number' };
		const result = scanPageContent([
			text,
			{ type: 'section', children: [null, 1, 'x', number] },
			{ type: 'section', children: 'x' },
			{ type: 'input', inputType: 'unknown' },
		]);
		expect(result.legacyInputs).toStrictEqual([text, number]);
	});
});
