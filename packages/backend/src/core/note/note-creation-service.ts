/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import { toPuny } from '@/misc/to-puny.js';
import { isHostInDenyList, isHostInExactDenyList } from '@/misc/host-list.js';
import * as mfm from 'mfm-js';
import type * as Redis from 'ioredis';
import { FanoutTimelinePush } from '@/core/note/fanout-timeline-push.js';
import { DB_MAX_NOTE_CW_LENGTH, DB_MAX_NOTE_TEXT_LENGTH } from '@/const.js';
import { extractCustomEmojisFromMfm } from '@/misc/extract-custom-emojis-from-mfm.js';
import { extractHashtags } from '@/misc/extract-hashtags.js';
import { parseMfmCached } from '@/misc/mfm-parse-cache.js';
import { isKeywordIncluded } from '@/misc/is-keyword-included.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import { isDuplicateKeyValueError } from '@/misc/is-duplicate-key-value-error.js';
import { omitUndefined } from '@/misc/clone.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { isQuote, isRenote } from '@/misc/is-renote.js';
import { isReply } from '@/misc/is-reply.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { concat } from '@/misc/prelude/array.js';
import type { Config } from '@/config.js';
import { queueRetentionOptions } from '@/core/queue/const.js';
import {
	EXECUTION_WAIT_TIMEOUT_MS,
	fetchQueueOutboxStatesFromDatabase,
	runInlineDbOutboxJobs,
	waitForDbOutboxJob,
} from '@/core/queue/queue-outbox-store.js';
import type { InlineDbOutboxJob } from '@/core/queue/queue-outbox-store.js';
import type { NotePostProcessingReservation } from '@/core/note/note-post-processing.js';
import type { MiMeta } from '@/models/entities.js';
import type { IPoll } from '@/models/Poll.js';
import type { IMentionedRemoteUsers, MiNote } from '@/models/Note.js';
import type { MiUser } from '@/models/User.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiChannel } from '@/models/Channel.js';
import { blockingExistsInDatabase } from '@/core/user/blocking-store.js';
import {
	fetchChannelByIdFromDatabase,
	incrementChannelNotesCountAndUpdateLastNotedAtInDatabase,
	incrementChannelUsersCountInDatabase,
} from '@/core/channel/channel-store.js';
import { listFollowerUserIdsByChannelIdFromDatabase } from '@/core/channel/channel-following-store.js';
import { listDriveFilesByIdsFromDatabase } from '@/core/drive/drive-file-store.js';
import {
	listFollowersForNoteDeliveryForRequest,
	followersForNoteDeliveryMemoKey,
	listFolloweeIdsByFollowerIdAndFolloweeIdsFromDatabase,
	listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase,
} from '@/core/user/following-store.js';
import { recordHashtagUsagesInDatabase } from '@/core/hashtag/hashtag-store.js';
import {
	createInstanceIfNotExistsInDatabase,
	fetchInstanceByHostFromDatabase,
} from '@/core/instance/instance-store.js';
import { countInstanceNote } from '@/core/instance/instance-notes-counter.js';
import {
	countNotesByUserIdAndChannelIdFromDatabase,
	createNoteWithAuthorAndInlineJobsInDatabase,
	fetchNoteByIdFromDatabase,
	fetchNotePostCreateSnapshotFromDatabase,
	incrementNoteRenoteCountInDatabase,
	incrementNoteRepliesCountInDatabase,
	listNotesByIdsFromDatabase,
} from '@/core/note/note-store.js';
import {
	listNoteThreadMutedUserIdsFromDatabase,
	noteThreadMutingExistsInDatabase,
} from '@/core/note/note-thread-muting-store.js';
import { listUserListIdsContainingUserFromDatabase } from '@/core/user/user-list-membership-store.js';
import { listUserProfilesByUserIdsFromDatabase } from '@/core/user/user-profile-store.js';
import {
	fetchUserByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	listUsersByIdsFromDatabase,
	listUsersByUsernamesAndHostsFromDatabase,
} from '@/core/user/user-store.js';
import { listMuterIdsByMuteeIdAndMuterIdsFromDatabase } from '@/core/user/muting-store.js';
import { listRenoteMuterIdsByMuteeIdFromDatabase } from '@/core/user/renote-muting-store.js';
import type { DbQueue, EndedPollNotificationQueue, UserWebhookDeliverQueue } from '@/core/queue/queues.js';
import type { DbNotePostCreateJobData, DbNotePostCreateStage, UserWebhookDeliverJobData } from '@/core/queue/types.js';
import { createPollInDatabase, fetchPollByNoteIdFromDatabase } from '@/core/note/poll-store.js';
import { listActiveWebhooksByUserIdAndEventFromDatabase } from '@/core/webhook/webhook-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { addNoteToAntennas } from '@/core/antenna/antenna-delivery.js';
import { formatHashtagUsersWindow } from '@/core/hashtag/hashtag-ranking.js';
import {
	currentFeaturedWindow,
	FEATURED_NOTE_ENGAGEMENT_SAMPLE_RATE,
	HASHTAG_RANKING_WINDOW,
	recordFeaturedNoteEngagement,
} from '@/core/featured/featured-ranking.js';
import type { FeaturedNoteTarget } from '@/core/featured/featured-ranking.js';
import {
	deliverNoteActivity,
	deliverToRelays,
	isDeliveredToFollowers,
	isDeliveredToRelays,
	renderNoteOrRenoteActivity,
	renderOnce,
	resolveRemoteRecipient,
} from '@/core/activitypub/notes-ap.js';
import type { NoteApDependencies, RelayDeliverDependencies } from '@/core/activitypub/notes-ap.js';
import {
	createPackNoteHintsForUsers,
	createPackNoteStaticHint,
	packNote,
	isVisibleForMe,
} from '@/core/note/note-packing.js';
import type { NoteDependencies } from '@/core/note/note-packing.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiNotification } from '@/models/Notification.js';
import { fetchRolePolicies, fetchUserRoles, ROLES_VERSION_MEMO_KEY } from '@/core/role/role-policy.js';
import type { RolePolicyDependencies } from '@/core/role/role-policy.js';
import { memoizeInRequest } from '@/misc/request-scope.js';
import type { PushNotificationDependencies } from '@/core/notification/push-notification.js';
import { judgeNotificationWordMute } from '@/core/notification/note-word-mute.js';
import { packNotification } from '@/core/notification/notification-packing.js';
import type { NotificationsListDependencies } from '@/core/notification/notification-packing.js';
import { deliverNotification, toXListId, xaddNotifications } from '@/core/notification/notification.js';
import type { NotificationDependencies } from '@/core/notification/notification.js';
import { packUserLite } from '@/core/user/user-packing.js';
import type {
	AntennaStreamPublisher,
	MainStreamPublisher,
	NotesStreamPublisher,
	RoleTimelineStreamPublisher,
} from '@/core/events.js';
import type { ChartWriters } from '@/core/chart/chart-runtime.js';

export type NoteCreationDependencies = NoteDependencies &
	NoteApDependencies &
	RelayDeliverDependencies &
	RolePolicyDependencies &
	NotificationDependencies & {
		config: Config;
		meta: MiMeta;
		db: MiDrizzleDatabase;
		redis: Redis.Redis;
		redisForTimelines: Redis.Redis;
		chartWriters: ChartWriters;
		userWebhookDeliverQueue: UserWebhookDeliverQueue;
		endedPollNotificationQueue: EndedPollNotificationQueue;
		dbQueue: DbQueue;
		publishNotesStream?: NotesStreamPublisher;
		publishMainStream?: MainStreamPublisher;
		publishAntennaStream?: AntennaStreamPublisher;
		publishRoleTimelineStream?: RoleTimelineStreamPublisher;
	};

function isSilencedHost(silencedHosts: string[] | undefined, host: string | null): boolean {
	return isHostInDenyList(silencedHosts, host);
}

function isMediaSilencedHost(silencedHosts: string[] | undefined, host: string | null): boolean {
	return isHostInExactDenyList(silencedHosts, host);
}

function concatNoteContentsForKeyWordCheck(content: {
	cw?: string | null;
	text?: string | null;
	pollChoices?: string[] | null;
	others?: string[] | null;
}): string {
	return `${content.cw ?? ''}${content.text ?? ''}\n${(content.pollChoices ?? []).join('\n')}\n${(content.others ?? []).join('\n')}`;
}

/** hashtags は normalizeForSearch 済みで渡すこと。 */
export async function updateHashtagsRankings(
	deps: { meta: Pick<MiMeta, 'hiddenTags' | 'sensitiveWords'>; redis: Redis.Redis },
	hashtags: string[],
	userId: MiUser['id'],
): Promise<void> {
	const hiddenTags = new Set(deps.meta.hiddenTags.map((tag) => normalizeForSearch(tag)));
	const candidates = [...new Set(hashtags)].filter(
		(hashtag) => !hiddenTags.has(hashtag) && !isKeywordIncluded(hashtag, deps.meta.sensitiveWords),
	);
	if (candidates.length === 0) {
		return;
	}

	const checkPipeline = deps.redis.pipeline();
	for (const hashtag of candidates) {
		checkPipeline.sismember(`hashtagUsers:${hashtag}`, userId);
	}
	const checkResults = await checkPipeline.exec();
	if (checkResults == null) {
		throw new Error('Failed to check hashtag ranking users');
	}
	const hashtagsToUpdate: string[] = [];
	for (let i = 0; i < checkResults.length; i++) {
		const [error, exists] = checkResults[i]!;
		if (error != null) {
			throw error;
		}
		if (exists !== 1) {
			hashtagsToUpdate.push(candidates[i]!);
		}
	}
	if (hashtagsToUpdate.length === 0) {
		return;
	}

	// ハッシュタグのチャート読み取りと同じ 10 分単位のキーを使う。
	const now = new Date();
	now.setMinutes(Math.floor(now.getMinutes() / 10) * 10, 0, 0);
	const window = formatHashtagUsersWindow(now);
	const featuredWindow = currentFeaturedWindow(HASHTAG_RANKING_WINDOW);
	const redisPipeline = deps.redis.pipeline();
	for (const hashtag of hashtagsToUpdate) {
		redisPipeline.zincrby(`featuredHashtagsRanking:${featuredWindow}`, 1, hashtag);
		redisPipeline.expire(`featuredHashtagsRanking:${featuredWindow}`, (HASHTAG_RANKING_WINDOW * 3) / 1000, 'NX');
		redisPipeline.pfadd(`hashtagUsers:${hashtag}:${window}`, userId);
		redisPipeline.expire(`hashtagUsers:${hashtag}:${window}`, 60 * 60 * 24 * 3, 'NX');
		redisPipeline.sadd(`hashtagUsers:${hashtag}`, userId);
		redisPipeline.expire(`hashtagUsers:${hashtag}`, 60 * 60, 'NX');
	}
	await redisPipeline.exec();
}

