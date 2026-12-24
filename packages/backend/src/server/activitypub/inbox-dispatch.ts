/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type * as Redis from 'ioredis';
import { acquireApObjectLock } from '@/misc/distributed-lock.js';
import { concat, toArray, toSingle, unique } from '@/misc/prelude/array.js';
import { StatusError } from '@/misc/status-error.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import { queueRetentionOptions } from '@/core/queue/const.js';
import {
	getApHrefNullable,
	getApId,
	getApIds,
	getApType,
	isAccept,
	isActor,
	isAdd,
	isAnnounce,
	isBlock,
	isCollection,
	isCollectionOrOrderedCollection,
	isCreate,
	isDelete,
	isFlag,
	isFollow,
	isLike,
	isMove,
	isPost,
	isReject,
	isRemove,
	isTombstone,
	isUndo,
	isUpdate,
	validActor,
	validPost,
} from '@/core/activitypub/type.js';
import type {
	IAccept,
	IAdd,
	IAnnounce,
	IBlock,
	ICreate,
	IDelete,
	IFlag,
	IFollow,
	ILike,
	IMove,
	IObject,
	IPost,
	IReject,
	IRemove,
	IUndo,
	IUpdate,
} from '@/core/activitypub/type.js';
import { parseId } from '@/misc/id/parse-id.js';
import { isQuote, isRenote } from '@/misc/is-renote.js';
import { isDuplicateKeyValueDatabaseError } from '@/misc/is-duplicate-key-value-database-error.js';
import { followRequestExistsInDatabase } from '@/core/user/follow-request-store.js';
import { followingExistsInDatabase } from '@/core/user/following-store.js';
import { fetchNoteByUriAndUserIdFromDatabase } from '@/core/note/note-store.js';
import {
	fetchUserByIdFromDatabase,
	listUsersByIdsFromDatabase,
	updateUserDeletedStateIfNotDeletedInDatabase,
} from '@/core/user/user-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { DbQueue } from '@/core/queue/queues.js';
import { enqueueDbJobInOutbox, publishDbOutboxRowEagerly } from '@/core/queue/queue-outbox-store.js';
import type { Config } from '@/config.js';
import type { MiRemoteUser, MiUser } from '@/models/User.js';
import {
	extractDbHost,
	fetchNoteFromApId,
	fetchUserFromApId,
	isFederationAllowedUri,
	resolveApObject,
} from '@/server/rest/activitypub/ap-resolve.js';
import type { ApResolveDependencies } from '@/server/rest/activitypub/ap-resolve.js';
import { extractEmojis, updatePerson } from '@/server/rest/activitypub/ap-person.js';
import type { ApPersonDependencies } from '@/server/rest/activitypub/ap-person.js';
import {
	createNoteFromAp,
	parseAudience,
	resolveNote,
	updateNoteFromAp,
	updateQuestionFromAp,
} from '@/server/rest/activitypub/ap-note.js';
import type { ApNoteDependencies } from '@/server/rest/activitypub/ap-note.js';
import { createNote } from '@/core/note/note-creation-service.js';
import type { CreateNoteData } from '@/core/note/note-creation-service.js';
import { deleteNote } from '@/server/rest/note/notes-delete.js';
import type { NotesDeleteDependencies } from '@/server/rest/note/notes-delete.js';
import { createNoteReaction, deleteNoteReaction } from '@/server/rest/note/notes-reactions.js';
import type { NotesReactionsDependencies } from '@/server/rest/note/notes-reactions.js';
import { isVisibleForMe, packNote } from '@/core/note/note-packing.js';
import { blockUser, remoteReject, unblock, unfollow, undoFollow } from '@/server/rest/account/account-blocking.js';
import type { AccountBlockingDependencies } from '@/server/rest/account/account-blocking.js';
import { followWithSideEffects } from '../../queue/handlers/relationship.js';
import type { QueueRelationshipDependencies } from '../../queue/handlers/relationship.js';
import { acceptFollowRequest } from '@/server/rest/user/following.js';
import { ApiError } from '@/server/rest/error.js';
import type { FollowingDependencies } from '@/server/rest/user/following.js';
import { addPinned, removePinned } from '@/server/rest/account/account-pin.js';
import type { AccountPinDependencies } from '@/server/rest/account/account-pin.js';
import { isRelayActor, relayAccepted, relayRejected } from '@/server/rest/admin/admin-relays.js';
import type { AdminRelaysDependencies } from '@/server/rest/admin/admin-relays.js';
import { reportAbuse } from '@/server/rest/admin/admin-abuse-reports.js';
import type { UsersReportAbuseDependencies } from '@/server/rest/admin/admin-abuse-reports.js';
import type { InternalEventPublisher, NotesStreamPublisher, NoteStreamPublisher } from '../../core/events.js';
import type { ChartWriters } from '../../core/chart/chart-runtime.js';

