/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as adminContracts } from '@/server/rest/contracts/admin.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { z } from 'zod';
import type { Config } from '@/config.js';
import {
	createAnnouncementWithSideEffects,
	deleteAnnouncementWithModerationLog,
	updateAnnouncementWithModerationLog,
} from '@/core/announcement/announcement-logic.js';
import type { AnnouncementCreateValues, AnnouncementUpdateValues } from '@/core/announcement/announcement-logic.js';
import { countAnnouncementReadsByAnnouncementIdsFromDatabase } from '@/core/announcement/announcement-read-store.js';
import { omitUndefined } from '@/misc/clone.js';
import {
	fetchAnnouncementByIdFromDatabase,
	isAnnouncementActive,
	listAnnouncementsForAdminFromDatabase,
} from '@/core/announcement/announcement-store.js';
import { logModerationEventInDatabase } from '@/core/moderation/moderation-log-logic.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { Packed } from '@/misc/json-schema.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import type { MiAnnouncement } from '@/models/Announcement.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { BroadcastStreamPublisher, MainStreamPublisher } from '../../../core/events.js';
import { ApiError } from '../error.js';
import { parseApiParams } from '../validation.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';

export type AdminAnnouncementDependencies = {
	config: Config;
	db: MiDrizzleDatabase;
	publishMainStream?: MainStreamPublisher;
	publishBroadcastStream?: BroadcastStreamPublisher;
};

// 上限は Date が表せる最大の時刻。
const autoArchiveAtSchema = z
	.int()
	.min(0)
	.max(8_640_000_000_000_000)
	.nullable()
	.describe('Time (in epoch milliseconds) at which the announcement ends automatically.');

export const adminAnnouncementsCreateParamDef = z.object({
	title: z.string().min(1),
	text: z.string().min(1),
	imageUrl: z.string().min(0).nullable(),
	icon: z.enum(['info', 'warning', 'error', 'success']).default('info'),
	display: z.enum(['normal', 'banner', 'dialog']).default('normal'),
	forExistingUsers: z.boolean().default(false),
	silence: z.boolean().default(false),
	needConfirmationToRead: z.boolean().default(false),
	userId: misskeyId().nullable().default(null),
	autoArchiveAt: autoArchiveAtSchema.default(null),
});

export const adminAnnouncementsDeleteParamDef = z.object({
	id: misskeyId(),
});

export const adminAnnouncementsListParamDef = z.object({
	limit: z.int().min(1).max(100).default(10),
	...paginationParams,
	userId: misskeyId().nullable().optional(),
	status: z.enum(['all', 'active', 'archived']).default('active'),
});

export const adminAnnouncementsUpdateParamDef = z.object({
	id: misskeyId(),
	title: z.string().min(1).optional(),
	text: z.string().min(1).optional(),
	imageUrl: z.string().min(0).nullable().optional(),
	icon: z.enum(['info', 'warning', 'error', 'success']).optional(),
	display: z.enum(['normal', 'banner', 'dialog']).optional(),
	forExistingUsers: z.boolean().optional(),
	silence: z.boolean().optional(),
	needConfirmationToRead: z.boolean().optional(),
	isActive: z.boolean().optional(),
	autoArchiveAt: autoArchiveAtSchema.optional(),
});

function noSuchAnnouncementError(id: string): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such announcement.',
		code: 'NO_SUCH_ANNOUNCEMENT',
		id,
	});
}

function toAutoArchiveAt(time: number | null, invalidAutoArchiveAt: () => ApiError): Date | null {
	// お知らせは作成と同時に始まるので、終了日時は今より後でなければならない。
	if (time != null && time <= Date.now()) {
		throw invalidAutoArchiveAt();
	}
	return time == null ? null : new Date(time);
}

export function packAnnouncement(
	config: Config,
	announcement: MiAnnouncement & { isRead?: boolean | null; reactions?: Record<string, number> },
	me?: { id: MiUser['id'] } | null,
): Packed<'Announcement'> {
	return {
		id: announcement.id,
		createdAt: parseId(announcement.id).date.toISOString(),
		updatedAt: announcement.updatedAt?.toISOString() ?? null,
		title: announcement.title,
		text: announcement.text,
		imageUrl: announcement.imageUrl,
		icon: announcement.icon,
		display: announcement.display,
		forYou: announcement.userId === me?.id,
		needConfirmationToRead: announcement.needConfirmationToRead,
		silence: announcement.silence,
		isActive: isAnnouncementActive(announcement),
		autoArchiveAt: announcement.autoArchiveAt?.toISOString() ?? null,
		isRead: announcement.isRead !== null ? announcement.isRead : undefined,
		// SSR とお知らせ作成直後の配信はリアクションを読まないので、渡されなければ空。
		reactions: announcement.reactions ?? {},
	};
}

