/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MiEmoji } from '@/models/Emoji.js';

/**
 * クライアントへ渡す画像の URL を返す。http(s) の絶対 URL でなければ null を返す。
 * リモートの絵文字の URL は相手のサーバーが決める。相対 URL を渡すと、クライアントは自サーバーのパスとして読んでしまう。
 */
export function resolveEmojiImageUrl(emoji: Pick<MiEmoji, 'publicUrl' | 'originalUrl'>): string | null {
	// publicUrl は空文字列のことがある。
	const url = emoji.publicUrl || emoji.originalUrl;
	return /^https?:\/\//i.test(url) ? url : null;
}
