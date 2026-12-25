/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Params } from '../validation.js';
import { z } from 'zod';
import { fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { fetchUserProfileByUserIdFromDatabase, updateUserProfileInDatabase } from '@/core/user/user-profile-store.js';
import { listUnreadAnnouncementsForUserFromDatabase } from '@/core/announcement/announcement-store.js';
import { countUnreadNotifications } from '@/core/notification/unread-notifications.js';
import { receivedFollowRequestExistsInDatabase } from '@/core/user/follow-request-store.js';
import { createLogger } from '@/logger.js';
import { listSigninHistoryFromDatabase } from '@/core/account/signin-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { parseId } from '@/misc/id/parse-id.js';
import { paginationParams } from '@/misc/zod-params.js';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type { MiSignin } from '@/models/Signin.js';
import type { MiLocalUser } from '@/models/User.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { packAnnouncement } from '../admin/admin-announcements.js';
import { userDeletedError } from '../error.js';
import { packMeDetailed } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import { parseApiParams } from '../validation.js';
import { resolveApiDateIdPagination } from '../date-id-pagination.js';

const logger = createLogger('account');

export type IDependencies = UserPackingDependencies & {
	db: MiDrizzleDatabase;
};

export const iSigninHistoryParamDef = z.object({
	limit: z.int().min(1).max(100).optional().default(10),
	...paginationParams,
});

export function packApiSignin(
	deps: IDependencies,
	src: MiSignin,
): {
	id: string;
	createdAt: string;
	ip: string;
	headers: Record<string, unknown>;
	success: boolean;
} {
	return {
		id: src.id,
		createdAt: parseId(src.id).date.toISOString(),
		ip: src.ip,
		headers: src.headers,
		success: src.success,
	};
}

/** 本人の未読と、届いているフォロー申請。調べられなかった項目は記録し、無いものとして返す。 */
async function fetchUnreadState(deps: IDependencies & Pick<RuntimeDependencies, 'redis'>, userId: MiLocalUser['id']) {
	const orNone = async <T>(name: string, promise: Promise<T>, none: T): Promise<T> => {
		try {
			return await promise;
		} catch (error) {
			logger.error(`Failed to fetch unread ${name} of ${userId}`, { error });
			return none;
		}
	};
	const [announcements, hasPendingReceivedFollowRequest, unreadNotificationsCount, unreadChats] = await Promise.all([
		orNone('announcements', listUnreadAnnouncementsForUserFromDatabase(deps.db, userId), []),
		orNone('follow requests', receivedFollowRequestExistsInDatabase(deps.db, userId), false),
		orNone('notifications', countUnreadNotifications(deps, userId), 0),
		orNone('chat messages', deps.redis.exists(`newChatMessagesExists:${userId}`), 0),
	]);
	return {
		hasUnreadAnnouncement: announcements.length > 0,
		unreadAnnouncements: announcements.map((announcement) =>
			packAnnouncement(deps.config, { ...announcement, isRead: false }, { id: userId }),
		),
		hasUnreadChatMessages: unreadChats > 0,
		hasUnreadNotification: unreadNotificationsCount > 0,
		unreadNotificationsCount,
		hasPendingReceivedFollowRequest,
	};
}

export async function handleApiI(
	deps: IDependencies & Pick<RuntimeDependencies, 'redis'>,
	user: MiLocalUser,
	token: MiAccessToken | null,
) {
	const now = new Date();
	const today = `${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()}`;

	const [userProfile, freshUser] = await Promise.all([
		fetchUserProfileByUserIdFromDatabase(deps.db, user.id),
		fetchUserByIdOrFailFromDatabase(deps.db, user.id),
	]);

	if (userProfile == null) {
		throw userDeletedError();
	}

	if (!userProfile.loggedInDates.includes(today)) {
		userProfile.loggedInDates = [...userProfile.loggedInDates, today];
		await updateUserProfileInDatabase(deps.db, user.id, {
			loggedInDates: userProfile.loggedInDates,
		});
	}

	const [packed, unreadState] = await Promise.all([
		packMeDetailed(deps, freshUser, {
			includeSecrets: token == null,
			profile: userProfile,
		}),
		fetchUnreadState(deps, user.id),
	]);
	// 未読を返すのは、この応答だけにする。ほかの応答や配信では、無いものとして返す。
	return Object.assign(packed, unreadState);
}

export async function handleApiISigninHistory(
	deps: IDependencies,
	user: MiLocalUser,
	params: Params<typeof iSigninHistoryParamDef>,
): Promise<ReturnType<typeof packApiSignin>[]> {
	const { sinceId, untilId, order } = resolveApiDateIdPagination(params);

	const history = await listSigninHistoryFromDatabase(deps.db, user.id, {
		limit: params.limit,
		order,
		sinceId,
		untilId,
	});

	return history.map((record) => packApiSignin(deps, record));
}
