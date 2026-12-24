/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type * as Misskey from 'misskey-js';
import { i18n } from '@/i18n.js';
import { toDatetimeLocalValue } from '@/utility/datetime-local.js';

/** お知らせが続いているか。isActive は取得した時点の値なので、画面を開いている間に過ぎた終了日時も見る。 */
export function isAnnouncementActive(
	announcement: Pick<Misskey.entities.Announcement, 'isActive' | 'autoArchiveAt'>,
	now: number,
): boolean {
	return announcement.isActive && (announcement.autoArchiveAt == null || Date.parse(announcement.autoArchiveAt) > now);
}

/** 終了日時を、手元のタイムゾーンの入力欄の値にする。 */
export function toAutoArchiveAtInput(autoArchiveAt: string | null | undefined): string {
	return autoArchiveAt == null ? '' : toDatetimeLocalValue(autoArchiveAt);
}

/** 入力欄の値を API に渡す時刻にする。入力欄は秒を持たないので、変えていなければ元の時刻を返す。 */
export function fromAutoArchiveAtInput(input: string, current: string | null | undefined): number | null {
	if (input === '') {
		return null;
	}
	return new Date(current != null && input === toAutoArchiveAtInput(current) ? current : input).getTime();
}

const invalidAutoArchiveAt = { text: i18n.ts._announcement.autoArchiveAtMustBeFuture };

/** 終了日時に過去を指定したときのエラー。 */
export const autoArchiveAtErrors = {
	'0f7a4c0b-6d1e-4f43-a7a5-3b0c9d8e5f21': invalidAutoArchiveAt,
	'6b2d9e14-8c57-4a3f-9e60-c41f7a05b8d3': invalidAutoArchiveAt,
};
