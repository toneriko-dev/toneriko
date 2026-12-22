/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { MAX_NORMALIZED_TAG_LENGTH, normalizeForSearch } from '@/misc/normalize-for-search.js';
import { sliceCodePoints, sliceCodeUnits } from '@/misc/slice-code-points.js';

describe('normalizeForSearch', () => {
	test('保存できる長さのタグは NFKC で正規化して小文字にする', () => {
		expect(normalizeForSearch('ＴＡＧ')).toBe('tag');
		expect(normalizeForSearch('Ａ'.repeat(MAX_NORMALIZED_TAG_LENGTH))).toBe('a'.repeat(MAX_NORMALIZED_TAG_LENGTH));
	});

	test('保存できない長さの入力は正規化せず、短い時間で終わる', () => {
		const start = performance.now();
		normalizeForSearch(`a${'\u0315\u0300'.repeat(100_000)}`);
		expect(performance.now() - start).toBeLessThan(1000);
	});
});

describe('文字列の切り出し', () => {
	test('コードポイントで数え、サロゲートペアを分けない', () => {
		expect(sliceCodePoints('a🌱b', 2)).toBe('a🌱');
		expect(sliceCodeUnits('a🌱b', 2)).toBe('a');
		expect(sliceCodeUnits('a🌱b', 3)).toBe('a🌱');
		expect(sliceCodeUnits('abc', 5)).toBe('abc');
	});
});
