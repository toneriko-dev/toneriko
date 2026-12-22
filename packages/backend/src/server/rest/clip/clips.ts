/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as clipsContracts } from '@/server/rest/contracts/clips.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { z } from 'zod';
import { omitUndefined } from '@/misc/clone.js';
import {
	clipFavoriteExistsInDatabase,
	countClipFavoritesByClipIdsFromDatabase,
	countClipFavoritesFromDatabase,
	listFavoritedClipIdsByUserIdFromDatabase,
	listFavoritedClipIdsByUserIdAndClipIdsFromDatabase,
} from '@/core/clip/clip-favorite-store.js';
import {
	countClipNotesByClipIdFromDatabase,
	countClipNotesByClipIdsFromDatabase,
	createClipNoteWithinLimitInDatabase,
	deleteClipNoteAndDecrementNoteClippedCountFromDatabase,
} from '@/core/clip/clip-note-store.js';
import {
	createClipWithinLimitInDatabase,
	deleteClipFromDatabase,
	fetchClipByIdAndUserIdFromDatabase,
	fetchClipByIdFromDatabase,
	fetchClipByIdOrFailFromDatabase,
	listClipsByIdsFromDatabase,
	listClipsWithPaginationFromDatabase,
	updateClipInDatabase,
} from '@/core/clip/clip-store.js';
import { fetchNoteByIdFromDatabase, listClipNotesFromDatabase } from '@/core/note/note-store.js';
import { isDuplicateKeyValueDatabaseError } from '@/misc/is-duplicate-key-value-database-error.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { Packed } from '@/misc/json-schema.js';
import { sqlLikeEscape } from '@/misc/sql-like-escape.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import type { MiClip } from '@/models/Clip.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { ApiError } from '../error.js';
import { packNoteMany } from '../note/note.js';
import type { NoteDependencies } from '../../../core/note/note-packing.js';
import { fetchRolePolicies } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { packUserLite, packUserLiteMany } from '../../../core/user/user-packing.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import { parseApiParams } from '../validation.js';
import { resolveApiDateIdPagination } from '../date-id-pagination.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';

export type ClipDependencies = UserPackingDependencies & RolePolicyDependencies;

export type ClipNotesDependencies = NoteDependencies & {
	meta: MiMeta;
};

export const emptyParamDef = z.object({});

function getDatabaseErrorCode(error: unknown): unknown {
	let current: unknown = error;

	for (let i = 0; i < 5 && current != null && typeof current === 'object'; i++) {
		const candidate = current as {
			code?: unknown;
			cause?: unknown;
			driverError?: unknown;
		};

		if (candidate.code != null) {
			return candidate.code;
		}
		current = candidate.driverError ?? candidate.cause;
	}

	return undefined;
}

export const clipsListParamDef = z.object({
	limit: z.int().min(1).max(100).default(10),
	...paginationParams,
});

export const clipIdParamDef = z.object({
	clipId: misskeyId(),
});

export const clipNotesParamDef = z.object({
	clipId: misskeyId(),
	limit: z.int().min(1).max(100).default(10),
	...paginationParams,
	search: z.string().min(1).max(100).nullable().optional(),
});

export const clipsCreateParamDef = z.object({
	name: z.string().min(1).max(100),
	isPublic: z.boolean().default(false),
	description: z.string().max(2048).nullable().optional(),
});

export const clipsUpdateParamDef = z.object({
	clipId: misskeyId(),
	name: z.string().min(1).max(100).optional(),
	isPublic: z.boolean().optional(),
	description: z.string().max(2048).nullable().optional(),
});

export const clipsNoteParamDef = z.object({
	clipId: misskeyId(),
	noteId: misskeyId(),
});

export async function packClip(
	deps: ClipDependencies,
	clip: MiClip,
	me: { id: MiUser['id'] } | null | undefined,
	hint?: {
		packedUser?: Packed<'UserLite'>;
		favoritedCount?: number;
		isFavorited?: boolean;
		notesCount?: number;
	},
): Promise<Packed<'Clip'>> {
	const meId = me ? me.id : null;

	const [user, favoritedCount, isFavorited, notesCount] = await Promise.all([
		hint?.packedUser ? Promise.resolve(hint.packedUser) : packUserLite(deps, clip.userId),
		hint?.favoritedCount !== undefined
			? Promise.resolve(hint.favoritedCount)
			: countClipFavoritesFromDatabase(deps.db, clip.id),
		hint?.isFavorited !== undefined
			? Promise.resolve(hint.isFavorited)
			: meId
				? clipFavoriteExistsInDatabase(deps.db, meId, clip.id)
				: Promise.resolve(undefined),
		hint?.notesCount !== undefined
			? Promise.resolve(hint.notesCount)
			: meId === clip.userId
				? countClipNotesByClipIdFromDatabase(deps.db, clip.id)
				: Promise.resolve(undefined),
	]);

	return {
		id: clip.id,
		createdAt: parseId(clip.id).date.toISOString(),
		lastClippedAt: clip.lastClippedAt ? clip.lastClippedAt.toISOString() : null,
		userId: clip.userId,
		user,
		name: clip.name,
		description: clip.description,
		isPublic: clip.isPublic,
		favoritedCount,
		isFavorited,
		notesCount,
	};
}

