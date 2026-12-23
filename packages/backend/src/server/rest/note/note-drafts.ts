/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as notesContracts } from '@/server/rest/contracts/notes.js';
import type { ContractErrors } from '../endpoint-contract.js';
import { z } from 'zod';
import { blockingExistsInDatabase } from '@/core/user/blocking-store.js';
import { fetchChannelByIdFromDatabase, listChannelsByIdsFromDatabase } from '@/core/channel/channel-store.js';
import {
	listDriveFilesByIdsFromDatabase,
	listDriveFilesByIdsAndUserIdPreservingOrderFromDatabase,
} from '@/core/drive/drive-file-store.js';
import {
	countNoteDraftsByUserIdFromDatabase,
	createNoteDraftInDatabase,
	deleteNoteDraftByIdFromDatabase,
	fetchNoteDraftByIdAndUserIdFromDatabase,
	listNoteDraftsByUserIdFromDatabase,
	lockNoteDraftByIdInDatabase,
	updateNoteDraftInDatabase,
} from '@/core/note/note-draft-store.js';
import { fetchNoteByIdFromDatabase, listNotesByIdsFromDatabase } from '@/core/note/note-store.js';
import type { PostScheduledNoteQueue } from '@/core/queue/queues.js';
import { queueRetentionOptions } from '@/core/queue/const.js';
import { enqueueInlineDbJobInOutbox, runInlineDbOutboxJobs } from '@/core/queue/queue-outbox-store.js';
import type { InlineDbOutboxJob } from '@/core/queue/queue-outbox-store.js';
import type { DbScheduleNoteDraftJobData } from '@/core/queue/types.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { listUsersByIdsFromDatabase } from '@/core/user/user-store.js';
import { isEntityNotFoundError } from '@/misc/db-errors.js';
import { omitUndefined } from '@/misc/clone.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import { isQuote, isRenote } from '@/misc/is-renote.js';
import type { Packed } from '@/misc/json-schema.js';
import { misskeyId, paginationParams, uniqueItems } from '@/misc/zod-params.js';
import { MAX_NOTE_TEXT_LENGTH } from '@/const.js';
import type { MiNote } from '@/models/Note.js';
import type { MiNoteDraft } from '@/models/NoteDraft.js';
import type { MiLocalUser } from '@/models/User.js';
import type { ApiError } from '../error.js';
import { isVisibleForMe, packNote } from '../../../core/note/note-packing.js';
import { packNoteMany } from './note.js';
import type { NoteDependencies } from '../../../core/note/note-packing.js';
import { packDriveFileManyByIds, packDriveFileMany } from '../../../core/drive/drive-file-packing.js';
import { fetchRolePolicies } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { packUserLite, packUserLiteMany } from '../../../core/user/user-packing.js';
import { parseApiParams } from '../validation.js';
import type { Params } from '../validation.js';
import { resolveDateIdPagination } from '@/misc/id-pagination.js';

export type NoteDraftSchedulingDependencies = {
	config: Pick<Config, 'queues'>;
	db: MiDrizzleDatabase;
	postScheduledNoteQueue: PostScheduledNoteQueue;
};

export type NoteDraftDependencies = NoteDependencies &
	RolePolicyDependencies & {
		postScheduledNoteQueue: PostScheduledNoteQueue;
	};

export const countNoteDraftsParamDef = z.object({});

export async function handleApiNotesDraftsCount(deps: NoteDraftDependencies, me: MiLocalUser): Promise<number> {
	return await countNoteDraftsByUserIdFromDatabase(deps.db, me.id);
}

const notePollParamDef = z
	.object({
		choices: uniqueItems(z.array(z.string().min(1).max(50)).min(0).max(10)),
		multiple: z.boolean().optional(),
		expiresAt: z.int().nullable().optional(),
		expiredAfter: z.int().min(1).nullable().optional(),
	})
	.nullable();

