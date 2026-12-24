/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { RE2JS } from 're2js';

/**
 * 利用者が JavaScript の構文で書いた正規表現を、同じ意味のまま、線形時間の RE2 で照合する。
 *
 * RE2 は \s に全角の空白を含まないなど、同じ書き方でも意味が違う。そこで文字と文字の集合を読み取り、
 * 範囲だけで書き直す。文字の数え方と大文字・小文字の同一視も JavaScript に合わせる。
 * 意味を保てないもの (先読み・後方参照・\p・y・v・i と u の組) は扱わない。
 */
export type JsRegexp = {
	/** RE2 の命令数。照合の時間はこれと文字数の積に比例する。 */
	programSize: number;
	test: (text: string) => boolean;
};

type Ranges = [from: number, to: number][];

const DIGIT: Ranges = [[0x30, 0x39]];
const WORD: Ranges = [...DIGIT, [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
const LINE_TERMINATOR: Ranges = [
	[0x0a, 0x0a],
	[0x0d, 0x0d],
	[0x2028, 0x2029],
];
const SPACE: Ranges = [
	[0x09, 0x0d],
	[0x20, 0x20],
	[0xa0, 0xa0],
	[0x1680, 0x1680],
	[0x2000, 0x200a],
	[0x2028, 0x2029],
	[0x202f, 0x202f],
	[0x205f, 0x205f],
	[0x3000, 0x3000],
	[0xfeff, 0xfeff],
];
const CONTROL_ESCAPES: Record<string, number> = { t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d };

/** サロゲートは RE2 が対にして 1 文字と読むので、1 つずつ別の文字 (私用面) に置き換えて渡す。 */
const SURROGATE_OFFSET = 0x100000;

class UnsupportedRegexpError extends Error {}

function invert(ranges: Ranges, max: number): Ranges {
	const inverted: Ranges = [];
	let next = 0;
	for (const [from, to] of ranges.toSorted((a, b) => a[0] - b[0])) {
		if (from > next) inverted.push([next, from - 1]);
		next = Math.max(next, to + 1);
	}
	if (next <= max) inverted.push([next, max]);
	return inverted;
}

/** ECMAScript の Canonicalize (u なし)。大文字にして 1 文字に収まり、ASCII の外から中へ移らないときだけ変わる。 */
function canonicalize(code: number): number {
	const upper = String.fromCharCode(code).toUpperCase();
	const upperCode = upper.charCodeAt(0);
	return upper.length !== 1 || (code >= 0x80 && upperCode < 0x80) ? code : upperCode;
}

let canonicalTable: Uint16Array | undefined;
const getCanonicalTable = () =>
	(canonicalTable ??= Uint16Array.from({ length: 0x10000 }, (_, code) => canonicalize(code)));

function canonicalizeRanges(ranges: Ranges): Ranges {
	const table = getCanonicalTable();
	const included = new Uint8Array(0x10000);
	for (const [from, to] of ranges) {
		for (let code = from; code <= to; code++) included[table[code]!] = 1;
	}
	const result: Ranges = [];
	for (let code = 0; code < included.length; code++) {
		if (included[code] === 0) continue;
		const last = result.at(-1);
		if (last?.[1] === code - 1) last[1] = code;
		else result.push([code, code]);
	}
	return result;
}

/** 構文は new RegExp で検査済みのものを渡す。 */
function translate(
	source: string,
	flags: { ignoreCase: boolean; multiline: boolean; dotAll: boolean; unicode: boolean },
) {
	const { ignoreCase, multiline, dotAll, unicode } = flags;
	const max = unicode ? 0x10ffff : 0xffff;
	let index = 0;
	let hasLineAnchor = false;

	const readChar = (): number => {
		const code = unicode ? source.codePointAt(index)! : source.charCodeAt(index);
		index += code > 0xffff ? 2 : 1;
		return code;
	};
	const take = (pattern: RegExp): RegExpExecArray | null => {
		pattern.lastIndex = index;
		const matched = pattern.exec(source);
		if (matched != null) index += matched[0].length;
		return matched;
	};

	/** \ の後ろを読む。\d などは集合、それ以外は 1 文字。 */
	function readEscape(): Ranges | number {
		const coded = take(/x([0-9a-f]{2})|u([0-9a-f]{4})/iy);
		if (coded != null) {
			const code = Number.parseInt((coded[1] ?? coded[2])!, 16);
			const low = unicode && code >= 0xd800 && code <= 0xdbff ? take(/\\u(d[c-f][0-9a-f]{2})/iy) : null;
			return low == null ? code : (code - 0xd800) * 0x400 + (Number.parseInt(low[1]!, 16) - 0xdc00) + 0x10000;
		}
		const codePoint = unicode ? take(/u\{([0-9a-f]+)\}/iy) : null;
		if (codePoint != null) return Number.parseInt(codePoint[1]!, 16);
		const control = take(/c([a-z])/iy);
		if (control != null) return control[1]!.charCodeAt(0) % 32;
		if (take(/0(?![0-9])/y) != null) return 0;

		const char = String.fromCodePoint(readChar());
		if (char === 'd') return DIGIT;
		if (char === 'D') return invert(DIGIT, max);
		if (char === 'w') return WORD;
		if (char === 'W') return invert(WORD, max);
		if (char === 's') return SPACE;
		if (char === 'S') return invert(SPACE, max);
		// 後方参照・8 進数・\k・\c と、u のときの \p。
		if (/[0-9kc]/.test(char) || (unicode && /p/i.test(char))) throw new UnsupportedRegexpError();
		return CONTROL_ESCAPES[char] ?? char.codePointAt(0)!;
	}

	function readClassItem(): Ranges | number {
		if (source[index] !== '\\') return readChar();
		index++;
		if (take(/b/y) != null) return 0x08;
		return readEscape();
	}

	/** [ の後ろから ] までを読む。 */
	function readClass(): string {
		const negated = take(/\^/y) != null;
		const ranges: Ranges = [];
		const add = (item: Ranges | number) =>
			ranges.push(
				...(typeof item === 'number' ? [[item, item] as const] : item).map(
					([from, to]) => [from, to] as [number, number],
				),
			);
		while (take(/\]/y) == null) {
			const from = readClassItem();
			if (source[index] !== '-' || source[index + 1] === ']') {
				add(from);
				continue;
			}
			index++;
			const to = readClassItem();
			if (typeof from === 'number' && typeof to === 'number') {
				ranges.push([from, to]);
			} else {
				// 片方が \d などの集合なら、- は文字として扱われる。
				add(from);
				add(0x2d);
				add(to);
			}
		}
		return emit(ranges, negated);
	}

	function emit(ranges: Ranges, negated = false): string {
		let result = ignoreCase ? canonicalizeRanges(ranges) : ranges;
		if (negated) result = invert(result, max);
		if (!unicode) {
			result = result.flatMap(([from, to]) =>
				(
					[
						[from, Math.min(to, 0xd7ff), 0],
						[Math.max(from, 0xd800), Math.min(to, 0xdfff), SURROGATE_OFFSET],
						[Math.max(from, 0xe000), to, 0],
					] as const
				)
					.filter(([start, end]) => start <= end)
					.map(([start, end, offset]) => [start + offset, end + offset] as [number, number]),
			);
		}
		if (result.length === 0) throw new UnsupportedRegexpError();
		const hex = (code: number) => `\\x{${code.toString(16)}}`;
		const [first] = result;
		if (result.length === 1 && first![0] === first![1]) return hex(first![0]);
		return `[${result.map(([from, to]) => (from === to ? hex(from) : `${hex(from)}-${hex(to)}`)).join('')}]`;
	}

	let output = '';
	while (index < source.length) {
		const syntax = take(/[|)*+?]|\{[0-9]+(?:,[0-9]*)?\}|\((?:\?:|\?<(?![=!])[^>]*>)?(?!\?)/y);
		if (syntax != null) {
			// 名前と番号は後方参照にしか使わない。
			output += syntax[0].startsWith('(') ? '(?:' : syntax[0];
			continue;
		}
		const char = source[index];
		if (char === '(') throw new UnsupportedRegexpError();
		if (char === '^' || char === '$') {
			index++;
			hasLineAnchor ||= multiline;
			output += multiline ? `(?m:${char})` : char === '^' ? '\\A' : '\\z';
		} else if (char === '.') {
			index++;
			output += emit(dotAll ? [[0, max]] : invert(LINE_TERMINATOR, max));
		} else if (char === '[') {
			index++;
			output += readClass();
		} else if (char === '\\') {
			index++;
			const boundary = take(/b/iy);
			if (boundary != null) {
				// 繰り返しを付けられるよう、囲んで渡す。
				output += `(?:\\${boundary[0]})`;
				continue;
			}
			const item = readEscape();
			output += emit(typeof item === 'number' ? [[item, item]] : item);
		} else {
			const code = readChar();
			output += emit([[code, code]]);
		}
	}
	return { pattern: output, hasLineAnchor };
}

function compile(source: string, flags: string): JsRegexp | null {
	const ignoreCase = flags.includes('i');
	const unicode = flags.includes('u');
	if (/[^dgimsu]/.test(flags) || (ignoreCase && unicode)) return null;
	try {
		// 構文の誤りは、ここで例外になる。
		void new RegExp(source, flags);
		const { pattern, hasLineAnchor } = translate(source, {
			ignoreCase,
			unicode,
			multiline: flags.includes('m'),
			dotAll: flags.includes('s'),
		});
		const regexp = RE2JS.compile(pattern);
		return {
			programSize: regexp.programSize(),
			test: (text) => {
				// RE2 は改行 (\n) でしか行を分けない。
				if (hasLineAnchor && /[\r\u2028\u2029]/.test(text)) return false;
				if (unicode) return regexp.test(text);
				const table = ignoreCase ? getCanonicalTable() : null;
				let units = '';
				for (let i = 0; i < text.length; i++) {
					const code = table?.[text.charCodeAt(i)] ?? text.charCodeAt(i);
					units += String.fromCodePoint(code >= 0xd800 && code <= 0xdfff ? code + SURROGATE_OFFSET : code);
				}
				return regexp.test(units);
			},
		};
	} catch {
		return null;
	}
}

/** 利用者の設定ごとに、コンパイルした結果を使い回す (扱えないものは null)。上限を超えたら作り直す。 */
const compiled = new Map<string, JsRegexp | null>();
const MAX_COMPILED = 1000;

/** `/pattern/flags` 形式の設定をコンパイルする。形式が違うものと、同じ意味で照合できないものは null。 */
export function compileJsRegexp(filter: string): JsRegexp | null {
	const cached = compiled.get(filter);
	if (cached !== undefined) return cached;
	const [, source, flags] = filter.match(/^\/(.+)\/(.*)$/) ?? [];
	const regexp = source == null || flags == null ? null : compile(source, flags);
	if (compiled.size >= MAX_COMPILED) compiled.clear();
	compiled.set(filter, regexp);
	return regexp;
}
