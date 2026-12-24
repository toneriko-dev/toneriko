/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MiUser } from './User.js';

export class MiAnnouncement {
	public id: string;

	public updatedAt: Date | null;

	public text: string;

	public title: string;

	public imageUrl: string | null;

	public icon: 'info' | 'warning' | 'error' | 'success';

	// normal=一覧のみ、banner=一覧とバナー、dialog=一覧とダイアログ。
	public display: 'normal' | 'banner' | 'dialog';

	public needConfirmationToRead: boolean;

	/** 管理者が終了していなければ true。終了日時を過ぎたかは含まないので、判定には isAnnouncementActive を使う。 */
	public isActive: boolean;

	/** お知らせを自動で終える日時。null なら自動では終えない。 */
	public autoArchiveAt: Date | null;

	public forExistingUsers: boolean;

	public silence: boolean;

	public userId: MiUser['id'] | null;

	public user: MiUser | null;

	constructor(data: Partial<MiAnnouncement>) {
		if (data == null) {
			return;
		}

		for (const [k, v] of Object.entries(data)) {
			(this as Record<string, unknown>)[k] = v;
		}
	}
}