const noteDraftReactionAcceptanceParamDef = z.union([
	z.enum(['likeOnly', 'likeOnlyForRemote', 'nonSensitiveOnly', 'nonSensitiveOnlyForLocalLikeOnlyForRemote']),
	z.null(),
]);

export const notesDraftsCreateParamDef = z.object({
	visibility: z.enum(['public', 'home', 'followers', 'specified']).default('public'),
	visibleUserIds: uniqueItems(z.array(misskeyId())).optional(),
	cw: z.string().min(1).max(100).nullable().optional(),
	hashtag: z.string().max(200).nullable().optional(),
	localOnly: z.boolean().default(false),
	reactionAcceptance: noteDraftReactionAcceptanceParamDef.default(null),
	replyId: misskeyId().nullable().optional(),
	renoteId: misskeyId().nullable().optional(),
	channelId: misskeyId().nullable().optional(),
	text: z.string().min(0).max(MAX_NOTE_TEXT_LENGTH).nullable().optional(),
	fileIds: uniqueItems(z.array(misskeyId()).min(0).max(16)).optional(),
	poll: notePollParamDef.optional(),
	scheduledAt: z.int().nullable().optional(),
	isActuallyScheduled: z.boolean().default(false),
});

export const notesDraftsUpdateParamDef = z.object({
	draftId: misskeyId(),
	visibility: z.enum(['public', 'home', 'followers', 'specified']).optional(),
	visibleUserIds: uniqueItems(z.array(misskeyId())).optional(),
	cw: z.string().min(1).max(100).nullable().optional(),
	hashtag: z.string().max(200).nullable().optional(),
	localOnly: z.boolean().optional(),
	reactionAcceptance: noteDraftReactionAcceptanceParamDef.optional(),
	replyId: misskeyId().nullable().optional(),
	renoteId: misskeyId().nullable().optional(),
	channelId: misskeyId().nullable().optional(),
	text: z.string().min(0).max(MAX_NOTE_TEXT_LENGTH).nullable().optional(),
	fileIds: uniqueItems(z.array(misskeyId()).min(0).max(16)).optional(),
	poll: notePollParamDef.optional(),
	scheduledAt: z.int().nullable().optional(),
	isActuallyScheduled: z.boolean().optional(),
});

export const notesDraftsDeleteParamDef = z.object({
	draftId: misskeyId(),
});

export const notesDraftsListParamDef = z.object({
	limit: z.int().min(1).max(100).default(30),
	...paginationParams,
	scheduled: z.boolean().nullable().optional(),
});

// create と update は公開済みの id・code が一部異なるので、各エンドポイントが自分の契約のエラーから組み立てて渡す。
type DraftValidationErrorMap = {
	scheduledAtRequired: () => ApiError;
	scheduledAtMustBeInFuture: () => ApiError;
	cannotCreateAlreadyExpiredPoll: () => ApiError;
	noSuchFile: () => ApiError;
	noSuchRenoteTarget: () => ApiError;
	cannotReRenote: () => ApiError;
	youHaveBeenBlocked: () => ApiError;
	cannotRenoteDueToVisibility: () => ApiError;
	noSuchChannel: () => ApiError;
	cannotRenoteToExternal: () => ApiError;
	noSuchReplyTarget: () => ApiError;
	cannotReplyToPureRenote: () => ApiError;
	cannotReplyToInvisibleNote: () => ApiError;
	cannotReplyToSpecifiedVisibilityNoteWithExtendedVisibility: () => ApiError;
};

