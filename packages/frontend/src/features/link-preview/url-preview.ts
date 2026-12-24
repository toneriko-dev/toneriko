/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { computed } from 'vue';
import { hostname } from '@/shared/utility/config.js';
import { instance } from '@/instance.js';
import { prefer } from '@/preferences.js';

export const isEnabledUrlPreview = computed(() => instance.enableUrlPreview && !prefer.dataSaver.disableUrlPreview);

const allowedPlayerFeatures = [
	'autoplay',
	'clipboard-write',
	'fullscreen',
	'encrypted-media',
	'picture-in-picture',
	'web-share',
];

/**
 * プレイヤーの iframe に渡す allow 属性の値。
 * 再生のパラメーターを読まないサイトもあるので、自動再生しないときは autoplay の許可も渡さない。
 */
export function playerAllowAttribute(allow: string[] | null | undefined, autoplay: boolean): string {
	return (allow ?? ['autoplay', 'encrypted-media', 'fullscreen'])
		.filter((x) => allowedPlayerFeatures.includes(x) && (autoplay || x !== 'autoplay'))
		.join(';');
}

export function transformPlayerUrl(url: string, autoplay: boolean): string {
	const urlObj = new URL(url);
	if (!['https:', 'http:'].includes(urlObj.protocol)) {
		throw new Error('Invalid protocol');
	}

	const urlParams = new URLSearchParams(urlObj.search);

	if (urlObj.hostname === 'player.twitch.tv' || urlObj.hostname === 'clips.twitch.tv') {
		// Twitch の埋め込みには、表示するページのホスト名を parent に指定する必要がある。
		// https://dev.twitch.tv/docs/embed/video-and-clips/
		urlParams.set('parent', hostname);
		urlParams.set('allowfullscreen', '');
		// 指定しないと自動再生になるので、しないときも明示する。
		urlParams.set('autoplay', autoplay ? 'true' : 'false');
	} else {
		urlParams.set('autoplay', autoplay ? '1' : '0');
		urlParams.set('auto_play', autoplay ? '1' : '0');
	}
	urlObj.search = urlParams.toString();

	return urlObj.toString();
}