export async function updateHashtagsRanking(
	deps: { meta: Pick<MiMeta, 'hiddenTags' | 'sensitiveWords'>; redis: Redis.Redis },
	hashtag: string,
	userId: MiUser['id'],
): Promise<void> {
	await updateHashtagsRankings(deps, [hashtag], userId);
}

async function extractMentionedUsers(
	deps: NoteCreationDependencies,
	user: { host: MiUser['host'] },
	tokens: mfm.MfmNode[],
): Promise<MiUser[]> {
	if (tokens == null) {
		return [];
	}
	const mentions = mfm.extractMentions(tokens);
	const accounts = mentions.map((mention) => {
		const host = mention.host ?? user.host;
		return {
			username: mention.username.toLowerCase(),
			host: host == null ? null : toPuny(host),
		};
	});
	// 存在しない名前は結果に含まれないだけなので、例外は問い合わせの失敗。宛先を欠いた投稿を保存しないよう、そのまま返す。
	const users = await listUsersByUsernamesAndHostsFromDatabase(deps.db, accounts);
	const userByAccount = new Map(
		users.map((resolved) => [`${resolved.username.toLowerCase()}@${resolved.host ?? ''}`, resolved]),
	);
	const seenUserIds = new Set<MiUser['id']>();
	const resolvedUsers: MiUser[] = [];
	for (const account of accounts) {
		const resolved = userByAccount.get(`${account.username}@${account.host ?? ''}`);
		if (resolved == null || seenUserIds.has(resolved.id)) {
			continue;
		}
		seenUserIds.add(resolved.id);
		resolvedUsers.push(resolved);
	}
	return resolvedUsers;
}

type NoteNotificationType = 'mention' | 'reply' | 'renote' | 'quote' | 'note' | 'reaction';

type NoteNotificationRequest = {
	notifieeId: MiUser['id'];
	type: NoteNotificationType;
	extra: Record<string, unknown>;
	idempotencyKey?: string;
};

function deterministicUuidv7(sourceId: string, key: string): string {
	if (!/^[0-9a-f]{32}$/.test(sourceId)) {
		throw new Error(`Invalid UUIDv7 source: ${sourceId}`);
	}
	const hash = createHash('sha256').update(key).digest('hex');
	const variant = ((Number.parseInt(hash[3]!, 16) & 0x3) | 0x8).toString(16);
	return `${sourceId.slice(0, 12)}7${hash.slice(0, 3)}${variant}${hash.slice(4, 19)}`;
}

async function hydrateNotificationNoteRelations(
	deps: NotificationDependencies & NotificationsListDependencies,
	notes: MiNote[],
): Promise<MiNote[]> {
	const roots = notes.map((note) => ({ ...note }) as MiNote);
	const noteById = new Map<MiNote['id'], MiNote>(roots.map((note) => [note.id, note]));
	const register = (note: MiNote): MiNote => {
		const existing = noteById.get(note.id);
		if (existing != null) {
			return existing;
		}
		const cloned = { ...note } as MiNote;
		noteById.set(cloned.id, cloned);
		return cloned;
	};
	const expanded = new Set<MiNote['id']>();
	let detailFrontier = roots;
	while (detailFrontier.length > 0) {
		const current = detailFrontier.filter((note) => !expanded.has(note.id));
		if (current.length === 0) {
			break;
		}
		for (const note of current) {
			expanded.add(note.id);
			if (note.reply) {
				note.reply = register(note.reply);
			}
			if (note.renote) {
				note.renote = register(note.renote);
			}
		}

		const missingIds = [
			...new Set(
				current
					.flatMap((note) => [note.replyId, note.renoteId])
					.filter((id): id is MiNote['id'] => id != null && !noteById.has(id)),
			),
		];
		for (const relation of await listNotesByIdsFromDatabase(deps.db, missingIds)) {
			register(relation);
		}

		const nextFrontier: MiNote[] = [];
		for (const note of current) {
			if (note.replyId) {
				note.reply = noteById.get(note.replyId) ?? null;
			}
			if (note.renoteId) {
				note.renote = noteById.get(note.renoteId) ?? null;
				if (note.renote != null) {
					nextFrontier.push(note.renote);
				}
			}
		}
		detailFrontier = nextFrontier;
	}

	return roots;
}

async function createNoteNotifications(
	deps: NotificationDependencies & NotificationsListDependencies,
	notifierId: MiUser['id'],
	requests: readonly NoteNotificationRequest[],
	pushDeps: PushNotificationDependencies = deps,
): Promise<void> {
	const pending = requests.filter((request) => request.notifieeId !== notifierId);
	if (pending.length === 0) {
		return;
	}

	const notifieeIds = [...new Set(pending.map((request) => request.notifieeId))];
	const [profiles, muterIds] = await Promise.all([
		listUserProfilesByUserIdsFromDatabase(deps.db, notifieeIds),
		listMuterIdsByMuteeIdAndMuterIdsFromDatabase(deps.db, notifierId, notifieeIds),
	]);
	const profileByUserId = new Map(profiles.map((profile) => [profile.userId, profile]));
	const muterIdSet = new Set(muterIds);
	const candidates = pending
		.map((request) => {
			const profile = profileByUserId.get(request.notifieeId);
			return {
				request,
				profile,
				receiveConfig: profile?.notificationRecieveConfig[request.type],
			};
		})
		.filter((candidate) => candidate.receiveConfig?.type !== 'never' && !muterIdSet.has(candidate.request.notifieeId));
	if (candidates.length === 0) {
		return;
	}

	const notifieeFollowingCandidateIds = [
		...new Set(
			candidates
				.filter(
					(candidate) =>
						candidate.receiveConfig?.type === 'following' ||
						candidate.receiveConfig?.type === 'mutualFollow' ||
						candidate.receiveConfig?.type === 'followingOrFollower',
				)
				.map((candidate) => candidate.request.notifieeId),
		),
	];
	const notifierFollowingCandidateIds = [
		...new Set(
			candidates
				.filter(
					(candidate) =>
						candidate.receiveConfig?.type === 'follower' ||
						candidate.receiveConfig?.type === 'mutualFollow' ||
						candidate.receiveConfig?.type === 'followingOrFollower',
				)
				.map((candidate) => candidate.request.notifieeId),
		),
	];
	const candidateUserListIds = [
		...new Set(
			candidates.flatMap((candidate) =>
				candidate.receiveConfig?.type === 'list' ? [candidate.receiveConfig.userListId] : [],
			),
		),
	];
	const [notifieeFollowingNotifierIds, notifierFollowingNotifieeIds, memberUserListIds] = await Promise.all([
		listFollowerIdsByFolloweeIdAndFollowerIdsFromDatabase(deps.db, notifierId, notifieeFollowingCandidateIds),
		listFolloweeIdsByFollowerIdAndFolloweeIdsFromDatabase(deps.db, notifierId, notifierFollowingCandidateIds),
		listUserListIdsContainingUserFromDatabase(deps.db, notifierId, candidateUserListIds),
	]);
	const notifieeFollowingNotifierIdSet = new Set(notifieeFollowingNotifierIds);
	const notifierFollowingNotifieeIdSet = new Set(notifierFollowingNotifieeIds);

	const accepted = candidates.filter((candidate) => {
		const config = candidate.receiveConfig;
		const notifieeId = candidate.request.notifieeId;
		if (config?.type === 'following') {
			return notifieeFollowingNotifierIdSet.has(notifieeId);
		}
		if (config?.type === 'follower') {
			return notifierFollowingNotifieeIdSet.has(notifieeId);
		}
		if (config?.type === 'mutualFollow') {
			return notifieeFollowingNotifierIdSet.has(notifieeId) && notifierFollowingNotifieeIdSet.has(notifieeId);
		}
		if (config?.type === 'followingOrFollower') {
			return notifieeFollowingNotifierIdSet.has(notifieeId) || notifierFollowingNotifieeIdSet.has(notifieeId);
		}
		if (config?.type === 'list') {
			return memberUserListIds.has(config.userListId);
		}
		return true;
	});
	if (accepted.length === 0) {
		return;
	}

	const items = accepted.map((candidate) => {
		const notificationId =
			candidate.request.idempotencyKey == null
				? genId()
				: deterministicUuidv7(
						(candidate.request.extra['noteId'] as string | undefined) ?? candidate.request.idempotencyKey,
						candidate.request.idempotencyKey,
					);
		return {
			...candidate,
			notification: {
				id: notificationId,
				createdAt: parseId(notificationId).date.toISOString(),
				type: candidate.request.type,
				notifierId,
				...candidate.request.extra,
			},
		};
	});

	const notifier = await fetchUserByIdFromDatabase(deps.db, notifierId);
	const pack = createNoteNotificationPacker(
		deps,
		notifier,
		items.map((item) => item.request.extra['noteId']),
	);

	const batchSize = 1000;
	for (let offset = 0; offset < items.length; offset += batchSize) {
		const batch = items.slice(offset, offset + batchSize);
		// 一覧・配信・Push・未読のどれにも出さないよう、ハードワードミュートは保存の前に判定する。
		const hardMuters = batch.filter((item) => (item.profile?.hardMutedWords.length ?? 0) > 0);
		const packedById = await pack(hardMuters);
		const judge = (item: (typeof batch)[number], packed: Record<string, unknown> | undefined) =>
			packed == null || item.profile == null
				? { muted: false, omitBody: false }
				: judgeNotificationWordMute(packed['note'] as Packed<'Note'>, item.profile);
		const verdictById = new Map(
			hardMuters.map((item) => [item.notification.id, judge(item, packedById.get(item.notification.id))]),
		);
		const stored = batch.filter((item) => !verdictById.get(item.notification.id)?.muted);
		await xaddNotifications(
			deps,
			stored.map((item) => ({
				userId: item.request.notifieeId,
				notification: item.notification,
			})),
		);

		if (notifier == null || notifier.isSuspended) {
			continue;
		}
		const publishable = stored.filter(
			(item) => notifier.host == null || !item.profile?.mutedInstances.includes(notifier.host),
		);
		const restPackedById = await pack(publishable.filter((item) => !packedById.has(item.notification.id)));
		await Promise.all(
			publishable.map(async (item) => {
				const restPacked = restPackedById.get(item.notification.id);
				const packed = packedById.get(item.notification.id) ?? restPacked;
				// 保存の前の pack が失敗していれば、判定できるのはここが最初になる。
				if (packed == null) return;
				const { muted, omitBody } =
					(restPacked == null ? verdictById.get(item.notification.id) : null) ?? judge(item, packed);
				if (!muted) {
					// 保存は通知の ID から決まるストリーム ID で行う (xaddNotifications)。
					await deliverNotification(deps, item.request.notifieeId, toXListId(item.notification.id), packed, {
						pushDeps,
						omitNoteBodyInPush: omitBody,
					});
				}
			}),
		);
	}
}