async function validateNoteDraft(
	deps: NoteDraftDependencies,
	me: MiLocalUser,
	data: {
		isActuallyScheduled?: boolean;
		scheduledAt?: Date | null;
		pollExpiresAt?: Date | null;
		visibleUserIds?: string[];
		fileIds?: string[];
		renoteId?: string | null;
		replyId?: string | null;
		visibility?: string;
		channelId?: string | null;
	},
	errors: DraftValidationErrorMap,
): Promise<void> {
	if (data.isActuallyScheduled) {
		if (data.scheduledAt == null) {
			throw errors.scheduledAtRequired();
		}
		if (data.scheduledAt.getTime() < Date.now()) {
			throw errors.scheduledAtMustBeInFuture();
		}
	}

	if (data.pollExpiresAt != null && data.pollExpiresAt.getTime() < Date.now()) {
		throw errors.cannotCreateAlreadyExpiredPoll();
	}

	if (data.visibleUserIds != null && data.visibleUserIds.length > 0) {
		await listUsersByIdsFromDatabase(deps.db, data.visibleUserIds, { includeSuspended: true });
	}

	if (data.fileIds != null && data.fileIds.length > 0) {
		const files = await listDriveFilesByIdsAndUserIdPreservingOrderFromDatabase(deps.db, data.fileIds, me.id);
		if (files.length !== data.fileIds.length) {
			throw errors.noSuchFile();
		}
	}

	if (data.renoteId != null) {
		const renote = await fetchNoteByIdFromDatabase(deps.db, data.renoteId);
		if (renote == null) {
			throw errors.noSuchRenoteTarget();
		}
		if (isRenote(renote) && !isQuote(renote)) {
			throw errors.cannotReRenote();
		}

		if (renote.userId !== me.id) {
			const blockExist = await blockingExistsInDatabase(deps.db, renote.userId, me.id);
			if (blockExist) {
				throw errors.youHaveBeenBlocked();
			}
		}

		if (renote.visibility === 'followers' && renote.userId !== me.id) {
			throw errors.cannotRenoteDueToVisibility();
		}
		if (renote.visibility === 'specified') {
			throw errors.cannotRenoteDueToVisibility();
		}

		if (renote.channelId && renote.channelId !== data.channelId) {
			const renoteChannel = await fetchChannelByIdFromDatabase(deps.db, renote.channelId);
			if (renoteChannel == null) {
				throw errors.noSuchChannel();
			}
			if (!renoteChannel.allowRenoteToExternal) {
				throw errors.cannotRenoteToExternal();
			}
		}
	}

	if (data.replyId != null) {
		const reply = await fetchNoteByIdFromDatabase(deps.db, data.replyId);
		if (reply == null) {
			throw errors.noSuchReplyTarget();
		}
		if (isRenote(reply) && !isQuote(reply)) {
			throw errors.cannotReplyToPureRenote();
		}
		if (!(await isVisibleForMe(deps, reply, me.id))) {
			throw errors.cannotReplyToInvisibleNote();
		}
		if (reply.visibility === 'specified' && data.visibility !== 'specified') {
			throw errors.cannotReplyToSpecifiedVisibilityNoteWithExtendedVisibility();
		}

		if (reply.userId !== me.id) {
			const blockExist = await blockingExistsInDatabase(deps.db, reply.userId, me.id);
			if (blockExist) {
				throw errors.youHaveBeenBlocked();
			}
		}
	}

	if (data.channelId != null) {
		const channel = await fetchChannelByIdFromDatabase(deps.db, data.channelId);
		if (channel == null || channel.isArchived) {
			throw errors.noSuchChannel();
		}
	}
}

function scheduledNoteJobId(noteDraftId: string, scheduledAt: number): string {
	return `scheduled-${noteDraftId}-${scheduledAt}`;
}

/**
 * 日時の検証は保存前に済んでいる。保存中に予約日時を過ぎた下書きも、すぐ実行するジョブとして登録する。
 * 同じ日時の待機中のジョブは、実行時に保存済みの内容を読むので使い続ける。実行中・終了済みのジョブは更新前の内容を
 * 読んで何もせずに終わることがあり、同じ ID では登録し直せないので、別の ID で足す。
 * 投稿は下書きのロックと削除を伴うので、ジョブが重なっても 1 回だけになる。
 */
