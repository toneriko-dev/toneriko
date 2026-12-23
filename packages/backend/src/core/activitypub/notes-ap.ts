/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, randomUUID } from 'node:crypto';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import { ApRequestCreator } from '@/core/activitypub/ap-request.js';
import { shouldOmitOutgoingReplyReference } from '@/core/activitypub/interop/reply.js';
import { queueRetentionOptions } from '@/core/queue/const.js';
import {
	enqueueDbJobInOutbox,
	enqueueOrderedDeliverJobsInOutbox,
	parseBroadcastActivityData,
	publishAfterCommit,
	publishDbOutboxRowEagerly,
	runDbOutboxJobEagerly,
} from '@/core/queue/queue-outbox-store.js';
import { createJsonLd } from '@/core/activitypub/json-ld.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import type { IActivity } from '@/core/activitypub/type.js';
import type { DbQueue, DeliverJobInput, DeliverQueue } from '@/core/queue/queues.js';
import { getDriveFilePublicUrl } from '@/core/drive/drive-file-public-url.js';
import {
	fetchEmojiByNameAndHostFromDatabaseCached,
	fetchEmojisByNamesAndHostsFromDatabaseCached,
} from '@/core/emoji/emoji-store.js';
import {
	fetchNoteByIdFromDatabase,
	listRemoteUsersWhoRenotedOrRepliedNoteFromDatabase,
} from '@/core/note/note-store.js';
import { effectiveVisibility } from '@/core/note/note-visibility.js';
import { fetchPollByNoteIdFromDatabase } from '@/core/note/poll-store.js';
import { listDriveFilesByIdsFromDatabase } from '@/core/drive/drive-file-store.js';
import { listRelaysByStatusFromDatabase, listRelaysByStatusFromDatabaseCached } from '@/core/relay/relay-store.js';
import {
	fetchUserByIdFromDatabase,
	listUsersByIdsFromDatabase,
	listUsersByUrisOrIdsFromDatabase,
} from '@/core/user/user-store.js';
import { fetchUserKeypairFromDatabaseCached } from '@/core/user/user-keypair-store.js';
import {
	followerInboxExistsInDatabase,
	listFollowersForNoteDeliveryForRequest,
	listRemoteFollowerInboxesFromDatabase,
} from '@/core/user/following-store.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { createMfmService } from '@/core/mfm/mfm-service.js';
import type { Config } from '@/config.js';
import { deepClone } from '@/misc/clone.js';
import { parseId } from '@/misc/id/parse-id.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiEmoji } from '@/models/Emoji.js';
import type { IMentionedRemoteUsers, MiNote } from '@/models/Note.js';
import { parseMfmCached } from '@/misc/mfm-parse-cache.js';
import type { MiFollowing } from '@/models/Following.js';
import type { MiUser } from '@/models/User.js';
import type { DbBroadcastActivityData, DbDeliverQuestionUpdateData } from '@/core/queue/types.js';

export type NoteRenderDependencies = {
	config: Pick<Config, 'instance' | 'queues' | 'media'>;
	meta: Pick<MiMeta, 'proxyRemoteFiles'>;
	db: MiDrizzleDatabase;
};

export type NoteApDependencies = NoteRenderDependencies & {
	deliverQueue: DeliverQueue;
};

/** リレー配信 (deliverToRelays) を行う呼び出し元が満たすべき依存。LD 署名の
 * JSON-LD 正規化で remote context の取得があり得るため full HttpRequestService を要求する。 */
export type RelayDeliverDependencies = NoteApDependencies & {
	httpRequestService: HttpRequestService;
};

function isRemoteUser(user: Pick<MiUser, 'host'>): boolean {
	return user.host !== null;
}

function genLocalUserUri(config: Pick<Config, 'instance'>, userId: MiUser['id']): string {
	return `${config.instance.url}/users/${userId}`;
}

export function addActivityContext<T extends Record<string, unknown>>(
	config: Pick<Config, 'instance'>,
	activity: T,
): T & { '@context': typeof CONTEXT; id: string } {
	if (activity['id'] == null) {
		Object.assign(activity, { id: `${config.instance.url}/${randomUUID()}` });
	}
	return { '@context': CONTEXT, ...activity } as T & { '@context': typeof CONTEXT; id: string };
}

function renderMention(
	config: Pick<Config, 'instance'>,
	user: MiUser,
): { type: 'Mention'; href: string; name: string } {
	const href = isRemoteUser(user) ? user.uri! : genLocalUserUri(config, user.id);
	const name = isRemoteUser(user) ? `@${user.username}@${user.host}` : `@${user.username}`;
	return { type: 'Mention', href, name };
}

