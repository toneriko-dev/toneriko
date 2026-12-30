/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { canPlaceSideList, getShellLayout } from '@/utility/shell-layout.js';

const at = (width: number, options: { rem?: number; navCollapsed?: boolean; smartphone?: boolean } = {}) =>
	getShellLayout({ width, rem: 16, navCollapsed: false, smartphone: false, ...options });

describe('getShellLayout', () => {
	test.each([
		[751, { mobile: true, compactNav: false, aside: false }],
		[752, { mobile: false, compactNav: true, aside: false }],
		[959, { mobile: false, compactNav: true, aside: false }],
		[960, { mobile: false, compactNav: false, aside: false }],
		[1263, { mobile: false, compactNav: false, aside: false }],
		[1264, { mobile: false, compactNav: false, aside: true }],
	])('幅 %i px', (width, expected) => {
		expect(at(width)).toEqual(expected);
	});

	test('文字を大きくすると、同じ画面の幅でも列が減る', () => {
		expect(at(1440).aside).toBe(true);
		expect(at(1440, { rem: 19 }).aside).toBe(false);
		expect(at(768, { rem: 19 }).mobile).toBe(true);
	});

	test('左の列をアイコンだけにしている人には、狭い画面でも右の列を出す', () => {
		expect(at(1120, { navCollapsed: true }).aside).toBe(true);
		expect(at(1119, { navCollapsed: true }).aside).toBe(false);
	});

	test('スマートフォンでは横向きの広い幅でも中央の列だけにする', () => {
		expect(at(1400, { smartphone: true })).toEqual({ mobile: true, compactNav: false, aside: false });
	});
});

test('右の列が出る最小の幅では、左の列を引いた残りに設定の一覧も並ぶ', () => {
	const scrollbar = 17;
	// 左の列と、画面の左端の 1 字を引いた残り
	expect(canPlaceSideList(1264 - 16 - 14 * 16 - scrollbar, 16)).toBe(true);
	expect(canPlaceSideList(1120 - 16 - 4.5 * 16 - scrollbar, 16)).toBe(true);
	expect(canPlaceSideList(960 - 14 * 16, 16)).toBe(false);
});