async function ensureScheduledNoteJob(
	deps: NoteDraftSchedulingDependencies,
	noteDraftId: string,
	scheduledAt: number,
): Promise<void> {
	const jobId = scheduledNoteJobId(noteDraftId, scheduledAt);
	const state = await deps.postScheduledNoteQueue.getJobState(jobId);
	if (state === 'delayed' || state === 'waiting' || state === 'prioritized') {
		return;
	}
	await deps.postScheduledNoteQueue.add(
		noteDraftId,
		{ noteDraftId, scheduledAt },
		{
			jobId: state === 'unknown' ? jobId : `${jobId}-${genId()}`,
			delay: Math.max(0, scheduledAt - Date.now()),
			attempts: 3,
			backoff: {
				type: 'exponential',
				delay: 30_000,
			},
			...queueRetentionOptions(deps.config),
		},
	);
}

function isScheduledDraft(draft: MiNoteDraft): draft is MiNoteDraft & { scheduledAt: Date } {
	return draft.isActuallyScheduled && draft.scheduledAt != null;
}

/**
 * 下書きを変える transaction で、投稿するジョブを合わせる予定も保存する。
 * 変更の前にも後にも予約がなければ null を返す。
 */
async function enqueueNoteDraftScheduleSyncInOutbox(
	db: MiDrizzleDatabase,
	noteDraftId: MiNoteDraft['id'],
	previous: MiNoteDraft | null,
	current: MiNoteDraft | null,
): Promise<NoteDraftScheduleSync | null> {
	const wasScheduled = previous != null && isScheduledDraft(previous);
	if (!wasScheduled && (current == null || !isScheduledDraft(current))) return null;
	const data = { noteDraftId, previousScheduledAt: wasScheduled ? previous.scheduledAt.getTime() : null };
	const job = await enqueueInlineDbJobInOutbox(db, 'scheduleNoteDraft', data, {
		attempts: 12,
		backoff: { type: 'exponential', delay: 1000 },
		removeOnComplete: true,
		removeOnFail: false,
	});
	return { job, data };
}

type NoteDraftScheduleSync = { job: InlineDbOutboxJob; data: DbScheduleNoteDraftJobData };

/** 予定を保存した transaction の確定後に呼ぶ。失敗しても下書きの変更は確定済みなので、queue worker がやり直す。 */
async function runNoteDraftScheduleSync(
	deps: NoteDraftDependencies,
	sync: NoteDraftScheduleSync | null,
): Promise<void> {
	if (sync == null) return;
	try {
		await runInlineDbOutboxJobs(
			deps.db,
			[sync.job],
			async (db) => await syncNoteDraftSchedule({ ...deps, db }, sync.data),
		);
	} catch (error) {
		console.error(`Failed to schedule note draft ${sync.data.noteDraftId}`, error);
	}
}

/**
 * 投稿するジョブを、保存されている予約日時に合わせる。transaction の中で呼ぶ。
 * 下書きをロックして今の日時を読むので、変更が重なってどの順で実行されても、最後に保存した日時のジョブが残る。
 */
export async function syncNoteDraftSchedule(
	deps: NoteDraftSchedulingDependencies,
	{ noteDraftId, previousScheduledAt }: DbScheduleNoteDraftJobData,
): Promise<void> {
	const draft = await lockNoteDraftByIdInDatabase(deps.db, noteDraftId);
	const scheduledAt = draft != null && isScheduledDraft(draft) ? draft.scheduledAt.getTime() : null;
	// 古いジョブの削除に失敗しても予約が残るよう、新しいジョブの登録を先に済ませる。
	if (scheduledAt != null) await ensureScheduledNoteJob(deps, noteDraftId, scheduledAt);
	if (previousScheduledAt == null || previousScheduledAt === scheduledAt) return;
	const job = await deps.postScheduledNoteQueue.getJob(scheduledNoteJobId(noteDraftId, previousScheduledAt));
	// 実行中のジョブは、下書きの日時が違うので何もせずに終わる。
	if (job != null && !(await job.isActive())) await job.remove();
}

