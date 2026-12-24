/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { judgeNotificationWordMute } from '@/core/notification/note-word-mute.js';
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

describe('正規表現の意味を、画面のワードミュートとそろえる', () => {
	test.each([
		// 全角の空白は \s に含まれる。
		[String.raw`/A\SB/`, 'A　B', false],
		[String.raw`/A\sB/`, 'A　B', true],
		[String.raw`/^[\s\d]+$/`, '1　2', true],
		[String.raw`/^[^\s]+$/`, 'A　B', false],
		[String.raw`/^[\S]+$/i`, 'A　B', false],
		[String.raw`/[\s\S]{3}/`, 'A　B', true],
		[String.raw`/\u0041/`, 'A', true],
		[String.raw`/[\u3041-\u3093]/`, 'あ', true],
		[String.raw`/\x41\cJ?/`, 'A', true],
		[String.raw`/a.b/`, 'a\u2028b', false],
		// u がなければ、絵文字は 2 文字に数える。
		[String.raw`/^.$/`, '😀', false],
		[String.raw`/^.$/u`, '😀', true],
		[String.raw`/^[😀]+$/`, '😀', true],
		[String.raw`/[^a]/i`, 'A', false],
		// ケルビン記号と k は、u がなければ同じとみなさない。
		[String.raw`/k/i`, '\u212a', false],
		[String.raw`/é/i`, 'É', true],
		[String.raw`/\p{L}/`, 'あ', false],
		[String.raw`/ネタ(?:バレ|ばれ)+?/g`, '映画のネタばれ', true],
		[String.raw`/(?<word>a{2,3}){2}|b{,2}/`, 'b{,2}', true],
		[String.raw`/^b$/m`, 'a\nb', true],
		[String.raw`/a$/`, 'a\nb', false],
		[String.raw`/\bcat\b/i`, 'a CAT.', true],
	])('%s と %j', (filter, text, expected) => {
		expect(onScreen(filter, text)).toBe(expected);
		expect(onServer(filter, text)).toBe(expected);
	});

	test('同じ意味で照合できない正規表現は、合わないものとして扱う', () => {
		for (const [filter, text] of [
			[String.raw`/spoiler/y`, 'spoiler'],
			[String.raw`/spoiler/y`, 'no spoiler'],
			[String.raw`/(a)\1/`, 'aa'],
			[String.raw`/a(?=b)/`, 'ab'],
			[String.raw`/^b/m`, 'a\rb'],
			[String.raw`/\p{L}/u`, 'a'],
			[String.raw`/a/iu`, 'a'],
			[String.raw`/(/`, '('],
		] as const) {
			expect(onServer(filter, text), filter).toBe(false);
		}
	});

	test('どの組み合わせでも、画面で合わないノートを消さない', () => {
		const atom = fc.constantFrom(
			...['a', 'K', 'あ', '　', ' ', '.', '\\s', '\\S', '\\w', '\\W', '\\d', '\\D', '\\b', '\\B', '^', '$', '😀'],
			...[
				'[a-z]',
				'[^a　]',
				'[\\s1]',
				'[^\\S]',
				'[\\W_]',
				'[^\\w😀]',
				'[\\u0080-\\uffff]',
				'[a\\-z]',
				'[-a]',
				'[\\d-x]',
				'\\u3042',
				'\\-',
				'{',
				'(?:a|　)',
				'(k|あ)',
			],
		);
		const pattern = fc
			.array(fc.tuple(atom, fc.constantFrom('', '', '', '*', '+', '?', '{2}', '{1,2}?')), {
				minLength: 1,
				maxLength: 5,
			})
			.map((parts) => parts.map(([body, quantifier]) => body + quantifier).join(''));
		const text = fc
			.array(fc.constantFrom(...'aAkKzſ\u212aéÉあ　 \n\u2028\ufeff1_-{', '😀', '😁', '\ud83d'), {
				minLength: 1,
				maxLength: 8,
			})
			.map((chars) => chars.join(''));
		let supported = 0;
		let matched = 0;
		fc.assert(
			fc.property(pattern, fc.constantFrom('', 'i', 's', 'm', 'g', 'u', 'is'), text, (source, flags, value) => {
				const filter = `/${source}/${flags}`;
				const screen = onScreen(filter, value);
				const server = onServer(filter, value);
				if (server) expect(screen, `${filter} ${JSON.stringify(value)}`).toBe(true);
				// m で行を分ける文字が改行以外にあるときだけ、サーバーは照合しない。
				if (!(flags === 'm' && value.includes('\u2028'))) {
					expect(server, `${filter} ${JSON.stringify(value)}`).toBe(screen);
					supported++;
				}
				if (server) matched++;
			}),
			{ numRuns: 5000 },
		);
		expect(supported).toBeGreaterThan(4000);
		expect(matched).toBeGreaterThan(500);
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
