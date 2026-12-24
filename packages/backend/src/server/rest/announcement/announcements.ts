/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as miscContracts } from '@/server/rest/contracts/misc.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { z } from 'zod';
import {
	countAnnouncementReactionsByAnnouncementIdsFromDatabase,
	createAnnouncementReactionInDatabase,
	deleteAnnouncementReactionFromDatabase,
	listMyAnnouncementReactionsFromDatabase,
} from '@/core/announcement/announcement-reaction-store.js';
import {
	announcementReadExistsInDatabase,
	createAnnouncementReadInDatabase,
	listReadAnnouncementIdsByUserIdAndAnnouncementIdsFromDatabase,
} from '@/core/announcement/announcement-read-store.js';
import {
	fetchAnnouncementByIdFromDatabase,
	isAnnouncementActive,
	listAnnouncementsForUserFromDatabase,
	listUnreadAnnouncementsForUserFromDatabase,
	updateAnnouncementInDatabase,
} from '@/core/announcement/announcement-store.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { Packed } from '@/misc/json-schema.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import type { MiAnnouncement, MiUser } from '@/models/entities.js';
import { omitUndefined } from '@/misc/clone.js';
import { fetchEmojiByNameAndHostFromDatabaseCached } from '@/core/emoji/emoji-store.js';
import { normalizeReaction } from '../note/notes-reactions.js';
import { fetchUserRoles } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { ApiError } from '../error.js';
import type { MainStreamPublisher } from '../../../core/events.js';
import { parseApiParams } from '../validation.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';

export type AnnouncementDependencies = RolePolicyDependencies & {
	config: Config;
	db: MiDrizzleDatabase;
	publishMainStream?: MainStreamPublisher;
};

export const announcementsParamDef = z.object({
	limit: z.int().min(1).max(100).default(10),
	...paginationParams,
	isActive: z.boolean().default(true),
});

export const announcementShowParamDef = z.object({
	announcementId: misskeyId(),
});

export const readAnnouncementParamDef = z.object({
	announcementId: misskeyId(),
});

export const announcementReactParamDef = z.object({
	announcementId: misskeyId(),
	reaction: z.string().min(1).max(100),
});

export const announcementUnreactParamDef = z.object({
	announcementId: misskeyId(),
});

async function packApiAnnouncement(
	deps: AnnouncementDependencies,
	announcement: MiAnnouncement & {
		isRead?: boolean | null;
		reactions?: Record<string, number>;
		myReaction?: string | null;
	},
	user: { id: MiUser['id'] } | null,
): Promise<Packed<'Announcement'>> {
	let isRead = announcement.isRead;
	if (user != null && isRead === undefined) {
		isRead = await announcementReadExistsInDatabase(deps.db, user.id, announcement.id);
	}

	let reactions = announcement.reactions;
	if (reactions === undefined) {
		reactions =
			(await countAnnouncementReactionsByAnnouncementIdsFromDatabase(deps.db, [announcement.id])).get(
				announcement.id,
			) ?? {};
	}

	let myReaction = announcement.myReaction;
	if (user != null && myReaction === undefined) {
		myReaction =
			(await listMyAnnouncementReactionsFromDatabase(deps.db, user.id, [announcement.id])).get(announcement.id) ?? null;
	}

	return {
		id: announcement.id,
		createdAt: parseId(announcement.id).date.toISOString(),
		updatedAt: announcement.updatedAt?.toISOString() ?? null,
		title: announcement.title,
		text: announcement.text,
		imageUrl: announcement.imageUrl,
		icon: announcement.icon,
		display: announcement.display,
		forYou: announcement.userId === user?.id,
		needConfirmationToRead: announcement.needConfirmationToRead,
		silence: announcement.silence,
		isActive: isAnnouncementActive(announcement),
		autoArchiveAt: announcement.autoArchiveAt?.toISOString() ?? null,
		isRead: isRead !== null ? isRead : undefined,
		reactions,
		myReaction: user == null ? undefined : (myReaction ?? null),
	};
}

export async function handleApiAnnouncements(
	deps: AnnouncementDependencies,
	user: { id: MiUser['id'] } | null,
	params: Params<typeof announcementsParamDef>,
): Promise<Packed<'Announcement'>[]> {
	const announcements = await listAnnouncementsForUserFromDatabase(
		deps.db,
		omitUndefined({
			limit: params.limit,
			...resolveDateIdPagination({ gen: genId }, params),
			isActive: params.isActive,
			requestUserId: user?.id,
		}),
	);
	const announcementIds = announcements.map((announcement) => announcement.id);
	// 一覧では件数分の問い合わせを増やさないよう、既読とリアクションをまとめて引く。
	const [readAnnouncementIds, reactionCounts, myReactions] = await Promise.all([
		user == null
			? Promise.resolve<MiAnnouncement['id'][]>([])
			: listReadAnnouncementIdsByUserIdAndAnnouncementIdsFromDatabase(deps.db, user.id, announcementIds),
		countAnnouncementReactionsByAnnouncementIdsFromDatabase(deps.db, announcementIds),
		user == null
			? Promise.resolve(new Map<MiAnnouncement['id'], string>())
			: listMyAnnouncementReactionsFromDatabase(deps.db, user.id, announcementIds),
	]);
	const readAnnouncementIdSet = new Set(readAnnouncementIds);

	return await Promise.all(
		announcements.map((announcement) =>
			packApiAnnouncement(
				deps,
				{
					...announcement,
					...(user == null ? {} : { isRead: readAnnouncementIdSet.has(announcement.id) }),
					reactions: reactionCounts.get(announcement.id) ?? {},
					...(user == null ? {} : { myReaction: myReactions.get(announcement.id) ?? null }),
				},
				user,
			),
		),
	);
}

