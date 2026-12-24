/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { URL } from 'node:url';
import * as htmlParser from 'node-html-parser';
import type { Config } from '@/config.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { parseUntrustedHtml } from '@/misc/parse-untrusted-html.js';
import type { IMentionedRemoteUsers } from '@/models/Note.js';
import { mfmToHtml } from '@/core/mfm/mfm-to-html.js';
import type * as mfm from 'mfm-js';

const urlRegex = /^https?:\/\/[\w\/:%#@$&?!()\[\]~.,=+\-]+/;
const urlRegexFull = /^https?:\/\/[\w\/:%#@$&?!()\[\]~.,=+\-]+$/;

/**
 * a タグを MFM へ変換する。ハッシュタグ・メンション・リンクのどれとして扱うかは、
 * 本文とhref とrel の組み合わせで決まる。
 */
function anchorToMfm(
	node: htmlParser.HTMLElement,
	txt: string,
	normalizedHashtagNames: Set<string> | undefined,
): string {
	const rel = node.attributes['rel'];
	const href = node.attributes['href'];

	if (normalizedHashtagNames && href != null && normalizedHashtagNames.has(normalizeForSearch(txt))) {
		return txt;
	}

	if (txt.startsWith('@') && !(rel != null && rel.startsWith('me '))) {
		const part = txt.split('@');
		// ホストのない @user 形式には href のホストを補い、@user@host 形式はそのまま扱う。
		if (part.length === 2 && href) {
			const hostname = URL.parse(href)?.hostname;
			return hostname ? `${txt}@${hostname}` : txt;
		}
		if (part.length === 3) {
			return txt;
		}
		return '';
	}

	if (!href && !txt) {
		return '';
	}
	if (!href) {
		return txt;
	}
	if (!txt || txt === href) {
		return urlRegexFull.test(href) ? href : `<${href}>`;
	}
	return href.match(urlRegex) && !urlRegexFull.test(href) ? `[${txt}](<${href}>)` : `[${txt}](${href})`;
}

/** ノード配下のテキストを、br だけ改行に置き換えて連結する。 */
function getText(node: htmlParser.Node): string {
	if (node instanceof htmlParser.TextNode) {
		return node.textContent;
	}
	if (!(node instanceof htmlParser.HTMLElement)) {
		return '';
	}
	if (node.tagName === 'BR') {
		return '\n';
	}
	if (node.childNodes != null) {
		return node.childNodes.map((n) => getText(n)).join('');
	}
	return '';
}

/** ruby として扱えない文字。含まれていたら MFM の $[ruby ] 記法に載せられない。 */
const RUBY_UNSUPPORTED = /\s|\[|\]/;

/**
 * ruby タグから (親文字, ふりがな) の対を取り出す。
 *
 * MFM の記法に載せられない中身 (空白や括弧、想定外の子要素) が混ざっていたら null を返す。
 * 呼び出し側はその場合、通常のテキストとして解析し直す。
 */
function parseRubyPairs(node: htmlParser.HTMLElement): [string, string][] | null {
	const ruby: [string, string][] = [];

	for (const child of node.childNodes) {
		if (child instanceof htmlParser.TextNode && !RUBY_UNSUPPORTED.test(child.textContent)) {
			ruby.push([child.textContent, '']);
			continue;
		}

		if (!(child instanceof htmlParser.HTMLElement)) {
			continue;
		}
		if (child.tagName === 'RP') {
			continue;
		}

		if (child.tagName === 'RT' && ruby.length > 0) {
			// 入れ子の ruby では、段ごとに部分木全体を読み直すと深さの 2 乗の時間がかかる。
			// 要素を含む rt は読まずに、通常のテキストとして解析させる。
			if (child.childNodes.some((node) => node instanceof htmlParser.HTMLElement)) {
				return null;
			}
			const rt = getText(child);
			if (RUBY_UNSUPPORTED.test(rt)) {
				return null;
			}
			ruby.at(-1)![1] = rt;
			continue;
		}

		return null;
	}

	return ruby;
}

/** 中身が「RE: 引用先へのリンク」だけの要素か。リンクの文字も URL に限る。 */
function isQuoteLink(element: htmlParser.HTMLElement, quoteUrls: string[]): boolean {
	let link: htmlParser.HTMLElement | null = null;
	let label = '';
	for (const child of element.childNodes) {
		if (child instanceof htmlParser.TextNode) {
			if (link != null && child.textContent.trim() !== '') return false;
			label += child.textContent;
		} else if (child instanceof htmlParser.HTMLElement && child.tagName !== 'BR') {
			if (link != null || child.tagName !== 'A') return false;
			link = child;
		}
	}
	const href = link?.attributes['href'];
	return (
		link != null &&
		href != null &&
		quoteUrls.includes(href) &&
		/^(?:RE|QT):$/i.test(label.trim()) &&
		getText(link).trim() === href
	);
}

/**
 * 送り手が本文へ足した、引用先へのリンクの要素 (class が quote-inline) を探す。
 * 最も外側のものを選び、同じ深さに 2 つ以上あれば、どれか分からないので選ばない。
 */
function findQuoteLink(root: htmlParser.HTMLElement, quoteUrls: string[]): htmlParser.HTMLElement | null {
	for (let level = [root]; level.length > 0;) {
		const found = level.filter(
			(element) => element.classList.contains('quote-inline') && isQuoteLink(element, quoteUrls),
		);
		if (found.length > 0) return found.length === 1 ? found[0]! : null;
		level = level.flatMap((element) => element.childNodes.filter((node) => node instanceof htmlParser.HTMLElement));
	}
	return null;
}

export function createMfmService(config: Config) {
	/**
	 * quoteUrls (引用先の URL) を渡すと、引用に対応しない相手のために送り手が本文へ足した、引用先へのリンクを除く。
	 */
	function fromHtml(html: string, hashtagNames?: string[], options: { quoteUrls?: string[] } = {}): string {
		// Pixelfed など一部の AP サーバーは改行だけでなく br タグも使う。
		html = html.replaceAll(/<br\s?\/?>\r?\n/gi, '\n');

		const normalizedHashtagNames =
			hashtagNames == null ? undefined : new Set<string>(hashtagNames.map((x) => normalizeForSearch(x)));

		const doc = parseUntrustedHtml(`<div>${html}</div>`);

		let text = '';
		const quoteLink = options.quoteUrls == null ? null : findQuoteLink(doc, options.quoteUrls);

		for (const n of doc.childNodes) {
			analyze(n);
		}

		return text.trim();

		function analyzeChildren(childNodes: htmlParser.Node[] | null): void {
			if (childNodes != null) {
				for (const n of childNodes) {
					analyze(n);
				}
			}
		}

		function analyze(node: htmlParser.Node) {
			if (node instanceof htmlParser.TextNode) {
				text += node.textContent;
				return;
			}

			if (!(node instanceof htmlParser.HTMLElement)) {
				return;
			}

			if (node === quoteLink) {
				return;
			}

			switch (node.tagName) {
				case 'BR': {
					text += '\n';
					break;
				}

				case 'A': {
					text += anchorToMfm(node, getText(node), normalizedHashtagNames);
					break;
				}

				case 'H1': {
					text += '【';
					analyzeChildren(node.childNodes);
					text += '】\n';
					break;
				}

				case 'B':
				case 'STRONG': {
					text += '**';
					analyzeChildren(node.childNodes);
					text += '**';
					break;
				}

				case 'SMALL': {
					text += '<small>';
					analyzeChildren(node.childNodes);
					text += '</small>';
					break;
				}

				case 'S':
				case 'DEL': {
					text += '~~';
					analyzeChildren(node.childNodes);
					text += '~~';
					break;
				}

				case 'I':
				case 'EM': {
					text += '<i>';
					analyzeChildren(node.childNodes);
					text += '</i>';
					break;
				}

				case 'RUBY': {
					const ruby = parseRubyPairs(node);
					if (ruby == null) {
						analyzeChildren(node.childNodes);
					} else {
						for (const [base, rt] of ruby) {
							text += `$[ruby ${base} ${rt}]`;
						}
					}
					break;
				}

				case 'PRE': {
					if (
						node.childNodes.length === 1 &&
						node.childNodes[0] instanceof htmlParser.HTMLElement &&
						node.childNodes[0].tagName === 'CODE'
					) {
						text += '\n```\n';
						text += getText(node.childNodes[0]);
						text += '\n```\n';
					} else if (
						node.childNodes.length === 1 &&
						node.childNodes[0] instanceof htmlParser.TextNode &&
						node.childNodes[0].textContent.startsWith('<code>') &&
						node.childNodes[0].textContent.endsWith('</code>')
					) {
						text += '\n```\n';
						text += node.childNodes[0].textContent.slice(6, -7);
						text += '\n```\n';
					} else {
						analyzeChildren(node.childNodes);
					}
					break;
				}

				case 'CODE': {
					text += '`';
					analyzeChildren(node.childNodes);
					text += '`';
					break;
				}

				case 'BLOCKQUOTE': {
					const t = getText(node);
					if (t) {
						text += '\n> ';
						text += t.split('\n').join('\n> ');
					}
					break;
				}

				case 'P':
				case 'H2':
				case 'H3':
				case 'H4':
				case 'H5':
				case 'H6': {
					text += '\n\n';
					analyzeChildren(node.childNodes);
					break;
				}

				case 'DIV':
				case 'HEADER':
				case 'FOOTER':
				case 'ARTICLE':
				case 'LI':
				case 'DT':
				case 'DD': {
					text += '\n';
					analyzeChildren(node.childNodes);
					break;
				}

				default: {
					analyzeChildren(node.childNodes);
					break;
				}
			}
		}
	}

	function toHtml(
		nodes: readonly mfm.MfmNode[] | null,
		mentionedRemoteUsers: IMentionedRemoteUsers = [],
		extraHtml: string | null = null,
	) {
		return mfmToHtml(config, nodes, mentionedRemoteUsers, extraHtml);
	}

	return { fromHtml, toHtml };
}

export type MfmService = ReturnType<typeof createMfmService>;
