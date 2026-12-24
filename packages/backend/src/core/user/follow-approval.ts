/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { FollowRequestRow } from '@/db/schema/follow-request.js';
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

/**
 * 承認を待っているリモートの Follow が、もう一度届いたものか。
 * 相手の新しい意思表示ではないので、待つ間に期間が過ぎても、それだけでは承認せずに利用者の判断を待つ。
 */
export function isPendingFollowRedelivery(
	request: Pick<FollowRequestRow, 'requestId'> | null,
	requestId: string | undefined,
	followeeProfile: Pick<MiUserProfile, 'followApprovalRemoteSeconds'>,
): boolean {
	return !!followeeProfile.followApprovalRemoteSeconds && requestId != null && request?.requestId === requestId;
}