export type InboxDispatchDependencies = ApResolveDependencies &
	ApPersonDependencies &
	ApNoteDependencies &
	NotesDeleteDependencies &
	NotesReactionsDependencies &
	AccountBlockingDependencies &
	QueueRelationshipDependencies &
	FollowingDependencies &
	AccountPinDependencies &
	AdminRelaysDependencies &
	UsersReportAbuseDependencies & {
		config: Config;
		db: MiDrizzleDatabase;
		redis: Redis.Redis;
		dbQueue: DbQueue;
		chartWriters: ChartWriters;
		publishInternalEvent?: InternalEventPublisher;
		publishNoteStream?: NoteStreamPublisher;
		publishNotesStream?: NotesStreamPublisher;
	};

function isStale(actor: Pick<MiUser, 'lastFetchedAt'>): boolean {
	return actor.lastFetchedAt == null || Date.now() - actor.lastFetchedAt.getTime() > 1000 * 60 * 60 * 24;
}

export async function performActivity(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IObject,
): Promise<string | void> {
	let result: string | void = undefined;

	if (isCollectionOrOrderedCollection(activity)) {
		const history = new Set<string>();
		const results: [string, string | void][] = [];
		const items = toArray(isCollection(activity) ? activity.items : activity.orderedItems);
		if (items.length >= 256) {
			throw new Error(`skipping activity: collection would surpass recursion limit: ${extractDbHost(actor.uri)}`);
		}

		for (const item of items) {
			const act = await resolveApObject(deps, item, FetchAllowSoftFailMask.Strict, history);
			if (act.id == null || extractDbHost(act.id) !== extractDbHost(actor.uri)) {
				continue;
			}
			try {
				results.push([getApId(item), await performOneActivity(deps, actor, act, history)]);
			} catch (err) {
				if (!(err instanceof Error) && typeof err !== 'string') {
					throw err;
				}
			}
		}

		const hasReason = results.some(([, reason]) => reason != null && !reason.startsWith('ok'));
		if (hasReason) {
			result = results.map(([id, reason]) => `${id}: ${reason}`).join('\n');
		}
	} else {
		result = await performOneActivity(deps, actor, activity, new Set());
	}

	if (actor.uri && isStale(actor)) {
		try {
			// この活動で更新した actor を取り直すと、中間キャッシュの古い内容で上書きすることがある。
			const current = await fetchUserByIdFromDatabase(deps.db, actor.id);
			if (current == null || isStale(current)) void updatePerson(deps, actor.uri, actor).catch(() => {});
		} catch (error) {
			// 活動は処理を終えている。ここで失敗を返すと受信ジョブが再試行され、同じ活動をもう一度適用する。
			deps.logger.error(
				`Failed to check when ${actor.uri} was last fetched`,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	return result;
}

export async function performOneActivity(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IObject,
	history: Set<string>,
): Promise<string | void> {
	if (actor.isSuspended) {
		return;
	}

	if (isCreate(activity)) {
		return await createFromAp(deps, actor, activity, history);
	}
	if (isDelete(activity)) {
		return await deleteFromAp(deps, actor, activity);
	}
	if (isUpdate(activity)) {
		return await updateFromAp(deps, actor, activity, history);
	}
	if (isFollow(activity)) {
		return await followFromAp(deps, actor, activity);
	}
	if (isAccept(activity)) {
		return await acceptFromAp(deps, actor, activity, history);
	}
	if (isReject(activity)) {
		return await rejectFromAp(deps, actor, activity, history);
	}
	if (isAdd(activity)) {
		return await addFromAp(deps, actor, activity, history);
	}
	if (isRemove(activity)) {
		return await removeFromAp(deps, actor, activity, history);
	}
	if (isAnnounce(activity)) {
		return await announceFromAp(deps, actor, activity, history);
	}
	if (isLike(activity)) {
		return await likeFromAp(deps, actor, activity);
	}
	if (isUndo(activity)) {
		return await undoFromAp(deps, actor, activity, history);
	}
	if (isBlock(activity)) {
		return await blockFromAp(deps, actor, activity);
	}
	if (isFlag(activity)) {
		return await flagFromAp(deps, actor, activity);
	}
	if (isMove(activity)) {
		return await moveFromAp(deps, actor, activity, history);
	}

	return `unrecognized activity type: ${activity.type}`;
}

async function followFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, activity: IFollow): Promise<string> {
	const followee = await fetchUserFromApId(deps, activity.object);
	if (followee == null) {
		return 'skip: followee not found';
	}
	if (followee.host != null) {
		return 'skip: フォローしようとしているユーザーはローカルユーザーではありません';
	}

	await followWithSideEffects(deps, actor, followee, activity.id === undefined ? {} : { requestId: activity.id });
	return 'ok';
}

async function likeFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, activity: ILike): Promise<string> {
	const targetUri = getApId(activity.object);

	const note = await fetchNoteFromApId(deps, targetUri);
	if (!note) {
		return `skip: target note not found ${targetUri}`;
	}

	await extractEmojis(deps, activity.tag ?? [], actor.host ?? '').catch(() => null);

	try {
		await createNoteReaction(deps, actor, note, activity._misskey_reaction ?? activity.content ?? activity.name);
		return 'ok';
	} catch (err) {
		if (err instanceof IdentifiableError && err.id === '51c42bb4-931a-456b-bff7-e5a8a70dd298') {
			return 'skip: already reacted';
		}
		throw err;
	}
}

async function acceptFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IAccept,
	history: Set<string>,
): Promise<string> {
	const object = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);

	if (isFollow(object)) {
		return await acceptFollowFromAp(deps, actor, object);
	}

	return `skip: Unknown Accept type: ${getApType(object)}`;
}

