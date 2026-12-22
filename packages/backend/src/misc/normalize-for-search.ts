/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/**
 * NFKC で正規化する入力の最大長 (UTF-16 コード単位)。
 *
 * 結合文字が並ぶ入力の正規化には長さの 2 乗の時間がかかる。ハッシュタグは正規化前に 128 文字以下のものだけを
 * 保存するので、サロゲートペアを含めてもこの長さに収まり、超える入力は保存済みのタグと一致しない。
 */
export const MAX_NORMALIZED_TAG_LENGTH = 128 * 2;

export function normalizeForSearch(tag: string): string {
	if (tag.length > MAX_NORMALIZED_TAG_LENGTH) {
		return tag.toLowerCase();
	}
	// 参考:
	// - https://analytics-note.xyz/programming/unicode-normalization-forms/
	// - https://maku77.github.io/js/string/normalize.html
	return tag.normalize('NFKC').toLowerCase();
}