async function packNoteDraft(
	deps: NoteDraftDependencies,
	draft: MiNoteDraft,
	me: { id: string } | null | undefined,
	hint?: {
		packedUser?: Packed<'UserLite'>;
		packedFiles?: Map<string, Packed<'DriveFile'>>;
		channel?: NonNullable<Awaited<ReturnType<typeof fetchChannelByIdFromDatabase>>> | null;
		reply?: Packed<'Note'> | null;
		renote?: Packed<'Note'> | null;
	},
): Promise<Packed<'NoteDraft'>> {
	const channel = draft.channelId
		? hint?.channel !== undefined
			? hint.channel
			: await fetchChannelByIdFromDatabase(deps.db, draft.channelId)
		: null;

	async function nullIfEntityNotFound<T>(promise: Promise<T>): Promise<T | null> {
		try {
			return await promise;
		} catch (err) {
			if (isEntityNotFoundError(err)) {
				return null;
			}
			throw err;
		}
	}

	const [user, files, reply, renote] = await Promise.all([
		hint?.packedUser ?? packUserLite(deps, draft.userId),
		hint?.packedFiles
			? draft.fileIds
					.map((fileId) => hint.packedFiles?.get(fileId))
					.filter((file): file is Packed<'DriveFile'> => file != null)
			: packDriveFileManyByIds(deps, draft.fileIds),
		draft.replyId
			? hint?.reply !== undefined
				? hint.reply
				: nullIfEntityNotFound(packNote(deps, draft.replyId, me, { detail: false }))
			: Promise.resolve(undefined),
		draft.renoteId
			? hint?.renote !== undefined
				? hint.renote
				: nullIfEntityNotFound(packNote(deps, draft.renoteId, me, { detail: true }))
			: Promise.resolve(undefined),
	]);

	return {
		id: draft.id,
		createdAt: parseId(draft.id).date.toISOString(),
		scheduledAt: draft.scheduledAt?.getTime() ?? null,
		isActuallyScheduled: draft.isActuallyScheduled,
		userId: draft.userId,
		user,
		text: draft.text,
		cw: draft.cw,
		visibility: draft.visibility,
		localOnly: draft.localOnly,
		reactionAcceptance: draft.reactionAcceptance,
		visibleUserIds: draft.visibleUserIds,
		hashtag: draft.hashtag,
		fileIds: draft.fileIds,
		files,
		replyId: draft.replyId,
		renoteId: draft.renoteId,
		channelId: draft.channelId,
		channel: channel
			? {
					id: channel.id,
					name: channel.name,
					color: channel.color,
					isSensitive: channel.isSensitive,
					allowRenoteToExternal: channel.allowRenoteToExternal,
					userId: channel.userId,
				}
			: undefined,
		poll: draft.hasPoll
			? {
					choices: draft.pollChoices,
					multiple: draft.pollMultiple,
					expiresAt: draft.pollExpiresAt?.toISOString(),
					expiredAfter: draft.pollExpiredAfter,
				}
			: null,
		reply: draft.replyId ? reply : undefined,
		renote: draft.renoteId ? renote : undefined,
	} satisfies Packed<'NoteDraft'>;
}