/**
 * 同じ利用者によるノートの通知を、受け取る人ごとに pack する関数を返す。結果は通知の ID ごとで、pack できないものは入らない。
 * ノートと、受け取る人によらない内容は、最初に使うときに 1 度だけ読む。
 */
function createNoteNotificationPacker(
	deps: NotificationDependencies & NotificationsListDependencies,
	notifier: MiUser | null,
	rawNoteIds: readonly unknown[],
) {
	const prepare = async () => {
		if (notifier == null) {
			return null;
		}
		const noteIds = [...new Set(rawNoteIds.filter((noteId) => typeof noteId === 'string'))];
		const fetchedNotes = await listNotesByIdsFromDatabase(deps.db, noteIds);
		if (fetchedNotes.length === 0) {
			return null;
		}
		const notes = await hydrateNotificationNoteRelations(deps, fetchedNotes);
		const notePackHint = await createPackNoteStaticHint(deps, notes);
		const packedNotifier =
			notePackHint.packedUsers.get(notifier.id) ?? (await packUserLite(deps, notifier).catch(() => null));
		if (packedNotifier == null) {
			return null;
		}
		return {
			notes,
			notePackHint,
			packedUsers: new Map([[notifier.id, packedNotifier]]),
			noteSources: new Map(notes.map((note) => [note.id, note])),
		};
	};
	let prepared: ReturnType<typeof prepare> | undefined;

	return async (
		items: readonly { request: NoteNotificationRequest; notification: { id: string } }[],
	): Promise<Map<string, Record<string, unknown>>> => {
		const packedById = new Map<string, Record<string, unknown>>();
		if (items.length === 0) {
			return packedById;
		}
		prepared ??= prepare();
		const context = await prepared;
		if (context == null) {
			return packedById;
		}
		const { notes, notePackHint, packedUsers, noteSources } = context;
		const notePackHintsByUserId = await createPackNoteHintsForUsers(
			deps,
			notes,
			items.map((item) => item.request.notifieeId),
			{ staticHint: notePackHint },
		);
		await Promise.all(
			items.map(async (item) => {
				const packed = await packNotification(
					deps,
					item.notification as unknown as MiNotification,
					item.request.notifieeId,
					{ checkValidNotifier: false },
					{
						packedUsers,
						noteSources,
						notePackHint: notePackHintsByUserId.get(item.request.notifieeId) ?? notePackHint,
					},
				);
				if (packed != null) {
					packedById.set(item.notification.id, packed);
				}
			}),
		);
		return packedById;
	};
}

export async function createNoteNotification(
	deps: NotificationDependencies & NotificationsListDependencies,
	notifieeId: MiUser['id'],
	notifierId: MiUser['id'],
	type: NoteNotificationType,
	extra: Record<string, unknown>,
): Promise<void> {
	await createNoteNotifications(deps, notifierId, [{ notifieeId, type, extra }]);
}

type NotificationType = 'reply' | 'renote' | 'quote' | 'mention';

class NotificationManager {
	private queue = new Map<MiUser['id'], { target: MiUser['id']; reason: NotificationType }>();

	constructor(
		private notifier: { id: MiUser['id'] },
		private note: MiNote,
	) {}

	push(notifiee: MiUser['id'], reason: NotificationType): void {
		if (this.notifier.id === notifiee) {
			return;
		}
		const exist = this.queue.get(notifiee);
		if (exist) {
			if (reason !== 'mention') {
				exist.reason = reason;
			}
		} else {
			this.queue.set(notifiee, { reason, target: notifiee });
		}
	}

	async notify(deps: NoteCreationDependencies, pushDeps: PushNotificationDependencies): Promise<void> {
		if (this.queue.size === 0) {
			return;
		}

		let visibleUserIds: Set<MiUser['id']> | null;
		switch (this.note.visibility) {
			case 'public':
			case 'home':
			case 'followers':
				visibleUserIds = null;
				break;
			case 'specified':
				visibleUserIds = new Set(this.note.visibleUserIds);
				break;
			default:
				visibleUserIds = new Set();
				break;
		}

		const requests: NoteNotificationRequest[] = [];
		for (const x of this.queue.values()) {
			const isVisibleToTarget = visibleUserIds === null || visibleUserIds.has(x.target);
			if (!isVisibleToTarget) {
				continue;
			}

			if (x.reason === 'renote') {
				requests.push({
					notifieeId: x.target,
					type: 'renote',
					extra: { noteId: this.note.id, targetNoteId: this.note.renoteId! },
					idempotencyKey: `${this.note.id}:${x.target}:renote`,
				});
			} else {
				requests.push({
					notifieeId: x.target,
					type: x.reason,
					extra: { noteId: this.note.id },
					idempotencyKey: `${this.note.id}:${x.target}:${x.reason}`,
				});
			}
		}
		await createNoteNotifications(deps, this.notifier.id, requests, pushDeps);
	}
}

export async function fetchOrRegisterInstance(
	deps: { db: MiDrizzleDatabase },
	host: string,
): Promise<{ id: string; host: string }> {
	const puny = toPuny(host);
	const existing = await fetchInstanceByHostFromDatabase(deps.db, puny);
	if (existing != null) {
		return existing;
	}

	return await createInstanceIfNotExistsInDatabase(deps.db, {
		id: genId(),
		host: puny,
		firstRetrievedAt: new Date(),
	});
}

/** 受信者から見えるノートとして pack する。受信者が閲覧できないノートでは null を返す。 */
async function packNoteForRecipient(
	deps: NoteCreationDependencies,
	note: MiNote,
	recipientId: MiUser['id'],
): Promise<Packed<'Note'> | null> {
	const packed = await packNote(deps, note, { id: recipientId }, { detail: true });
	return packed.isHidden ? null : packed;
}

async function enqueueUserWebhook(
	deps: NoteCreationDependencies,
	userId: MiUser['id'],
	type: 'note' | 'reply' | 'renote' | 'mention',
	/** 送り先の利用者に見せられないノートでは null を返す。 */
	packPayload: () => Promise<Packed<'Note'> | null>,
	idempotencyKey?: string,
): Promise<void> {
	const webhooks = await listActiveWebhooksByUserIdAndEventFromDatabase(deps.db, userId, type);
	// 送り先がない場合は、通知本文の pack に伴う DB 取得を避ける。
	if (webhooks.length === 0) return;
	const note = await packPayload();
	if (note == null) return;

	await Promise.all(
		webhooks.map((webhook) => {
			const eventId =
				idempotencyKey == null
					? genId()
					: deterministicUuidv7(idempotencyKey, `${idempotencyKey}:${webhook.id}:${type}`);
			const data: UserWebhookDeliverJobData = {
				type,
				content: { note } as UserWebhookDeliverJobData['content'],
				webhookId: webhook.id,
				userId: webhook.userId,
				to: webhook.url,
				secret: webhook.secret,
				createdAt: parseId(eventId).date.getTime(),
				eventId,
			};

			return deps.userWebhookDeliverQueue.add(webhook.id, data, {
				attempts: 4,
				backoff: { type: 'custom' },
				...(idempotencyKey == null ? {} : { jobId: `note-webhook-${eventId}` }),
				...queueRetentionOptions(deps.config),
			});
		}),
	);
}

export type CreateNoteData = {
	createdAt: Date | null;
	// リモートで編集済みのノートを取り込むときの最終編集日時。後から届く古い Update で巻き戻さないために残す。
	updatedAt?: Date | null;
	name?: string | null;
	text: string | null;
	reply: MiNote | null;
	renote: MiNote | null;
	files: MiDriveFile[];
	poll: IPoll | null;
	localOnly: boolean;
	reactionAcceptance: MiNote['reactionAcceptance'];
	cw: string | null;
	visibility: MiNote['visibility'];
	visibleUsers: MiUser[] | null;
	channel: MiChannel | null;
	apMentions?: MiUser[] | null;
	apMentionRawCount?: number;
	apHashtags?: string[] | null;
	apEmojis?: string[] | null;
	uri?: string | null;
	url?: string | null;
};

// 再実行時の DB/Redis 最終状態と通知キーを冪等に保つ。Pub/Sub や外部配送の exactly-once
// は保証しない。analytics は加算処理で冪等でないため含めない。
const notePostCreateStages = [
	'fanout',
	'antennas',
	'followerNotifications',
	'poll',
	'streamsAndRole',
	'notifications',
	'webhooks',
	'federation',
] as const satisfies readonly DbNotePostCreateStage[];

