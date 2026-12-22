/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import {
	parseUntrustedHtml,
	UNTRUSTED_HTML_MAX_DEPTH,
	UNTRUSTED_HTML_MAX_LENGTH,
	UNTRUSTED_HTML_MAX_TAG_NAME_LENGTH,
	UntrustedHtmlLimitError,
} from '@/misc/parse-untrusted-html.js';

const nest = (depth: number) => '<div>'.repeat(depth) + 'x' + '</div>'.repeat(depth);

describe('parseUntrustedHtml', () => {
	test('閉じていない要素を取り除かずに残す', () => {
		const doc = parseUntrustedHtml('<body><div class="h-app"><a class="p-name" href="/">App</a></body>');
		expect(doc.querySelector('.h-app .p-name')?.textContent).toBe('App');
	});

	test('長さ・深さ・タグ名の上限までは受け付け、超えたら拒否する', () => {
		expect(parseUntrustedHtml('a'.repeat(UNTRUSTED_HTML_MAX_LENGTH)).textContent).toHaveLength(
			UNTRUSTED_HTML_MAX_LENGTH,
		);
		expect(() => parseUntrustedHtml('a'.repeat(UNTRUSTED_HTML_MAX_LENGTH + 1))).toThrow(UntrustedHtmlLimitError);
		expect(() => parseUntrustedHtml('aaaa', { maxLength: 3 })).toThrow(UntrustedHtmlLimitError);

		expect(parseUntrustedHtml(nest(UNTRUSTED_HTML_MAX_DEPTH)).textContent).toBe('x');
		expect(() => parseUntrustedHtml(nest(UNTRUSTED_HTML_MAX_DEPTH + 1))).toThrow(UntrustedHtmlLimitError);

		const name = 'a'.repeat(UNTRUSTED_HTML_MAX_TAG_NAME_LENGTH);
		expect(parseUntrustedHtml(`<p>x<${name}>y</${name}></p>`).textContent).toBe('xy');
		expect(() => parseUntrustedHtml(`<p>x<${name}a>y</p>`)).toThrow(UntrustedHtmlLimitError);
	});

	test.each([
		['<p>a<!-- comment -->b<!---->c<![CDATA[d]]>e</p>', 'abc<![CDATA[d]]>e'],
		['<p>a<!-- b --> c <!-- d<a href="/x">e</a> f <![CDATA[ g</p>', 'a c <!-- de f <![CDATA[ g'],
		['<!--a<!-->b', 'b'],
		['<pre><code><!-- &amp; <![CDATA[</code></pre>', '<code><!-- & <![CDATA[</code>'],
	])('終端の有無にかかわらず、コメントと CDATA の扱いを変えない: %s', (html, text) => {
		expect(parseUntrustedHtml(html).textContent).toBe(text);
	});

	const half = UNTRUSTED_HTML_MAX_LENGTH / 2;
	test.each([
		['閉じていない要素', '<div>'.repeat(half / 5)],
		['終端の無いコメント', `-->${'<!--'.repeat(half / 4)}`],
		['終端の無い CDATA', `]]>${'<![CDATA['.repeat(half / 9)}`],
		['長いタグ名と一致しない閉じタグ', `<${'a'.repeat(half / 2)}>${'</b>'.repeat(half / 8)}`],
	])('上限に近い入力でも長さに比例する時間で終わる: %s', (_, html) => {
		// パーサーをそのまま使うと、この長さではどれも 5 秒を大きく超える。
		const start = performance.now();
		try {
			parseUntrustedHtml(html);
		} catch (error) {
			expect(error).toBeInstanceOf(UntrustedHtmlLimitError);
		}
		expect(performance.now() - start).toBeLessThan(5000);
	});
});