async function packNoteDraftMany(
	deps: NoteDraftDependencies,
	drafts: MiNoteDraft[],
	me: { id: string } | null | undefined,
): Promise<Packed<'NoteDraft'>[]> {
	if (drafts.length === 0) {
		return [];
	}

	const userSources = [...new Set(drafts.map((draft) => draft.userId))];
	const fileIds = [...new Set(drafts.flatMap((draft) => draft.fileIds))];
	const channelIds = [...new Set(drafts.map((draft) => draft.channelId).filter((id): id is string => id != null))];
	const replyIds = [...new Set(drafts.map((draft) => draft.replyId).filter((id): id is string => id != null))];
	const renoteIds = [...new Set(drafts.map((draft) => draft.renoteId).filter((id): id is string => id != null))];

	const [packedUsers, files, channels, replyNotes, renoteNotes] = await Promise.all([
		packUserLiteMany(deps, userSources),
		fileIds.length > 0 ? listDriveFilesByIdsFromDatabase(deps.db, fileIds) : Promise.resolve([]),
		channelIds.length > 0 ? listChannelsByIdsFromDatabase(deps.db, channelIds) : Promise.resolve([]),
		replyIds.length > 0 ? listNotesByIdsFromDatabase(deps.db, replyIds) : Promise.resolve([]),
		renoteIds.length > 0 ? listNotesByIdsFromDatabase(deps.db, renoteIds) : Promise.resolve([]),
	]);

	const [packedFiles, packedReplies, packedRenotes] = await Promise.all([
		packDriveFileMany(deps, files),
		packNoteMany(deps, replyNotes, me, { detail: false }),
		packNoteMany(deps, renoteNotes, me, { detail: true }),
	]);

	const userById = new Map(packedUsers.map((user) => [user.id, user]));
	const fileById = new Map(packedFiles.map((file) => [file.id, file]));
	const channelById = new Map(channels.map((channel) => [channel.id, channel]));
	const replyById = new Map(packedReplies.map((note) => [note.id, note]));
	const renoteById = new Map(packedRenotes.map((note) => [note.id, note]));

	return await Promise.all(
		drafts.map((draft) =>
			packNoteDraft(
				deps,
				draft,
				me,
				omitUndefined({
					packedUser: userById.get(draft.userId),
					packedFiles: fileById,
					channel: draft.channelId ? (channelById.get(draft.channelId) ?? null) : null,
					reply: draft.replyId ? (replyById.get(draft.replyId) ?? null) : undefined,
					renote: draft.renoteId ? (renoteById.get(draft.renoteId) ?? null) : undefined,
				}),
			),
		),
	);
}

