/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as notesContracts } from '@/server/rest/contracts/notes.js';
import type { ContractErrors } from '../endpoint-contract.js';
import { z } from 'zod';
import { adjustInstanceNotesCountInDatabase } from '@/core/instance/instance-store.js';
import { logModerationEventInDatabase } from '@/core/moderation/moderation-log-logic.js';
import {
	deleteNoteAndDecrementParentRepliesCountFromDatabase,
	fetchNoteByIdFromDatabase,
	listNotesByUserIdAndRenoteIdFromDatabase,
} from '@/core/note/note-store.js';
import { fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { misskeyId } from '@/misc/zod-params.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiNote } from '@/models/Note.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import { unpinBeforeDeletingNote } from '../account/account-pin.js';
import { ApiError } from '../error.js';
import type { NoteStreamPublisher } from '../../../core/events.js';
import {
	enqueueActivityBroadcastInOutbox,
	publishActivityBroadcastAfterCommit,
	renderNoteDeleteOrUndoAnnounceActivity,
	resolveMentionedAndInvolvedRemoteUsers,
} from '../../../core/activitypub/notes-ap.js';
import type { RelayDeliverDependencies } from '../../../core/activitypub/notes-ap.js';
import { fetchOrRegisterInstance } from '@/core/note/note-creation-service.js';
import { userIsModerator } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import type { ChartWriters } from '@/core/chart/chart-runtime.js';
import { parseApiParams } from '../validation.js';
import type { Params } from '../validation.js';

export type NotesDeleteDependencies = RelayDeliverDependencies &
	RolePolicyDependencies & {
		chartWriters: ChartWriters;
		publishNoteStream?: NoteStreamPublisher;
	};

export const notesDeleteParamDef = z.object({
	noteId: misskeyId(),
});

export async function deleteNote(
	deps: NotesDeleteDependencies,
	user: { id: MiUser['id']; uri: MiUser['uri']; host: MiUser['host']; isBot: MiUser['isBot'] },
	note: MiNote,
	deleter?: { id: MiUser['id'] },
): Promise<void> {
	const deletedAt = new Date();

	deps.publishNoteStream?.(note, 'deleted', { deletedAt });

	// 削除後は activity の材料と、返信・リノートした相手を読めない。組み立ての失敗は削除を失敗させる。
	const broadcast =
		user.host == null && !note.localOnly
			? await Promise.all([
					renderNoteDeleteOrUndoAnnounceActivity(deps, note, user),
					resolveMentionedAndInvolvedRemoteUsers(deps, note),
				]).then(([activity, directRecipients]) => ({
					user: { id: user.id },
					activity,
					visibility: note.visibility,
					directRecipients,
				}))
			: null;

	void deps.chartWriters.notesChart.update(note, false);
	if (deps.meta.enableChartsForRemoteUser || user.host == null) {
		deps.chartWriters.perUserNotesChart.update(user, note, false);
	}

	if (deps.meta.enableStatsForFederatedInstances && user.host != null) {
		fetchOrRegisterInstance(deps, user.host)
			.then(async (i) => {
				await adjustInstanceNotesCountInDatabase(deps.db, i.id, -1);
				if (deps.meta.enableChartsForFederatedInstances) {
					void deps.chartWriters.instanceChart.updateNote(i.host, note, false);
				}
			})
			.catch(() => {});
	}

	const broadcastIds = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const unpinId = await unpinBeforeDeletingNote(tx, deps.config, user, note);
		const deleted = await deleteNoteAndDecrementParentRepliesCountFromDatabase(tx, note.id, user.id);
		return [unpinId, deleted && broadcast != null ? await enqueueActivityBroadcastInOutbox(tx, broadcast) : null];
	});
	for (const broadcastId of broadcastIds) {
		if (broadcastId != null) publishActivityBroadcastAfterCommit(deps, broadcastId);
	}

	if (deleter && note.userId !== deleter.id) {
		const noteOwner = await fetchUserByIdOrFailFromDatabase(deps.db, note.userId);
		await logModerationEventInDatabase(deps, deleter, 'deleteNote', {
			noteId: note.id,
			noteUserId: note.userId,
			noteUserUsername: noteOwner.username,
			noteUserHost: noteOwner.host,
			note,
		});
	}
}

export async function handleApiNotesDelete(
	deps: NotesDeleteDependencies,
	me: MiLocalUser,
	params: Params<typeof notesDeleteParamDef>,
	errors: ContractErrors<(typeof notesContracts)['notes/delete']>,
): Promise<void> {
	const note = await fetchNoteByIdFromDatabase(deps.db, params.noteId);
	if (note == null) {
		throw errors.noSuchNote();
	}

	if (!(await userIsModerator(deps, me)) && note.userId !== me.id) {
		throw errors.accessDenied();
	}

	const noteAuthor = await fetchUserByIdOrFailFromDatabase(deps.db, note.userId);

	await deleteNote(deps, noteAuthor, note, me);
}

export const notesUnrenoteParamDef = z.object({
	noteId: misskeyId(),
});

export async function handleApiNotesUnrenote(
	deps: NotesDeleteDependencies,
	me: MiLocalUser,
	params: Params<typeof notesUnrenoteParamDef>,
	errors: ContractErrors<(typeof notesContracts)['notes/unrenote']>,
): Promise<void> {
	const note = await fetchNoteByIdFromDatabase(deps.db, params.noteId);
	if (note == null) {
		throw errors.noSuchNote();
	}

	const renotes = await listNotesByUserIdAndRenoteIdFromDatabase(deps.db, me.id, note.id);
	const user = await fetchUserByIdOrFailFromDatabase(deps.db, me.id);

	await Promise.all(renotes.map((renote) => deleteNote(deps, user, renote)));
}