async function acceptFollowFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IFollow,
): Promise<string> {
	// 応答が参照する Follow の actor は、送信済みフォロー要求のローカルユーザーに限る。
	const follower = await fetchUserFromApId(deps, activity.actor);
	if (follower == null) {
		return 'skip: follower not found';
	}
	if (follower.host != null) {
		return 'skip: follower is not a local user';
	}

	const match = activity.id?.match(/follow-relay\/(\w+)/);
	if (match) {
		return await relayAccepted(deps, match[1]!, actor);
	}

	try {
		await acceptFollowRequest(deps, actor, follower, activity.id);
	} catch (error) {
		// 承認済みの再配送だけを冪等に扱い、未申請・解除済みは拒否する。
		// 応答喪失の再送で Accept が同時に処理されると、両方がリクエストを見つけて INSERT し、後着側は
		// 一意制約違反になる。INSERT は副作用の最初なので、後着側は集計・通知を何も行っていない。
		const alreadyAccepted =
			(error instanceof ApiError && error.code === 'NO_FOLLOW_REQUEST') || isDuplicateKeyValueDatabaseError(error);
		if (!alreadyAccepted || !(await followingExistsInDatabase(deps.db, follower.id, actor.id))) {
			throw error;
		}
	}
	return 'ok';
}