export function renderEmoji(config: Pick<Config, 'instance'>, emoji: MiEmoji): Record<string, unknown> {
	return {
		id: `${config.instance.url}/emojis/${emoji.name}`,
		type: 'Emoji',
		name: `:${emoji.name}:`,
		updated: emoji.updatedAt != null ? emoji.updatedAt.toISOString() : new Date().toISOString(),
		icon: {
			type: 'Image',
			mediaType: emoji.type ?? 'image/png',
			url: emoji.publicUrl || emoji.originalUrl,
		},
		_misskey_license: {
			freeText: emoji.license,
		},
	};
}

function renderDocument(deps: NoteRenderDependencies, file: MiDriveFile): Record<string, unknown> {
	return {
		type: 'Document',
		mediaType: file.webpublicType ?? file.type,
		url: getDriveFilePublicUrl(file, { config: deps.config as Config, meta: deps.meta as MiMeta }),
		name: file.comment,
		width: file.properties?.width,
		height: file.properties?.height,
		// 受け手が中身を取得せずに登録しても読み込み中の表示を作れるよう、Mastodon と同じく申告する。
		...(file.blurhash == null ? {} : { blurhash: file.blurhash }),
		sensitive: file.isSensitive,
	};
}

export async function renderNote(
	deps: NoteRenderDependencies,
	note: MiNote,
	dive: boolean,
): Promise<Record<string, unknown>> {
	let inReplyTo: string | Record<string, unknown> | null = null;
	if (note.replyId) {
		const inReplyToNote = note.reply ?? (await fetchNoteByIdFromDatabase(deps.db, note.replyId));
		if (inReplyToNote) {
			if (shouldOmitOutgoingReplyReference(note, inReplyToNote)) {
				inReplyTo = null;
			} else if (inReplyToNote.uri) {
				inReplyTo = inReplyToNote.uri;
			} else if (dive && (inReplyToNote.visibility === 'public' || inReplyToNote.visibility === 'home')) {
				inReplyTo = await renderNote(deps, inReplyToNote, false);
			} else {
				// 返信の宛先が返信元を閲覧できるとは限らないため、非公開の本文は埋め込まない。
				inReplyTo = `${deps.config.instance.url}/notes/${inReplyToNote.id}`;
			}
		}
	}

	let quote: string | undefined;
	if (note.renoteId) {
		const renoteNote = note.renote ?? (await fetchNoteByIdFromDatabase(deps.db, note.renoteId));
		if (renoteNote) {
			quote = renoteNote.uri ?? `${deps.config.instance.url}/notes/${renoteNote.id}`;
		}
	}

	const attributedTo = genLocalUserUri(deps.config, note.userId);

	const mentionedRemoteUserUris: string[] = (JSON.parse(note.mentionedRemoteUsers) as IMentionedRemoteUsers).map(
		(u) => u.uri,
	);
	const visibleRemoteUserUris =
		note.visibility === 'specified'
			? (await listUsersByIdsFromDatabase(deps.db, note.visibleUserIds, { includeSuspended: true }))
					.filter((user): user is MiUser & { uri: string } => user.host != null && user.uri != null)
					.map((user) => user.uri)
			: [];

	const mentionedUsers =
		note.mentions.length > 0
			? await listUsersByIdsFromDatabase(deps.db, note.mentions, { includeSuspended: true })
			: [];

	const hashtagTags = note.tags.map((tag) => ({
		type: 'Hashtag' as const,
		href: `${deps.config.instance.url}/tags/${encodeURIComponent(tag)}`,
		name: `#${tag}`,
	}));

	const mentionTags = mentionedUsers.map((u) => renderMention(deps.config, u));

	const files = note.fileIds.length > 0 ? await listDriveFilesByIdsFromDatabase(deps.db, note.fileIds) : [];
	const fileById = new Map(files.map((file) => [file.id, file]));
	const orderedFiles = note.fileIds.map((id) => fileById.get(id)).filter((f): f is MiDriveFile => f != null);

	const poll = note.hasPoll ? await fetchPollByNoteIdFromDatabase(deps.db, note.id) : null;

	const summary = note.cw === '' ? '​' : (note.cw ?? undefined);

	const mfmService = createMfmService(deps.config as Config);
	const parsed = note.text ? parseMfmCached(note.text) : [];
	const extraHtml =
		quote != null ? `<br><br><span class="quote-inline">RE: <a href="${quote}">${quote}</a></span>` : null;
	const noMisskeyContent =
		extraHtml == null &&
		parsed.every((n) => ['text', 'unicodeEmoji', 'emojiCode', 'mention', 'hashtag', 'url'].includes(n.type));
	const content = mfmService.toHtml(parsed, JSON.parse(note.mentionedRemoteUsers), extraHtml);

	const emojiRows = (
		await fetchEmojisByNamesAndHostsFromDatabaseCached(
			deps.db,
			note.emojis.map((name) => ({ name, host: null })),
		)
	).filter((e): e is MiEmoji => e != null && !e.localOnly);
	const apemojis = emojiRows.map((e) => renderEmoji(deps.config, e));

	const tag = [...hashtagTags, ...mentionTags, ...apemojis];

	const Public = 'https://www.w3.org/ns/activitystreams#Public';
	const followers = `${attributedTo}/followers`;
	let to: string[];
	let cc: string[];
	switch (note.visibility) {
		case 'public':
			to = [Public];
			cc = [followers, ...mentionedRemoteUserUris];
			break;
		case 'home':
			to = [followers];
			cc = [Public, ...mentionedRemoteUserUris];
			break;
		case 'followers':
			to = [followers];
			cc = mentionedRemoteUserUris;
			break;
		default:
			to = visibleRemoteUserUris;
			cc = [];
			break;
	}

	const asPoll = poll
		? {
				type: 'Question',
				// リレー向けに複製して署名すると、Date は空のオブジェクトになる。
				[poll.expiresAt && poll.expiresAt < new Date() ? 'closed' : 'endTime']: poll.expiresAt?.toISOString() ?? null,
				[poll.multiple ? 'anyOf' : 'oneOf']: poll.choices.map((text, i) => ({
					type: 'Note',
					name: text,
					replies: { type: 'Collection', totalItems: poll.votes[i] },
				})),
			}
		: {};

	return {
		id: `${deps.config.instance.url}/notes/${note.id}`,
		type: 'Note',
		attributedTo,
		summary,
		content: content ?? undefined,
		...(noMisskeyContent
			? {}
			: {
					_misskey_content: note.text ?? '',
					source: { content: note.text ?? '', mediaType: 'text/x.misskeymarkdown' },
				}),
		_misskey_quote: quote,
		quoteUrl: quote,
		published: parseId(note.id).date.toISOString(),
		to,
		cc,
		inReplyTo,
		attachment: orderedFiles.map((f) => renderDocument(deps, f)),
		sensitive: note.cw != null || orderedFiles.some((f) => f.isSensitive),
		tag,
		...asPoll,
	};
}