/**
 * enqueue 時点で no-op と確定する条件を、postNoteCreated の各ステージの実行条件と一致させる。
 * DB 参照が要る判定はここに置かない。
 */
function isNoopPostCreateStage(
	stage: DbNotePostCreateStage,
	data: CreateNoteData,
	user: { host: MiUser['host'] },
	silent: boolean,
	mentionedUsers: MiUser[],
): boolean {
	switch (stage) {
		case 'poll':
			return data.poll?.expiresAt == null;
		case 'followerNotifications':
			return data.reply != null || data.visibility === 'specified';
		case 'notifications': {
			if (silent) {
				return true;
			}
			const hasLocalMention = mentionedUsers.some((u) => u.host == null);
			const hasLocalReplyTarget = data.reply != null && data.reply.userHost === null;
			const hasLocalRenoteTarget = data.renote != null && data.renote.userHost === null;
			return !hasLocalMention && !hasLocalReplyTarget && !hasLocalRenoteTarget;
		}
		case 'webhooks':
		case 'streamsAndRole':
			return silent;
		case 'federation':
			return silent || data.localOnly || user.host != null;
		default:
			return false;
	}
}

type PersistedNote = {
	note: MiNote;
	antennasVersion: number | null;
	outboxJobs: (InlineDbOutboxJob & { data: DbNotePostCreateJobData })[];
};

type PostCreateNoteData = Omit<CreateNoteData, 'reply' | 'renote'> & {
	reply: DbNotePostCreateJobData['reply'];
	renote: DbNotePostCreateJobData['renote'];
};

function isRenoteData<T extends { renote?: unknown | null }>(
	data: T,
): data is T & { renote: NonNullable<T['renote']> } {
	return data.renote != null;
}

function isQuoteData(data: {
	renote: unknown;
	reply?: unknown | null;
	text?: string | null;
	cw?: string | null;
	poll?: unknown | null;
	files?: readonly unknown[] | null;
}): boolean {
	return (
		data.text != null ||
		data.reply != null ||
		data.cw != null ||
		data.poll != null ||
		(data.files != null && data.files.length > 0)
	);
}

/** note.mentionedRemoteUsers の JSON。リモートの利用者だけを、プロフィールの URL を添えて並べる。 */
async function serializeMentionedRemoteUsers(db: MiDrizzleDatabase, mentionedUsers: MiUser[]): Promise<string> {
	const profiles = await listUserProfilesByUserIdsFromDatabase(
		db,
		mentionedUsers.map((u) => u.id),
	);
	const profileByUserId = new Map(profiles.map((profile) => [profile.userId, profile]));
	return JSON.stringify(
		mentionedUsers
			.filter((u): u is MiUser & { host: string } => u.host != null)
			.map((u) => {
				const profile = profileByUserId.get(u.id);
				return {
					uri: u.uri,
					url: profile?.url ?? undefined,
					username: u.username,
					host: u.host,
				} as IMentionedRemoteUsers[0];
			}),
	);
}

async function insertNote(
	deps: NoteCreationDependencies,
	user: { id: MiUser['id']; host: MiUser['host']; isBot: boolean },
	data: CreateNoteData,
	tags: string[],
	emojis: string[],
	mentionedUsers: MiUser[],
	silent: boolean,
	db: MiDrizzleDatabase = deps.db,
): Promise<PersistedNote> {
	const insert: Parameters<typeof createNoteWithAuthorAndInlineJobsInDatabase>[1] = {
		id: genId(data.createdAt?.getTime()),
		uri: data.uri ?? null,
		url: data.url ?? null,
		fileIds: data.files.map((f) => f.id),
		replyId: data.reply ? data.reply.id : null,
		renoteId: data.renote ? data.renote.id : null,
		channelId: data.channel ? data.channel.id : null,
		threadId: data.reply ? (data.reply.threadId ?? data.reply.id) : null,
		name: data.name ?? null,
		text: data.text ?? null,
		hasPoll: data.poll != null,
		cw: data.cw ?? null,
		tags: tags.map((t) => normalizeForSearch(t)),
		emojis,
		userId: user.id,
		localOnly: data.localOnly,
		reactionAcceptance: data.reactionAcceptance ?? null,
		reactions: {},
		reactionAndUserPairCache: [],
		renoteCount: 0,
		repliesCount: 0,
		clippedCount: 0,
		pageCount: 0,
		visibility: data.visibility,
		visibleUserIds:
			data.visibility === 'specified' ? (data.visibleUsers ? data.visibleUsers.map((u) => u.id) : []) : [],
		mentions: [],
		mentionedRemoteUsers: '[]',
		attachedFileTypes: data.files.map((f) => f.type),
		replyUserId: data.reply ? data.reply.userId : null,
		replyUserHost: data.reply ? data.reply.userHost : null,
		renoteUserId: data.renote ? data.renote.userId : null,
		renoteUserHost: data.renote ? data.renote.userHost : null,
		renoteChannelId: data.renote ? data.renote.channelId : null,
		userHost: user.host,
		updatedAt: data.updatedAt ?? null,
	};

	if (mentionedUsers.length > 0) {
		insert.mentions = mentionedUsers.map((u) => u.id);
		insert.mentionedRemoteUsers = await serializeMentionedRemoteUsers(db, mentionedUsers);
	}

	let countedInstanceId: string | undefined;
	try {
		const persisted = await db.transaction(async (transaction) => {
			const tx = transaction as MiDrizzleDatabase;
			const jobDataList: DbNotePostCreateJobData[] = notePostCreateStages
				.filter((stage) => !isNoopPostCreateStage(stage, data, user, silent, mentionedUsers))
				.map((stage) => ({
					noteId: insert.id,
					mentionedUserIds: mentionedUsers.map((u) => u.id),
					reply:
						data.reply == null
							? null
							: {
									id: data.reply.id,
									userId: data.reply.userId,
									userHost: data.reply.userHost,
									threadId: data.reply.threadId,
								},
					renote:
						data.renote == null
							? null
							: {
									id: data.renote.id,
									userId: data.renote.userId,
									userHost: data.renote.userHost,
									uri: data.renote.uri,
								},
					silent,
					stage,
				}));
			const {
				author,
				jobs: enqueued,
				antennasVersion,
			} = await createNoteWithAuthorAndInlineJobsInDatabase(tx, insert, jobDataList, {
				attempts: 12,
				backoff: { type: 'exponential', delay: 1000 },
				removeOnComplete: true,
				removeOnFail: false,
			});
			if (data.poll != null) {
				await createPollInDatabase(tx, {
					noteId: insert.id,
					choices: data.poll.choices,
					expiresAt: data.poll.expiresAt,
					multiple: data.poll.multiple,
					votes: new Array(data.poll.choices.length).fill(0),
					noteVisibility: insert.visibility,
					userId: user.id,
					userHost: user.host,
					channelId: insert.channelId,
				});
			}

			if (data.reply) {
				await incrementNoteRepliesCountInDatabase(tx, data.reply.id, 1);
			}
			if (data.renote && data.renote.userId !== user.id && !user.isBot) {
				await incrementNoteRenoteCountInDatabase(tx, data.renote.id, 1);
			}
			if (data.visibility === 'public' || data.visibility === 'home') {
				const names = [...new Set(tags.map((tag) => normalizeForSearch(tag)))];
				await recordHashtagUsagesInDatabase(tx, {
					entries: names.map((name) => ({ id: genId(), name })),
					userId: user.id,
					isLocalUser: user.host == null,
					isRemoteUser: user.host != null,
					isUserAttached: false,
					increment: true,
				});
			}
			if (deps.meta.enableStatsForFederatedInstances && user.host != null) {
				// 投稿数の +1 は確定後にまとめて反映する (instance-notes-counter)。ここで更新すると同じサーバーからの受信が行ロックで直列になる。
				countedInstanceId = (await fetchOrRegisterInstance({ db: tx }, user.host)).id;
			}
			if (data.channel) {
				await incrementChannelNotesCountAndUpdateLastNotedAtInDatabase(tx, data.channel.id, new Date());
				const count = await countNotesByUserIdAndChannelIdFromDatabase(tx, user.id, data.channel.id);
				if (count === 1) {
					await incrementChannelUsersCountInDatabase(tx, data.channel.id);
				}
			}

			// 投稿数更新と同じ行の snapshot を、pack と条件付きロール評価で共有する。
			const note = {
				...insert,
				user: author,
				reply: data.reply ?? null,
				renote: data.renote ?? null,
			} as unknown as MiNote;
			const outboxJobs: PersistedNote['outboxJobs'] = enqueued.map((outboxJob, index) => ({
				...outboxJob,
				data: jobDataList[index]!,
			}));
			return { note, antennasVersion, outboxJobs };
		});
		if (countedInstanceId != null) {
			// db は呼び出し元のトランザクションのこともあるので、後で反映する接続にはしない。
			countInstanceNote(deps.db, countedInstanceId);
		}
		return persisted;
	} catch (err) {
		if (isDuplicateKeyValueError(err)) {
			const e = new Error('Duplicated note');
			e.name = 'duplicated';
			throw e;
		}
		throw err;
	}
}

type NoteAnalyticsEvent = {
	note: Pick<MiNote, 'id' | 'userId' | 'userHost' | 'visibility' | 'replyId' | 'renoteId' | 'fileIds'>;
	userHost: MiUser['host'];
	tags: string[];
	silent: boolean;
	/** 注目の投稿の点数に数えるリノート元。renoteCount を増やしたときだけ入る。 */
	featuredRenote: FeaturedNoteTarget | null;
};