async function addFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IAdd,
	history: Set<string>,
): Promise<string | void> {
	if (actor.uri !== getApId(activity.actor)) {
		return 'invalid actor';
	}
	if (activity.target == null) {
		return 'target is null';
	}

	if (activity.target === actor.featured) {
		const note = await resolveNote(deps, activity.object, { resolver: history });
		if (note == null) {
			return 'note not found';
		}
		await addPinned(deps, actor, note.id);
		return;
	}

	return `unknown target: ${activity.target}`;
}

async function announceFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IAnnounce,
	history: Set<string>,
): Promise<string | void> {
	if (!activity.object) {
		return 'skip: activity has no object property';
	}
	const targetUri = getApId(activity.object);
	if (targetUri.startsWith('bear:')) {
		return 'skip: bearcaps url not supported.';
	}

	const target = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);

	if (isPost(target)) {
		return await announceNoteFromAp(deps, actor, activity, target, history);
	}

	return `skip: unknown object type ${getApType(target)}`;
}

async function announceNoteFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IAnnounce,
	target: IPost,
	history: Set<string>,
): Promise<string | void> {
	if (actor.isSuspended) {
		return;
	}

	const fromRelay = await isRelayActor(deps, actor);
	const uri = getApId(fromRelay ? target : activity);

	if (!isFederationAllowedUri(deps.config, deps.meta, uri)) {
		return;
	}

	const activityUri = getApId(activity);
	const unlock = await acquireApObjectLock(deps.redis, activityUri);

	try {
		const exist = await fetchNoteFromApId(deps, uri);
		if (exist) {
			return;
		}

		let renote;
		try {
			renote = await resolveNote(deps, target, {
				resolver: history,
				// 種別を見るために URI から取得した内容は、ID と取得元の一致を確かめてあるので、取り直さずに取り込む。
				// 活動に埋め込まれた内容は、ID の URI から取り直して確かめる。
				...(typeof activity.object === 'string' ? { sentFrom: new URL(activity.object) } : {}),
			});
			if (renote == null) {
				return 'announce target is null';
			}
		} catch (err) {
			if (err instanceof StatusError && !err.isRetryable) {
				return `Ignored announce target ${target.id} - ${err.statusCode}`;
			}
			throw err;
		}

		// リレー由来の Announce はリノートを作成せず、対象ノートを直接公開する。
		if (fromRelay) {
			const noteObj = await packNote(deps, renote, null, {
				skipHide: true,
				withReactionAndUserPairCache: true,
			});
			deps.publishNotesStream?.(noteObj);
			return;
		}

		if ((renote.userHost === null && renote.localOnly) || !(await isVisibleForMe(deps, renote, actor.id))) {
			return 'skip: invalid actor for this activity';
		}

		// API の notes/create と同じく、引用でないリノートはリノートできない。
		if (isRenote(renote) && !isQuote(renote)) {
			return 'skip: cannot renote a pure renote';
		}

		const activityAudience = await parseAudience(deps, actor, activity.to, activity.cc, history);
		const createdAt = activity.published ? new Date(activity.published) : null;

		if (createdAt && createdAt < parseId(renote.id).date) {
			return 'skip: malformed createdAt';
		}

		const data: CreateNoteData = {
			createdAt,
			files: [],
			reply: null,
			renote,
			cw: null,
			text: null,
			localOnly: false,
			reactionAcceptance: null,
			visibility: activityAudience.visibility,
			visibleUsers: activityAudience.visibleUsers,
			channel: null,
			apMentions: [],
			apMentionRawCount: 0,
			apHashtags: [],
			apEmojis: [],
			poll: null,
			uri,
			url: null,
		};

		await createNote(deps, actor, data, false);
	} finally {
		await unlock();
	}
}

async function blockFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, activity: IBlock): Promise<string> {
	// Block の対象は既存のローカルユーザーに限る。
	const blockee = await fetchUserFromApId(deps, activity.object);
	if (blockee == null) {
		return 'skip: blockee not found';
	}
	if (blockee.host != null) {
		return 'skip: ブロックしようとしているユーザーはローカルユーザーではありません';
	}

	await blockUser(deps, actor, blockee);
	return 'ok';
}