export function renderCreate(
	config: Pick<Config, 'instance'>,
	object: Record<string, unknown>,
	note: MiNote,
): Record<string, unknown> {
	const activity: Record<string, unknown> = {
		id: `${config.instance.url}/notes/${note.id}/activity`,
		actor: genLocalUserUri(config, note.userId),
		type: 'Create',
		published: parseId(note.id).date.toISOString(),
		object,
	};
	if (object['to']) {
		activity['to'] = object['to'];
	}
	if (object['cc']) {
		activity['cc'] = object['cc'];
	}
	return activity;
}

function renderAnnounce(config: Pick<Config, 'instance'>, object: string, note: MiNote): Record<string, unknown> {
	const attributedTo = genLocalUserUri(config, note.userId);
	const Public = 'https://www.w3.org/ns/activitystreams#Public';
	const followers = `${attributedTo}/followers`;

	let to: string[];
	let cc: string[];
	switch (note.visibility) {
		case 'public':
			to = [Public];
			cc = [followers];
			break;
		case 'home':
			to = [followers];
			cc = [Public];
			break;
		case 'followers':
			to = [followers];
			cc = [];
			break;
		default:
			throw new Error('cannot render non-public note');
	}

	return {
		id: `${config.instance.url}/notes/${note.id}/activity`,
		actor: attributedTo,
		type: 'Announce',
		published: parseId(note.id).date.toISOString(),
		to,
		cc,
		object,
	};
}

export async function renderNoteOrRenoteActivity(
	deps: NoteApDependencies,
	data: { localOnly: boolean; renote: Pick<MiNote, 'id' | 'uri'> | null; isQuote: boolean },
	note: MiNote,
): Promise<Record<string, unknown> | null> {
	if (data.localOnly) {
		return null;
	}

	const content =
		data.renote != null && !data.isQuote
			? renderAnnounce(deps.config, data.renote.uri ?? `${deps.config.instance.url}/notes/${data.renote.id}`, note)
			: renderCreate(deps.config, await renderNote(deps, note, false), note);

	return addActivityContext(deps.config, content);
}