async function runNoteAnalytics(deps: NoteCreationDependencies, event: NoteAnalyticsEvent): Promise<void> {
	const { note, userHost, tags, silent } = event;
	try {
		const updates: Promise<unknown>[] = [Promise.resolve(deps.chartWriters.notesChart.update(note, true))];
		if (note.visibility !== 'specified' && (deps.meta.enableChartsForRemoteUser || userHost == null)) {
			updates.push(Promise.resolve(deps.chartWriters.perUserNotesChart.update({ id: note.userId }, note, true)));
		}
		// チャートはホスト名で記録する。instance 行は受信時と投稿の保存時に登録済みで、ここで読み直さない。
		if (userHost != null && deps.meta.enableChartsForFederatedInstances) {
			updates.push(deps.chartWriters.instanceChart.updateNote(userHost, note, true));
		}
		if ((note.visibility === 'public' || note.visibility === 'home') && tags.length > 0) {
			updates.push(
				updateHashtagsRankings(
					deps,
					tags.map((tag) => normalizeForSearch(tag)),
					note.userId,
				),
			);
		}
		if (!silent && userHost == null) {
			updates.push(Promise.resolve(deps.chartWriters.activeUsersChart.write({ id: note.userId, host: null })));
		}
		if (event.featuredRenote != null && Math.random() < FEATURED_NOTE_ENGAGEMENT_SAMPLE_RATE) {
			updates.push(recordFeaturedNoteEngagement(deps.redis, event.featuredRenote, 5));
		}
		const results = await Promise.allSettled(updates);
		const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (errors.length > 0)
			throw new AggregateError(
				errors.map((result) => result.reason),
				'Note analytics failed',
			);
	} catch (error) {
		console.error(`Failed to run analytics stage for note ${note.id}`, error);
	}
}

type NotePostCreateContext = {
	note: MiNote;
	user: { id: MiUser['id']; username: string; host: MiUser['host']; isBot: boolean };
	data: PostCreateNoteData;
	tags: string[];
	mentionedUsers: MiUser[];
	silent: boolean;
	/** アンテナ一覧キャッシュの世代。投稿を書き込む文か post-create の snapshot を読む文で一緒に読む。 */
	antennasVersion: number | null;
};

async function postNoteCreated(
	deps: NoteCreationDependencies,
	note: MiNote,
	user: { id: MiUser['id']; username: string; host: MiUser['host']; isBot: boolean },
	data: PostCreateNoteData,
	tags: string[],
	mentionedUsers: MiUser[],
	silent: boolean,
	antennasVersion: number | null,
	stage: DbNotePostCreateStage,
	pushDeps: PushNotificationDependencies = deps,
): Promise<void> {
	if (stage === 'fanout' && deps.meta.enableFanoutTimeline) {
		await pushNoteToFanoutTimelines(deps, note, user);
	}

	if (stage === 'antennas') {
		await addNoteToAntennas(deps, { ...note, channel: data.channel ?? null }, user, antennasVersion);
	}

	if (stage === 'followerNotifications' && data.reply == null) {
		const followerIds = (await listFollowersForNoteDeliveryForRequest(deps.db, user.id))
			.filter((follower) => follower.notify === 'normal')
			.map((follower) => follower.followerId);
		if (note.visibility !== 'specified') {
			const isPureRenote = isRenoteData(data) && !isQuoteData(data);
			const renoteMuterIds = isPureRenote
				? new Set(await listRenoteMuterIdsByMuteeIdFromDatabase(deps.db, user.id))
				: null;
			const requests = followerIds
				.filter((followerId) => !renoteMuterIds?.has(followerId))
				.map((followerId) => ({
					notifieeId: followerId,
					type: 'note' as const,
					extra: { noteId: note.id },
					idempotencyKey: `${note.id}:${followerId}:note`,
				}));
			await createNoteNotifications(deps, user.id, requests, pushDeps);
		}
	}

	if (stage === 'poll' && data.poll?.expiresAt) {
		const delay = data.poll.expiresAt.getTime() - Date.now();
		await deps.endedPollNotificationQueue.add(
			note.id,
			{ noteId: note.id },
			{
				delay,
				jobId: `note-post-poll-${note.id}`,
				...queueRetentionOptions(deps.config),
			},
		);
	}

	if (!silent && stage === 'streamsAndRole') {
		const noteObj = await packNote(deps, note, null, { skipHide: true, withReactionAndUserPairCache: true });
		await addNoteToRoleTimelines(deps, noteObj, note.user);
		deps.publishNotesStream?.(noteObj);
	}

	if (!silent && stage === 'notifications') {
		const nm = new NotificationManager(user, note);
		const publishMainStreamEvents: (() => void)[] = [];
		const localMentionedUsers = mentionedUsers.filter((u) => u.host == null);
		const threadMutedUserIds = new Set(
			await listNoteThreadMutedUserIdsFromDatabase(
				deps.db,
				note.threadId ?? note.id,
				localMentionedUsers.map((u) => u.id),
			),
		);
		await Promise.all(
			localMentionedUsers
				.filter((u) => !threadMutedUserIds.has(u.id))
				.map(async (u) => {
					const detailPackedNote = await packNote(deps, note, u, { detail: true });
					publishMainStreamEvents.push(() => deps.publishMainStream?.(u.id, 'mention', detailPackedNote));
					nm.push(u.id, 'mention');
				}),
		);

		if (data.reply) {
			if (data.reply.userHost === null) {
				const isThreadMuted = await noteThreadMutingExistsInDatabase(
					deps.db,
					data.reply.userId,
					data.reply.threadId ?? data.reply.id,
				);
				if (!isThreadMuted) {
					const replyUserId = data.reply.userId;
					const packedForReplyUser = await packNoteForRecipient(deps, note, replyUserId);
					nm.push(replyUserId, 'reply');
					if (packedForReplyUser != null) {
						publishMainStreamEvents.push(() => deps.publishMainStream?.(replyUserId, 'reply', packedForReplyUser));
					}
				}
			}
		}

		if (isRenoteData(data)) {
			const type = isQuoteData(data) ? 'quote' : 'renote';
			if (data.renote.userHost === null) {
				nm.push(data.renote.userId, type);
			}
			if (user.id !== data.renote.userId && data.renote.userHost === null) {
				const renoteUserId = data.renote.userId;
				const packedForRenoteUser = await packNoteForRecipient(deps, note, renoteUserId);
				if (packedForRenoteUser != null) {
					publishMainStreamEvents.push(() => deps.publishMainStream?.(renoteUserId, 'renote', packedForRenoteUser));
				}
			}
		}

		await nm.notify(deps, pushDeps);
		for (const publish of publishMainStreamEvents) {
			publish();
		}
	}

	if (!silent && stage === 'webhooks') {
		// webhook はローカルユーザーだけが持つ。リモートの投稿者について毎回検索しない。
		if (user.host == null) {
			await enqueueUserWebhook(
				deps,
				user.id,
				'note',
				() => packNote(deps, note, null, { skipHide: true, withReactionAndUserPairCache: true }),
				note.id,
			);
		}
		const localMentionedUsers = mentionedUsers.filter((mentioned) => mentioned.host == null);
		const threadMutedUserIds = new Set(
			await listNoteThreadMutedUserIdsFromDatabase(
				deps.db,
				note.threadId ?? note.id,
				localMentionedUsers.map((mentioned) => mentioned.id),
			),
		);
		await Promise.all(
			localMentionedUsers
				.filter((mentioned) => !threadMutedUserIds.has(mentioned.id))
				.map(async (mentioned) => {
					await enqueueUserWebhook(
						deps,
						mentioned.id,
						'mention',
						() => packNote(deps, note, mentioned, { detail: true }),
						note.id,
					);
				}),
		);
		if (data.reply?.userHost === null) {
			const isThreadMuted = await noteThreadMutingExistsInDatabase(
				deps.db,
				data.reply.userId,
				data.reply.threadId ?? data.reply.id,
			);
			if (!isThreadMuted) {
				const replyUserId = data.reply.userId;
				await enqueueUserWebhook(
					deps,
					replyUserId,
					'reply',
					() => packNoteForRecipient(deps, note, replyUserId),
					note.id,
				);
			}
		}
		if (data.renote?.userHost === null && user.id !== data.renote.userId) {
			const renoteUserId = data.renote.userId;
			await enqueueUserWebhook(
				deps,
				renoteUserId,
				'renote',
				() => packNoteForRecipient(deps, note, renoteUserId),
				note.id,
			);
		}
	}

	if (!silent && stage === 'federation' && !data.localOnly && user.host == null) {
		const activity = renderOnce(() =>
			renderNoteOrRenoteActivity(
				deps,
				{
					localOnly: data.localOnly,
					renote: data.renote,
					isQuote: isRenoteData(data) && isQuoteData(data),
				},
				note,
			),
		);

		const recipientUsers = note.visibility === 'specified' ? (data.visibleUsers ?? []) : mentionedUsers;
		const directRecipients = (
			await Promise.all(recipientUsers.filter((u) => u.host != null).map((u) => resolveRemoteRecipient(deps, u.id)))
		).filter((u): u is NonNullable<typeof u> => u != null);

		if (data.reply && data.reply.userHost !== null) {
			const u = await resolveRemoteRecipient(deps, data.reply.userId);
			if (u) {
				directRecipients.push(u);
			}
		}
		if (data.renote && data.renote.userHost !== null) {
			const u = await resolveRemoteRecipient(deps, data.renote.userId);
			if (u) {
				directRecipients.push(u);
			}
		}

		await deliverNoteActivity(deps, user, activity, {
			directRecipients,
			deliverToFollowers: isDeliveredToFollowers(note.visibility),
			jobIdPrefix: `note-create-${note.id}`,
		});

		if (isDeliveredToRelays(note.visibility)) {
			await deliverToRelays(deps, { id: user.id, host: null }, activity, `note-relay-${note.id}`);
		}
	}
}

