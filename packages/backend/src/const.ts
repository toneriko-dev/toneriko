/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export const MAX_NOTE_TEXT_LENGTH = 3000;

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const USER_ONLINE_THRESHOLD = 1000 * 60 * 10;

export const PER_NOTE_REACTION_USER_PAIR_CACHE_MAX = 16;

/** 名前とプロフィールで使う絵文字として、利用者ごとに保存する最大数。ノートやユーザーを返すたびに全件を引く。 */
export const MAX_USER_EMOJIS = 128;

// DB_* の値は DB スキーマと一致させる。

/**
 * DB に保存できるノート本文の最大文字数。サロゲートペアは1文字として数える。
 */
export const DB_MAX_NOTE_TEXT_LENGTH = 8192;

/** note.cw / note_draft.cw の列長 (varchar(512))。超える値は DB が受け付けない。 */
export const DB_MAX_NOTE_CW_LENGTH = 512;

/** DB に保存できる画像説明文の最大文字数。サロゲートペアは1文字として数える。 */
export const DB_MAX_IMAGE_COMMENT_LENGTH = 512;

/** チャンネルに固定できるノートの件数。 */
export const MAX_CHANNEL_PINNED_NOTES = 50;

/** ページのブロックの件数。入れ子のブロックも数える。 */
export const MAX_PAGE_BLOCKS = 1024;

/** ページのブロックの深さ。最上位のセクションの見出しが h2 なので、h6 のセクションの中身までを許す。 */
export const MAX_PAGE_BLOCK_DEPTH = 6;

export const FILE_TYPE_IMAGE = [
	'image/png',
	'image/gif',
	'image/jpeg',
	'image/webp',
	'image/avif',
	'image/apng',
	'image/bmp',
	'image/tiff',
	'image/x-icon',
];

export const PRODUCT_NAME = 'Toneriko';

// メディアプロキシが自分自身や他のプロキシを経由し続けるのを防ぐため、
// リクエスト元の User-Agent がこのトークンを含む場合は中継を拒否する。
// `misskey/` は Misskey 系実装が共通で名乗るため、製品名と別に検査する。
export const PROXY_LOOP_USER_AGENT_TOKENS = [`${PRODUCT_NAME.toLowerCase()}/`, 'misskey/'];

// 一覧外は application/octet-stream で返す。XSS を防ぐため SVG は許可しない。
export const FILE_TYPE_BROWSERSAFE = [
	'image/png',
	'image/gif',
	'image/jpeg',
	'image/webp',
	'image/avif',
	'image/apng',
	'image/bmp',
	'image/tiff',
	'image/x-icon',

	// OggS コンテナ
	'audio/opus',
	'video/ogg',
	'audio/ogg',
	'application/ogg',

	// ISO ベースメディアファイル形式
	'video/quicktime',
	'video/mp4',
	'audio/mp4',
	'video/x-m4v',
	'audio/x-m4a',
	'video/3gpp',
	'video/3gpp2',

	'video/mpeg',
	'audio/mpeg',

	'video/webm',
	'audio/webm',

	'audio/aac',

	// https://github.com/misskey-dev/misskey/pull/10686
	'audio/flac',
	'audio/wav',
];
/*
https://github.com/sindresorhus/file-type/blob/main/supported.js
https://github.com/sindresorhus/file-type/blob/main/core.js
https://developer.mozilla.org/en-US/docs/Web/Media/Formats/Containers
*/