export async function packClipsMany(
	deps: ClipDependencies,
	clips: MiClip[],
	me: { id: MiUser['id'] } | null | undefined,
): Promise<Packed<'Clip'>[]> {
	const userIds = [...new Set(clips.map((c) => c.userId))];
	const clipIds = clips.map((clip) => clip.id);
	const meId = me?.id ?? null;
	const ownedClipIds = meId == null ? [] : clips.filter((clip) => clip.userId === meId).map((clip) => clip.id);
	const [packedUsers, favoriteCounts, favoritedClipIds, noteCounts] = await Promise.all([
		packUserLiteMany(deps, userIds),
		countClipFavoritesByClipIdsFromDatabase(deps.db, clipIds),
		meId == null ? Promise.resolve([]) : listFavoritedClipIdsByUserIdAndClipIdsFromDatabase(deps.db, meId, clipIds),
		countClipNotesByClipIdsFromDatabase(deps.db, ownedClipIds),
	]);
	const userById = new Map(packedUsers.map((u) => [u.id, u]));
	const favoritedClipIdSet = new Set(favoritedClipIds);

	return await Promise.all(
		clips.map((clip) =>
			packClip(
				deps,
				clip,
				me,
				omitUndefined({
					packedUser: userById.get(clip.userId),
					favoritedCount: favoriteCounts.get(clip.id) ?? 0,
					isFavorited: meId == null ? undefined : favoritedClipIdSet.has(clip.id),
					notesCount: clip.userId === meId ? (noteCounts.get(clip.id) ?? 0) : undefined,
				}),
			),
		),
	);
}

export async function handleApiClipsList(
	deps: ClipDependencies,
	me: MiLocalUser,
	params: Params<typeof clipsListParamDef>,
): Promise<Packed<'Clip'>[]> {
	const pagination = resolveDateIdPagination({ gen: genId }, params);
	const clips = await listClipsWithPaginationFromDatabase(deps.db, {
		userId: me.id,
		limit: params.limit,
		order: pagination.order,
		sinceId: pagination.sinceId,
		untilId: pagination.untilId,
	});

	return await packClipsMany(deps, clips, me);
}

export async function handleApiClipsShow(
	deps: ClipDependencies,
	me: { id: MiUser['id'] } | null | undefined,
	params: Params<typeof clipIdParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/show']>,
): Promise<Packed<'Clip'>> {
	const clip = await fetchClipByIdFromDatabase(deps.db, params.clipId);
	if (clip == null) {
		throw errors.noSuchClip();
	}
	if (!clip.isPublic && (me == null || clip.userId !== me.id)) {
		throw errors.noSuchClip();
	}

	return await packClip(deps, clip, me);
}

export async function handleApiClipsMyFavorites(deps: ClipDependencies, me: MiLocalUser): Promise<Packed<'Clip'>[]> {
	const clipIds = await listFavoritedClipIdsByUserIdFromDatabase(deps.db, me.id);
	if (clipIds.length === 0) {
		return [];
	}

	const clipById = new Map((await listClipsByIdsFromDatabase(deps.db, clipIds)).map((clip) => [clip.id, clip]));
	const clips = clipIds.map((id) => clipById.get(id)).filter((clip): clip is MiClip => clip != null);

	return await packClipsMany(deps, clips, me);
}

export async function handleApiClipsCreate(
	deps: ClipDependencies,
	me: MiLocalUser,
	params: Params<typeof clipsCreateParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/create']>,
): Promise<Packed<'Clip'>> {
	const clip = await createClipWithinLimitInDatabase(
		deps.db,
		{
			id: genId(),
			userId: me.id,
			name: params.name,
			isPublic: params.isPublic,
			description: params.description || null,
		},
		(await fetchRolePolicies(deps, me)).clipLimit,
	);
	if (clip == null) {
		throw errors.tooManyClips();
	}

	return await packClip(deps, clip, me);
}

