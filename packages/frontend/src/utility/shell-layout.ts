/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 画面の幅を px ではなく字数 (1rem = 全角 1 文字) で分ける。文字を大きくした人には早めに列が減る。
// 列の幅は design-tokens.scss の --MI-column-* と同じで、ここの数はその合計。

/** これ未満は中央の列だけ。アイコンだけの左 4.5 + 間 1.75 + 中央 39 + 間 1.75。 */
const COMPACT_NAV_CHARS = 47;
/** 左の列に名前を出す幅。左 14 + 間 3 + 中央 39 + 間 3 + 画面の右端 1。 */
const FULL_NAV_CHARS = 60;
/** 右の列を出す幅。左 14 + 間 3 + 中央 39 + 間 3 + 右 18 + 画面の両端 1 ずつ。 */
const ASIDE_CHARS = 79;
/** 左の列をアイコンだけにしている人に右の列を出す幅。上の左 14 が 4.5 になる。 */
const ASIDE_CHARS_WITH_COMPACT_NAV = 70;

/** 設定や管理の一覧を中身の右に並べる幅。間 3 + 中央 39 + 間 3 + 一覧 18 の 63 から、スクロールバーの分を引く。 */
const SIDE_LIST_CHARS = 62;

export type ShellLayout = {
	/** 中央の列だけを出し、下にボタンを並べる */
	mobile: boolean;
	/** 幅が足りず、左の列をアイコンだけにする */
	compactNav: boolean;
	/** 右の列を置ける */
	aside: boolean;
};

export function getShellLayout(params: {
	width: number;
	rem: number;
	navCollapsed: boolean;
	smartphone: boolean;
}): ShellLayout {
	const chars = params.width / params.rem;
	const mobile = params.smartphone || chars < COMPACT_NAV_CHARS;
	return {
		mobile,
		compactNav: !mobile && chars < FULL_NAV_CHARS,
		aside: !mobile && chars >= (params.navCollapsed ? ASIDE_CHARS_WITH_COMPACT_NAV : ASIDE_CHARS),
	};
}

/** 一覧と中身を持つ画面が、置かれた場所の幅で一覧を右に並べられるか。窓やデッキの中でも同じ基準を使う。 */
export function canPlaceSideList(width: number, rem: number): boolean {
	return width / rem >= SIDE_LIST_CHARS;
}

export function getRem(): number {
	return parseFloat(window.getComputedStyle(window.document.documentElement).fontSize);
}
