/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import type * as Misskey from 'misskey-js';

type CompiledMute = { source: string[]; keywords: string[] } | { source: string; regexp: RegExp };

const compiledMutesCache = new WeakMap<(string | string[])[], CompiledMute[]>();

function compileMutes(mutedWords: (string | string[])[]): CompiledMute[] {
	const cached = compiledMutesCache.get(mutedWords);
	if (cached != null) {
		return cached;
	}

	const compiled: CompiledMute[] = [];
	for (const filter of mutedWords) {
		if (Array.isArray(filter)) {
			const keywords = filter.filter((keyword) => keyword !== '');
			if (keywords.length > 0) {
				compiled.push({ source: filter, keywords });
			}
			continue;
		}

		const regexp = filter.match(/^\/(.+)\/(.*)$/);
		if (regexp == null) {
			continue;
		}
		const source = regexp[1];
		if (source == null) {
			continue;
		}
		try {
			compiled.push({ source: filter, regexp: new RegExp(source, regexp[2] ?? '') });
		} catch {}
	}

	compiledMutesCache.set(mutedWords, compiled);
	return compiled;
}

export function checkWordMute(
	note: Misskey.entities.Note,
	me: Misskey.entities.UserLite | null | undefined,
	mutedWords: (string | string[])[],
): (string | string[])[] | false {
	if (me && note.userId === me.id) {
		return false;
	}

	if (mutedWords.length > 0) {
		const text = ((note.cw ?? '') + '\n' + (note.text ?? '')).trim();

		if (text === '') {
			return false;
		}

		const matched: (string | string[])[] = [];
		for (const filter of compileMutes(mutedWords)) {
			if ('keywords' in filter) {
				if (filter.keywords.every((keyword) => text.includes(keyword))) {
					matched.push(filter.source);
				}
			} else {
				filter.regexp.lastIndex = 0;
				if (filter.regexp.test(text)) {
					matched.push(filter.source);
				}
			}
		}

		if (matched.length > 0) {
			return matched;
		}
	}

	return false;
}

/** ノート本体・返信先・引用先の順に見て、最初に合ったノートの、合った語を返す。 */
export function checkWordMuteWithRelated(
	note: Misskey.entities.Note,
	me: Misskey.entities.UserLite | null | undefined,
	mutedWords: (string | string[])[],
): (string | string[])[] | false {
	for (const target of [note, note.reply, note.renote]) {
		const matched = target != null && checkWordMute(target, me, mutedWords);
		if (matched) {
			return matched;
		}
	}
	return false;
}

/** 通知の文面 (getNoteSummary) に出るノートを、返信先と引用先の奥まで見て、合うものがあるか。 */
export function isNoteSummaryWordMuted(
	note: Misskey.entities.Note,
	me: Misskey.entities.UserLite | null | undefined,
	mutedWords: (string | string[])[],
): boolean {
	if (note.isHidden || note.deletedAt) {
		return false;
	}
	return (
		checkWordMute(note, me, mutedWords) !== false ||
		[note.reply, note.renote].some((related) => related != null && isNoteSummaryWordMuted(related, me, mutedWords))
	);
}