export async function handleApiNotesDraftsCreate(
	deps: NoteDraftDependencies,
	me: MiLocalUser,
	params: Params<typeof notesDraftsCreateParamDef>,
	errors: ContractErrors<(typeof notesContracts)['notes/drafts/create']>,
): Promise<{ createdDraft: Packed<'NoteDraft'> }> {
	const policies = await fetchRolePolicies(deps, me);
	const currentCount = await countNoteDraftsByUserIdFromDatabase(deps.db, me.id);
	if (currentCount >= policies.noteDraftLimit) {
		throw errors.tooManyDrafts();
	}

	if (params.isActuallyScheduled) {
		const currentScheduledCount = await countNoteDraftsByUserIdFromDatabase(deps.db, me.id, {
			isActuallyScheduled: true,
		});
		if (currentScheduledCount >= policies.scheduledNoteLimit) {
			throw errors.tooManyScheduledNotes();
		}
	}

	const scheduledAt = params.scheduledAt ? new Date(params.scheduledAt) : null;
	const pollExpiresAt = params.poll?.expiresAt ? new Date(params.poll.expiresAt) : null;

	await validateNoteDraft(
		deps,
		me,
		omitUndefined({
			isActuallyScheduled: params.isActuallyScheduled,
			scheduledAt,
			pollExpiresAt,
			visibleUserIds: params.visibleUserIds,
			fileIds: params.fileIds,
			renoteId: params.renoteId,
			replyId: params.replyId,
			visibility: params.visibility,
			channelId: params.channelId,
		}),
		{
			scheduledAtRequired: errors.scheduledAtRequired,
			scheduledAtMustBeInFuture: errors.scheduledAtMustBeInFuture,
			cannotCreateAlreadyExpiredPoll: errors.cannotCreateAlreadyExpiredPoll,
			noSuchFile: errors.noSuchFile,
			noSuchRenoteTarget: errors.noSuchRenoteTarget,
			cannotReRenote: errors.cannotReRenote,
			youHaveBeenBlocked: errors.youHaveBeenBlocked,
			cannotRenoteDueToVisibility: errors.cannotRenoteDueToVisibility,
			noSuchChannel: errors.noSuchChannel,
			cannotRenoteToExternal: errors.cannotRenoteToExternal,
			noSuchReplyTarget: errors.noSuchReplyTarget,
			cannotReplyToPureRenote: errors.cannotReplyToPureRenote,
			cannotReplyToInvisibleNote: errors.cannotReplyToInvisibleNote,
			cannotReplyToSpecifiedVisibilityNoteWithExtendedVisibility:
				errors.cannotReplyToSpecifiedVisibilityNoteWithExtendedVisibility,
		},
	);

	const values = {
		id: genId(),
		userId: me.id,
		fileIds: params.fileIds ?? [],
		pollChoices: params.poll?.choices ?? [],
		pollMultiple: params.poll?.multiple ?? false,
		pollExpiresAt,
		pollExpiredAfter: params.poll?.expiredAfter ?? null,
		hasPoll: params.poll != null,
		text: params.text ?? null,
		replyId: params.replyId ?? null,
		renoteId: params.renoteId ?? null,
		cw: params.cw ?? null,
		hashtag: params.hashtag ?? null,
		localOnly: params.localOnly,
		reactionAcceptance: (params.reactionAcceptance ?? null) as MiNote['reactionAcceptance'],
		visibility: params.visibility,
		visibleUserIds: params.visibleUserIds ?? [],
		channelId: params.channelId ?? null,
		scheduledAt,
		isActuallyScheduled: params.isActuallyScheduled,
	};
	const { draft, sync } = await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		const draft = await createNoteDraftInDatabase(db, values);
		return { draft, sync: await enqueueNoteDraftScheduleSyncInOutbox(db, draft.id, null, draft) };
	});
	await runNoteDraftScheduleSync(deps, sync);

	return { createdDraft: await packNoteDraft(deps, draft, me) };
}

