/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { z } from 'zod';

/**
 * アンテナのキーワード行列 (外側が OR、内側が AND)。照合は投稿ごと・アンテナごとに
 * キーワード数 × 本文長の部分一致になるため、行列の大きさを制限する。上限いっぱいでも、1 投稿 1 アンテナあたりの照合は短時間で済む。
 */
export const antennaKeywordMatrixSchema = z.array(z.array(z.string().max(200)).max(10)).max(100);

/**
 * アンテナの対象ユーザーの一覧。投稿ごと・アンテナごとに先頭から照合し、一覧はアンテナの更新のたびに読み直すため、
 * 件数と長さを制限する。1000 件の照合は 1 ms に収まり、リストに入れられる人数の既定値 (50 人) より十分に多い。
 * 1 件の長さは、username (128 文字) と host (512 文字) に「@」2 つを足した最大の長さ。
 */
export const antennaUsersSchema = z.array(z.string().max(642)).max(1000);

export function compactAntennaKeywords(matrix: string[][]): string[][] {
	return matrix.map((group) => group.filter((keyword) => keyword !== '')).filter((group) => group.length > 0);
}

/**
 * 照合に使う形へ前処理する。空の語を除き、大文字小文字を区別しない場合は語を小文字にする。
 * アンテナ一覧はキャッシュされて投稿をまたいで使われるので、前処理は投稿ごとに繰り返さない。
 */
export function compileAntennaKeywords(matrix: string[][], caseSensitive: boolean): string[][] {
	const compact = compactAntennaKeywords(matrix);
	return caseSensitive ? compact : compact.map((group) => group.map((keyword) => keyword.toLowerCase()));
}

/**
 * いずれかのまとまりの語がすべて本文に含まれるか。keywords は compileAntennaKeywords の結果で、
 * 大文字小文字を区別しない場合は呼び出し側が本文を 1 度だけ小文字にして渡す
 * (語ごとに本文を小文字にし直すと、語数に比例して本文の複写が増える)。
 */
export function matchesCompiledAntennaKeywords(haystack: string, keywords: string[][]): boolean {
	return keywords.some((group) => group.every((keyword) => haystack.includes(keyword)));
}
