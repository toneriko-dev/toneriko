/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { RE2JS } from 're2js';

/**
 * 利用者が JavaScript の構文で書いた正規表現のうち、確かに同じ意味になるものだけを、線形時間の RE2 で照合する。
 * 受け付けるのは下の TOKEN に並ぶ書き方だけで、1 つでも外れたら式全体を扱わない。
 */
export type JsRegexp = {
	/** RE2 の命令数。照合の時間はこれと文字数の積に比例する。 */
	programSize: number;
	test: (text: string) => boolean;
};

/** 文字の集まりに書ける範囲。大文字と小文字の対応が、ASCII の外で起きないものに限る。 */
const RANGE = String.raw`[0-9]-[0-9]|[a-z]-[a-z]|[A-Z]-[A-Z]|[\u3000-\u9fff]-[\u3000-\u9fff]`;
const ESCAPE = String.raw`\\[sd!-/:-@[-\x60{-~]`;
const CLASS_ITEM = String.raw`${ESCAPE}|${RANGE}|[^\\\]\-\ud800-\udfff]`;
const TOKEN = new RegExp(
	[
		String.raw`\((?:\?:|(?!\?))|[)|^$.]`,
		// 先頭に 0 が付いた回数は、RE2 では繰り返しにならない。
		String.raw`(?:[*+?]|\{(?:0|[1-9]\d*)(?:,(?:0|[1-9]\d*)?)?\})\??`,
		String.raw`\[(?!\^\])\^?(?:${CLASS_ITEM})+\]`,
		ESCAPE,
		String.raw`[^\\^$.*+?()[\]{}|\ud800-\udfff]`,
	].join('|'),
	'gy',
);

const RE2_SYNTAX: Record<string, string> = {
	'(': '(?:',
	'^': String.raw`\A`,
	$: String.raw`\z`,
	'.': String.raw`[^\n\r\x{2028}\x{2029}]`,
};
const RE2_SETS: Record<string, string> = {
	'\\d': '0-9',
	'\\s': String.raw`\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`,
};

class UnsupportedRegexpError extends Error {}

/** 1 文字か範囲を、RE2 の [ ] の中の書き方にする。 */
function toRe2Set(item: string, ignoreCase: boolean): string {
	const set = RE2_SETS[item];
	if (set != null) return set;
	const chars = item.replace(/^\\/, '');
	// 2 文字目があれば、範囲を表す - である。
	const escape = (value: string) =>
		Array.from(value, (char, index) => (index === 1 ? char : `\\x{${char.charCodeAt(0).toString(16)}}`)).join('');
	const [lower, upper] = [chars.toLowerCase(), chars.toUpperCase()];
	if (!ignoreCase || lower === upper) return escape(chars);
	// ASCII の英字は 2 通りだけが対応する。ほかの文字は対応が 1 対 1 とは限らない。
	if (!/^[a-zA-Z]/.test(chars)) throw new UnsupportedRegexpError();
	return escape(lower) + escape(upper);
}

function toRe2(source: string, ignoreCase: boolean): string {
	let length = 0;
	let output = '';
	for (const [token] of source.matchAll(TOKEN)) {
		length += token.length;
		if (token.startsWith('[')) {
			const [, negation, items] = token.match(/^\[(\^?)(.+)\]$/s)!;
			const sets = items!.match(new RegExp(CLASS_ITEM, 'g'))!.map((item) => toRe2Set(item, ignoreCase));
			output += `[${negation}${sets.join('')}]`;
		} else if (/^[()|^$.*+?{]/.test(token)) {
			output += RE2_SYNTAX[token] ?? token;
		} else {
			output += `[${toRe2Set(token, ignoreCase)}]`;
		}
	}
	if (length !== source.length) throw new UnsupportedRegexpError();
	return output;
}

function compile(source: string, flags: string): JsRegexp | null {
	if (flags !== '' && flags !== 'i') return null;
	try {
		// 構文の誤りは、ここで例外になる。
		void new RegExp(source, flags);
		const regexp = RE2JS.compile(toRe2(source, flags === 'i'));
		return {
			programSize: regexp.programSize(),
			// JavaScript は絵文字などを 2 文字に数える。式には書けないので、どれも同じ 2 文字に置き換えてよい。
			test: (text) => regexp.test(text.replaceAll(/[\ud800-\udfff]/g, '\u{10ffff}')),
		};
	} catch {
		return null;
	}
}

/** 利用者の設定ごとに、コンパイルした結果を使い回す (扱えないものは null)。上限を超えたら作り直す。 */
const compiled = new Map<string, JsRegexp | null>();
const MAX_COMPILED = 1000;

/** `/pattern/flags` 形式の設定をコンパイルする。形式が違うものと、受け付けないものは null。 */
export function compileJsRegexp(filter: string): JsRegexp | null {
	const cached = compiled.get(filter);
	if (cached !== undefined) return cached;
	const [, source, flags] = filter.match(/^\/(.+)\/(.*)$/) ?? [];
	const regexp = source == null || flags == null ? null : compile(source, flags);
	if (compiled.size >= MAX_COMPILED) compiled.clear();
	compiled.set(filter, regexp);
	return regexp;
}
