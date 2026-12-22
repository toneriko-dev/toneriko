/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Params } from '../validation.js';
import { z } from 'zod';
import { MAX_PAGE_BLOCKS } from '@/const.js';
import { omitUndefined } from '@/misc/clone.js';
import {
	fetchDriveFileByIdAndUserIdFromDatabase,
	listDriveFilesByIdsFromDatabase,
} from '@/core/drive/drive-file-store.js';
import { logModerationEventInDatabase } from '@/core/moderation/moderation-log-logic.js';
import { adjustNotesPageCountInDatabase } from '@/core/note/note-store.js';
import {
	fetchPageLikeByIdOrFailFromDatabase,
	listLikedPageIdsByUserIdAndPageIdsFromDatabase,
	listPageLikesByUserIdFromDatabase,
	pageLikeExistsInDatabase,
} from '@/core/page/page-like-store.js';
import { checkPageContent, scanPageContent } from '@/core/page/page-content.js';
import {
	createPageInDatabase,
	deletePageFromDatabase,
	fetchPageByIdFromDatabase,
	fetchPageByIdOrFailFromDatabase,
	fetchPageByNameAndUserIdFromDatabase,
	listFeaturedPagesFromDatabase,
	listPagesByIdsFromDatabase,
	listPagesByUserIdWithPaginationFromDatabase,
	pageNameExistsForUserInDatabase,
	updatePageContentInDatabase,
	updatePageInDatabase,
} from '@/core/page/page-store.js';
import { fetchLocalUserByUsernameFromDatabase, fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { Packed } from '@/misc/json-schema.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import { pageNameSchema } from '@/models/Page.js';
import type { MiPage } from '@/models/Page.js';
import type { PageLikeRow } from '@/db/schema/page-like.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { ApiError } from '../error.js';
import { packDriveFile, packDriveFileMany } from '../../../core/drive/drive-file-packing.js';
import type { DriveFileDependencies } from '../../../core/drive/drive-file-packing.js';
import { userIsModerator } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { packUserLite, packUserLiteMany } from '../../../core/user/user-packing.js';
import { resolveApiDateIdPagination } from '../date-id-pagination.js';
import { parseApiParams } from '../validation.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';
import { isDuplicateKeyValueDatabaseError } from '@/misc/is-duplicate-key-value-database-error.js';

const pageNamePattern = new RegExp(pageNameSchema.pattern);

export type PageDependencies = DriveFileDependencies & RolePolicyDependencies;

function collectReferencedNotes(content: MiPage['content']): string[] {
	const referencingNotes = new Set<string>();
	const recursiveCollect = (items: unknown[]): void => {
		for (const item of items) {
			if (typeof item === 'object' && item !== null && 'type' in item) {
				if (item.type === 'note' && 'note' in item && typeof item.note === 'string') {
					referencingNotes.add(item.note);
				}
				if (item.type === 'section' && 'children' in item && Array.isArray(item.children)) {
					recursiveCollect(item.children);
				}
			}
		}
	};
	recursiveCollect(content);
	return [...referencingNotes];
}

export async function packPage(
	deps: PageDependencies,
	src: MiPage['id'] | MiPage,
	me?: { id: MiUser['id'] } | null | undefined,
	hint?: {
		packedUser?: Packed<'UserLite'>;
		packedEyeCatchingImage?: Packed<'DriveFile'> | null;
		packedAttachedFiles?: Packed<'DriveFile'>[];
		isLiked?: boolean;
	},
): Promise<Packed<'Page'>> {
	const meId = me ? me.id : null;
	const pageEntity = typeof src === 'object' ? src : await fetchPageByIdOrFailFromDatabase(deps.db, src);

	const { attachedFileIds: attachedFiles, legacyInputs, truncated } = scanPageContent(pageEntity.content);

	// 途中で打ち切った本文を変換すると、応答と保存されている本文がずれるので、そのまま返す。
	if (legacyInputs.length > 0 && !truncated) {
		for (const block of legacyInputs) {
			if (block.inputType === 'text') {
				block.type = 'textInput';
			} else {
				block.type = 'numberInput';
				if (block.default) {
					block.default = Number.parseInt(String(block.default), 10);
				}
			}
		}
		void updatePageContentInDatabase(deps.db, pageEntity.id, pageEntity.content);
	}

	const [user, eyeCatchingImage, attachedFilesPacked, pageLikeExists] = await Promise.all([
		hint?.packedUser ?? packUserLite(deps, pageEntity.user ?? pageEntity.userId),
		hint?.packedEyeCatchingImage !== undefined
			? hint.packedEyeCatchingImage
			: pageEntity.eyeCatchingImageId
				? packDriveFile(deps, pageEntity.eyeCatchingImageId)
				: Promise.resolve(null),
		hint?.packedAttachedFiles ??
			(async () => {
				const files = attachedFiles.length > 0 ? await listDriveFilesByIdsFromDatabase(deps.db, attachedFiles) : [];
				const fileById = new Map(files.map((file) => [file.id, file]));
				const orderedFiles = attachedFiles
					.map((fileId) => fileById.get(fileId))
					.filter((file): file is NonNullable<typeof file> => file != null && file.userId === pageEntity.userId);
				return await packDriveFileMany(deps, orderedFiles);
			})(),
		hint?.isLiked ?? (meId ? pageLikeExistsInDatabase(deps.db, meId, pageEntity.id) : Promise.resolve(undefined)),
	]);

	return {
		id: pageEntity.id,
		createdAt: parseId(pageEntity.id).date.toISOString(),
		updatedAt: pageEntity.updatedAt.toISOString(),
		userId: pageEntity.userId,
		user,
		content: pageEntity.content,
		variables: pageEntity.variables,
		title: pageEntity.title,
		name: pageEntity.name,
		summary: pageEntity.summary,
		hideTitleWhenPinned: pageEntity.hideTitleWhenPinned,
		alignCenter: pageEntity.alignCenter,
		font: pageEntity.font,
		script: pageEntity.script,
		eyeCatchingImageId: pageEntity.eyeCatchingImageId,
		eyeCatchingImage,
		attachedFiles: attachedFilesPacked,
		likedCount: pageEntity.likedCount,
		isLiked: pageLikeExists,
	};
}

async function packPageMany(
	deps: PageDependencies,
	pages: MiPage[],
	me?: { id: MiUser['id'] } | null | undefined,
): Promise<Packed<'Page'>[]> {
	if (pages.length === 0) {
		return [];
	}

	const users = pages.map(({ user, userId }) => user ?? userId);
	const pageIds = pages.map((pageEntity) => pageEntity.id);
	const fileIds = [
		...new Set(
			pages.flatMap((pageEntity) => [
				...(pageEntity.eyeCatchingImageId ? [pageEntity.eyeCatchingImageId] : []),
				...scanPageContent(pageEntity.content).attachedFileIds,
			]),
		),
	];
	const [packedUsers, files, likedPageIds] = await Promise.all([
		packUserLiteMany(deps, users),
		fileIds.length > 0 ? listDriveFilesByIdsFromDatabase(deps.db, fileIds) : Promise.resolve([]),
		me ? listLikedPageIdsByUserIdAndPageIdsFromDatabase(deps.db, me.id, pageIds) : Promise.resolve([]),
	]);
	const packedUserById = new Map(packedUsers.map((u) => [u.id, u]));
	const packedFiles = await packDriveFileMany(deps, files);
	const packedFileById = new Map(packedFiles.map((file) => [file.id, file]));
	const fileById = new Map(files.map((file) => [file.id, file]));
	const likedPageIdSet = new Set(likedPageIds);

	return await Promise.all(
		pages.map((pageEntity) => {
			const attachedFileIds = scanPageContent(pageEntity.content).attachedFileIds;
			return packPage(
				deps,
				pageEntity,
				me,
				omitUndefined({
					packedUser: packedUserById.get(pageEntity.userId),
					packedEyeCatchingImage: pageEntity.eyeCatchingImageId
						? (packedFileById.get(pageEntity.eyeCatchingImageId) ?? null)
						: null,
					packedAttachedFiles: attachedFileIds
						.map((fileId) => {
							const file = fileById.get(fileId);
							return file?.userId === pageEntity.userId ? packedFileById.get(fileId) : undefined;
						})
						.filter((file): file is Packed<'DriveFile'> => file != null),
					isLiked: me ? likedPageIdSet.has(pageEntity.id) : undefined,
				}),
			);
		}),
	);
}

async function packPageLike(
	deps: PageDependencies,
	src: PageLikeRow['id'] | (PageLikeRow & { page?: MiPage | null }),
	me?: { id: MiUser['id'] } | null | undefined,
): Promise<{ id: string; page: Packed<'Page'> }> {
	const like = typeof src === 'object' ? src : await fetchPageLikeByIdOrFailFromDatabase(deps.db, src);
	const pageSrc = typeof src === 'object' ? (src.page ?? src.pageId) : like.pageId;

	return {
		id: like.id,
		page: await packPage(deps, pageSrc, me),
	};
}

export const pagesCreateParamDef = z.object({
	title: z.string(),
	name: z.string().min(1).regex(pageNamePattern),
	summary: z.string().nullable().optional(),
	content: z.array(z.record(z.string(), z.unknown())).max(MAX_PAGE_BLOCKS),
	variables: z.array(z.record(z.string(), z.unknown())),
	script: z.string(),
	eyeCatchingImageId: misskeyId().nullable().optional(),
	font: z.enum(['serif', 'sans-serif']).optional().default('sans-serif'),
	alignCenter: z.boolean().optional().default(false),
	hideTitleWhenPinned: z.boolean().optional().default(false),
});

export async function handleApiPagesCreate(
	deps: PageDependencies,
	me: MiLocalUser,
	params: Params<typeof pagesCreateParamDef>,
): Promise<Packed<'Page'>> {
	const contentCheck = checkPageContent(params.content);
	if (contentCheck === 'too-many-blocks') {
		throw new ApiError({
			status: 400,
			message: 'The page has too many blocks or they are nested too deeply.',
			code: 'TOO_MANY_BLOCKS',
			id: '882bec8b-adc7-4e73-898e-ece40be6a00a',
		});
	}
	if (contentCheck === 'invalid') {
		throw new ApiError({
			status: 400,
			message: 'The page content is invalid.',
			code: 'INVALID_CONTENT',
			id: 'eb2230d1-2f65-4bdf-9c18-c40b9ede4216',
		});
	}

	let eyeCatchingImage = null;
	if (params.eyeCatchingImageId != null) {
		eyeCatchingImage = await fetchDriveFileByIdAndUserIdFromDatabase(deps.db, params.eyeCatchingImageId, me.id);
		if (eyeCatchingImage == null) {
			throw new ApiError({
				status: 400,
				message: 'No such file.',
				code: 'NO_SUCH_FILE',
				id: 'b7b97489-0f66-4b12-a5ff-b21bd63f6e1c',
			});
		}
	}

	if (await pageNameExistsForUserInDatabase(deps.db, me.id, params.name)) {
		throw new ApiError({
			status: 400,
			message: 'Specified name already exists.',
			code: 'NAME_ALREADY_EXISTS',
			id: '4650348e-301c-499a-83c9-6aa988c66bc1',
		});
	}

	// 確認から保存までの間に同じ名前のページが作られると、一意索引 (userId, name) で INSERT が失敗する。
	const pageEntity = await createPageInDatabase(deps.db, {
		id: genId(),
		updatedAt: new Date(),
		title: params.title,
		name: params.name,
		summary: params.summary ?? null,
		content: params.content,
		variables: params.variables,
		script: params.script,
		eyeCatchingImageId: eyeCatchingImage ? eyeCatchingImage.id : null,
		userId: me.id,
		visibility: 'public',
		alignCenter: params.alignCenter,
		hideTitleWhenPinned: params.hideTitleWhenPinned,
		font: params.font,
	}).catch((error: unknown) => {
		if (isDuplicateKeyValueDatabaseError(error)) {
			throw new ApiError({
				status: 400,
				message: 'Specified name already exists.',
				code: 'NAME_ALREADY_EXISTS',
				id: '4650348e-301c-499a-83c9-6aa988c66bc1',
			});
		}
		throw error;
	});

	const referencedNotes = collectReferencedNotes(pageEntity.content);
	if (referencedNotes.length > 0) {
		await adjustNotesPageCountInDatabase(deps.db, referencedNotes, 1);
	}

	return await packPage(deps, pageEntity);
}

export const pagesUpdateParamDef = z.object({
	pageId: misskeyId(),
	title: z.string().optional(),
	name: z.string().min(1).regex(pageNamePattern).optional(),
	summary: z.string().nullable().optional(),
	content: z.array(z.record(z.string(), z.unknown())).optional(),
	variables: z.array(z.record(z.string(), z.unknown())).optional(),
	script: z.string().optional(),
	eyeCatchingImageId: misskeyId().nullable().optional(),
	font: z.enum(['serif', 'sans-serif']).optional(),
	alignCenter: z.boolean().optional(),
	hideTitleWhenPinned: z.boolean().optional(),
});

export async function handleApiPagesUpdate(
	deps: PageDependencies,
	me: MiLocalUser,
	params: Params<typeof pagesUpdateParamDef>,
): Promise<void> {
	let eyeCatchingImageId = params.eyeCatchingImageId;
	if (params.eyeCatchingImageId !== undefined && params.eyeCatchingImageId != null) {
		const eyeCatchingImage = await fetchDriveFileByIdAndUserIdFromDatabase(deps.db, params.eyeCatchingImageId, me.id);
		if (eyeCatchingImage == null) {
			throw new ApiError({
				status: 400,
				message: 'No such file.',
				code: 'NO_SUCH_FILE',
				id: 'cfc23c7c-3887-490e-af30-0ed576703c82',
			});
		}
		eyeCatchingImageId = eyeCatchingImage.id;
	}

	const result = await updatePageInDatabase(
		deps.db,
		params.pageId,
		me.id,
		omitUndefined({
			title: params.title,
			name: params.name,
			summary: params.summary,
			content: params.content,
			variables: params.variables,
			script: params.script,
			alignCenter: params.alignCenter,
			hideTitleWhenPinned: params.hideTitleWhenPinned,
			font: params.font,
			eyeCatchingImageId: params.eyeCatchingImageId === undefined ? undefined : eyeCatchingImageId,
		}),
	);

	if (result.status === 'not-found') {
		throw new ApiError({
			status: 400,
			message: 'No such page.',
			code: 'NO_SUCH_PAGE',
			id: '21149b9e-3616-4778-9592-c4ce89f5a864',
		});
	}
	if (result.status === 'forbidden') {
		throw new ApiError({
			status: 400,
			message: 'Access denied.',
			code: 'ACCESS_DENIED',
			id: '3c15cd52-3b4b-4274-967d-6456fc4f792b',
		});
	}
	if (result.status === 'name-conflict') {
		throw new ApiError({
			status: 400,
			message: 'Specified name already exists.',
			code: 'NAME_ALREADY_EXISTS',
			id: '2298a392-d4a1-44c5-9ebb-ac1aeaa5a9ab',
		});
	}

	if (result.status === 'too-many-blocks') {
		throw new ApiError({
			status: 400,
			message: 'The page has too many blocks or they are nested too deeply.',
			code: 'TOO_MANY_BLOCKS',
			id: 'c39ec121-38e1-4eb2-be34-f706224df4df',
		});
	}
	if (result.status === 'invalid') {
		throw new ApiError({
			status: 400,
			message: 'The page content is invalid.',
			code: 'INVALID_CONTENT',
			id: 'bf44daaf-4105-438e-868c-7ad10d1ae6ac',
		});
	}

	const { before } = result;

	if (params.content != null) {
		const beforeReferencedNotes = collectReferencedNotes(before.content);
		const afterReferencedNotes = collectReferencedNotes(params.content);
		const beforeReferencedNoteSet = new Set(beforeReferencedNotes);
		const afterReferencedNoteSet = new Set(afterReferencedNotes);

		const removedNotes = beforeReferencedNotes.filter((noteId) => !afterReferencedNoteSet.has(noteId));
		const addedNotes = afterReferencedNotes.filter((noteId) => !beforeReferencedNoteSet.has(noteId));

		if (removedNotes.length > 0) {
			await adjustNotesPageCountInDatabase(deps.db, removedNotes, -1);
		}
		if (addedNotes.length > 0) {
			await adjustNotesPageCountInDatabase(deps.db, addedNotes, 1);
		}
	}
}

export const pagesDeleteParamDef = z.object({
	pageId: misskeyId(),
});

/** not-found/forbiddenはHTTPエラーに変換せず、そのままステータスとして返す。 */
export async function deletePage(
	deps: PageDependencies,
	me: MiUser,
	pageId: MiPage['id'],
): Promise<{ status: 'not-found' | 'forbidden' } | { status: 'ok'; page: MiPage }> {
	const isModerator = await userIsModerator(deps, me);

	const result = await deletePageFromDatabase(deps.db, pageId, { userId: me.id, isModerator });

	if (result.status !== 'ok') {
		return result;
	}

	const { page: deletedPage } = result;

	if (deletedPage.userId !== me.id) {
		const pageOwner = await fetchUserByIdOrFailFromDatabase(deps.db, deletedPage.userId);
		await logModerationEventInDatabase(deps, me, 'deletePage', {
			pageId: deletedPage.id,
			pageUserId: deletedPage.userId,
			pageUserUsername: pageOwner.username,
			page: deletedPage,
		});
	}

	const referencedNotes = collectReferencedNotes(deletedPage.content);
	if (referencedNotes.length > 0) {
		await adjustNotesPageCountInDatabase(deps.db, referencedNotes, -1);
	}

	return { status: 'ok', page: deletedPage };
}

export async function handleApiPagesDelete(
	deps: PageDependencies,
	me: MiLocalUser,
	params: Params<typeof pagesDeleteParamDef>,
): Promise<void> {
	const result = await deletePage(deps, me, params.pageId);

	if (result.status === 'not-found') {
		throw new ApiError({
			status: 400,
			message: 'No such page.',
			code: 'NO_SUCH_PAGE',
			id: 'eb0c6e1d-d519-4764-9486-52a7e1c6392a',
		});
	}
	if (result.status === 'forbidden') {
		throw new ApiError({
			status: 400,
			message: 'Access denied.',
			code: 'ACCESS_DENIED',
			id: '8b741b3e-2c22-44b3-a15f-29949aa1601e',
		});
	}
}

/**
 * pageId、または name と username の組のいずれかが妥当なら受理する。
 * 一方の分岐に含まれないプロパティは判定に影響しない。
 */
export const pagesShowParamDef = z.union([
	z.object({ pageId: misskeyId() }),
	z.object({ name: z.string(), username: z.string() }),
]);

export async function handleApiPagesShow(
	deps: PageDependencies,
	me: { id: MiUser['id'] } | null | undefined,
	params: Params<typeof pagesShowParamDef>,
): Promise<Packed<'Page'>> {
	let pageEntity: MiPage | null = null;
	if ('pageId' in params) {
		pageEntity = await fetchPageByIdFromDatabase(deps.db, params.pageId);
	} else {
		const author = await fetchLocalUserByUsernameFromDatabase(deps.db, params.username);
		if (author) {
			pageEntity = await fetchPageByNameAndUserIdFromDatabase(deps.db, params.name, author.id);
		}
	}

	if (pageEntity == null) {
		throw new ApiError({
			status: 400,
			message: 'No such page.',
			code: 'NO_SUCH_PAGE',
			id: '222120c0-3ead-4528-811b-b96f233388d7',
		});
	}

	return await packPage(deps, pageEntity, me);
}

export const pagesFeaturedParamDef = z.object({});

export async function handleApiPagesFeatured(
	deps: PageDependencies,
	me: { id: MiUser['id'] } | null | undefined,
): Promise<Packed<'Page'>[]> {
	const pages = await listFeaturedPagesFromDatabase(deps.db);

	return await packPageMany(deps, pages, me);
}

export const iPagesParamDef = z.object({
	limit: z.int().min(1).max(100).optional().default(10),
	...paginationParams,
});

export async function handleApiIPages(
	deps: PageDependencies,
	me: MiLocalUser,
	params: Params<typeof iPagesParamDef>,
): Promise<Packed<'Page'>[]> {
	const { sinceId, untilId, order } = resolveDateIdPagination({ gen: genId }, params);

	const pages = await listPagesByUserIdWithPaginationFromDatabase(deps.db, me.id, {
		limit: params.limit,
		order,
		sinceId,
		untilId,
	});

	return await packPageMany(deps, pages);
}

export const iPageLikesParamDef = z.object({
	limit: z.int().min(1).max(100).optional().default(10),
	...paginationParams,
});

export async function handleApiIPageLikes(
	deps: PageDependencies,
	me: MiLocalUser,
	params: Params<typeof iPageLikesParamDef>,
): Promise<{ id: string; page: Packed<'Page'> }[]> {
	const { sinceId, untilId, order } = resolveApiDateIdPagination(params);

	const likes = await listPageLikesByUserIdFromDatabase(deps.db, me.id, {
		limit: params.limit,
		order,
		sinceId,
		untilId,
	});

	if (likes.length === 0) {
		return [];
	}

	const pageIds = likes.map((like) => like.pageId);
	const pageById = await listPagesByIdsFromDatabase(deps.db, pageIds).then(
		(pages) => new Map(pages.map((pageEntity) => [pageEntity.id, pageEntity])),
	);
	const packedPages = await packPageMany(
		deps,
		likes.map((like) => pageById.get(like.pageId)).filter((page) => page != null),
		me,
	);
	const packedPageById = new Map(packedPages.map((page) => [page.id, page]));

	return await Promise.all(
		likes.map(async (like) => ({
			id: like.id,
			page: packedPageById.get(like.pageId) ?? (await packPageLike(deps, like, me)).page,
		})),
	);
}

export const usersPagesParamDef = z.object({
	userId: misskeyId(),
	limit: z.int().min(1).max(100).optional().default(10),
	...paginationParams,
});

export async function handleApiUsersPages(
	deps: PageDependencies,
	params: Params<typeof usersPagesParamDef>,
): Promise<Packed<'Page'>[]> {
	const { sinceId, untilId, order } = resolveDateIdPagination({ gen: genId }, params);

	const pages = await listPagesByUserIdWithPaginationFromDatabase(deps.db, params.userId, {
		limit: params.limit,
		order,
		sinceId,
		untilId,
		publicOnly: true,
	});

	return await packPageMany(deps, pages);
}
