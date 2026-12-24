/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as mfm from 'mfm-js';
import { beforeAll, describe, expect, test } from 'vitest';

import { loadConfig } from '@/config.js';
import { createMfmService } from '@/core/mfm/mfm-service.js';
import type { MfmService } from '@/core/mfm/mfm-service.js';

describe('MfmService', () => {
	let mfmService: MfmService;

	beforeAll(() => {
		mfmService = createMfmService(loadConfig());
	});

	describe('toHtml', () => {
		test('br', () => {
			const input = 'foo\nbar\nbaz';
			const output = 'foo<br />bar<br />baz';
			expect(mfmService.toHtml(mfm.parse(input))).toBe(output);
		});

		test('br alt', () => {
			const input = 'foo\r\nbar\rbaz';
			const output = 'foo<br />bar<br />baz';
			expect(mfmService.toHtml(mfm.parse(input))).toBe(output);
		});

		test('Do not generate unnecessary span', () => {
			const input = 'foo $[tada bar]';
			const output = 'foo <i>bar</i>';
			expect(mfmService.toHtml(mfm.parse(input))).toBe(output);
		});

		test('escape', () => {
			const input = '```\n<p>Hello, world!</p>\n```';
			const output = '<pre><code>&lt;p&gt;Hello, world!&lt;/p&gt;</code></pre>';
			expect(mfmService.toHtml(mfm.parse(input))).toBe(output);
		});
	});

	describe('fromHtml', () => {
		test('quoteUrls があれば、引用先への定型のリンクだけの要素を、最も外側の 1 つだけ除く', () => {
			const [url, other] = ['https://example.com/1', 'https://example.com/2'];
			const re = (href: string) => `RE: <a href="${href}">${href}</a>`;
			const q = (href: string) => `<span class="quote-inline">${re(href)}</span>`;
			const remove = (html: string) => mfmService.fromHtml(html, undefined, { quoteUrls: [url] });
			// Misskey 系は本文の後ろの span、Mastodon は本文の前の p に入れる。
			expect(remove(`<p>a</p><br><br>${q(url)}`)).toBe('a');
			expect(remove(`<p class="quote-inline">${re(url)}</p><p>a</p>`)).toBe('a');
			const shortened = '<span class="invisible">https://</span><span>example.com/1</span>';
			expect(remove(`<p class="quote-inline">RE: <a href="${url}">${shortened}</a></p><p>a</p>`)).toBe('a');
			expect(remove(`<p>hello ${q(other)}</p>${q(url)}`)).toBe(`hello RE: ${other}`);
			expect(remove(`<p>hello ${q(url)}</p>${q(url)}`)).toBe(`hello RE: ${url}`);
			expect(mfmService.fromHtml(`a ${q(url)}`)).toBe(`a RE: ${url}`);
		});

		test('quoteUrls があっても、引用先への定型のリンクと言い切れない要素は残す', () => {
			const [url, other] = ['https://example.com/1', 'https://example.com/2'];
			const link = (href: string, text = href) => `<a href="${href}">${text}</a>`;
			for (const html of [
				'a<span class="quote-inline">my own text</span>',
				`a<span class="quote-inline">RE: ${link(other)}</span>`,
				`a<span class="quote-inline">RE: ${link(url, 'my own text')}</span>`,
				`a<span class="quote-inline">see ${link(url)}</span>`,
				`a<span class="quote-inline">RE: ${link(url)} ok</span>`,
				`a<span class="quote-inline">RE: ${link(url)}${link(other)}</span>`,
				`a<span>RE: ${link(url)}</span>`,
				// 終了タグがなく、後ろの段落まで中に入る。
				`<p>hello</p><span class="quote-inline">RE: ${link(url)}<p>important</p>`,
				// 同じ深さに 2 つあり、どちらが送り手の足したものか分からない。
				`<span class="quote-inline">RE: ${link(url)}</span>a<span class="quote-inline">RE: ${link(url)}</span>`,
			]) {
				expect(mfmService.fromHtml(html, undefined, { quoteUrls: [url] }), html).toBe(mfmService.fromHtml(html));
			}
		});

		test('p', () => {
			expect(mfmService.fromHtml('<p>a</p><p>b</p>')).toBe('a\n\nb');
		});

		test('block elements and list items', () => {
			expect(mfmService.fromHtml('<div>a</div><div>b</div><ul><li>c</li><li>d</li></ul>')).toBe('a\nb\nc\nd');
		});

		test('block code', () => {
			expect(mfmService.fromHtml('<pre><code>a\nb</code></pre>')).toBe('```\na\nb\n```');
		});

		test('inline code', () => {
			expect(mfmService.fromHtml('<code>a</code>')).toBe('`a`');
		});

		test('quote', () => {
			expect(mfmService.fromHtml('<blockquote>a\nb</blockquote>')).toBe('> a\n> b');
		});

		test('br', () => {
			expect(mfmService.fromHtml('<p>abc<br><br/>d</p>')).toBe('abc\n\nd');
		});

		test('link with different text', () => {
			expect(mfmService.fromHtml('<p>a <a href="https://example.com/b">c</a> d</p>')).toBe(
				'a [c](https://example.com/b) d',
			);
		});

		test('link with different text, but not encoded', () => {
			expect(mfmService.fromHtml('<p>a <a href="https://example.com/ä">c</a> d</p>')).toBe(
				'a [c](<https://example.com/ä>) d',
			);
		});

		test('link with same text', () => {
			expect(mfmService.fromHtml('<p>a <a href="https://example.com/b">https://example.com/b</a> d</p>')).toBe(
				'a https://example.com/b d',
			);
		});

		test('link with same text, but not encoded', () => {
			expect(mfmService.fromHtml('<p>a <a href="https://example.com/ä">https://example.com/ä</a> d</p>')).toBe(
				'a <https://example.com/ä> d',
			);
		});

		test('link with no url', () => {
			expect(mfmService.fromHtml('<p>a <a href="b">c</a> d</p>')).toBe('a [c](b) d');
		});

		test('link without href', () => {
			expect(mfmService.fromHtml('<p>a <a>c</a> d</p>')).toBe('a c d');
		});

		test('link without text', () => {
			expect(mfmService.fromHtml('<p>a <a href="https://example.com/b"></a> d</p>')).toBe('a https://example.com/b d');
		});

		test('ruby', () => {
			expect(mfmService.fromHtml('<p>a <ruby>Misskey<rp>(</rp><rt>ミスキー</rt><rp>)</rp></ruby> b</p>')).toBe(
				'a $[ruby Misskey ミスキー] b',
			);
			expect(
				mfmService.fromHtml(
					'<p>a <ruby>Misskey<rp>(</rp><rt>ミスキー</rt><rp>)</rp>Misskey<rp>(</rp><rt>ミスキー</rt><rp>)</rp></ruby> b</p>',
				),
			).toBe('a $[ruby Misskey ミスキー]$[ruby Misskey ミスキー] b');
		});

		test('ruby with spaces', () => {
			expect(mfmService.fromHtml('<p>a <ruby>Miss key<rp>(</rp><rt>ミスキー</rt><rp>)</rp> b</ruby> c</p>')).toBe(
				'a Miss key(ミスキー) b c',
			);
			expect(mfmService.fromHtml('<p>a <ruby>Misskey<rp>(</rp><rt>ミス キー</rt><rp>)</rp> b</ruby> c</p>')).toBe(
				'a Misskey(ミス キー) b c',
			);
			expect(
				mfmService.fromHtml(
					'<p>a <ruby>Misskey<rp>(</rp><rt>ミスキー</rt><rp>)</rp>Misskey<rp>(</rp><rt>ミス キー</rt><rp>)</rp>Misskey<rp>(</rp><rt>ミスキー</rt><rp>)</rp></ruby> b</p>',
				),
			).toBe('a Misskey(ミスキー)Misskey(ミス キー)Misskey(ミスキー) b');
		});

		test('ruby with other inline tags', () => {
			expect(
				mfmService.fromHtml('<p>a <ruby><strong>Misskey</strong><rp>(</rp><rt>ミスキー</rt><rp>)</rp> b</ruby> c</p>'),
			).toBe('a **Misskey**(ミスキー) b c');
		});

		test('要素を含む rt は、ruby にせず中身を解析する', () => {
			expect(mfmService.fromHtml('<p>a <ruby>Misskey<rp>(</rp><rt><b>ミスキー</b></rt><rp>)</rp></ruby> b</p>')).toBe(
				'a Misskey(**ミスキー**) b',
			);
			expect(mfmService.fromHtml('<p>a <ruby>Miss<rt><ruby>key<rt>キー</rt></ruby></rt></ruby> b</p>')).toBe(
				'a Miss$[ruby key キー] b',
			);
		});

		test('ホストを取り出せないメンションのリンクは、本文だけを残す', () => {
			expect(mfmService.fromHtml('<p>a <a href="/users/alice">@alice</a> b</p>')).toBe('a @alice b');
		});

		test('mention', () => {
			expect(
				mfmService.fromHtml('<p>a <a href="https://example.com/@user" class="u-url mention">@user</a> d</p>'),
			).toBe('a @user@example.com d');
		});

		test('hashtag', () => {
			expect(mfmService.fromHtml('<p>a <a href="https://example.com/tags/a">#a</a> d</p>', ['#a'])).toBe('a #a d');
		});
	});
});
