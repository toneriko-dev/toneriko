/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as notesContracts } from '@/server/rest/contracts/notes.js';
import type { ContractErrors } from '../endpoint-contract.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { blockingExistsInDatabase } from '@/core/user/blocking-store.js';
import { fetchNoteByIdFromDatabase } from '@/core/note/note-store.js';
import { fetchPollByNoteIdOrFailFromDatabase, incrementPollVoteInDatabase } from '@/core/note/poll-store.js';
import { createPollVoteInDatabase, listPollVotesByNoteAndUserFromDatabase } from '@/core/note/poll-vote-store.js';
import { fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import { commitWithDeliveries } from '@/core/queue/queue-outbox-store.js';
import type { DbQueue } from '@/core/queue/queues.js';
import type { IActivity } from '@/core/activitypub/type.js';
import { genId } from '@/misc/id/gen-id.js';
import { misskeyId } from '@/misc/zod-params.js';
import type { MiLocalUser } from '@/models/User.js';
import { ApiError } from '../error.js';
import { isNoteContentVisibleForMe } from './note.js';
import type { NoteDependencies } from '../../../core/note/note-packing.js';
import {
	addActivityContext,
	enqueueQuestionUpdateInOutbox,
	publishQuestionUpdateAfterCommit,
	renderVote,
} from '../../../core/activitypub/notes-ap.js';
import type { NoteApDependencies, RelayDeliverDependencies } from '../../../core/activitypub/notes-ap.js';
import type { NoteStreamPublisher } from '../../../core/events.js';
import { parseApiParams } from '../validation.js';
import type { Params } from '../validation.js';

export type NotesPollsVoteDependencies = RelayDeliverDependencies &
	NoteDependencies & {
		config: NoteApDependencies['config'];
		dbQueue: DbQueue;
		publishNoteStream?: NoteStreamPublisher;
	};

export const notesPollsVoteParamDef = z.object({
	noteId: misskeyId(),
	choice: z.int(),
});

export async function handleApiNotesPollsVote(
	deps: NotesPollsVoteDependencies,
	me: MiLocalUser,
	params: Params<typeof notesPollsVoteParamDef>,
	errors: ContractErrors<(typeof notesContracts)['notes/polls/vote']>,
): Promise<void> {
	const note = await fetchNoteByIdFromDatabase(deps.db, params.noteId);
	if (note == null) {
		throw errors.noSuchNote();
	}
	if (!(await isNoteContentVisibleForMe(deps, note, me.id))) {
		throw errors.noSuchNote();
	}

	if (!note.hasPoll) {
		throw errors.noPoll();
	}

	if (note.userId !== me.id) {
		const blocked = await blockingExistsInDatabase(deps.db, note.userId, me.id);
		if (blocked) {
			throw errors.youHaveBeenBlocked();
		}
	}

	const pollOwner = note.userHost == null ? null : await fetchUserByIdOrFailFromDatabase(deps.db, note.userId);
	const questionUpdateOutboxId = await commitWithDeliveries(deps, async (transaction, enqueueDelivery) => {
		await transaction.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${note.id}), hashtext(${me.id}))`);
		const poll = await fetchPollByNoteIdOrFailFromDatabase(transaction, note.id);
		const createdAt = new Date();
		if (poll.expiresAt && poll.expiresAt < createdAt) {
			throw errors.alreadyExpired();
		}
		if (poll.choices[params.choice] == null) {
			throw errors.invalidChoice();
		}

		const exist = await listPollVotesByNoteAndUserFromDatabase(transaction, note.id, me.id);
		if (exist.length > 0 && (!poll.multiple || exist.some((x) => x.choice === params.choice))) {
			throw errors.alreadyVoted();
		}

		const createdVote = await createPollVoteInDatabase(transaction, {
			id: genId(createdAt.getTime()),
			noteId: note.id,
			userId: me.id,
			choice: params.choice,
		});
		await incrementPollVoteInDatabase(transaction, poll.noteId, params.choice);
		if (pollOwner?.uri != null) {
			const activity = addActivityContext(
				deps.config,
				renderVote(deps.config, me, createdVote, note, poll, { uri: pollOwner.uri }),
			);
			await enqueueDelivery(
				createDeliverJob(deps.config, me, activity as unknown as IActivity, pollOwner.inbox, false),
			);
		}
		return await enqueueQuestionUpdateInOutbox(transaction, deps.config, note);
	});

	deps.publishNoteStream?.(note, 'pollVoted', {
		choice: params.choice,
		userId: me.id,
	});

	if (questionUpdateOutboxId != null) publishQuestionUpdateAfterCommit(deps, questionUpdateOutboxId);
}