function packAdminAnnouncement(config: Config, announcement: MiAnnouncement, reads: number) {
	return {
		id: announcement.id,
		createdAt: parseId(announcement.id).date.toISOString(),
		updatedAt: announcement.updatedAt?.toISOString() ?? null,
		title: announcement.title,
		text: announcement.text,
		imageUrl: announcement.imageUrl,
		icon: announcement.icon,
		display: announcement.display,
		isActive: isAnnouncementActive(announcement),
		autoArchiveAt: announcement.autoArchiveAt?.toISOString() ?? null,
		forExistingUsers: announcement.forExistingUsers,
		silence: announcement.silence,
		needConfirmationToRead: announcement.needConfirmationToRead,
		userId: announcement.userId,
		reads,
	};
}

export async function handleApiAdminAnnouncementsCreate(
	deps: AdminAnnouncementDependencies,
	me: MiLocalUser,
	params: Params<typeof adminAnnouncementsCreateParamDef>,
	errors: ContractErrors<(typeof adminContracts)['admin/announcements/create']>,
): Promise<Packed<'Announcement'>> {
	const { packed } = await createAnnouncementWithSideEffects(
		{
			db: deps.db,
			genId,
			packAnnouncement: (announcement) => Promise.resolve(packAnnouncement(deps.config, announcement)),
			publishMainStream: (userId, type, value) => deps.publishMainStream?.(userId, type, value),
			publishBroadcastStream: (type, value) => deps.publishBroadcastStream?.(type, value),
			logModeration: (moderator, type, info) => logModerationEventInDatabase(deps, moderator, type, info),
		},
		{
			updatedAt: null,
			title: params.title,
			text: params.text,
			imageUrl: params.imageUrl || null,
			icon: params.icon,
			display: params.display,
			forExistingUsers: params.forExistingUsers,
			silence: params.silence,
			needConfirmationToRead: params.needConfirmationToRead,
			userId: params.userId,
			autoArchiveAt: toAutoArchiveAt(params.autoArchiveAt, errors.invalidAutoArchiveAt),
		} as AnnouncementCreateValues,
		me,
	);

	return packed;
}

export async function handleApiAdminAnnouncementsDelete(
	deps: AdminAnnouncementDependencies,
	me: MiLocalUser,
	params: Params<typeof adminAnnouncementsDeleteParamDef>,
): Promise<void> {
	const announcement = await fetchAnnouncementByIdFromDatabase(deps.db, params.id);

	if (announcement == null) {
		throw noSuchAnnouncementError('ecad8040-a276-4e85-bda9-015a708d291e');
	}

	await deleteAnnouncementWithModerationLog(
		{
			db: deps.db,
			logModeration: (moderator, type, info) => logModerationEventInDatabase(deps, moderator, type, info),
		},
		announcement,
		me,
	);
}

export async function handleApiAdminAnnouncementsList(
	deps: AdminAnnouncementDependencies,
	params: Params<typeof adminAnnouncementsListParamDef>,
) {
	const announcements = await listAnnouncementsForAdminFromDatabase(
		deps.db,
		omitUndefined({
			limit: params.limit,
			...resolveDateIdPagination({ gen: genId }, params),
			status: params.status,
			userId: params.userId,
		}),
	);
	const reads = await countAnnouncementReadsByAnnouncementIdsFromDatabase(
		deps.db,
		announcements.map((announcement) => announcement.id),
	);

	return announcements.map((announcement) =>
		packAdminAnnouncement(deps.config, announcement, reads.get(announcement.id) ?? 0),
	);
}

export async function handleApiAdminAnnouncementsUpdate(
	deps: AdminAnnouncementDependencies,
	me: MiLocalUser,
	params: Params<typeof adminAnnouncementsUpdateParamDef>,
	errors: ContractErrors<(typeof adminContracts)['admin/announcements/update']>,
): Promise<void> {
	const announcement = await fetchAnnouncementByIdFromDatabase(deps.db, params.id);

	if (announcement == null) {
		throw noSuchAnnouncementError('d3aae5a7-6372-4cb4-b61c-f511ffc2d7cc');
	}

	// 終わったお知らせの内容を直せるように、保存済みの終了日時はそのまま受け付ける。
	const autoArchiveAt =
		params.autoArchiveAt === undefined || params.autoArchiveAt === (announcement.autoArchiveAt?.getTime() ?? null)
			? undefined
			: toAutoArchiveAt(params.autoArchiveAt, errors.invalidAutoArchiveAt);

	await updateAnnouncementWithModerationLog(
		{
			db: deps.db,
			logModeration: (moderator, type, info) => logModerationEventInDatabase(deps, moderator, type, info),
		},
		announcement,
		{
			title: params.title,
			text: params.text,
			imageUrl: params.imageUrl || null,
			display: params.display,
			icon: params.icon,
			forExistingUsers: params.forExistingUsers,
			silence: params.silence,
			needConfirmationToRead: params.needConfirmationToRead,
			isActive: params.isActive,
			autoArchiveAt,
		} as AnnouncementUpdateValues,
		me,
	);
}