export async function handleApiAnnouncementShow(
	deps: AnnouncementDependencies,
	user: { id: MiUser['id'] } | null,
	params: Params<typeof announcementShowParamDef>,
	errors: ContractErrors<(typeof miscContracts)['announcements/show']>,
): Promise<Packed<'Announcement'>> {
	const announcement = await fetchAnnouncementByIdFromDatabase(deps.db, params.announcementId);
	if (announcement == null) {
		throw errors.noSuchAnnouncement();
	}
	if (announcement.userId != null && announcement.userId !== user?.id) {
		throw errors.noSuchAnnouncement();
	}

	return await packApiAnnouncement(deps, announcement, user);
}

export async function handleApiIReadAnnouncement(
	deps: AnnouncementDependencies,
	me: MiUser,
	params: Params<typeof readAnnouncementParamDef>,
): Promise<void> {
	const created = await createAnnouncementReadInDatabase(deps.db, {
		id: genId(),
		announcementId: params.announcementId,
		userId: me.id,
	});
	if (!created) {
		return;
	}

	const announcement = await fetchAnnouncementByIdFromDatabase(deps.db, params.announcementId);
	if (announcement != null && announcement.userId === me.id) {
		await updateAnnouncementInDatabase(deps.db, params.announcementId, {
			isActive: false,
		});
	}

	const unread = await listUnreadAnnouncementsForUserFromDatabase(deps.db, me.id);
	if (unread.length === 0) {
		deps.publishMainStream?.(me.id, 'readAllAnnouncements');
	}
}

function reactAnnouncementNotFoundError(): ApiError {
	return new ApiError({
		status: 404,
		message: 'No such announcement.',
		code: 'NO_SUCH_ANNOUNCEMENT',
		id: 'b1e8f640-5acc-4a77-8337-928a5362f57e',
	});
}

function announcementNotActiveError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'That announcement is no longer active.',
		code: 'ANNOUNCEMENT_NOT_ACTIVE',
		id: 'aa4dbb14-7a3c-4a4c-9a44-a1f5f1e0dd39',
	});
}

const isCustomEmojiReaction = /^:([\w+-]+)(?:@\.)?:$/;

/**
 * お知らせはローカル限定なので、使えるのは Unicode 絵文字とこのサーバーのカスタム絵文字だけ。
 * 使えないものが来たら弾かずにフォールバックへ寄せる (ノートのリアクションと同じ扱い)。
 */
async function normalizeAnnouncementReaction(
	deps: AnnouncementDependencies,
	me: MiUser,
	requested: string,
): Promise<string> {
	const custom = requested.match(isCustomEmojiReaction);
	if (custom == null) {
		return normalizeReaction(requested);
	}

	const name = custom[1]!;
	const emoji = await fetchEmojiByNameAndHostFromDatabaseCached(deps.db, name, null);
	if (emoji == null) {
		return normalizeReaction(null);
	}

	if (emoji.roleIdsThatCanBeUsedThisEmojiAsReaction.length > 0) {
		const roles = await fetchUserRoles(deps, me);
		const allowed = roles.some((role) => emoji.roleIdsThatCanBeUsedThisEmojiAsReaction.includes(role.id));
		if (!allowed) {
			return normalizeReaction(null);
		}
	}

	return `:${name}:`;
}

async function fetchReactableAnnouncement(
	deps: AnnouncementDependencies,
	me: MiUser,
	announcementId: MiAnnouncement['id'],
): Promise<MiAnnouncement> {
	const announcement = await fetchAnnouncementByIdFromDatabase(deps.db, announcementId);
	if (announcement == null) {
		throw reactAnnouncementNotFoundError();
	}
	// 個人宛のお知らせは宛先本人にしか見えない。
	if (announcement.userId != null && announcement.userId !== me.id) {
		throw reactAnnouncementNotFoundError();
	}
	// 終了したお知らせは読むだけ。件数は見えるが付け外しはできない。
	if (!isAnnouncementActive(announcement)) {
		throw announcementNotActiveError();
	}
	return announcement;
}

export async function handleApiAnnouncementReact(
	deps: AnnouncementDependencies,
	me: MiUser,
	params: Params<typeof announcementReactParamDef>,
	errors: ContractErrors<(typeof miscContracts)['announcements/react']>,
): Promise<void> {
	await fetchReactableAnnouncement(deps, me, params.announcementId);

	const reaction = await normalizeAnnouncementReaction(deps, me, params.reaction);
	const created = await createAnnouncementReactionInDatabase(deps.db, {
		id: genId(),
		announcementId: params.announcementId,
		userId: me.id,
		reaction,
	});
	if (!created) {
		throw errors.alreadyReacted();
	}
}

export async function handleApiAnnouncementUnreact(
	deps: AnnouncementDependencies,
	me: MiUser,
	params: Params<typeof announcementUnreactParamDef>,
	errors: ContractErrors<(typeof miscContracts)['announcements/unreact']>,
): Promise<void> {
	await fetchReactableAnnouncement(deps, me, params.announcementId);

	const deleted = await deleteAnnouncementReactionFromDatabase(deps.db, me.id, params.announcementId);
	if (!deleted) {
		throw errors.notReacted();
	}
}
