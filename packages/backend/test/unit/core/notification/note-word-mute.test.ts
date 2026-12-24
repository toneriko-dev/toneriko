/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { judgeNotificationWordMute } from '@/core/notification/note-word-mute.js';
import { compileJsRegexp } from '@/misc/js-regexp.js';
import type { Packed } from '@/misc/json-schema.js';
import { checkWordMute } from '../../../../../frontend/src/features/note/check-word-mute.js';

type PackedNote = Packed<'Note'>;

const note = (text: string | null, values: Partial<PackedNote> = {}) =>
	({
		userId: 'other',
		text,
		cw: null,
		replyId: values.reply ? 'reply' : null,
		renoteId: values.renote ? 'renote' : null,
		...values,
	}) as PackedNote;

const judge = (target: PackedNote, words: { hard?: (string | string[])[]; soft?: (string | string[])[] }) =>
	judgeNotificationWordMute(target, {
		userId: 'me',
		hardMutedWords: words.hard ?? [],
		mutedWords: words.soft ?? [],
	});
const onServer = (filter: string, text: string) => judge(note(text), { hard: [filter] }).muted;
const onScreen = (filter: string, text: string) =>
	checkWordMute(note(text) as Parameters<typeof checkWordMute>[0], null, [filter]) !== false;