export type ActivityRenderer = () => Promise<Record<string, unknown> | null>;

/**
 * 配送先があるときだけ activity を組み立てる。組み立て (Note の HTML 化や Person の取得) は配送先の数に
 * よらない固定コストで、リモートのフォロワーもリレーも無い投稿では不要になる。
 * 結果はフォロワー向けとリレー向けの配送で共有する。
 */
export function renderOnce(
	render: () => Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
): ActivityRenderer {
	let rendered: Promise<Record<string, unknown> | null> | undefined;
	return () => (rendered ??= Promise.resolve().then(render));
}

export async function deliverNoteActivity(
	deps: NoteApDependencies,
	author: { id: MiUser['id'] },
	render: ActivityRenderer,
	options: {
		directRecipients: Pick<MiUser, 'inbox' | 'sharedInbox'>[];
		deliverToFollowers: boolean;
		jobIdPrefix?: string;
	},
): Promise<void> {
	const followers = options.deliverToFollowers
		? (await listFollowersForNoteDeliveryForRequest(deps.db, author.id)).filter((f) => f.followerHost != null)
		: [];
	await enqueueActivityToInboxes(
		deps,
		author,
		render,
		collectInboxes(followers, options.directRecipients),
		options.jobIdPrefix,
	);
}

/** 配送先の inbox と、それが共有 inbox か。フォロワーの共有 inbox に届く相手へは、個別には送らない。 */
export function collectInboxes(
	followers: Pick<MiFollowing, 'followerInbox' | 'followerSharedInbox'>[],
	directRecipients: Pick<MiUser, 'inbox' | 'sharedInbox'>[],
): Map<string, boolean> {
	const inboxes = new Map<string, boolean>();

	for (const f of followers) {
		const inbox = f.followerSharedInbox ?? f.followerInbox;
		if (inbox == null) {
			continue;
		}
		inboxes.set(inbox, f.followerSharedInbox != null);
	}

	for (const to of directRecipients) {
		if (to.sharedInbox != null && inboxes.has(to.sharedInbox)) {
			continue;
		}
		if (to.inbox == null) {
			continue;
		}
		inboxes.set(to.inbox, false);
	}

	return inboxes;
}

/** 本文の JSON 化と digest の計算は宛先によらないため、一度だけ行う。 */
function createInboxJobs(
	config: Pick<Config, 'queues'>,
	author: { id: MiUser['id'] },
	activity: Record<string, unknown>,
	inboxes: Map<string, boolean>,
): DeliverJobInput[] {
	const contentBody = JSON.stringify(activity);
	const digest = ApRequestCreator.createDigest(contentBody);
	const opts = {
		attempts: config.queues.deliver.maximumAttempts ?? 12,
		backoff: { type: 'custom' as const },
		...queueRetentionOptions(config),
	};
	return Array.from(inboxes.entries(), ([to, isSharedInbox]) => ({
		name: to.replace('https://', '').replace('/inbox', ''),
		data: { user: { id: author.id }, content: contentBody, digest, to, isSharedInbox },
		opts,
	}));
}

/** 再実行しても二重に登録しないよう、宛先ごとに決まるジョブ ID を付ける。 */
function withJobIds(jobs: DeliverJobInput[], jobIdPrefix: string | undefined): DeliverJobInput[] {
	if (jobIdPrefix == null) return jobs;
	return jobs.map((job) => ({
		...job,
		opts: {
			...job.opts,
			jobId: `${jobIdPrefix}-${createHash('sha256').update(job.data.to).digest('hex').slice(0, 24)}`,
		},
	}));
}

async function enqueueActivityToInboxes(
	deps: NoteApDependencies,
	author: { id: MiUser['id'] },
	render: ActivityRenderer,
	inboxes: Map<string, boolean>,
	jobIdPrefix?: string,
): Promise<void> {
	if (inboxes.size === 0) {
		return;
	}
	const activity = await render();
	if (activity == null) {
		return;
	}
	await deps.deliverQueue.addBulk(withJobIds(createInboxJobs(deps.config, author, activity, inboxes), jobIdPrefix));
}

/** 投稿をフォロワーに配る公開範囲か。 */
export function isDeliveredToFollowers(visibility: MiNote['visibility']): boolean {
	return visibility === 'public' || visibility === 'home' || visibility === 'followers';
}

/** 投稿をリレーに配る公開範囲か。 */
export function isDeliveredToRelays(visibility: MiNote['visibility']): boolean {
	return visibility === 'public';
}

