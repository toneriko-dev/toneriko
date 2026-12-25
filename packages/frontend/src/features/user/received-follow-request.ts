/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { updateCurrentAccountPartial } from '@/accounts.js';
import { misskeyApi } from '@/utility/misskey-api.js';

/** 届いたフォロー申請に答えた後に呼ぶ。残りがなければ、メニューの印を消す。 */
export async function refreshReceivedFollowRequestMark(): Promise<void> {
	const requests = await misskeyApi('following/requests/list', { limit: 1 });
	updateCurrentAccountPartial({ hasPendingReceivedFollowRequest: requests.length > 0 });
}