async function loadNotePostCreateContext(
	deps: NoteCreationDependencies,
	data: DbNotePostCreateJobData,
): Promise<NotePostCreateContext | null> {
	const snapshot = await fetchNotePostCreateSnapshotFromDatabase(deps.db, data.noteId);
	if (snapshot == null) return null;
	const { note, user } = snapshot;
	void memoizeInRequest(ROLES_VERSION_MEMO_KEY, () => Promise.resolve(snapshot.rolesVersion));
	void memoizeInRequest(followersForNoteDeliveryMemoKey(user.id), () => Promise.resolve(snapshot.followers));
	const [mentionedUsers, files, reply, renote, channel, poll, visibleUsers] = await Promise.all([
		listUsersByIdsFromDatabase(deps.db, data.mentionedUserIds, { includeSuspended: true }),
		listDriveFilesByIdsFromDatabase(deps.db, note.fileIds),
		note.replyId == null ? null : fetchNoteByIdFromDatabase(deps.db, note.replyId),
		note.renoteId == null ? null : fetchNoteByIdFromDatabase(deps.db, note.renoteId),
		note.channelId == null ? null : fetchChannelByIdFromDatabase(deps.db, note.channelId),
		note.hasPoll ? fetchPollByNoteIdFromDatabase(deps.db, note.id) : null,
		listUsersByIdsFromDatabase(deps.db, note.visibleUserIds, { includeSuspended: true }),
	]);
	const effectiveReply: DbNotePostCreateJobData['reply'] =
		reply ??
		(data.reply == null
			? null
			: {
					...data.reply,
					threadId: data.reply.threadId ?? data.reply.id,
				});
	return {
		note: { ...note, user, reply, renote },
		user,
		data: {
			createdAt: null,
			text: note.text,
			reply: effectiveReply,
			renote: renote ?? data.renote,
			files,
			poll,
			localOnly: note.localOnly,
			reactionAcceptance: note.reactionAcceptance,
			cw: note.cw,
			visibility: note.visibility,
			visibleUsers,
			channel,
		},
		tags: note.tags,
		mentionedUsers,
		silent: data.silent,
		antennasVersion: snapshot.antennasVersion,
	};
}

async function runNotePostCreateStage(
	deps: NoteCreationDependencies,
	context: NotePostCreateContext,
	stage: DbNotePostCreateStage,
	pushDeps: PushNotificationDependencies,
): Promise<void> {
	await postNoteCreated(
		deps,
		context.note,
		context.user,
		context.data,
		context.tags,
		context.mentionedUsers,
		context.silent,
		context.antennasVersion,
		stage,
		pushDeps,
	);
}

export async function handleQueueNotePostCreate(
	deps: NoteCreationDependencies,
	data: DbNotePostCreateJobData,
	pushDeps: PushNotificationDependencies = deps,
): Promise<void> {
	const context = await loadNotePostCreateContext(deps, data);
	if (context != null) await runNotePostCreateStage(deps, context, data.stage, pushDeps);
}

/**
 * 終了を確認できない段が、worker に任せられる状態かをログに残す。
 * デッドレターの段は管理者が再試行するまで、行が無い段はそのままでは、実行されない。
 */
async function logUnsettledNotePostCreateJobs(
	deps: Pick<NoteCreationDependencies, 'db'>,
	jobs: PersistedNote['outboxJobs'],
): Promise<void> {
	try {
		const states = await fetchQueueOutboxStatesFromDatabase(
			deps.db,
			jobs.map((job) => job.outboxId),
		);
		for (const { outboxId, data } of jobs) {
			const state = states.get(outboxId) ?? 'missing';
			if (state === 'completed') continue;
			const message = `Post-create ${data.stage} for note ${data.noteId} is unsettled: outbox ${outboxId} is ${state}`;
			if (state === 'deadLetter' || state === 'missing') console.error(message);
			else console.warn(message);
		}
	} catch (error) {
		console.error(`Failed to check unsettled post-create stages for note ${jobs[0]!.data.noteId}`, error);
	}
}

/**
 * required の段は、別の実行者に移っていれば期限まで終了を待つ。終了を確認できなければ false を返す。
 * 投稿は確定済みで、段の予定も outbox に残るので、失敗とは区別する (エラーを返すと、同じ投稿の再送を誘う)。
 * required の段が失敗したときは、deferFailure なら false を返し、それ以外は例外を投げる。
 * 予定がデッドレターになっていても、行が消えていても同じ。投稿は確定済みで、送り直しても段は進まず、投稿だけが増える。
 */
async function runNotePostCreateBatch(
	deps: NoteCreationDependencies,
	jobs: PersistedNote['outboxJobs'],
	required: boolean,
	input?: NotePostCreateContext,
	deferFailure = false,
): Promise<boolean> {
	if (jobs.length === 0) return true;
	const unsettled = new Map(jobs.map((job) => [job.outboxId, job]));
	try {
		// transaction 内の書き込みは outbox 行の削除だけなので、COMMIT で WAL の書き出しを待たない。
		// クラッシュで削除が失われても、Redis・queue・通知の冪等キーで同じステージを再実行できる。
		const ownedIds = await runInlineDbOutboxJobs(
			deps.db,
			jobs,
			async (db, ownedIds) => {
				const stageDeps = { ...deps, db };
				const context = input ?? (await loadNotePostCreateContext(stageDeps, jobs[0]!.data));
				if (context == null) return;
				for (const job of jobs) {
					if (ownedIds.has(job.outboxId)) {
						// 非同期 Push cleanup には、終了する batch transaction を渡さない。
						await runNotePostCreateStage(stageDeps, context, job.data.stage, deps);
					}
				}
			},
			{ asyncCommit: true },
		);
		// ここで終えた段は行が消えている。残りの段を待てなくても、消えた予定として記録しない。
		for (const outboxId of ownedIds) unsettled.delete(outboxId);
		if (required) {
			// 期限は段ごとではなく、投稿 1 件の待機全体に適用する。
			const deadline = Date.now() + EXECUTION_WAIT_TIMEOUT_MS;
			for (const job of unsettled.values()) {
				const remaining = Math.max(0, deadline - Date.now());
				if ((await waitForDbOutboxJob(deps.db, deps.dbQueue, job.outboxId, remaining)) === 'unconfirmed') {
					// 応答は確認の結果によらないので、待たせない。
					void logUnsettledNotePostCreateJobs(deps, [...unsettled.values()]);
					return false;
				}
				unsettled.delete(job.outboxId);
			}
		}
		return true;
	} catch (error) {
		console.error(`Failed to complete post-create batch for note ${jobs[0]!.data.noteId}`, error);
		if (!required) return false;
		void logUnsettledNotePostCreateJobs(deps, [...unsettled.values()]);
		if (deferFailure) return false;
		throw error;
	}
}

function deferredNotePostCreateTask(
	deps: NoteCreationDependencies,
	jobs: PersistedNote['outboxJobs'],
	analytics: NoteAnalyticsEvent,
): () => Promise<void> {
	// リクエスト内のモデルや memo を保持せず、outbox ジョブと集計に必要な作成イベントだけを残す。
	return async () => {
		await runNoteAnalytics(deps, analytics);
		await runNotePostCreateBatch(deps, jobs, false);
	};
}

async function addNoteToRoleTimelines(
	deps: NoteCreationDependencies,
	noteObj: Packed<'Note'>,
	author: MiUser | null,
): Promise<void> {
	// コンディショナルロールの評価には full MiUser が要る。投稿経路では note.user に載っている。
	const user = author ?? (await fetchUserByIdOrFailFromDatabase(deps.db, noteObj.userId));
	const roles = await fetchUserRoles(deps, user);
	if (roles.length === 0) {
		return;
	}

	const r = new FanoutTimelinePush(noteObj.id);
	for (const role of roles) {
		r.add(`roleTimeline:${role.id}`, 1000);
	}
	await r.flush(deps.redisForTimelines);
	for (const role of roles) {
		deps.publishRoleTimelineStream?.(role.id, 'note', noteObj);
	}
}

async function pushNoteToFanoutTimelines(
	deps: NoteCreationDependencies,
	note: MiNote,
	user: { id: MiUser['id']; host: MiUser['host'] },
): Promise<void> {
	const r = new FanoutTimelinePush(note.id);

	if (note.channelId) {
		r.add(
			`userTimelineWithChannel:${user.id}`,
			note.userHost == null ? deps.meta.perLocalUserUserTimelineCacheMax : deps.meta.perRemoteUserUserTimelineCacheMax,
		);

		const channelFollowerIds = await listFollowerUserIdsByChannelIdFromDatabase(deps.db, note.channelId);
		for (const followerId of channelFollowerIds) {
			r.add(`homeTimeline:${followerId}`, deps.meta.perUserHomeTimelineCacheMax);
			if (note.fileIds.length > 0) {
				r.add(`homeTimelineWithFiles:${followerId}`, deps.meta.perUserHomeTimelineCacheMax / 2);
			}
		}
	} else {
		const followings = (await listFollowersForNoteDeliveryForRequest(deps.db, user.id)).filter(
			(follower) => follower.followerHost == null && !follower.isFollowerHibernated,
		);
		const visibleUserIdSet = new Set(note.visibleUserIds);

		for (const following of followings) {
			if (note.visibility === 'specified' && !visibleUserIdSet.has(following.followerId)) {
				continue;
			}
			if (isReply(note, following.followerId) && !following.withReplies) {
				continue;
			}

			r.add(`homeTimeline:${following.followerId}`, deps.meta.perUserHomeTimelineCacheMax);
			if (note.fileIds.length > 0) {
				r.add(`homeTimelineWithFiles:${following.followerId}`, deps.meta.perUserHomeTimelineCacheMax / 2);
			}
		}

		if (note.userHost == null) {
			if (note.visibility !== 'specified' || !visibleUserIdSet.has(user.id)) {
				r.add(`homeTimeline:${user.id}`, deps.meta.perUserHomeTimelineCacheMax);
				if (note.fileIds.length > 0) {
					r.add(`homeTimelineWithFiles:${user.id}`, deps.meta.perUserHomeTimelineCacheMax / 2);
				}
			}
		}

		if (isReply(note)) {
			r.add(
				`userTimelineWithReplies:${user.id}`,
				note.userHost == null
					? deps.meta.perLocalUserUserTimelineCacheMax
					: deps.meta.perRemoteUserUserTimelineCacheMax,
			);
			if (note.visibility === 'public' && note.userHost == null) {
				r.add('localTimelineWithReplies', 300);
				if (note.replyUserHost == null) {
					r.add(`localTimelineWithReplyTo:${note.replyUserId}`, 300 / 10);
				}
			}
		} else {
			r.add(
				`userTimeline:${user.id}`,
				note.userHost == null
					? deps.meta.perLocalUserUserTimelineCacheMax
					: deps.meta.perRemoteUserUserTimelineCacheMax,
			);
			if (note.fileIds.length > 0) {
				r.add(
					`userTimelineWithFiles:${user.id}`,
					note.userHost == null
						? deps.meta.perLocalUserUserTimelineCacheMax / 2
						: deps.meta.perRemoteUserUserTimelineCacheMax / 2,
				);
			}
			if (note.visibility === 'public' && note.userHost == null) {
				r.add('localTimeline', 1000);
				if (note.fileIds.length > 0) {
					r.add('localTimelineWithFiles', 500);
				}
			}
		}
	}

	await r.flush(deps.redisForTimelines);
}

