/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Params } from '../validation.js';
import { z } from 'zod';
import {
	createUserNotePiningWithinLimitInDatabase,
	deleteUserNotePiningFromDatabase,
	lockUserNotePiningsInDatabase,
} from '@/core/user/user-note-pining-store.js';
import { fetchNoteByIdAndUserIdFromDatabase } from '@/core/note/note-store.js';
import type { Config } from '@/config.js';
import { misskeyId } from '@/misc/zod-params.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiNote } from '@/models/Note.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { genId } from '@/misc/id/gen-id.js';
import { ApiError } from '../error.js';
import { genLocalUserUri } from '../user/following.js';
import {
	addActivityContext,
	enqueueActivityBroadcastInOutbox,
	publishActivityBroadcastAfterCommit,
} from '../../../core/activitypub/notes-ap.js';
import type { RelayDeliverDependencies } from '../../../core/activitypub/notes-ap.js';
import { fetchRolePolicies } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { packMeDetailed } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { MeDetailedApiResponse } from '../user/user.js';
import { parseApiParams } from '../validation.js';

export type AccountPinDependencies = RolePolicyDependencies & RelayDeliverDependencies & UserPackingDependencies;

function iPinNoSuchNoteError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such note.',
		code: 'NO_SUCH_NOTE',
		id: '56734f8b-3928-431e-bf80-6ff87df40cb3',
	});
}
function iPinLimitExceededError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'You can not pin notes any more.',
		code: 'PIN_LIMIT_EXCEEDED',
		id: '72dab508-c64d-498f-8740-a8eec1ba385a',
	});
}
function iPinAlreadyPinnedError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'That note has already been pinned.',
		code: 'ALREADY_PINNED',
		id: '8b18c2b7-68fe-4edb-9892-c0cbaeb6c913',
	});
}
function iUnpinNoSuchNoteError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such note.',
		code: 'NO_SUCH_NOTE',
		id: '454170ce-9d63-4a43-9da1-ea10afe81e21',
	});
}

export const iPinOrUnpinParamDef = z.object({
	noteId: misskeyId(),
});

function renderAdd(
	config: Pick<Config, 'instance'>,
	user: { id: MiUser['id'] },
	target: string,
	object: string,
): Record<string, unknown> {
	return { type: 'Add', actor: genLocalUserUri(config, user.id), target, object };
}

function renderRemove(
	config: Pick<Config, 'instance'>,
	user: { id: MiUser['id'] },
	target: string,
	object: string,
): Record<string, unknown> {
	return { type: 'Remove', actor: genLocalUserUri(config, user.id), target, object };
}

function isPinnedChangeFederated(user: { host: MiUser['host'] }, note: MiNote): boolean {
	return user.host == null && !note.localOnly && (note.visibility === 'public' || note.visibility === 'home');
}

/**
 * ピン留めの変更をフォロワーとリレーに届ける予定を、変更と同じ transaction で保存する。連合しない投稿なら null。
 * 相手のピン留めには上限があり、順番が変わると追加が入らないことがあるので、利用者ごとに変更した順で届ける。
 */
async function enqueuePinnedChangeInOutbox(
	db: MiDrizzleDatabase,
	config: Pick<Config, 'instance'>,
	user: { id: MiUser['id']; host: MiUser['host'] },
	note: MiNote,
	isAddition: boolean,
): Promise<string | null> {
	if (!isPinnedChangeFederated(user, note)) return null;
	const target = `${config.instance.url}/users/${user.id}/collections/featured`;
	const item = `${config.instance.url}/notes/${note.id}`;
	return await enqueueActivityBroadcastInOutbox(db, {
		user,
		activity: addActivityContext(
			config,
			isAddition ? renderAdd(config, user, target, item) : renderRemove(config, user, target, item),
		),
		// home の投稿でも、ピン留めの一覧は公開なので、リレーにも届ける。
		visibility: 'public',
		directRecipients: [],
		orderingGroup: `pinning:${user.id}`,
	});
}

/**
 * 投稿を消す transaction で、消す前に呼ぶ。ピン留めしていれば、解除と、それを届ける予定を保存する。
 * 投稿の Delete は次の追加と順番を守らないので、解除を送らないと、相手のピン留めが上限のままで次の追加が入らない。
 * 投稿の削除を利用者ごとに 1 つずつにしないよう、ピン留めのロックは取らない。同じ投稿の追加と同時に消したときは、
 * 解除を送らずに Delete だけを送ることがある。
 */
export async function unpinBeforeDeletingNote(
	db: MiDrizzleDatabase,
	config: Pick<Config, 'instance'>,
	user: { id: MiUser['id']; host: MiUser['host'] },
	note: MiNote,
): Promise<string | null> {
	if (!isPinnedChangeFederated(user, note)) return null;
	const unpinned = await deleteUserNotePiningFromDatabase(db, { userId: user.id, noteId: note.id });
	return unpinned ? await enqueuePinnedChangeInOutbox(db, config, user, note, false) : null;
}

export async function addPinned(deps: AccountPinDependencies, user: MiUser, noteId: string): Promise<void> {
	const note = await fetchNoteByIdAndUserIdFromDatabase(deps.db, noteId, user.id);
	if (note == null) {
		throw iPinNoSuchNoteError();
	}

	const policies = await fetchRolePolicies(deps, user);
	const outboxId = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const result = await createUserNotePiningWithinLimitInDatabase(
			tx,
			{
				id: genId(),
				userId: user.id,
				noteId: note.id,
			},
			policies.pinLimit,
		);
		if (result === 'limitExceeded') {
			throw iPinLimitExceededError();
		}
		if (result === 'alreadyPinned') {
			throw iPinAlreadyPinnedError();
		}
		return await enqueuePinnedChangeInOutbox(tx, deps.config, user, note, true);
	});
	if (outboxId != null) publishActivityBroadcastAfterCommit(deps, outboxId);
}

export async function removePinned(
	deps: AccountPinDependencies,
	user: { id: MiUser['id']; host: MiUser['host'] },
	noteId: string,
): Promise<void> {
	const note = await fetchNoteByIdAndUserIdFromDatabase(deps.db, noteId, user.id);
	if (note == null) {
		throw iUnpinNoSuchNoteError();
	}

	const outboxId = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		// 確定する前の追加を見落とさない。
		await lockUserNotePiningsInDatabase(tx, user.id);
		await deleteUserNotePiningFromDatabase(tx, { userId: user.id, noteId: note.id });
		return await enqueuePinnedChangeInOutbox(tx, deps.config, user, note, false);
	});
	if (outboxId != null) publishActivityBroadcastAfterCommit(deps, outboxId);
}

export async function handleApiIPin(
	deps: AccountPinDependencies,
	me: MiLocalUser,
	params: Params<typeof iPinOrUnpinParamDef>,
): Promise<MeDetailedApiResponse> {
	await addPinned(deps, me, params.noteId);

	return await packMeDetailed(deps, me, { includeSecrets: false });
}

export async function handleApiIUnpin(
	deps: AccountPinDependencies,
	me: MiLocalUser,
	params: Params<typeof iPinOrUnpinParamDef>,
): Promise<MeDetailedApiResponse> {
	await removePinned(deps, me, params.noteId);

	return await packMeDetailed(deps, me, { includeSecrets: false });
}