export async function handleApiClipsUpdate(
	deps: ClipDependencies,
	me: MiLocalUser,
	params: Params<typeof clipsUpdateParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/update']>,
): Promise<Packed<'Clip'>> {
	const clip = await fetchClipByIdAndUserIdFromDatabase(deps.db, params.clipId, me.id);
	if (clip == null) {
		throw errors.noSuchClip();
	}

	await updateClipInDatabase(
		deps.db,
		clip.id,
		omitUndefined({
			name: params.name,
			description: params.description || null,
			isPublic: params.isPublic,
		}),
	);

	return await packClip(deps, await fetchClipByIdOrFailFromDatabase(deps.db, clip.id), me);
}

export async function handleApiClipsDelete(
	deps: ClipDependencies,
	me: MiLocalUser,
	params: Params<typeof clipIdParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/delete']>,
): Promise<void> {
	const clip = await fetchClipByIdAndUserIdFromDatabase(deps.db, params.clipId, me.id);
	if (clip == null) {
		throw errors.noSuchClip();
	}

	await deleteClipFromDatabase(deps.db, clip.id);
}

export async function handleApiClipsAddNote(
	deps: ClipDependencies,
	me: MiLocalUser,
	params: Params<typeof clipsNoteParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/add-note']>,
): Promise<void> {
	const clip = await fetchClipByIdAndUserIdFromDatabase(deps.db, params.clipId, me.id);
	if (clip == null) {
		throw errors.noSuchClip();
	}

	try {
		const result = await createClipNoteWithinLimitInDatabase(
			deps.db,
			{
				id: genId(),
				noteId: params.noteId,
				clipId: clip.id,
			},
			(await fetchRolePolicies(deps, me)).noteEachClipsLimit,
		);
		if (result === 'tooManyClipNotes') {
			throw errors.tooManyClipNotes();
		}
		if (result === 'noSuchNote') {
			throw errors.noSuchNote();
		}
	} catch (e: unknown) {
		if (e instanceof ApiError) {
			throw e;
		}
		if (isDuplicateKeyValueDatabaseError(e)) {
			throw errors.alreadyClipped();
		}
		if (getDatabaseErrorCode(e) === '23503') {
			throw errors.noSuchNote();
		}
		throw e;
	}
}

export async function handleApiClipsRemoveNote(
	deps: ClipDependencies,
	me: MiLocalUser,
	params: Params<typeof clipsNoteParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/remove-note']>,
): Promise<void> {
	const clip = await fetchClipByIdAndUserIdFromDatabase(deps.db, params.clipId, me.id);
	if (clip == null) {
		throw errors.noSuchClip();
	}

	const note = await fetchNoteByIdFromDatabase(deps.db, params.noteId);
	if (note == null) {
		throw errors.noSuchNote();
	}

	await deleteClipNoteAndDecrementNoteClippedCountFromDatabase(deps.db, { noteId: params.noteId, clipId: clip.id });
}

export async function handleApiClipsNotes(
	deps: ClipNotesDependencies,
	me: { id: MiUser['id'] } | null | undefined,
	params: Params<typeof clipNotesParamDef>,
	errors: ContractErrors<(typeof clipsContracts)['clips/notes']>,
): Promise<Packed<'Note'>[]> {
	const clip = await fetchClipByIdFromDatabase(deps.db, params.clipId);
	if (clip == null) {
		throw errors.noSuchClip();
	}
	if (!clip.isPublic && (me == null || clip.userId !== me.id)) {
		throw errors.noSuchClip();
	}

	const { sinceId, untilId } = resolveApiDateIdPagination(params);

	const notes = await listClipNotesFromDatabase(
		deps.db,
		omitUndefined({
			clipId: clip.id,
			limit: params.limit,
			sinceId,
			untilId,
			searchWords:
				params.search != null
					? params.search
							.trim()
							.split(' ')
							.map((word) => sqlLikeEscape(word))
					: undefined,
			me: me ?? null,
			ugcVisibilityForVisitor: deps.meta.ugcVisibilityForVisitor,
			blockedHosts: deps.meta.blockedHosts,
		}),
	);

	return await packNoteMany(deps, notes, me);
}

export const usersClipsParamDef = z.object({
	userId: misskeyId(),
	limit: z.int().min(1).max(100).default(10),
	...paginationParams,
});

export async function handleApiUsersClips(
	deps: ClipDependencies,
	me: { id: MiUser['id'] } | null | undefined,
	params: Params<typeof usersClipsParamDef>,
): Promise<Packed<'Clip'>[]> {
	const pagination = resolveDateIdPagination({ gen: genId }, params);
	const clips = await listClipsWithPaginationFromDatabase(deps.db, {
		userId: params.userId,
		isPublic: true,
		limit: params.limit,
		order: pagination.order,
		sinceId: pagination.sinceId,
		untilId: pagination.untilId,
	});

	return await packClipsMany(deps, clips, me);
}