/**
 * 元の投稿を消す transaction で、組み立て済みの activity を配る予定を、その時点の宛先と一緒に保存する。
 * 配るまでにフォロワーやリレーが変わっても、投稿を受け取った相手に届く。宛先は、投稿を配ったときと同じ公開範囲で決める。
 */
export async function enqueueActivityBroadcastInOutbox(
	db: MiDrizzleDatabase,
	broadcast: {
		user: { id: MiUser['id'] };
		activity: Record<string, unknown>;
		/** relays は、フォロワーには別の配送で届ける活動に使う。 */
		visibility: MiNote['visibility'] | 'relays';
		directRecipients: Pick<MiUser, 'inbox' | 'sharedInbox'>[];
		/** 指定すると、値が同じ活動を、宛先ごとに登録した順で届ける。 */
		orderingGroup?: string;
	},
): Promise<string> {
	const { visibility } = broadcast;
	const followers =
		visibility !== 'relays' && isDeliveredToFollowers(visibility)
			? await listRemoteFollowerInboxesFromDatabase(db, broadcast.user.id)
			: [];
	const relays =
		visibility === 'relays' || isDeliveredToRelays(visibility)
			? await listRelaysByStatusFromDatabase(db, 'accepted')
			: [];
	const inboxes = Array.from(collectInboxes(followers, broadcast.directRecipients));
	const data: DbBroadcastActivityData = {
		user: { id: broadcast.user.id },
		activity: broadcast.activity,
		inboxes: inboxes.filter(([, isShared]) => !isShared).map(([inbox]) => inbox),
		sharedInboxes: inboxes.filter(([, isShared]) => isShared).map(([inbox]) => inbox),
		relayInboxes: relays.map((relay) => relay.inbox),
		...(broadcast.orderingGroup == null ? {} : { orderingGroup: broadcast.orderingGroup }),
	};
	return await enqueueDbJobInOutbox(
		db,
		'broadcastActivity',
		data,
		{
			attempts: 12,
			backoff: { type: 'exponential', delay: 1000 },
			removeOnComplete: true,
			removeOnFail: false,
		},
		broadcast.orderingGroup == null ? undefined : { key: broadcast.orderingGroup, subject: null },
	);
}

/** 予定を保存した transaction の確定後に呼ぶ。 */
export function publishActivityBroadcastAfterCommit(deps: RelayDeliverDependencies, outboxId: string): void {
	publishAfterCommit(`activity broadcast ${outboxId}`, async () => {
		await runDbOutboxJobEagerly(deps.db, outboxId, async (db, data) => {
			await handleQueueBroadcastActivity({ ...deps, db }, `outbox-${outboxId}`, data);
		});
	});
}

/** 途中で止まって再実行しても、宛先ごとのジョブ ID が同じなので二重に登録しない。 */
export async function handleQueueBroadcastActivity(
	deps: RelayDeliverDependencies,
	jobId: string,
	value: unknown,
): Promise<void> {
	const data = parseBroadcastActivityData(value);
	if (data == null) throw new Error('Activity broadcast payload is invalid');
	// 送信者が削除済みなら署名できない。アカウントの Delete が、投稿の削除も相手に伝える。
	const user = await fetchUserByIdFromDatabase(deps.db, data.user.id);
	if (user == null || user.host != null) return;

	const inboxes = new Map([
		...data.inboxes.map((inbox) => [inbox, false] as const),
		...data.sharedInboxes.map((inbox) => [inbox, true] as const),
	]);
	if (data.orderingGroup != null) {
		const jobs = [
			...createInboxJobs(deps.config, user, data.activity, inboxes),
			...(await createRelayJobs(deps, user, data.activity, data.relayInboxes)),
		];
		await enqueueOrderedDeliverJobsInOutbox(
			deps.db,
			jobs.map((job) => ({ ...job, data: { ...job.data, skipIfSenderDeleted: true } })),
			data.orderingGroup,
			'inbox',
		);
		return;
	}
	const activity = renderOnce(() => data.activity);
	await enqueueActivityToInboxes(deps, user, activity, inboxes, `broadcast-${jobId}`);
	await enqueueActivityToRelays(
		deps,
		{ id: user.id, host: null },
		activity,
		data.relayInboxes,
		`broadcast-relay-${jobId}`,
	);
}

export async function resolveRemoteRecipient(deps: NoteApDependencies, userId: MiUser['id']): Promise<MiUser | null> {
	const u = await fetchUserByIdFromDatabase(deps.db, userId);
	if (u == null || !isRemoteUser(u)) {
		return null;
	}
	return u;
}

function renderTombstone(id: string): Record<string, unknown> {
	return { id, type: 'Tombstone' };
}

