/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { parseId } from '@/misc/id/parse-id.js';
import type { MiUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';

/**
 * 作られたばかりのアカウントからのフォローとして、利用者の承認を待つべきか。
 * リモートの利用者の ID はこのサーバーが見つけた時に付けるので、ID の日時が見つけた日時になる。
 * 本当の作成日は相手のサーバーの申告で、確かめられない。
 */
export function isNewAccountFollowApprovalRequired(
	follower: Pick<MiUser, 'id' | 'host'>,
	followeeProfile: Pick<MiUserProfile, 'followApprovalLocalSeconds' | 'followApprovalRemoteSeconds'>,
): boolean {
	const seconds =
		follower.host == null ? followeeProfile.followApprovalLocalSeconds : followeeProfile.followApprovalRemoteSeconds;
	return seconds != null && Date.now() - parseId(follower.id).date.getTime() < seconds * 1000;
}