async function createFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: ICreate,
	history: Set<string>,
): Promise<string | void> {
	if (!activity.object) {
		return 'skip: activity has no object property';
	}
	const targetUri = getApId(activity.object);
	if (targetUri.startsWith('bear:')) {
		return 'skip: bearcaps url not supported.';
	}

	if (typeof activity.object === 'object') {
		const to = unique(concat([toArray(activity.to), toArray(activity.object.to)]));
		const cc = unique(concat([toArray(activity.cc), toArray(activity.object.cc)]));

		activity.to = to;
		activity.cc = cc;
		activity.object.to = to;
		activity.object.cc = cc;
	}

	if (typeof activity.object === 'object' && !activity.object.attributedTo) {
		activity.object.attributedTo = activity.actor;
	}

	const object = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);

	if (isPost(object)) {
		return await createNoteWithLockFromAp(deps, actor, object, history);
	}
	return `Unknown type: ${getApType(object)}`;
}

async function createNoteWithLockFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	note: IObject,
	history: Set<string>,
	silent = false,
): Promise<string> {
	const uri = getApId(note);

	if (typeof note === 'object') {
		if (actor.uri !== note.attributedTo) {
			return 'skip: actor.uri !== note.attributedTo';
		}

		if (typeof note.id === 'string') {
			if (extractDbHost(actor.uri) !== extractDbHost(note.id)) {
				return 'skip: host in actor.uri !== note.id';
			}
		} else {
			return 'skip: note.id is not a string';
		}
	}

	const unlock = await acquireApObjectLock(deps.redis, uri);
	try {
		const exist = await fetchNoteFromApId(deps, note);
		if (exist) {
			return 'skip: note exists';
		}

		await createNoteFromAp(deps, note, actor, history, silent);
		return 'ok';
	} catch (err) {
		if (err instanceof StatusError && !err.isRetryable) {
			return `skip ${err.statusCode}`;
		}
		throw err;
	} finally {
		await unlock();
	}
}

async function deleteFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, activity: IDelete): Promise<string> {
	if (actor.uri !== getApId(activity.actor)) {
		return 'invalid actor';
	}

	let formerType: string | undefined;

	if (typeof activity.object === 'string') {
		formerType = undefined;
	} else {
		const object = activity.object;
		formerType = isTombstone(object) ? toSingle(object.formerType) : toSingle(object.type);
	}

	const uri = getApId(activity.object);

	// type が無くても actor 自身の削除なら Person と判定する。
	if (!formerType && actor.uri === uri) {
		formerType = 'Person';
	}

	// type 不明の他オブジェクトは Note として扱う。
	if (!formerType) {
		formerType = 'Note';
	}

	if (validPost.includes(formerType)) {
		return await deleteNoteFromAp(deps, actor, uri);
	}
	if (validActor.includes(formerType)) {
		return await deleteActorFromAp(deps, actor, uri);
	}
	return `Unknown type ${formerType}`;
}

async function deleteActorFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, uri: string): Promise<string> {
	if (actor.uri !== uri) {
		return `skip: delete actor ${actor.uri} !== ${uri}`;
	}

	const outboxId = await deps.db.transaction(async (transaction) => {
		if (!(await updateUserDeletedStateIfNotDeletedInDatabase(transaction as MiDrizzleDatabase, actor.id, true))) {
			return null;
		}

		return await enqueueDbJobInOutbox(
			transaction as MiDrizzleDatabase,
			'deleteAccount',
			{
				user: { id: actor.id },
			},
			queueRetentionOptions(deps.config),
		);
	});

	if (outboxId == null) {
		return 'skip: already deleted or actor not found';
	}

	await publishDbOutboxRowEagerly(deps.db, deps.dbQueue, outboxId);
	deps.publishInternalEvent?.('remoteUserUpdated', { id: actor.id });

	return `ok: queued deleteAccount outbox-${outboxId}`;
}