function renderDeleteActivity(
	config: Pick<Config, 'instance'>,
	object: Record<string, unknown> | string,
	user: { id: MiUser['id'] },
): Record<string, unknown> {
	return {
		type: 'Delete',
		actor: genLocalUserUri(config, user.id),
		object,
		published: new Date().toISOString(),
	};
}

export function renderUndoActivity(
	config: Pick<Config, 'instance'>,
	object: string | Record<string, unknown>,
	user: { id: MiUser['id'] },
): Record<string, unknown> {
	const id =
		typeof object !== 'string' && typeof object['id'] === 'string' && object['id'].startsWith(config.instance.url)
			? `${object['id']}/undo`
			: undefined;
	return {
		type: 'Undo',
		...(id ? { id } : {}),
		actor: genLocalUserUri(config, user.id),
		object,
		published: new Date().toISOString(),
	};
}

export async function renderLike(
	deps: NoteApDependencies,
	noteReaction: { id: string; userId: MiUser['id']; reaction: string },
	note: { uri: string | null; id: MiNote['id'] },
): Promise<Record<string, unknown>> {
	const reaction = noteReaction.reaction;

	const object: Record<string, unknown> = {
		type: 'Like',
		id: `${deps.config.instance.url}/likes/${noteReaction.id}`,
		actor: `${deps.config.instance.url}/users/${noteReaction.userId}`,
		object: note.uri ? note.uri : `${deps.config.instance.url}/notes/${note.id}`,
		content: reaction,
		_misskey_reaction: reaction,
	};

	if (reaction.startsWith(':')) {
		const name = reaction.replaceAll(':', '');
		const emoji = await fetchEmojiByNameAndHostFromDatabaseCached(deps.db, name, null);
		if (emoji != null && !emoji.localOnly) {
			object['tag'] = [renderEmoji(deps.config, emoji)];
		}
	}

	return object;
}

export async function renderNoteDeleteOrUndoAnnounceActivity(
	deps: NoteApDependencies,
	note: MiNote,
	user: { id: MiUser['id'] },
): Promise<Record<string, unknown>> {
	let renote: MiNote | null = null;
	if (note.renoteId != null) {
		const isQuote =
			note.text != null || note.replyId != null || note.cw != null || note.hasPoll || note.fileIds.length > 0;
		if (!isQuote) {
			renote = await fetchNoteByIdFromDatabase(deps.db, note.renoteId);
		}
	}

	const content =
		renote != null
			? renderUndoActivity(
					deps.config,
					renderAnnounce(deps.config, renote.uri ?? `${deps.config.instance.url}/notes/${renote.id}`, note),
					user,
				)
			: renderDeleteActivity(deps.config, renderTombstone(`${deps.config.instance.url}/notes/${note.id}`), user);

	return addActivityContext(deps.config, content);
}

/**
 * フォロワーかどうかによらず投稿を配った相手と、返信・リノートした相手。
 * 指定投稿は、メンションではなく、指定した宛先に配る。
 */
export async function resolveMentionedAndInvolvedRemoteUsers(
	deps: NoteApDependencies,
	note: MiNote,
): Promise<MiUser[]> {
	const mentionUris =
		note.visibility === 'specified'
			? []
			: (JSON.parse(note.mentionedRemoteUsers) as IMentionedRemoteUsers).map((x) => x.uri);
	const byUriOrId = await listUsersByUrisOrIdsFromDatabase(deps.db, {
		uris: mentionUris,
		ids: [...note.visibleUserIds, note.replyUserId, note.renoteUserId].filter((id) => id != null),
	});
	const renotedOrReplied = await listRemoteUsersWhoRenotedOrRepliedNoteFromDatabase(deps.db, note.id);

	// 先に現れた方を残して id で重複を除く。findIndex で除くと件数の 2 乗になる。
	const byId = new Map<MiUser['id'], MiUser>();
	for (const user of [...byUriOrId, ...renotedOrReplied]) {
		if (!byId.has(user.id)) byId.set(user.id, user);
	}
	return [...byId.values()];
}

export function renderUpdate(
	config: Pick<Config, 'instance'>,
	object: string | Record<string, unknown>,
	user: { id: MiUser['id'] },
): Record<string, unknown> {
	return {
		id: `${config.instance.url}/users/${user.id}#updates/${Date.now()}`,
		actor: genLocalUserUri(config, user.id),
		type: 'Update',
		to: ['https://www.w3.org/ns/activitystreams#Public'],
		object,
		published: new Date().toISOString(),
	};
}