describe('正規表現は、画面のワードミュートと同じ意味になるものだけを照合する', () => {
	test.each([
		// 全角の空白は \s に含まれる。
		[String.raw`/A\sB/`, 'A　B', true],
		[String.raw`/^[\s\d]+$/`, '1　2', true],
		[String.raw`/^[^\s]+$/`, 'A　B', false],
		[String.raw`/a.b/`, 'a\u2028b', false],
		// 絵文字は 2 文字に数える。
		[String.raw`/^.$/`, '😀', false],
		[String.raw`/^[^a]{2}$/`, '😀', true],
		[String.raw`/[^a]/i`, 'A', false],
		[String.raw`/[b-d]あ/i`, 'Cあ', true],
		// ケルビン記号と長い s は、k と s と同じとみなさない。
		[String.raw`/k/i`, '\u212a', false],
		[String.raw`/[r-t]/i`, '\u017f', false],
		[String.raw`/ネタ(?:バレ|ばれ)+?/`, '映画のネタばれ', true],
		[String.raw`/^[ぁ-ん]{2,3}$/`, 'ねたば', true],
		[String.raw`/^(a{2,}|b)?$/`, 'aaa', true],
		[String.raw`/^a{0}b{2,3}$/`, 'bb', true],
		[String.raw`/^a{0,10}$/`, 'a', true],
		[String.raw`/a$/`, 'a\nb', false],
		[String.raw`/https:\/\/a\.example\/\?\[\-\]/i`, 'HTTPS://A.EXAMPLE/?[-]', true],
	])('照合する: %s と %j', (filter, text, expected) => {
		expect(compileJsRegexp(filter), filter).not.toBeNull();
		expect(onScreen(filter, text)).toBe(expected);
		expect(onServer(filter, text)).toBe(expected);
	});

	test.each([
		// 大文字で始まるものは、JavaScript ではただの文字を表す。
		[String.raw`/\X41/`, 'A'],
		[String.raw`/[\X41]/`, 'A'],
		[String.raw`/\X41/i`, 'a'],
		[String.raw`/[\X41]/i`, 'a'],
		[String.raw`/\U3042/`, 'あ'],
		[String.raw`/[\U3042]/`, 'あ'],
		[String.raw`/\Ci/`, 'x\ty'],
		[String.raw`/[\Ci]/`, 'x\ty'],
		[String.raw`/\x41/`, 'A'],
		[String.raw`/\u3042/`, 'あ'],
		[String.raw`/\cI/`, 'x\ty'],
		[String.raw`/A\SB/`, 'A　B'],
		[String.raw`/\bcat\b/`, 'cat'],
		[String.raw`/\w/`, 'a'],
		[String.raw`/\p{L}/u`, 'a'],
		[String.raw`/(a)\1/`, 'aa'],
		[String.raw`/a(?=b)/`, 'ab'],
		[String.raw`/(?<n>a)/`, 'a'],
		[String.raw`/[^]/`, '^'],
		[String.raw`/[]a]/`, 'a]'],
		[String.raw`/[!-~]/`, 'a'],
		[String.raw`/b{,2}/`, 'b{,2}'],
		[String.raw`/a{02}/`, 'a{02}'],
		[String.raw`/a{02,}/`, 'a{02,}'],
		[String.raw`/a{2,03}/`, 'a{2,03}'],
		[String.raw`/a{1,02}/`, 'a'],
		[String.raw`/a{00}/`, 'a{00}'],
		[String.raw`/😀/`, '😀'],
		[String.raw`/[😀]/`, '😁'],
		[String.raw`/é/i`, 'É'],
		[String.raw`/ß/i`, 'ß'],
		['/\u212a/i', 'k'],
		[String.raw`/spoiler/y`, 'no spoiler'],
		[String.raw`/a/g`, 'a'],
		[String.raw`/a/iu`, 'a'],
		[String.raw`/^b/m`, 'a\rb'],
		[String.raw`/(/`, '('],
		[String.raw`/[/`, '['],
		[String.raw`/a**/`, 'a'],
	])('照合しない: %s', (filter, text) => {
		expect(compileJsRegexp(filter)).toBeNull();
		expect(onServer(filter, text)).toBe(false);
	});

	test('i では、別の文字と同じとみなされる文字を、ASCII の英字のほかは受け付けない', () => {
		const canonicalize = (char: string) => {
			const upper = char.toUpperCase();
			return upper.length > 1 || upper < '\x80' ? char : upper;
		};
		const accepted = Array.from({ length: 0xff80 }, (_, index) => String.fromCharCode(index + 0x80)).filter(
			(char) => canonicalize(char) !== char && compileJsRegexp(`/${canonicalize(char)}/i`) != null,
		);
		expect(accepted).toEqual([]);
	});

	test('どの組み合わせでも、サーバーで合うなら画面でも合い、受け付ける式では逆も成り立つ', () => {
		const accepted = [
			...['a', 'K', 's', 'あ', '　', ' ', '-', '/', '.', '^', '$', '\\s', '\\d', '\\.', '\\\\', '\\-', '\\]'],
			...['[a-z]', '[^a　]', '[\\s1]', '[^\\s]', '[^\\d\\-]', '[J-L]', '[ぁ-ん1]', '[.^$|]', '[a^]'],
			...['(?:a|　)', '(k|あ)', '(|a)', '(?:^|a)', '(?:a*|b)'],
		];
		const rejected = [
			...['\\X41', '\\U3042', '\\Ci', '\\x41', '\\u3042', '\\cI', '\\S', '\\D', '\\w', '\\W', '\\b', '\\B', '\\1'],
			...['\\0', '\\a', '\\あ', '\\p{L}', '[\\X41]', '[\\U3042]', '[\\Ci]', '[\\b]', '[^]', '[]', '[a-\\d]', '[A-z]'],
			...['[\\d-x]', '[!-~]', '[-a]', '[é]', 'é', 'ſ', '\u212a', '😀', '[😀]', '[あ-😀]', '{', '}', ']', '(?=a)'],
			...['(?!a)', '(?<=a)', '(?<n>a)', '(?i:a)', 'a{02}', 'a{1,02}', 'a{02,}'],
		];
		const quantifier = fc.constantFrom('', '', '', '*', '+', '?', '{2}', '{1,2}?', '{0,}');
		const parts = (atom: fc.Arbitrary<string>) =>
			fc
				.array(fc.tuple(atom, quantifier), { minLength: 1, maxLength: 5 })
				.map((items) => items.map(([body, suffix]) => body + suffix).join(''));
		const chars = (alphabet: string[], maxLength: number) =>
			fc.array(fc.constantFrom(...alphabet), { minLength: 1, maxLength }).map((items) => items.join(''));
		const pattern = fc.oneof(
			parts(fc.constantFrom(...accepted)),
			parts(fc.constantFrom(...accepted, ...rejected)),
			// 構文の区切りを問わず、文字をそのまま並べる。
			chars([...'()[]{}|^$.*+?\\\\\\-,:=!<>/0129sdSDbxXuUcCaAkKzあ　é\u212a', '😀'], 9),
		);
		const text = chars(
			[...'aAbkKzZsSſ\u212aéÉあア　 \t\n\r\u2028\ufeff01349xXuUcCi_-^.\\[]{}', '😀', '\ud83d', '\u{10ffff}'],
			8,
		);
		let compiled = 0;
		let matched = 0;
		fc.assert(
			fc.property(pattern, fc.constantFrom('', '', 'i', 'i', 'g', 'm', 's', 'u', 'y'), text, (source, flags, value) => {
				const filter = `/${source}/${flags}`;
				const screen = onScreen(filter, value);
				const server = onServer(filter, value);
				const label = `${filter} ${JSON.stringify(value)}`;
				if (server) expect(screen, label).toBe(true);
				if (compileJsRegexp(filter) != null) {
					expect(server, label).toBe(screen);
					compiled++;
				}
				if (server) matched++;
			}),
			{ numRuns: 10000 },
		);
		expect(compiled).toBeGreaterThan(1500);
		expect(matched).toBeGreaterThan(300);
	});
});

describe('通知の文面に出るノートを、返信先と引用先の奥まで見る', () => {
	const words = [['spoiler']];
	const spoiler = note('spoiler');

	test('引用先の引用先と、引用先の返信先', () => {
		for (const inner of [{ renote: spoiler }, { reply: spoiler }]) {
			const target = note('a', { renote: note('b', inner) });
			expect(judge(target, { hard: words }).muted).toBe(true);
			expect(judge(target, { soft: words })).toEqual({ muted: false, omitBody: true });
		}
	});

	test('見えないノートから先は文面に出ないので見ない', () => {
		const target = note('a', { renote: note(null, { isHidden: true, renote: spoiler }) });
		expect(judge(target, { hard: words, soft: words })).toEqual({ muted: false, omitBody: false });
	});

	test('自分のノートとその引用先が理由なら、通知はして本文を省く', () => {
		const mine = note('mine', { userId: 'me', renote: spoiler });
		for (const target of [mine, note('hi', { reply: mine }), note(null, { renote: mine })]) {
			expect(judge(target, { hard: words })).toEqual({ muted: false, omitBody: true });
		}
	});
});