export async function createNote(
	deps: NoteCreationDependencies,
	user: MiUser,
	data: CreateNoteData,
	silent = false,
	persist: (insert: (db: MiDrizzleDatabase) => Promise<PersistedNote>) => Promise<PersistedNote> = (insert) =>
		insert(deps.db),
	options: {
		reservation?: NotePostProcessingReservation;
		signal?: AbortSignal;
		/** 保存後の反映に失敗しても、例外を投げずに保存した投稿を返す。失敗はログに残す。 */
		deferFailedEffects?: boolean;
	} = {},
): Promise<MiNote> {
	if (data.reply && data.channel && data.reply.channelId !== data.channel.id) {
		data.channel = data.reply.channelId ? await fetchChannelByIdFromDatabase(deps.db, data.reply.channelId) : null;
	}
	if (data.reply && data.channel == null && data.reply.channelId) {
		data.channel = await fetchChannelByIdFromDatabase(deps.db, data.reply.channelId);
	}

	if (data.channel != null) {
		data.visibility = 'public';
		data.visibleUsers = [];
		data.localOnly = true;
	}

	// ロールポリシーはこの関数内で2箇所 (canPublicNote / mentionLimit) から参照するため1回だけ解決する。
	const policies = await fetchRolePolicies(deps, user);

	if (data.visibility === 'public' && data.channel == null) {
		if (isKeywordIncluded(data.cw ?? data.text ?? '', deps.meta.sensitiveWords) || policies.canPublicNote === false) {
			data.visibility = 'home';
		}
	}

	if (
		isKeywordIncluded(
			concatNoteContentsForKeyWordCheck(
				omitUndefined({ cw: data.cw, text: data.text, pollChoices: data.poll?.choices }),
			),
			deps.meta.prohibitedWords,
		)
	) {
		throw new IdentifiableError('689ee33f-f97c-479a-ac49-1b9f8140af99', 'Note contains prohibited words');
	}

	const inSilencedInstance = isSilencedHost(deps.meta.silencedHosts, user.host);
	if (data.visibility === 'public' && inSilencedInstance && user.host !== null) {
		data.visibility = 'home';
	}

	if (data.renote) {
		switch (data.renote.visibility) {
			case 'public':
				break;
			case 'home':
				if (data.visibility === 'public') {
					data.visibility = 'home';
				}
				break;
			case 'followers':
				if (data.renote.userId !== user.id) {
					throw new Error('Renote target is not public or home');
				}
				if (data.visibility === 'public' || data.visibility === 'home') {
					data.visibility = 'followers';
				}
				break;
			case 'specified':
				throw new Error('Renote target is not public or home');
		}
	}

	if (isRenoteData(data) && !isQuoteData(data)) {
		if (data.renote.userHost === null && data.renote.userId !== user.id) {
			const blocked = await blockingExistsInDatabase(deps.db, data.renote.userId, user.id);
			if (blocked) {
				throw new Error('blocked');
			}
		}
	}

	// リプライは返信対象より広い公開範囲になれない。
	// 特に followers 宛てへのリプライを home のまま通すと、フォロワー限定投稿にぶら下がったスレッドが
	// プロフィール・ローカルタイムラインから第三者に見えてしまう。
	// specified (ダイレクト) 宛ては notes/create 側で公開範囲不一致を先に弾いており、
	// ここで specified へ落とすと宛先の無いノートを作ってしまうので触らない。
	if (data.reply) {
		if (data.reply.visibility === 'home' && data.visibility === 'public') {
			data.visibility = 'home';
		} else if (data.reply.visibility === 'followers' && (data.visibility === 'public' || data.visibility === 'home')) {
			data.visibility = 'followers';
		}
	}

	if (data.renote && data.renote.localOnly && data.channel == null) {
		data.localOnly = true;
	}
	if (data.reply && data.reply.localOnly && data.channel == null) {
		data.localOnly = true;
	}

	if (data.text) {
		if (data.text.length > DB_MAX_NOTE_TEXT_LENGTH) {
			data.text = data.text.slice(0, DB_MAX_NOTE_TEXT_LENGTH);
		}
		data.text = data.text.trim();
		if (data.text === '') {
			data.text = null;
		}
	} else {
		data.text = null;
	}

	// リモートの summary は長さの保証が無く、そのままだと varchar(512) の挿入で落ちて
	// inbox ジョブが再試行され続ける。text と同じく列長で切る。
	if (data.cw != null && data.cw.length > DB_MAX_NOTE_CW_LENGTH) {
		data.cw = data.cw.slice(0, DB_MAX_NOTE_CW_LENGTH);
	}

	let tags = data.apHashtags;
	let emojis = data.apEmojis;
	let mentionedUsers: MiUser[] | null | undefined = data.apMentions;

	if (!tags || !emojis || !mentionedUsers) {
		const tokens = data.text ? parseMfmCached(data.text) : [];
		const cwTokens = data.cw ? mfm.parse(data.cw) : [];
		const choiceTokens = data.poll?.choices ? concat(data.poll.choices.map((c) => mfm.parse(c))) : [];
		const combined = tokens.concat(cwTokens).concat(choiceTokens);

		tags = data.apHashtags ?? extractHashtags(combined);
		emojis = data.apEmojis ?? extractCustomEmojisFromMfm(combined);
		mentionedUsers = data.apMentions ?? (await extractMentionedUsers(deps, user, combined));
	}

	if (isMediaSilencedHost(deps.meta.mediaSilencedHosts, user.host)) {
		emojis = [];
	}

	tags = tags.filter((tag) => Array.from(tag).length <= 128).splice(0, 32);

	const resolvedApMentionUserIds = new Set((data.apMentions ?? []).map((user) => user.id));
	const finalMentionedUsers: MiUser[] = mentionedUsers ?? [];
	const finalMentionedUserIds = new Set(finalMentionedUsers.map((user) => user.id));
	let replyUserForVisibility: MiUser | null = null;

	if (data.reply && user.id !== data.reply.userId && !finalMentionedUserIds.has(data.reply.userId)) {
		replyUserForVisibility = await fetchUserByIdOrFailFromDatabase(deps.db, data.reply.userId);
		finalMentionedUsers.push(replyUserForVisibility);
		finalMentionedUserIds.add(replyUserForVisibility.id);
	}

	if (data.visibility === 'specified') {
		if (data.visibleUsers == null) {
			throw new Error('invalid param');
		}
		const visibleUserIds = new Set(data.visibleUsers.map((user) => user.id));
		if (data.reply && !visibleUserIds.has(data.reply.userId)) {
			const replyUser = replyUserForVisibility ?? (await fetchUserByIdOrFailFromDatabase(deps.db, data.reply.userId));
			data.visibleUsers.push(replyUser);
			visibleUserIds.add(replyUser.id);
		}
	}

	const countedMentionUserIds = new Set(finalMentionedUserIds);
	if (data.visibility === 'specified') {
		for (const visibleUser of data.visibleUsers ?? []) {
			countedMentionUserIds.add(visibleUser.id);
		}
	}
	const effectiveMentionCount =
		data.apMentionRawCount == null
			? countedMentionUserIds.size
			: data.apMentionRawCount +
				Array.from(countedMentionUserIds).filter((userId) => !resolvedApMentionUserIds.has(userId)).length;
	if (effectiveMentionCount > 0 && effectiveMentionCount > policies.mentionLimit) {
		throw new IdentifiableError('9f466dab-c856-48cd-9e65-ff90ff750580', 'Note contains too many mentions');
	}

	options.signal?.throwIfAborted();
	const persisted = await persist((db) => insertNote(deps, user, data, tags, emojis, finalMentionedUsers, silent, db));
	const awaited = persisted.outboxJobs.filter((job) => job.data.stage === 'fanout' || job.data.stage === 'antennas');
	const deferred = persisted.outboxJobs.filter((job) => job.data.stage !== 'fanout' && job.data.stage !== 'antennas');
	const context: NotePostCreateContext = {
		note: persisted.note,
		user,
		data,
		tags,
		mentionedUsers: finalMentionedUsers,
		silent,
		antennasVersion: persisted.antennasVersion,
	};
	const analytics: NoteAnalyticsEvent = {
		note: {
			id: persisted.note.id,
			userId: persisted.note.userId,
			userHost: persisted.note.userHost,
			visibility: persisted.note.visibility,
			replyId: persisted.note.replyId,
			renoteId: persisted.note.renoteId,
			fileIds: persisted.note.fileIds,
		},
		userHost: user.host,
		tags,
		silent,
		featuredRenote:
			data.renote != null && data.renote.userId !== user.id && !user.isBot
				? {
						id: data.renote.id,
						userId: data.renote.userId,
						userHost: data.renote.userHost,
						visibility: data.renote.visibility,
						replyId: data.renote.replyId,
						channelId: data.renote.channelId,
					}
				: null,
	};
	if (options.reservation) {
		let requiredComplete = false;
		try {
			requiredComplete = await runNotePostCreateBatch(deps, awaited, true, context, options.deferFailedEffects);
		} finally {
			// 保存済み作成イベントは一度だけ試行し、未完了の必須効果は outbox の回復へ残す。
			options.reservation.submit(deferredNotePostCreateTask(deps, requiredComplete ? deferred : [], analytics));
		}
	} else {
		await runNoteAnalytics(deps, analytics);
		// 必須の段を確認できなければ、残りの段も outbox の回復へ残す。
		if (await runNotePostCreateBatch(deps, awaited, true, context, options.deferFailedEffects)) {
			await runNotePostCreateBatch(deps, deferred, false, context);
		}
	}

	return persisted.note;
}