export function renderVote(
	config: Pick<Config, 'instance'>,
	user: { id: MiUser['id'] },
	vote: { id: string; choice: number },
	note: { uri: string | null },
	poll: { choices: string[] },
	pollOwner: { uri: string },
): Record<string, unknown> {
	return {
		id: `${config.instance.url}/users/${user.id}#votes/${vote.id}/activity`,
		actor: genLocalUserUri(config, user.id),
		type: 'Create',
		to: [pollOwner.uri],
		published: new Date().toISOString(),
		object: {
			id: `${config.instance.url}/users/${user.id}#votes/${vote.id}`,
			type: 'Note',
			attributedTo: genLocalUserUri(config, user.id),
			to: [pollOwner.uri],
			inReplyTo: note.uri,
			name: poll.choices[vote.choice],
		},
	};
}

/**
 * アンケートの結果を相手のサーバーに届ける予定を、投票と同じ transaction で保存する。連合しない投稿なら null。
 * 票数と宛先は実行するときに読むので、実行前に続けて投票されても、最新の結果を 1 回だけ送る。
 */
export async function enqueueQuestionUpdateInOutbox(
	db: MiDrizzleDatabase,
	config: Pick<Config, 'instance'>,
	note: Pick<MiNote, 'id' | 'userHost' | 'localOnly'>,
): Promise<string | null> {
	if (note.userHost != null || note.localOnly) return null;
	return await enqueueDbJobInOutbox(
		db,
		'deliverQuestionUpdate',
		{ noteId: note.id },
		{
			attempts: 12,
			backoff: { type: 'exponential', delay: 1000 },
			removeOnComplete: true,
			removeOnFail: false,
		},
		{ key: `questionUpdate:${note.id}`, subject: `${config.instance.url}/notes/${note.id}` },
	);
}

/** 予定を保存した transaction の確定後に呼ぶ。 */
export function publishQuestionUpdateAfterCommit(
	deps: { db: MiDrizzleDatabase; dbQueue: DbQueue },
	outboxId: string,
): void {
	publishAfterCommit(
		`question update ${outboxId}`,
		async () => await publishDbOutboxRowEagerly(deps.db, deps.dbQueue, outboxId),
	);
}

/** 届けてよいアンケート。visibility は、作者の設定を反映した今の公開範囲。 */
type DeliverableQuestion = { note: MiNote; author: MiUser };

async function fetchDeliverableQuestion(
	db: MiDrizzleDatabase,
	noteId: MiNote['id'],
): Promise<DeliverableQuestion | null> {
	const note = await fetchNoteByIdFromDatabase(db, noteId);
	if (note == null || note.localOnly) return null;
	const author = await fetchUserByIdFromDatabase(db, note.userId);
	if (author == null || isRemoteUser(author) || author.isDeleted) return null;
	const visibility = effectiveVisibility(author, note);
	return visibility == null ? null : { note: { ...note, visibility }, author };
}

/**
 * フォロワーとリレーのほかに結果を届ける相手。引用元の作者には、公開か home の投稿のときだけ届ける。
 * フォロワー限定の投稿は、引用されただけでは読めない。
 */
async function listDirectRecipientsOfQuestion(db: MiDrizzleDatabase, note: MiNote): Promise<MiUser[]> {
	const quotedUserId = note.visibility === 'followers' ? null : note.renoteUserId;
	const recipientIds =
		note.visibility === 'specified'
			? note.visibleUserIds
			: [...note.mentions, ...[note.replyUserId, quotedUserId].filter((id) => id != null)];
	return await listUsersByIdsFromDatabase(db, recipientIds, { includeSuspended: true });
}

/** 登録したアンケートの結果を、今も送ってよければ返す。公開の投稿でなければ、宛先に読める相手が残っているかも確かめる。 */
export async function fetchQuestionToSend(
	db: MiDrizzleDatabase,
	to: string,
	{ noteId, toRelay }: { noteId: MiNote['id']; toRelay: boolean },
): Promise<DeliverableQuestion | null> {
	const question = await fetchDeliverableQuestion(db, noteId);
	if (question == null) return null;
	const { note, author } = question;
	if (toRelay) return isDeliveredToRelays(note.visibility) ? question : null;
	if (note.visibility === 'public' || note.visibility === 'home') return question;
	const isFollowerInbox =
		isDeliveredToFollowers(note.visibility) && (await followerInboxExistsInDatabase(db, author.id, to));
	if (isFollowerInbox) return question;
	const recipients = await listDirectRecipientsOfQuestion(db, note);
	return recipients.some(({ inbox, sharedInbox }) => inbox === to || sharedInbox === to) ? question : null;
}