async function deleteNoteFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, uri: string): Promise<string> {
	const unlock = await acquireApObjectLock(deps.redis, uri);
	try {
		const note = await fetchNoteFromApId(deps, uri);
		if (note == null) {
			return 'message not found';
		}
		if (note.userId !== actor.id) {
			return '投稿を削除しようとしているユーザーは投稿の作成者ではありません';
		}

		await deleteNote(deps, actor, note);
		return 'ok: note deleted';
	} finally {
		await unlock();
	}
}

async function flagFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, activity: IFlag): Promise<string> {
	// DB は単一対象のみ保持できるため、先頭のユーザーを対象とし、全 URI は通報文へ残す。
	const uris = getApIds(activity.object);

	const userIds = uris
		.filter((uri) => uri.startsWith(deps.config.instance.url + '/users/'))
		.map((uri) => uri.split('/').at(-1))
		.filter((x): x is string => x != null);
	const users = await listUsersByIdsFromDatabase(deps.db, userIds, { includeSuspended: true });
	if (users.length < 1) {
		return 'skip';
	}

	await reportAbuse(deps, [
		{
			targetUserId: users[0]!.id,
			targetUserHost: users[0]!.host,
			reporterId: actor.id,
			reporterHost: actor.host,
			comment: `${activity.content}\n${JSON.stringify(uris, null, 2)}`,
		},
	]);

	return 'ok';
}

/** 移行カスケードは updatePerson が movedToUri の新規出現・変更を検知したときに実行する。 */
async function moveFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IMove,
	history: Set<string>,
): Promise<string> {
	const targetUri = getApHrefNullable(activity.target);
	if (!targetUri) {
		return 'skip: invalid activity target';
	}

	// Person の取得結果は中間キャッシュで古い場合があるため、移行先は受信した Move を優先する。
	const person = {
		...(await resolveApObject(deps, actor.uri, FetchAllowSoftFailMask.Strict, history)),
		movedTo: targetUri,
	};
	await updatePerson(deps, actor.uri, actor, [], person);
	return 'ok';
}

async function rejectFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IReject,
	history: Set<string>,
): Promise<string> {
	const object = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);

	if (isFollow(object)) {
		return await rejectFollowFromAp(deps, actor, object);
	}

	return `skip: Unknown Reject type: ${getApType(object)}`;
}

async function rejectFollowFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IFollow,
): Promise<string> {
	// 応答が参照する Follow の actor は、送信済みフォロー要求のローカルユーザーに限る。
	const follower = await fetchUserFromApId(deps, activity.actor);
	if (follower == null) {
		return 'skip: follower not found';
	}
	if (follower.host != null) {
		return 'skip: follower is not a local user';
	}

	const match = activity.id?.match(/follow-relay\/(\w+)/);
	if (match) {
		return await relayRejected(deps, match[1]!, actor);
	}

	return (await remoteReject(deps, actor, follower, activity.id)) ? 'ok' : 'skip: answers another follow';
}

async function removeFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IRemove,
	history: Set<string>,
): Promise<string | void> {
	if (actor.uri !== getApId(activity.actor)) {
		return 'invalid actor';
	}
	if (activity.target == null) {
		return 'target is null';
	}

	if (activity.target === actor.featured) {
		const note = await resolveNote(deps, activity.object, { resolver: history });
		if (note == null) {
			return 'note not found';
		}
		await removePinned(deps, actor, note.id);
		return;
	}

	return `unknown target: ${activity.target}`;
}

async function updateFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IUpdate,
	history: Set<string>,
): Promise<string> {
	if (actor.uri !== getApId(activity.actor)) {
		return 'skip: invalid actor';
	}

	const object = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);

	if (isActor(object)) {
		// 解決済みオブジェクトを使う。再フェッチすると中間キャッシュ (nginx 等、Cache-Control: max-age=180)
		// の古い Person を取得して更新を反映できない。
		await updatePerson(deps, actor.uri, actor, [], object);
		return 'ok: Person updated';
	} else if (getApType(object) === 'Question') {
		await updateQuestionFromAp(deps, object, actor, history).catch((err) => console.error(err));
		// 票の集計の Update には updated が無い。付いていれば本文などの編集でもある (Mastodon のアンケート付き投稿の編集)。
		if ((object as IPost).updated != null) {
			return await updateNoteFromAp(deps, actor, object, history);
		}
		return 'ok: Question updated';
	} else if (isPost(object)) {
		return await updateNoteFromAp(deps, actor, object, history);
	}
	return `skip: Unknown type: ${getApType(object)}`;
}