export async function handleApiNotesDraftsUpdate(
	deps: NoteDraftDependencies,
	me: MiLocalUser,
	params: Params<typeof notesDraftsUpdateParamDef>,
	errors: ContractErrors<(typeof notesContracts)['notes/drafts/update']>,
): Promise<{ updatedDraft: Packed<'NoteDraft'> }> {
	const existing = await fetchNoteDraftByIdAndUserIdFromDatabase(deps.db, params.draftId, me.id);
	if (existing == null) {
		throw errors.noSuchNoteDraft();
	}

	const policies = await fetchRolePolicies(deps, me);
	if (!existing.isActuallyScheduled && params.isActuallyScheduled) {
		const currentScheduledCount = await countNoteDraftsByUserIdFromDatabase(deps.db, me.id, {
			isActuallyScheduled: true,
		});
		if (currentScheduledCount >= policies.scheduledNoteLimit) {
			throw errors.tooManyScheduledNotes();
		}
	}

	const scheduledAt =
		params.scheduledAt === undefined
			? existing.scheduledAt
			: params.scheduledAt == null
				? null
				: new Date(params.scheduledAt);
	const pollExpiresAt = params.poll?.expiresAt ? new Date(params.poll.expiresAt) : null;
	const isActuallyScheduled = params.isActuallyScheduled ?? existing.isActuallyScheduled;

	await validateNoteDraft(
		deps,
		me,
		omitUndefined({
			isActuallyScheduled,
			scheduledAt,
			pollExpiresAt,
			visibleUserIds: params.visibleUserIds,
			fileIds: params.fileIds,
			renoteId: params.renoteId,
			replyId: params.replyId,
			visibility: params.visibility,
			channelId: params.channelId,
		}),
		{
			scheduledAtRequired: errors.scheduledAtRequired,
			scheduledAtMustBeInFuture: errors.scheduledAtMustBeInFuture,
			cannotCreateAlreadyExpiredPoll: errors.cannotCreateAlreadyExpiredPoll,
			noSuchFile: errors.noSuchFile,
			noSuchRenoteTarget: errors.noSuchRenote,
			cannotReRenote: errors.cannotRenote,
			youHaveBeenBlocked: errors.youHaveBeenBlocked,
			cannotRenoteDueToVisibility: errors.cannotRenoteDueToVisibility,
			noSuchChannel: errors.noSuchChannel,
			cannotRenoteToExternal: errors.cannotRenoteToExternal,
			noSuchReplyTarget: errors.noSuchReply,
			cannotReplyToPureRenote: errors.cannotReplyToPureRenote,
			cannotReplyToInvisibleNote: errors.cannotReplyToInvisibleNote,
			cannotReplyToSpecifiedVisibilityNoteWithExtendedVisibility:
				errors.cannotReplyToSpecifiedVisibilityNoteWithExtendedVisibility,
		},
	);

	const values = {
		fileIds: params.fileIds,
		pollChoices: params.poll?.choices,
		pollMultiple: params.poll?.multiple,
		pollExpiresAt,
		pollExpiredAfter: params.poll?.expiredAfter,
		text: params.text,
		replyId: params.replyId,
		renoteId: params.renoteId,
		cw: params.cw,
		hashtag: params.hashtag,
		localOnly: params.localOnly,
		reactionAcceptance: params.reactionAcceptance as MiNote['reactionAcceptance'] | undefined,
		visibility: params.visibility,
		visibleUserIds: params.visibleUserIds,
		channelId: params.channelId,
		scheduledAt,
		isActuallyScheduled,
	};
	const { updatedDraft, sync } = await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		const previous = await lockNoteDraftByIdInDatabase(db, params.draftId);
		const updatedDraft = await updateNoteDraftInDatabase(db, params.draftId, values);
		return {
			updatedDraft,
			sync: await enqueueNoteDraftScheduleSyncInOutbox(db, params.draftId, previous, updatedDraft),
		};
	});
	await runNoteDraftScheduleSync(deps, sync);

	return { updatedDraft: await packNoteDraft(deps, updatedDraft, me) };
}

export async function handleApiNotesDraftsDelete(
	deps: NoteDraftDependencies,
	me: MiLocalUser,
	params: Params<typeof notesDraftsDeleteParamDef>,
	errors: ContractErrors<(typeof notesContracts)['notes/drafts/delete']>,
): Promise<void> {
	const draft = await fetchNoteDraftByIdAndUserIdFromDatabase(deps.db, params.draftId, me.id);
	if (draft == null) {
		throw errors.noSuchNoteDraft();
	}

	const sync = await deps.db.transaction(async (transaction) => {
		const db = transaction as MiDrizzleDatabase;
		const previous = await lockNoteDraftByIdInDatabase(db, draft.id);
		await deleteNoteDraftByIdFromDatabase(db, draft.id);
		return await enqueueNoteDraftScheduleSyncInOutbox(db, draft.id, previous, null);
	});
	await runNoteDraftScheduleSync(deps, sync);
}

export async function handleApiNotesDraftsList(
	deps: NoteDraftDependencies,
	me: MiLocalUser,
	params: Params<typeof notesDraftsListParamDef>,
): Promise<Packed<'NoteDraft'>[]> {
	const pagination = resolveDateIdPagination({ gen: genId }, params);

	const drafts = await listNoteDraftsByUserIdFromDatabase(
		deps.db,
		me.id,
		omitUndefined({
			limit: params.limit,
			scheduled: params.scheduled,
			...pagination,
		}),
	);

	return await packNoteDraftMany(deps, drafts, me);
}
