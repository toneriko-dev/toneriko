/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { compileKeywordRegexp } from '@/misc/is-keyword-included.js';
import { isQuotePacked, isRenotePacked } from '@/misc/is-renote.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';

/**
 * 1 回の判定で正規表現の照合に使う量 (命令数 × 文字数) の上限。
 * RE2 の照合の時間はこの積に比例し、上限まで使っても数十ミリ秒で終わる。超える正規表現は、合わないものとして扱う。
 */
const MAX_REGEXP_COST = 4_000_000;

type WordMuteProfile = Pick<MiUserProfile, 'userId' | 'mutedWords' | 'hardMutedWords'>;

/** 単なるリノートなら、画面に出るリノート先のノート。 */
function getShownNote(note: Packed<'Note'>): Packed<'Note'> | null {
	return isRenotePacked(note) && !isQuotePacked(note) ? (note.renote ?? null) : note;
}

/** 画面のワードミュート (packages/frontend の check-word-mute.ts) と同じ意味で、ノート・返信先・引用先を見る。 */
function matchesMutedWords(note: Packed<'Note'>, meId: MiUser['id'], mutedWords: MiUserProfile['mutedWords']): boolean {
	if (mutedWords.length === 0) return false;

	const texts = [note, note.reply, note.renote]
		.filter((target) => target != null && target.userId !== meId)
		.map((target) => `${target!.cw ?? ''}\n${target!.text ?? ''}`.trim())
		.filter((text) => text !== '');

	let remainingCost = MAX_REGEXP_COST;
	return texts.some((text) =>
		mutedWords.some((filter) => {
			if (Array.isArray(filter)) {
				const keywords = filter.filter((keyword) => keyword !== '');
				return keywords.length > 0 && keywords.every((keyword) => text.includes(keyword));
			}
			const regexp = compileKeywordRegexp(filter);
			const cost = regexp == null ? 0 : regexp.programSize() * text.length;
			if (regexp == null || cost > remainingCost) return false;
			remainingCost -= cost;
			return regexp.test(text);
		}),
	);
}

/**
 * ハードワードミュートに合うので、通知そのものを作らないか。自分のノートについての通知は常に作る。
 *
 * note は、通知を受け取る本人に向けて packNote した結果を渡す。本人に見えないノートは本文が除かれているので合わない。
 * 元のノートで判定すると、見えない本文に語が含まれることを、通知の有無から知られてしまう。
 */
export function isNotificationHardMuted(note: Packed<'Note'>, profile: WordMuteProfile): boolean {
	const shown = getShownNote(note);
	return (
		shown != null && shown.userId !== profile.userId && matchesMutedWords(shown, profile.userId, profile.hardMutedWords)
	);
}

/** 通知に本文を出さないか。自分のノートでも、返信先か引用先がミュートした語に合えば、要約にその本文が入るので出さない。 */
export function shouldOmitNotificationNoteBody(note: Packed<'Note'>, profile: WordMuteProfile): boolean {
	const shown = getShownNote(note);
	return shown != null && matchesMutedWords(shown, profile.userId, [...profile.mutedWords, ...profile.hardMutedWords]);
}