async function undoFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IUndo,
	history: Set<string>,
): Promise<string> {
	if (actor.uri !== getApId(activity.actor)) {
		return 'invalid actor';
	}

	const object = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);

	if (isFollow(object)) {
		return await undoFollowFromAp(deps, actor, object);
	}
	if (isBlock(object)) {
		return await undoBlockFromAp(deps, actor, object);
	}
	if (isLike(object)) {
		return await undoLikeFromAp(deps, actor, object);
	}
	if (isAnnounce(object)) {
		return await undoAnnounceFromAp(deps, actor, object);
	}
	if (isAccept(object)) {
		return await undoAcceptFromAp(deps, actor, object, history);
	}

	return `skip: unknown object type ${getApType(object)}`;
}

async function undoAcceptFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IAccept,
	history: Set<string>,
): Promise<string> {
	if (actor.uri !== getApId(activity.actor)) {
		return 'invalid actor';
	}

	const follow = await resolveApObject(deps, activity.object, FetchAllowSoftFailMask.Strict, history);
	if (!isFollow(follow)) {
		return 'skip: Accept object is not a Follow';
	}
	if (getApId(follow.object) !== actor.uri) {
		return 'invalid followee';
	}

	const follower = await fetchUserFromApId(deps, follow.actor);
	if (follower == null) {
		return 'skip: follower not found';
	}
	if (follower.host != null) {
		return 'skip: follower is not a local user';
	}

	const isFollowing = await followingExistsInDatabase(deps.db, follower.id, actor.id);
	if (isFollowing) {
		await unfollow(deps, follower, actor);
		return 'ok: unfollowed';
	}

	return 'skip: フォローされていない';
}

async function undoAnnounceFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IAnnounce,
): Promise<string> {
	const uri = getApId(activity);

	const note = await fetchNoteByUriAndUserIdFromDatabase(deps.db, uri, actor.id);
	if (!note) {
		return 'skip: no such Announce';
	}

	await deleteNote(deps, actor, note);
	return 'ok: deleted';
}

async function undoBlockFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IBlock,
): Promise<string> {
	const blockee = await fetchUserFromApId(deps, activity.object);
	if (blockee == null) {
		return 'skip: blockee not found';
	}
	if (blockee.host != null) {
		return 'skip: ブロック解除しようとしているユーザーはローカルユーザーではありません';
	}

	await unblock(deps, actor, blockee);
	return 'ok';
}

async function undoFollowFromAp(
	deps: InboxDispatchDependencies,
	actor: MiRemoteUser,
	activity: IFollow,
): Promise<string> {
	const followee = await fetchUserFromApId(deps, activity.object);
	if (followee == null) {
		return 'skip: followee not found';
	}
	if (followee.host != null) {
		return 'skip: フォロー解除しようとしているユーザーはローカルユーザーではありません';
	}

	const result = await undoFollow(deps, actor, followee);
	switch (result) {
		case 'request':
			return 'ok: follow request canceled';
		case 'following':
			return 'ok: unfollowed';
		default:
			return 'skip: リクエストもフォローもされていない';
	}
}

async function undoLikeFromAp(deps: InboxDispatchDependencies, actor: MiRemoteUser, activity: ILike): Promise<string> {
	const targetUri = getApId(activity.object);

	const note = await fetchNoteFromApId(deps, targetUri);
	if (!note) {
		return `skip: target note not found ${targetUri}`;
	}

	await deleteNoteReaction(deps, actor, note).catch((e: unknown) => {
		if (e instanceof IdentifiableError && e.id === '60527ec9-b4cb-4a88-a6bd-32d3ad26817d') {
			return;
		}
		throw e;
	});

	return 'ok';
}
