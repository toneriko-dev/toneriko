/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { compileJsRegexp } from '@/misc/js-regexp.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';

/**
 * 1 回の判定で正規表現の照合に使う量 (命令数 × 文字数) の上限。
 * RE2 の照合の時間はこの積に比例し、上限まで使っても数十ミリ秒で終わる。超える正規表現は、合わないものとして扱う。
 */
const MAX_REGEXP_COST = 4_000_000;

type WordMuteProfile = Pick<MiUserProfile, 'userId' | 'mutedWords' | 'hardMutedWords'>;

/**
 * 通知の文面 (getNoteSummary) に出るノートの本文を、返信先と引用先の奥まで集める。
 * 自分のノートの本文は含めない。自分のノートから先のものは、自分で返信・引用したものなので分ける。
 */
function collectTexts(note: Packed<'Note'>, meId: MiUser['id']) {
	const texts: string[] = [];
	const textsBeyondMine: string[] = [];
	const visit = (target: Packed<'Note'>, beyondMine: boolean) => {
		if (target.isHidden || target.deletedAt) return;
		const isMine = target.userId === meId;
		const text = `${target.cw ?? ''}\n${target.text ?? ''}`.trim();
		if (!isMine && text !== '') (beyondMine ? textsBeyondMine : texts).push(text);
		for (const related of [target.reply, target.renote]) {
			if (related != null) visit(related, beyondMine || isMine);
		}
	};
	visit(note, false);
	return { texts, textsBeyondMine };
}

/** 画面のワードミュート (packages/frontend の check-word-mute.ts) と同じ意味で照合する。 */
function matchesMutedWords(texts: string[], mutedWords: MiUserProfile['mutedWords']): boolean {
	let remainingCost = MAX_REGEXP_COST;
	return texts.some((text) =>
		mutedWords.some((filter) => {
			if (Array.isArray(filter)) {
				const keywords = filter.filter((keyword) => keyword !== '');
				return keywords.length > 0 && keywords.every((keyword) => text.includes(keyword));
			}
			const regexp = compileJsRegexp(filter);
			const cost = regexp == null ? 0 : regexp.programSize * text.length;
			if (regexp == null || cost > remainingCost) return false;
			remainingCost -= cost;
			return regexp.test(text);
		}),
	);
}

/**
 * ノートについての通知を、ワードミュートでどう扱うか。
 *
 * - muted: ハードワードミュートに合うので、通知そのものを作らない。
 *   自分のノートへの反応と、自分のノートの先だけが合うものは、通知は作って本文を省く。
 * - omitBody: 通知に本文を出さない。
 *
 * note は、通知を受け取る本人に向けて packNote した結果を渡す。本人に見えないノートは本文が除かれているので合わない。
 * 元のノートで判定すると、見えない本文に語が含まれることを、通知の有無から知られてしまう。
 */
export function judgeNotificationWordMute(
	note: Packed<'Note'>,
	{ userId, mutedWords, hardMutedWords }: WordMuteProfile,
): { muted: boolean; omitBody: boolean } {
	if (mutedWords.length === 0 && hardMutedWords.length === 0) return { muted: false, omitBody: false };
	const { texts, textsBeyondMine } = collectTexts(note, userId);
	if (matchesMutedWords(texts, hardMutedWords)) return { muted: true, omitBody: true };
	return {
		muted: false,
		omitBody:
			matchesMutedWords([...texts, ...textsBeyondMine], mutedWords) ||
			matchesMutedWords(textsBeyondMine, hardMutedWords),
	};
}
