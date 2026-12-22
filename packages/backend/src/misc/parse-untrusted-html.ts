/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as htmlParser from 'node-html-parser';

/** 受け付ける HTML の最大長 (UTF-16 コード単位)。 */
export const UNTRUSTED_HTML_MAX_LENGTH = 1024 * 1024;

/** 受け付ける要素の最大の深さ。呼び出し側は木を再帰で辿るので、スタックが溢れない深さに抑える。 */
export const UNTRUSTED_HTML_MAX_DEPTH = 512;

/** 受け付ける開始タグ名の最大長。 */
export const UNTRUSTED_HTML_MAX_TAG_NAME_LENGTH = 256;

export class UntrustedHtmlLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'UntrustedHtmlLimitError';
	}
}

/**
 * node-html-parser は、親と一致しない閉じタグごとに親のタグ名全体の大文字・小文字を変換するので、
 * タグ名の長さと閉じタグの数の積に比例する時間がかかる。文字クラスはパーサーのものを包含する。
 */
const tooLongTagNamePattern = new RegExp(
	`<[a-zA-Z][-.:\\w@\\u00B7\\u00C0-\\uFFFD]{${UNTRUSTED_HTML_MAX_TAG_NAME_LENGTH}}`,
);

/**
 * 終端の無い開始トークン (`<!--`、`<![CDATA[`) の `!` を文字参照に置き換える。
 *
 * パーサーは開始トークンごとに入力の末尾まで終端を探すので、終端の無いものが並ぶと長さの 2 乗の時間がかかる。
 * 終端の無い開始トークンはパーサーでもテキストなので、置き換えても得られる文字列は変わらない。
 * 引用符の無い属性値が `<` を含むかで自己終了タグの扱いが変わるため、`<` は残す。
 */
function escapeUnterminatedOpeners(html: string, opener: string, terminator: string): string {
	const lastTerminator = html.lastIndexOf(terminator);
	// 終端は開始トークンの直後から探されるので、最後の終端より手前で終わる開始トークンだけが終端を持つ。
	const from = lastTerminator === -1 ? 0 : Math.max(0, lastTerminator - opener.length + 1);
	if (!html.includes(opener, from)) return html;
	return html.slice(0, from) + html.slice(from).replaceAll(opener, `<&#33;${opener.slice(2)}`);
}

/**
 * リモートのサーバーや第三者の Web ページから取得した HTML をパースする。
 * 大きさか深さが上限を超える HTML は UntrustedHtmlLimitError で拒否する。
 */
export function parseUntrustedHtml(
	html: string,
	options: { maxLength?: number; parserOptions?: Partial<htmlParser.Options> } = {},
): htmlParser.HTMLElement {
	const maxLength = options.maxLength ?? UNTRUSTED_HTML_MAX_LENGTH;
	if (html.length > maxLength) {
		throw new UntrustedHtmlLimitError(`HTML is too large: ${html.length} > ${maxLength}`);
	}
	if (tooLongTagNamePattern.test(html)) {
		throw new UntrustedHtmlLimitError(`HTML has a tag name longer than ${UNTRUSTED_HTML_MAX_TAG_NAME_LENGTH}`);
	}

	let escaped = escapeUnterminatedOpeners(html, '<!--', '-->');
	escaped = escapeUnterminatedOpeners(escaped, '<![CDATA[', ']]>');

	// 閉じられていない要素を取り除く既定の処理は、子を 1 段ずつ親へ付け替えるので深さの 2 乗の時間がかかる。
	const root = htmlParser.parse(escaped, { ...options.parserOptions, parseNoneClosedTags: true });

	const stack: [htmlParser.HTMLElement, number][] = [[root, 0]];
	for (let item = stack.pop(); item != null; item = stack.pop()) {
		const [element, depth] = item;
		if (depth > UNTRUSTED_HTML_MAX_DEPTH) {
			throw new UntrustedHtmlLimitError(`HTML is nested too deeply: > ${UNTRUSTED_HTML_MAX_DEPTH}`);
		}
		for (const child of element.childNodes) {
			if (child instanceof htmlParser.HTMLElement) {
				stack.push([child, depth + 1]);
			}
		}
	}

	return root;
}