/** 今の票数と公開範囲で組み立てた、アンケートの結果の Update。 */
export async function renderQuestionUpdate(
	deps: NoteRenderDependencies,
	{ note, author }: DeliverableQuestion,
): Promise<Record<string, unknown>> {
	const object = await renderNote(deps, note, false);
	return addActivityContext(deps.config, {
		...renderUpdate(deps.config, object, author),
		to: object['to'],
		cc: object['cc'],
	});
}

/**
 * その時点のアンケートの結果を、投稿を配った相手への配送として登録する。`deps.db` には、予定の行を消す transaction を渡す。
 * 相手は Update に入っている票数をそのまま保存するので、古い結果が後から届かないよう、サーバーごとに順番を守る。
 */
export async function handleQueueDeliverQuestionUpdate(
	deps: RelayDeliverDependencies,
	data: DbDeliverQuestionUpdateData,
): Promise<void> {
	const question = await fetchDeliverableQuestion(deps.db, data.noteId);
	if (question == null) return;
	const { note, author } = question;
	const directRecipients = await listDirectRecipientsOfQuestion(deps.db, note);
	const followers = isDeliveredToFollowers(note.visibility)
		? await listRemoteFollowerInboxesFromDatabase(deps.db, author.id)
		: [];
	const relays = isDeliveredToRelays(note.visibility) ? await listRelaysByStatusFromDatabase(deps.db, 'accepted') : [];
	const inboxes = collectInboxes(followers, directRecipients);
	if (inboxes.size === 0 && relays.length === 0) return;

	const activity = await renderQuestionUpdate(deps, question);
	const relayInboxes = relays.map((relay) => relay.inbox);
	const guard = (jobs: DeliverJobInput[], toRelay: boolean) =>
		jobs.map((job) => ({
			...job,
			data: {
				...job.data,
				skipIfSenderDeleted: true,
				question: { noteId: note.id, visibility: note.visibility, toRelay },
			},
		}));
	await enqueueOrderedDeliverJobsInOutbox(
		deps.db,
		[
			...guard(createInboxJobs(deps.config, author, activity, inboxes), false),
			...guard(await createRelayJobs(deps, author, activity, relayInboxes), true),
		],
		`questionUpdateDelivery:${note.id}`,
	);
}

async function attachLdSignature(
	deps: Pick<RelayDeliverDependencies, 'db' | 'config' | 'httpRequestService'>,
	activity: Record<string, unknown>,
	user: { id: MiUser['id'] },
): Promise<Record<string, unknown>> {
	const keypair = await fetchUserKeypairFromDatabaseCached(deps.db, user.id);

	const jsonLd = createJsonLd(deps.httpRequestService);
	return await jsonLd.signRsaSignature2017(
		activity,
		keypair.privateKey,
		`${deps.config.instance.url}/users/${user.id}#main-key`,
	);
}

/** accepted リレーが無ければ、activity の生成と LD 署名を省く。 */
export async function deliverToRelays(
	deps: RelayDeliverDependencies,
	user: { id: MiUser['id']; host: null },
	render: ActivityRenderer,
	jobIdPrefix?: string,
): Promise<void> {
	const relays = await listRelaysByStatusFromDatabaseCached(deps.db, 'accepted');
	await enqueueActivityToRelays(
		deps,
		user,
		render,
		relays.map((relay) => relay.inbox),
		jobIdPrefix,
	);
}

async function createRelayJobs(
	deps: RelayDeliverDependencies,
	user: { id: MiUser['id'] },
	activity: Record<string, unknown>,
	relayInboxes: string[],
): Promise<DeliverJobInput[]> {
	if (relayInboxes.length === 0) return [];
	const copy = deepClone(activity as Parameters<typeof deepClone>[0]) as Record<string, unknown> & { to?: unknown };
	if (!copy.to) {
		copy.to = ['https://www.w3.org/ns/activitystreams#Public'];
	}
	const signed = await attachLdSignature(deps, copy, user);
	return createInboxJobs(deps.config, user, signed, new Map(relayInboxes.map((inbox) => [inbox, false])));
}

async function enqueueActivityToRelays(
	deps: RelayDeliverDependencies,
	user: { id: MiUser['id']; host: null },
	render: ActivityRenderer,
	relayInboxes: string[],
	jobIdPrefix?: string,
): Promise<void> {
	if (relayInboxes.length === 0) {
		return;
	}
	const activity = await render();
	if (activity == null) {
		return;
	}
	await deps.deliverQueue.addBulk(withJobIds(await createRelayJobs(deps, user, activity, relayInboxes), jobIdPrefix));
}