export type RemoteNoteEditData = {
	text: string | null;
	cw: string | null;
	files: MiDriveFile[];
	apMentions: MiUser[];
	/** 解決できなかった分も含めた、編集後のメンションの数 (上限の判定に使う)。 */
	apMentionRawCount: number;
	apHashtags: string[];
	apEmojis: string[];
};

export type RemoteNoteEditValues = Pick<
	MiNote,
	| 'text'
	| 'cw'
	| 'visibility'
	| 'fileIds'
	| 'attachedFileTypes'
	| 'emojis'
	| 'tags'
	| 'mentions'
	| 'mentionedRemoteUsers'
>;

/**
 * リモートで編集されたノートの、書き換える列を作る。作成と同じ規則 (長さ・センシティブワード・禁止ワード・メンションの上限・
 * サイレンス) を当てる。禁止ワードとメンションの上限にかかる編集は IdentifiableError を投げる (呼び出し元は編集を捨てる)。
 * 公開範囲は広げない (センシティブワードなどで public を home に下げることだけする)。
 * followers / specified のノートはメンションを書き換えない。メンションされた利用者はそのノートを見られるので、
 * 編集で足すと見られる人を後から増やせてしまう。
 */
export async function prepareRemoteNoteEdit(
	deps: NoteCreationDependencies,
	user: MiUser,
	existing: MiNote,
	data: RemoteNoteEditData,
): Promise<RemoteNoteEditValues> {
	let text = data.text == null ? null : data.text.slice(0, DB_MAX_NOTE_TEXT_LENGTH).trim();
	if (text === '') {
		text = null;
	}
	const cw = data.cw == null ? null : data.cw.slice(0, DB_MAX_NOTE_CW_LENGTH);

	if (isKeywordIncluded(concatNoteContentsForKeyWordCheck({ cw, text }), deps.meta.prohibitedWords)) {
		throw new IdentifiableError('689ee33f-f97c-479a-ac49-1b9f8140af99', 'Note contains prohibited words');
	}

	const policies = await fetchRolePolicies(deps, user);
	let visibility = existing.visibility;
	if (
		visibility === 'public' &&
		(isKeywordIncluded(cw ?? text ?? '', deps.meta.sensitiveWords) ||
			policies.canPublicNote === false ||
			isSilencedHost(deps.meta.silencedHosts, user.host))
	) {
		visibility = 'home';
	}

	let mentions = existing.mentions;
	let mentionedRemoteUsers = existing.mentionedRemoteUsers;
	if (existing.visibility === 'public' || existing.visibility === 'home') {
		const mentionedUsers = [...data.apMentions];
		let mentionCount = data.apMentionRawCount;
		// 作成時と同じく、返信先の投稿者はメンションに含める。
		if (
			existing.replyUserId != null &&
			existing.replyUserId !== user.id &&
			!mentionedUsers.some((mentioned) => mentioned.id === existing.replyUserId)
		) {
			const replyUser = await fetchUserByIdFromDatabase(deps.db, existing.replyUserId);
			if (replyUser != null) {
				mentionedUsers.push(replyUser);
				mentionCount++;
			}
		}
		if (mentionCount > 0 && mentionCount > policies.mentionLimit) {
			throw new IdentifiableError('9f466dab-c856-48cd-9e65-ff90ff750580', 'Note contains too many mentions');
		}
		mentions = mentionedUsers.map((mentioned) => mentioned.id);
		mentionedRemoteUsers =
			mentionedUsers.length > 0 ? await serializeMentionedRemoteUsers(deps.db, mentionedUsers) : '[]';
	}

	return {
		text,
		cw,
		visibility,
		fileIds: data.files.map((file) => file.id),
		attachedFileTypes: data.files.map((file) => file.type),
		emojis: isMediaSilencedHost(deps.meta.mediaSilencedHosts, user.host) ? [] : data.apEmojis,
		tags: data.apHashtags
			.filter((tag) => Array.from(tag).length <= 128)
			.slice(0, 32)
			.map((tag) => normalizeForSearch(tag)),
		mentions,
		mentionedRemoteUsers,
	};
}

/**
 * ローカルの利用者の投稿 (API と予約投稿) を作る。エラーは同じ投稿の再送や失敗の通知につながるので、保存後の反映の
 * 失敗は outbox の回復に任せる。連合の受信は createNote を直接呼び、反映の失敗を受信ジョブの再試行に任せる。
 */
export async function fetchAndCreateNote(
	deps: NoteCreationDependencies,
	user: MiUser,
	data: {
		createdAt: Date;
		replyId: string | null;
		renoteId: string | null;
		fileIds: string[];
		text: string | null;
		cw: string | null;
		visibility: MiNote['visibility'];
		visibleUserIds: string[];
		channelId: string | null;
		localOnly: boolean;
		reactionAcceptance: MiNote['reactionAcceptance'];
		poll: IPoll | null;
		apMentions?: MiUser[] | null;
		apHashtags?: string[] | null;
		apEmojis?: string[] | null;
	},
	persist?: Parameters<typeof createNote>[4],
	options: Omit<NonNullable<Parameters<typeof createNote>[5]>, 'deferFailedEffects'> = {},
): Promise<MiNote> {
	const visibleUsers =
		data.visibleUserIds.length > 0
			? await listUsersByIdsFromDatabase(deps.db, data.visibleUserIds, { includeSuspended: true })
			: [];

	let files: MiDriveFile[] = [];
	if (data.fileIds.length > 0) {
		const found = await listDriveFilesByIdsFromDatabase(deps.db, data.fileIds);
		const map = new Map(found.filter((f) => f.userId === user.id).map((f) => [f.id, f]));
		files = data.fileIds.map((id) => map.get(id)).filter((f): f is MiDriveFile => f != null);
		if (files.length !== data.fileIds.length) {
			throw new IdentifiableError('b6992544-63e7-67f0-fa7f-32444b1b5306', 'Some files are not found.');
		}
	}

	let renote: MiNote | null = null;
	if (data.renoteId != null) {
		renote = await fetchNoteByIdFromDatabase(deps.db, data.renoteId);
		if (renote == null) {
			throw new IdentifiableError('b5c90186-4ab0-49c8-9bba-a1f76c282ba4', 'No such renote target.');
		}
		if (isRenote(renote) && !isQuote(renote)) {
			throw new IdentifiableError('fd4cc33e-2a37-48dd-99cc-9b806eb2031a', 'You can not Renote a pure Renote.');
		}

		if (renote.userId !== user.id) {
			const blocked = await blockingExistsInDatabase(deps.db, renote.userId, user.id);
			if (blocked) {
				throw new IdentifiableError('b390d7e1-8a5e-46ed-b625-06271cafd3d3', 'You have been blocked by this user.');
			}
		}

		if ((renote.visibility === 'followers' && renote.userId !== user.id) || renote.visibility === 'specified') {
			throw new IdentifiableError(
				'be9529e9-fe72-4de0-ae43-0b363c4938af',
				'You can not Renote due to target visibility.',
			);
		}

		if (renote.channelId && renote.channelId !== data.channelId) {
			const renoteChannel = await fetchChannelByIdFromDatabase(deps.db, renote.channelId);
			if (renoteChannel == null) {
				throw new IdentifiableError('b1653923-5453-4edc-b786-7c4f39bb0bbb', 'No such channel.');
			}
			if (!renoteChannel.allowRenoteToExternal) {
				throw new IdentifiableError('33510210-8452-094c-6227-4a6c05d99f00', 'Cannot renote outside of channel.');
			}
		}
	}

	let reply: MiNote | null = null;
	if (data.replyId != null) {
		reply = await fetchNoteByIdFromDatabase(deps.db, data.replyId);
		if (reply == null) {
			throw new IdentifiableError('749ee0f6-d3da-459a-bf02-282e2da4292c', 'No such reply target.');
		}
		if (isRenote(reply) && !isQuote(reply)) {
			throw new IdentifiableError('3ac74a84-8fd5-4bb0-870f-01804f82ce15', 'You can not reply to a pure Renote.');
		}
		if (!(await isVisibleForMe(deps, reply, user.id))) {
			throw new IdentifiableError('b98980fa-3780-406c-a935-b6d0eeee10d1', 'You cannot reply to an invisible Note.');
		}
		if (reply.visibility === 'specified' && data.visibility !== 'specified') {
			throw new IdentifiableError(
				'ed940410-535c-4d5e-bfa3-af798671e93c',
				'You cannot reply to a specified visibility note with extended visibility.',
			);
		}

		if (reply.userId !== user.id) {
			const blocked = await blockingExistsInDatabase(deps.db, reply.userId, user.id);
			if (blocked) {
				throw new IdentifiableError('b390d7e1-8a5e-46ed-b625-06271cafd3d3', 'You have been blocked by this user.');
			}
		}
	}

	if (data.poll && data.poll.expiresAt != null && data.poll.expiresAt.getTime() < Date.now()) {
		throw new IdentifiableError('04da457d-b083-4055-9082-955525eda5a5', 'Poll is already expired.');
	}

	let channel: MiChannel | null = null;
	if (data.channelId != null) {
		channel = await fetchChannelByIdFromDatabase(deps.db, data.channelId);
		if (channel == null || channel.isArchived) {
			throw new IdentifiableError('b1653923-5453-4edc-b786-7c4f39bb0bbb', 'No such channel.');
		}
	}

	return await createNote(
		deps,
		user,
		omitUndefined({
			createdAt: data.createdAt,
			files,
			poll: data.poll,
			text: data.text,
			reply,
			renote,
			cw: data.cw,
			localOnly: data.localOnly,
			reactionAcceptance: data.reactionAcceptance,
			visibility: data.visibility,
			visibleUsers,
			channel,
			apMentions: data.apMentions,
			apHashtags: data.apHashtags,
			apEmojis: data.apEmojis,
		}),
		false,
		persist,
		{ ...options, deferFailedEffects: true },
	);
}
