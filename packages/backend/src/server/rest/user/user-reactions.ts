/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Packed } from '@/misc/json-schema.js';
import type { endpointMetas as usersContracts } from '@/server/rest/contracts/users.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { z } from 'zod';
import { listBlockerIdsByBlockeeIdFromDatabase } from '@/core/user/blocking-store.js';
import { listMuteeIdsByMuterIdFromDatabase } from '@/core/user/muting-store.js';
import { listVisibleNotesByIdsFromDatabase } from '@/core/note/note-store.js';
import { listNoteReactionsByUserIdFromDatabase } from '@/core/note/note-reaction-store.js';
import { fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import { isUserRelated } from '@/misc/is-user-related.js';
import { misskeyId, paginationParams } from '@/misc/zod-params.js';
import type { NoteReactionRow } from '@/db/schema/note-reaction.js';
import type { MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';
import { decodeReaction } from '../note/notes-reactions.js';
import { packNote } from '../../../core/note/note-packing.js';
import { packNoteMany } from '../note/note.js';
import type { NoteDependencies } from '../../../core/note/note-packing.js';
import { packUserLiteMany } from '../../../core/user/user-packing.js';
import { ApiError } from '../error.js';
import { userIsModerator } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { parseApiParams } from '../validation.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';

export type UserReactionsDependencies = NoteDependencies & RolePolicyDependencies;

export const usersReactionsParamDef = z.object({
	userId: misskeyId(),
	limit: z.int().min(1).max(100).optional().default(10),
	...paginationParams,
});

async function packNoteReactionWithNote(
	deps: UserReactionsDependencies,
	reaction: NoteReactionRow & { note: MiNote },
	me: { id: MiUser['id'] } | null | undefined,
	packedUser: Packed<'UserLite'>,
	packedNote?: Awaited<ReturnType<typeof packNote>>,
): Promise<Packed<'NoteReactionWithNote'>> {
	return {
		id: reaction.id,
		createdAt: parseId(reaction.id).date.toISOString(),
		user: packedUser,
		type: decodeReaction(reaction.reaction).reaction,
		note: packedNote ?? (await packNote(deps, reaction.note, me)),
	};
}

export async function handleApiUsersReactions(
	deps: UserReactionsDependencies,
	me: MiUser | null | undefined,
	params: Params<typeof usersReactionsParamDef>,
	errors: ContractErrors<(typeof usersContracts)['users/reactions']>,
) {
	const userIdsWhoBlockingMe = me
		? new Set(await listBlockerIdsByBlockeeIdFromDatabase(deps.db, me.id))
		: new Set<string>();
	const iAmModerator = me ? await userIsModerator(deps, me) : false;

	if (!iAmModerator) {
		const user = await fetchUserByIdOrFailFromDatabase(deps.db, params.userId);
		if (user.host != null) {
			throw errors.isRemoteUser();
		}

		const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, params.userId);
		if ((me == null || me.id !== params.userId) && !profile.publicReactions) {
			throw errors.reactionsNotPublic();
		}

		if (userIdsWhoBlockingMe.has(params.userId)) {
			return [];
		}
	}

	const userIdsWhoMeMuting = me ? new Set(await listMuteeIdsByMuterIdFromDatabase(deps.db, me.id)) : new Set<string>();

	const pagination = resolveDateIdPagination({ gen: genId }, params);
	let sinceId = pagination.sinceId;
	let untilId = pagination.untilId;

	const collected: (NoteReactionRow & { note: MiNote })[] = [];

	const maxPages = 20;
	for (let page_ = 0; page_ < maxPages; page_++) {
		const page = await listNoteReactionsByUserIdFromDatabase(deps.db, params.userId, {
			limit: params.limit,
			order: pagination.order,
			sinceId,
			untilId,
		});

		if (page.length === 0) {
			break;
		}

		if (pagination.order === 'asc') {
			sinceId = page[page.length - 1]!.id;
		} else {
			untilId = page[page.length - 1]!.id;
		}

		const noteIds = page.map((reaction) => reaction.noteId);
		const notes = await listVisibleNotesByIdsFromDatabase(deps.db, noteIds, {
			me: me ?? null,
			ugcVisibilityForVisitor: deps.meta.ugcVisibilityForVisitor,
			blockedHosts: deps.meta.blockedHosts,
		});
		const noteMap = new Map(notes.map((note) => [note.id, note]));

		for (const reaction of page) {
			if (collected.length >= params.limit) {
				break;
			}

			const note = noteMap.get(reaction.noteId);
			if (note == null) {
				continue;
			}

			if (note.userId !== params.userId) {
				if (me && isUserRelated(note, userIdsWhoBlockingMe)) {
					continue;
				}
				if (me && isUserRelated(note, userIdsWhoMeMuting)) {
					continue;
				}
			}

			collected.push({ ...reaction, note });
		}

		if (collected.length >= params.limit) {
			break;
		}
		if (page.length < params.limit) {
			break;
		}
	}

	const userIds = [...new Set(collected.map((r) => r.userId))];
	const packedUsers = await packUserLiteMany(deps, userIds);
	const userMap = new Map(packedUsers.map((u) => [u.id, u]));
	const packedNotes = await packNoteMany(
		deps,
		collected.map((reaction) => reaction.note),
		me,
	);

	// 取得の間に消えた利用者のリアクションは、仕様上必須の user を欠いたまま返さず除く。
	return await Promise.all(
		collected.flatMap((reaction, index) => {
			const user = userMap.get(reaction.userId);
			return user == null ? [] : [packNoteReactionWithNote(deps, reaction, me, user, packedNotes[index])];
		}),
	);
}
