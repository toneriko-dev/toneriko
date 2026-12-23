/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { endpointMetas as iContracts } from '@/server/rest/contracts/i.js';
import type { ContractErrors } from '../endpoint-contract.js';
import type { Params } from '../validation.js';
import { createPublicKey } from 'node:crypto';
import { toPuny } from '@/misc/to-puny.js';
import type * as Redis from 'ioredis';
import * as mfm from 'mfm-js';
import { MAX_USER_EMOJIS } from '@/const.js';
import { parseUntrustedHtml } from '@/misc/parse-untrusted-html.js';
import type { Config } from '@/config.js';
import { listAvatarDecorationsFromDatabase } from '@/core/avatar-decoration/avatar-decoration-store.js';
import { getDriveFilePublicUrl } from '@/core/drive/drive-file-public-url.js';
import { getIdenticonUrl } from '@/core/drive/identicon-url.js';
import {
	fetchDriveFileByIdAndUserIdFromDatabase,
	fetchDriveFileByIdFromDatabase,
} from '@/core/drive/drive-file-store.js';
import { listLocalEmojisFromDatabase } from '@/core/emoji/emoji-store.js';
import { recordHashtagUsagesInDatabase } from '@/core/hashtag/hashtag-store.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { createMfmService } from '@/core/mfm/mfm-service.js';
import { fetchPageByIdFromDatabase } from '@/core/page/page-store.js';
import { listRolesFromDatabase } from '@/core/role/role-store.js';
import {
	fetchUserProfileByUserIdOrFailFromDatabase,
	lockUserProfileByUserIdInDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import type { UserProfileUpdate } from '@/core/user/user-profile-store.js';
import {
	fetchUserByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	lockUserByIdInDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import type { UserUpdate } from '@/core/user/user-store.js';
import { fetchUserKeypairFromDatabaseCached } from '@/core/user/user-keypair-store.js';
import { genId } from '@/misc/id/gen-id.js';
import { parseId } from '@/misc/id/parse-id.js';
import * as Acct from '@/misc/acct.js';
import { extractCustomEmojisFromMfm } from '@/misc/extract-custom-emojis-from-mfm.js';
import { extractHashtags } from '@/misc/extract-hashtags.js';
import { langmap } from 'misskey-js/langmap.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { z } from 'zod';
import { omitUndefined } from '@/misc/clone.js';
import { misskeyId, uniqueItems } from '@/misc/zod-params.js';
import {
	birthdaySchema,
	descriptionSchema,
	followedMessageSchema,
	locationSchema,
	nameSchema,
	profileFieldNameSchema,
	profileFieldValueSchema,
} from '@/models/User.js';
import { notificationRecieveConfigZodSchema } from '@/models/json-schema/user.js';
import type { MiMeta } from '@/models/entities.js';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiUserKeypair } from '@/models/UserKeypair.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import { createLogger } from '@/logger.js';
import { acceptAllFollowRequests, enqueueAcceptAllFollowRequestsInOutbox, genLocalUserUri } from '../user/following.js';
import type { DbJobMap } from '@/core/queue/types.js';
import {
	enqueueDbJobInOutbox,
	enqueueOrderedDeliverJobsInOutbox,
	publishAfterCommit,
	publishDbOutboxRowEagerly,
} from '@/core/queue/queue-outbox-store.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import { listRemoteFollowerInboxesFromDatabase } from '@/core/user/following-store.js';
import type { IActivity } from '@/core/activitypub/type.js';
import type { DbQueue } from '@/core/queue/queues.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { FollowingDependencies } from '../user/following.js';
import { ApiError } from '../error.js';
import { addActivityContext, collectInboxes, renderEmoji, renderUpdate } from '../../../core/activitypub/notes-ap.js';
import type { NoteApDependencies } from '../../../core/activitypub/notes-ap.js';
import { updateHashtagsRankings } from '@/core/note/note-creation-service.js';
import { isKeywordIncluded } from '@/misc/is-keyword-included.js';
import { fetchRolePolicies, fetchUserRoles, userIsModerator } from '../../../core/role/role-policy.js';
import type { RolePolicyDependencies } from '../../../core/role/role-policy.js';
import { packMeDetailed } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import type { MeDetailedApiResponse } from '../user/user.js';
import { parseApiParams } from '../validation.js';
import { resolveUser } from '../activitypub/ap-person.js';
import type { ApPersonDependencies } from '../activitypub/ap-person.js';

const accountUpdateLogger = createLogger('account-update', 'yellow');

export type AccountUpdateDependencies = RolePolicyDependencies &
	FollowingDependencies &
	UserPackingDependencies &
	NoteApDependencies & {
		httpRequestService: Pick<HttpRequestService, 'getHtml'>;
		/** hashtag ランキング (updateHashtagsRankings) と、プロフィールのリンク確認の世代管理用。 */
		redis: Redis.Redis;
	};

type RenderedPerson = Record<string, unknown> & {
	movedTo?: string;
	alsoKnownAs?: string[];
};

function iUpdateInvalidRegexpError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'Invalid Regular Expression.',
		code: 'INVALID_REGEXP',
		id: '0d786918-10df-41cd-8f33-8dec7d9a89a5',
	});
}
function iUpdateTooManyMutedWordsError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'Too many muted words.',
		code: 'TOO_MANY_MUTED_WORDS',
		id: '010665b1-a211-42d2-bc64-8f6609d79785',
	});
}
function iUpdateNoSuchUserError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such user.',
		code: 'NO_SUCH_USER',
		id: 'fcd2eef9-a9b2-4c4f-8624-038099e90aa5',
	});
}
const muteWordsZodSchema = z.array(z.union([z.array(z.string()), z.string()]));

export const iUpdateParamDef = z.object({
	name: nameSchema.nullable().optional(),
	description: descriptionSchema.nullable().optional(),
	followedMessage: followedMessageSchema.nullable().optional(),
	location: locationSchema.nullable().optional(),
	birthday: birthdaySchema.nullable().optional(),
	lang: z.union([z.enum(Object.keys(langmap) as [string, ...string[]]), z.null()]).optional(),
	avatarId: misskeyId().nullable().optional(),
	avatarDecorations: z
		.array(
			z.object({
				id: misskeyId(),
				angle: z.number().min(-0.5).max(0.5).nullable().optional(),
				flipH: z.boolean().nullable().optional(),
				offsetX: z.number().min(-0.25).max(0.25).nullable().optional(),
				offsetY: z.number().min(-0.25).max(0.25).nullable().optional(),
			}),
		)
		.max(16)
		.optional(),
	bannerId: misskeyId().nullable().optional(),
	fields: z
		.array(
			z.object({
				name: profileFieldNameSchema,
				value: profileFieldValueSchema,
			}),
		)
		.min(0)
		.max(16)
		.optional(),
	isLocked: z.boolean().optional(),
	isExplorable: z.boolean().optional(),
	hideOnlineStatus: z.boolean().optional(),
	publicReactions: z.boolean().optional(),
	carefulBot: z.boolean().optional(),
	autoAcceptFollowed: z.boolean().optional(),
	noCrawle: z.boolean().optional(),
	preventAiLearning: z.boolean().optional(),
	requireSigninToViewContents: z.boolean().optional(),
	makeNotesFollowersOnlyBefore: z.int().nullable().optional(),
	makeNotesHiddenBefore: z.int().nullable().optional(),
	isBot: z.boolean().optional(),
	isCat: z.boolean().optional(),
	injectFeaturedNote: z.boolean().optional(),
	receiveAnnouncementEmail: z.boolean().optional(),
	alwaysMarkNsfw: z.boolean().optional(),
	autoSensitive: z.boolean().optional(),
	followingVisibility: z.enum(['public', 'followers', 'private']).optional(),
	followersVisibility: z.enum(['public', 'followers', 'private']).optional(),
	chatScope: z.enum(['everyone', 'followers', 'following', 'mutual', 'none']).optional(),
	pinnedPageId: misskeyId().nullable().optional(),
	mutedWords: muteWordsZodSchema.optional(),
	hardMutedWords: muteWordsZodSchema.optional(),
	mutedInstances: z.array(z.string()).optional(),
	notificationRecieveConfig: z
		.object({
			note: notificationRecieveConfigZodSchema.optional(),
			follow: notificationRecieveConfigZodSchema.optional(),
			mention: notificationRecieveConfigZodSchema.optional(),
			reply: notificationRecieveConfigZodSchema.optional(),
			renote: notificationRecieveConfigZodSchema.optional(),
			quote: notificationRecieveConfigZodSchema.optional(),
			reaction: notificationRecieveConfigZodSchema.optional(),
			pollEnded: notificationRecieveConfigZodSchema.optional(),
			scheduledNotePosted: notificationRecieveConfigZodSchema.optional(),
			scheduledNotePostFailed: notificationRecieveConfigZodSchema.optional(),
			receiveFollowRequest: notificationRecieveConfigZodSchema.optional(),
			followRequestAccepted: notificationRecieveConfigZodSchema.optional(),
			roleAssigned: notificationRecieveConfigZodSchema.optional(),
			chatRoomInvitationReceived: notificationRecieveConfigZodSchema.optional(),
			app: notificationRecieveConfigZodSchema.optional(),
			test: notificationRecieveConfigZodSchema.optional(),
		})
		.optional(),
	emailNotificationTypes: z.array(z.string()).optional(),
	alsoKnownAs: uniqueItems(z.array(z.string()).max(10)).optional(),
});

function checkMuteWordCount(mutedWords: (string[] | string)[], limit: number): void {
	const count = (arr: (string[] | string)[]) => {
		let length = 0;
		for (const item of arr) {
			if (typeof item === 'string') {
				length += item.length;
			} else if (Array.isArray(item)) {
				for (const subItem of item) {
					length += subItem.length;
				}
			}
		}
		return length;
	};
	if (count(mutedWords) > limit) {
		throw iUpdateTooManyMutedWordsError();
	}
}

function validateMuteWordRegex(mutedWords: (string[] | string)[]): void {
	for (const mutedWord of mutedWords) {
		if (typeof mutedWord !== 'string') {
			continue;
		}

		const regexp = mutedWord.match(/^\/(.+)\/(.*)$/);
		if (!regexp) {
			throw iUpdateInvalidRegexpError();
		}

		try {
			const [, pattern, flags] = regexp;
			if (pattern == null || flags == null) {
				throw iUpdateInvalidRegexpError();
			}
			// 保存前にパターンとフラグの構文だけを検査し、マッチングは行わない。
			void new RegExp(pattern, flags);
		} catch {
			throw iUpdateInvalidRegexpError();
		}
	}
}

function tryRewriteUrl(maybeUrl: string): string {
	const urlSafeRegex =
		/^(?:http[s]?:\/\/.)?(?:www\.)?[-a-zA-Z0-9@%._+~#=]{2,256}\.[a-z]{2,6}\b(?:[-a-zA-Z0-9@:%_+.~#?&/=]*)/;
	try {
		const match = maybeUrl.match(urlSafeRegex);
		if (!match) {
			return maybeUrl;
		}

		const urlPart = match[0];
		const urlPartParsed = new URL(urlPart);
		const restPart = maybeUrl.slice(match[0].length);

		return `<a href="${urlPartParsed.href}" rel="me nofollow noopener" target="_blank">${urlPart}</a>${restPart}`;
	} catch {
		return maybeUrl;
	}
}

export function renderKey(
	config: Pick<Config, 'instance'>,
	user: MiLocalUser,
	key: MiUserKeypair,
	postfix?: string,
): Record<string, unknown> {
	return {
		id: `${config.instance.url}/users/${user.id}${postfix ?? '/publickey'}`,
		type: 'Key',
		owner: genLocalUserUri(config, user.id),
		publicKeyPem: createPublicKey(key.publicKey).export({ type: 'spki', format: 'pem' }),
	};
}

export async function renderPerson(
	deps: AccountUpdateDependencies,
	user: MiLocalUser,
	knownProfile?: MiUserProfile,
): Promise<Record<string, unknown>> {
	const id = genLocalUserUri(deps.config, user.id);
	const isSystem = user.username.includes('.');

	const [avatar, banner, profile, keypair] = await Promise.all([
		user.avatarId ? fetchDriveFileByIdFromDatabase(deps.db, user.avatarId) : Promise.resolve(undefined),
		user.bannerId ? fetchDriveFileByIdFromDatabase(deps.db, user.bannerId) : Promise.resolve(undefined),
		knownProfile ?? fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id),
		fetchUserKeypairFromDatabaseCached(deps.db, user.id),
	]);

	const attachment = profile.fields.map((field) => ({
		type: 'PropertyValue',
		name: field.name,
		value:
			field.value.startsWith('http://') || field.value.startsWith('https://')
				? tryRewriteUrl(field.value)
				: field.value,
	}));

	const localEmojis = user.emojis.length > 0 ? await listLocalEmojisFromDatabase(deps.db) : [];
	const localEmojiByName = new Map(localEmojis.map((e) => [e.name, e]));
	const emojis = user.emojis.map((name) => localEmojiByName.get(name)).filter((e) => e != null);
	const apemojis = emojis.filter((emoji) => !emoji.localOnly).map((emoji) => renderEmoji(deps.config, emoji));

	const hashtagTags = user.tags.map((tag) => ({
		type: 'Hashtag' as const,
		href: `${deps.config.instance.url}/tags/${encodeURIComponent(tag)}`,
		name: `#${tag}`,
	}));

	const tag = [...apemojis, ...hashtagTags];

	const person: RenderedPerson = {
		type: isSystem ? 'Application' : user.isBot ? 'Service' : 'Person',
		id,
		inbox: `${id}/inbox`,
		outbox: `${id}/outbox`,
		followers: `${id}/followers`,
		following: `${id}/following`,
		featured: `${id}/collections/featured`,
		sharedInbox: `${deps.config.instance.url}/inbox`,
		endpoints: { sharedInbox: `${deps.config.instance.url}/inbox` },
		url: `${deps.config.instance.url}/@${user.username}`,
		published: parseId(user.id).date.toISOString(),
		preferredUsername: user.username,
		name: user.name,
		summary: profile.description
			? createMfmService(deps.config as Config).toHtml(mfm.parse(profile.description))
			: null,
		_misskey_summary: profile.description,
		_misskey_followedMessage: profile.followedMessage,
		_misskey_requireSigninToViewContents: user.requireSigninToViewContents,
		_misskey_makeNotesFollowersOnlyBefore: user.makeNotesFollowersOnlyBefore,
		_misskey_makeNotesHiddenBefore: user.makeNotesHiddenBefore,
		icon: avatar
			? {
					type: 'Image',
					url: getDriveFilePublicUrl(avatar, { config: deps.config as Config, meta: deps.meta as MiMeta }),
					sensitive: avatar.isSensitive,
					name: avatar.comment,
				}
			: isSystem
				? deps.meta.iconUrl
					? { type: 'Image', url: deps.meta.iconUrl, sensitive: false, name: null }
					: {
							type: 'Image',
							url: getIdenticonUrl(deps.config as Config, deps.meta as MiMeta, user),
							sensitive: false,
							name: null,
						}
				: {
						type: 'Image',
						url: getIdenticonUrl(deps.config as Config, deps.meta as MiMeta, user),
						sensitive: false,
						name: null,
					},
		image: banner
			? {
					type: 'Image',
					url: getDriveFilePublicUrl(banner, { config: deps.config as Config, meta: deps.meta as MiMeta }),
					sensitive: banner.isSensitive,
					name: banner.comment,
				}
			: isSystem
				? deps.meta.bannerUrl
					? { type: 'Image', url: deps.meta.bannerUrl, sensitive: false, name: null }
					: null
				: null,
		tag,
		manuallyApprovesFollowers: user.isLocked,
		discoverable: user.isExplorable,
		publicKey: renderKey(deps.config, user, keypair, '#main-key'),
		isCat: user.isCat,
		attachment: attachment.length ? attachment : undefined,
	};

	if (user.movedToUri) {
		person.movedTo = user.movedToUri;
	}
	if (user.alsoKnownAs) {
		person.alsoKnownAs = user.alsoKnownAs;
	}
	if (profile.birthday) {
		person['vcard:bday'] = profile.birthday;
	}
	if (profile.location) {
		person['vcard:Address'] = profile.location;
	}

	return person;
}

/**
 * 変更した Actor をフォロワーのサーバーに届ける予定を、変更と同じ transaction で保存する。
 * 内容と宛先は実行するときに決めるので、実行前に続けて変更しても、最新の内容を 1 回だけ送る。
 */
export async function enqueueAccountUpdateDeliveryInOutbox(
	db: MiDrizzleDatabase,
	config: Pick<Config, 'instance'>,
	userId: MiUser['id'],
): Promise<string> {
	return await enqueueDbJobInOutbox(
		db,
		'deliverAccountUpdate',
		{ user: { id: userId } },
		{
			attempts: 12,
			backoff: { type: 'exponential', delay: 1000 },
			removeOnComplete: true,
			removeOnFail: false,
		},
		{ key: `accountUpdate:${userId}`, subject: genLocalUserUri(config, userId) },
	);
}

/** 予定を保存した transaction の確定後に呼ぶ。 */
export function publishAccountUpdateDeliveryAfterCommit(
	deps: { db: MiDrizzleDatabase; dbQueue: DbQueue },
	outboxId: string,
): void {
	publishAfterCommit(
		`account update ${outboxId}`,
		async () => await publishDbOutboxRowEagerly(deps.db, deps.dbQueue, outboxId),
	);
}

/**
 * その時点の Actor を、フォロワーの inbox ごとの配送として登録する。`deps.db` には、予定の行を消す transaction を渡す。
 * 相手は Update に入っている内容をそのまま保存するので、古い内容が後から届かないよう、inbox ごとに順番を守る。
 * 同じ利用者の予定は 1 つずつ実行されるので、内容を読んだ順と登録の順は入れ替わらない。
 */
export async function handleQueueDeliverAccountUpdate(
	deps: AccountUpdateDependencies,
	data: DbJobMap['deliverAccountUpdate'],
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, data.user.id);
	if (user == null || user.host != null || user.isDeleted) return;
	const localUser = user as MiLocalUser;

	// リレー配送には LD-signature が必要なため、署名しないこの経路ではフォロワー配送だけを行う。
	const inboxes = [...collectInboxes(await listRemoteFollowerInboxesFromDatabase(deps.db, user.id), [])];
	if (inboxes.length === 0) return;
	const activity = addActivityContext(
		deps.config,
		renderUpdate(deps.config, await renderPerson(deps, localUser), localUser),
	);
	// 本文の JSON 化と digest の計算は宛先によらないため、一度だけ行う。
	const job = createDeliverJob(deps.config, localUser, activity as unknown as IActivity, inboxes[0]![0], false)!;
	await enqueueOrderedDeliverJobsInOutbox(
		deps.db,
		inboxes.map(([to, isSharedInbox]) => ({
			...job,
			name: to.replace('https://', '').replace('/inbox', ''),
			data: { ...job.data, to, isSharedInbox, skipIfSenderDeleted: true },
		})),
		`accountUpdateDelivery:${user.id}`,
	);
}

type AccountSnapshot = { user: MiLocalUser; profile: MiUserProfile };

/** 相手のサーバーが Update を受けて読み直す内容を、比較できる文字列にする。 */
async function serializePublicAccount(
	deps: AccountUpdateDependencies,
	{ user, profile }: AccountSnapshot,
): Promise<string> {
	const person = await renderPerson(deps, user, profile);
	return JSON.stringify({
		person: {
			...person,
			// 絵文字の updated は、更新日時が無いと組み立てた時刻になる。保存で変わる値ではないので比べない。
			tag: (person['tag'] as Record<string, unknown>[]).map(({ updated: _, ...tag }) => tag),
		},
		// Actor には載らないが、相手は Update を受けたときに一覧の URL を取得し、公開か非公開かを決め直す。
		// 届けないと、非公開にした後も相手のサーバーで一覧が公開のまま残る。
		isFollowingPublic: profile.followingVisibility === 'public',
		isFollowersPublic: profile.followersVisibility === 'public',
	});
}

async function publicAccountChanged(
	deps: AccountUpdateDependencies,
	before: AccountSnapshot,
	after: AccountSnapshot,
): Promise<boolean> {
	try {
		const [serializedBefore, serializedAfter] = await Promise.all([
			serializePublicAccount(deps, before),
			serializePublicAccount(deps, after),
		]);
		return serializedBefore !== serializedAfter;
	} catch (error) {
		// 比べられないときは、必要な更新を落とさないよう配送する。
		accountUpdateLogger.warn('Failed to compare the account before and after the update', { e: error });
		return true;
	}
}

export async function handleQueueAcceptAllFollowRequests(
	deps: AccountUpdateDependencies & { dbQueue: DbQueue },
	data: DbJobMap['acceptAllFollowRequests'],
	/** 前の実行が途中で終わっている。承認だけを済ませて止まった可能性がある。 */
	isRerun = false,
): Promise<string> {
	const followee = await fetchUserByIdFromDatabase(deps.db, data.user.id);
	if (followee == null || followee.host != null) return 'skip: followee not found';
	// 処理前に鍵を掛け直した場合、その時点の申請は手動承認の対象として残す。
	if (followee.isLocked) return 'skip: followee is locked again';
	// 削除処理中の actor から Accept を送らない。
	if (followee.isSuspended || followee.isDeleted) return 'skip: followee is suspended or deleted';
	const deliverUpdate = async () => {
		const outboxId = await enqueueAccountUpdateDeliveryInOutbox(deps.db, deps.config, followee.id);
		publishAccountUpdateDeliveryAfterCommit(deps, outboxId);
	};
	let accepted = false;
	try {
		accepted = await acceptAllFollowRequests(deps, followee as MiLocalUser);
	} catch (error) {
		// 一部だけ承認できた場合も、新しいフォロワーへ鍵を外した actor を届けてから再試行に回す。
		await deliverUpdate();
		throw error;
	}
	// 鍵を外したときの Update は承認前のフォロワーにしか届かないことがあるため、承認したフォロワーへ送り直す。
	if (accepted || isRerun) await deliverUpdate();
	return 'ok';
}

async function resolveAlsoKnownAsUser(deps: AccountUpdateDependencies, acct: string): Promise<MiUser> {
	const { username, host } = Acct.parse(acct);
	const normalizedHost = host == null || toPuny(host) === toPuny(deps.config.runtime.host) ? null : toPuny(host);
	// 未知のリモートユーザーは WebFinger で解決する。
	// deps の型に ApPersonDependencies を混ぜると型エイリアスが循環参照になるため、呼び出し時にキャストする
	// (shell の実 deps は両方を満たす)
	return await resolveUser(deps as unknown as ApPersonDependencies, username, normalizedHost).catch(() => {
		throw iUpdateNoSuchUserError();
	});
}

function getUserUri(config: Pick<Config, 'instance'>, user: MiUser): string | null {
	return user.host != null ? user.uri : genLocalUserUri(config, user.id);
}

export async function updateUsertags(deps: AccountUpdateDependencies, user: MiUser, tags: string[]): Promise<void> {
	const attachedNames = [...new Set(tags.map((tag) => normalizeForSearch(tag)))];
	const detachedNames = [
		...new Set(user.tags.filter((tag) => !tags.includes(tag)).map((tag) => normalizeForSearch(tag))),
	];
	// ランキング更新は fire-and-forget とし、タグ更新処理を待たせない。
	void updateHashtagsRankings(deps, [...attachedNames, ...detachedNames], user.id).catch(() => {});
	await recordHashtagUsagesInDatabase(deps.db, {
		entries: attachedNames.map((name) => ({ id: genId(), name })),
		userId: user.id,
		isLocalUser: user.host == null,
		isRemoteUser: user.host != null,
		isUserAttached: true,
		increment: true,
	});
	await recordHashtagUsagesInDatabase(deps.db, {
		entries: detachedNames.map((name) => ({ id: genId(), name })),
		userId: user.id,
		isLocalUser: user.host == null,
		isRemoteUser: user.host != null,
		isUserAttached: true,
		increment: false,
	});
}

// 確認は 1 件 5 秒で打ち切る HTTP 取得 1 回なので、期限が切れるのは確認が途絶えた後だけになる。
const LINK_VERIFICATION_TTL_SECONDS = 60 * 60;

function linkVerificationKey(userId: MiUser['id']): string {
	return `profileLinkVerification:${userId}`;
}

/** 相手のページに自分へのリンクがあるかを返す。ページを読めなかったときは null。 */
async function pageLinksToUser(
	deps: AccountUpdateDependencies,
	url: string,
	user: MiLocalUser,
): Promise<boolean | null> {
	try {
		const html = await deps.httpRequestService.getHtml(url);
		const doc = parseUntrustedHtml(html);
		const myLink = `${deps.config.instance.url}/@${user.username}`;

		const aEls = Array.from(doc.getElementsByTagName('a'));
		const linkEls = Array.from(doc.getElementsByTagName('link'));

		const includesMyLink = aEls.some((a) => a.attributes['href'] === myLink);
		const includesRelMeLinks = [...aEls, ...linkEls].some(
			(link) => link.attributes['rel']?.split(/\s+/).includes('me') && link.attributes['href'] === myLink,
		);

		return includesMyLink || includesRelMeLinks;
	} catch {
		return null;
	}
}

async function verifyLink(
	deps: AccountUpdateDependencies,
	url: string,
	user: MiLocalUser,
	verificationId: string,
): Promise<void> {
	if (!URL.canParse(url)) {
		return;
	}

	const linksToUser = await pageLinksToUser(deps, url, user);
	if (linksToUser == null) {
		return;
	}

	await deps.db.transaction(async (tx) => {
		const profile = await lockUserProfileByUserIdInDatabase(tx as MiDrizzleDatabase, user.id);
		// 確認中に欄が保存し直されていたら、結果は新しい確認に任せる。
		// 欄の保存も同じ行のロック中に世代を進めるので、照合から書き込みまでの間に世代は変わらない。
		if ((await deps.redis.get(linkVerificationKey(user.id))) !== verificationId) return;
		if (profile.verifiedLinks.includes(url) === linksToUser) return;
		await updateUserProfileInDatabase(tx as MiDrizzleDatabase, user.id, {
			verifiedLinks: linksToUser
				? [...profile.verifiedLinks, url]
				: profile.verifiedLinks.filter((verified) => verified !== url),
		});
	});
}

export async function handleApiIUpdate(
	deps: AccountUpdateDependencies & { dbQueue: DbQueue },
	me: MiLocalUser,
	token: MiAccessToken | null,
	ps: Params<typeof iUpdateParamDef>,
	errors: ContractErrors<(typeof iContracts)['i/update']>,
): Promise<MeDetailedApiResponse> {
	const user = (await fetchUserByIdOrFailFromDatabase(deps.db, me.id)) as MiLocalUser;
	const isSecure = token == null;

	const updates: UserUpdate = {};
	const profileUpdates: UserProfileUpdate = {};

	const profile = await fetchUserProfileByUserIdOrFailFromDatabase(deps.db, user.id);
	let policies: Awaited<ReturnType<typeof fetchRolePolicies>> | null = null;

	if (ps.name !== undefined) {
		if (ps.name === null) {
			updates.name = null;
		} else {
			const trimmedName = ps.name.trim();
			updates.name = trimmedName === '' ? null : trimmedName;
		}
	}
	if (ps.description !== undefined) {
		profileUpdates.description = ps.description;
	}
	if (ps.followedMessage !== undefined) {
		profileUpdates.followedMessage = ps.followedMessage;
	}
	if (ps.lang !== undefined) {
		profileUpdates.lang = ps.lang;
	}
	if (ps.location !== undefined) {
		profileUpdates.location = ps.location;
	}
	if (ps.birthday !== undefined) {
		profileUpdates.birthday = ps.birthday;
	}
	if (ps.followingVisibility !== undefined) {
		profileUpdates.followingVisibility = ps.followingVisibility;
	}
	if (ps.followersVisibility !== undefined) {
		profileUpdates.followersVisibility = ps.followersVisibility;
	}
	if (ps.chatScope !== undefined) {
		updates.chatScope = ps.chatScope;
	}

	if (ps.mutedWords !== undefined) {
		policies ??= await fetchRolePolicies(deps, user);
		checkMuteWordCount(ps.mutedWords, policies.wordMuteLimit);
		validateMuteWordRegex(ps.mutedWords);

		profileUpdates.mutedWords = ps.mutedWords;
		profileUpdates.enableWordMute = ps.mutedWords.length > 0;
	}
	if (ps.hardMutedWords !== undefined) {
		policies ??= await fetchRolePolicies(deps, user);
		checkMuteWordCount(ps.hardMutedWords, policies.wordMuteLimit);
		validateMuteWordRegex(ps.hardMutedWords);
		profileUpdates.hardMutedWords = ps.hardMutedWords;
	}
	if (ps.mutedInstances !== undefined) {
		profileUpdates.mutedInstances = ps.mutedInstances;
	}
	if (ps.notificationRecieveConfig !== undefined) {
		profileUpdates.notificationRecieveConfig = omitUndefined(ps.notificationRecieveConfig);
	}
	if (typeof ps.isLocked === 'boolean') {
		updates.isLocked = ps.isLocked;
	}
	if (typeof ps.isExplorable === 'boolean') {
		updates.isExplorable = ps.isExplorable;
	}
	if (typeof ps.hideOnlineStatus === 'boolean') {
		updates.hideOnlineStatus = ps.hideOnlineStatus;
	}
	if (typeof ps.publicReactions === 'boolean') {
		profileUpdates.publicReactions = ps.publicReactions;
	}
	if (typeof ps.isBot === 'boolean') {
		updates.isBot = ps.isBot;
	}
	if (typeof ps.carefulBot === 'boolean') {
		profileUpdates.carefulBot = ps.carefulBot;
	}
	if (typeof ps.autoAcceptFollowed === 'boolean') {
		profileUpdates.autoAcceptFollowed = ps.autoAcceptFollowed;
	}
	if (typeof ps.noCrawle === 'boolean') {
		profileUpdates.noCrawle = ps.noCrawle;
	}
	if (typeof ps.preventAiLearning === 'boolean') {
		profileUpdates.preventAiLearning = ps.preventAiLearning;
	}
	if (typeof ps.requireSigninToViewContents === 'boolean') {
		updates.requireSigninToViewContents = ps.requireSigninToViewContents;
	}
	if (typeof ps.makeNotesFollowersOnlyBefore === 'number' || ps.makeNotesFollowersOnlyBefore === null) {
		updates.makeNotesFollowersOnlyBefore = ps.makeNotesFollowersOnlyBefore;
	}
	if (typeof ps.makeNotesHiddenBefore === 'number' || ps.makeNotesHiddenBefore === null) {
		updates.makeNotesHiddenBefore = ps.makeNotesHiddenBefore;
	}
	if (typeof ps.isCat === 'boolean') {
		updates.isCat = ps.isCat;
	}
	if (typeof ps.injectFeaturedNote === 'boolean') {
		profileUpdates.injectFeaturedNote = ps.injectFeaturedNote;
	}
	if (typeof ps.receiveAnnouncementEmail === 'boolean') {
		profileUpdates.receiveAnnouncementEmail = ps.receiveAnnouncementEmail;
	}
	if (typeof ps.alwaysMarkNsfw === 'boolean') {
		policies ??= await fetchRolePolicies(deps, user);
		if (policies.alwaysMarkNsfw) {
			throw errors.restrictedByRole();
		}
		profileUpdates.alwaysMarkNsfw = ps.alwaysMarkNsfw;
	}
	if (typeof ps.autoSensitive === 'boolean') {
		profileUpdates.autoSensitive = ps.autoSensitive;
	}
	if (ps.emailNotificationTypes !== undefined) {
		profileUpdates.emailNotificationTypes = ps.emailNotificationTypes;
	}

	if (ps.avatarId) {
		policies ??= await fetchRolePolicies(deps, user);
		if (!policies.canUpdateBioMedia) {
			throw errors.restrictedByRole();
		}

		const avatar = await fetchDriveFileByIdAndUserIdFromDatabase(deps.db, ps.avatarId, user.id);

		if (avatar == null) {
			throw errors.noSuchAvatar();
		}
		if (!avatar.type.startsWith('image/')) {
			throw errors.avatarNotAnImage();
		}

		updates.avatarId = avatar.id;
		updates.avatarUrl = getDriveFilePublicUrl(avatar, {
			config: deps.config as Config,
			meta: deps.meta as MiMeta,
			mode: 'avatar',
		});
		updates.avatarBlurhash = avatar.blurhash;
	} else if (ps.avatarId === null) {
		updates.avatarId = null;
		updates.avatarUrl = null;
		updates.avatarBlurhash = null;
	}

	if (ps.bannerId) {
		policies ??= await fetchRolePolicies(deps, user);
		if (!policies.canUpdateBioMedia) {
			throw errors.restrictedByRole();
		}

		const banner = await fetchDriveFileByIdAndUserIdFromDatabase(deps.db, ps.bannerId, user.id);

		if (banner == null) {
			throw errors.noSuchBanner();
		}
		if (!banner.type.startsWith('image/')) {
			throw errors.bannerNotAnImage();
		}

		updates.bannerId = banner.id;
		updates.bannerUrl = getDriveFilePublicUrl(banner, { config: deps.config as Config, meta: deps.meta as MiMeta });
		updates.bannerBlurhash = banner.blurhash;
	} else if (ps.bannerId === null) {
		updates.bannerId = null;
		updates.bannerUrl = null;
		updates.bannerBlurhash = null;
	}

	if (ps.avatarDecorations) {
		policies ??= await fetchRolePolicies(deps, user);
		const [decorations, myRoles, allRoles] = await Promise.all([
			listAvatarDecorationsFromDatabase(deps.db),
			fetchUserRoles(deps, user),
			listRolesFromDatabase(deps.db),
		]);
		const allRoleIds = new Set(allRoles.map((role) => role.id));
		const myRoleIds = new Set(myRoles.map((role) => role.id));
		const decorationIds = decorations
			.filter(
				(d) =>
					d.roleIdsThatCanBeUsedThisDecoration.filter((roleId) => allRoleIds.has(roleId)).length === 0 ||
					d.roleIdsThatCanBeUsedThisDecoration.some((roleId) => myRoleIds.has(roleId)),
			)
			.map((d) => d.id);
		const decorationIdSet = new Set(decorationIds);

		if (ps.avatarDecorations.length > policies.avatarDecorationLimit) {
			throw errors.restrictedByRole();
		}

		updates.avatarDecorations = ps.avatarDecorations
			.filter((d) => decorationIdSet.has(d.id))
			.map((d) => ({
				id: d.id,
				angle: d.angle ?? 0,
				flipH: d.flipH ?? false,
				offsetX: d.offsetX ?? 0,
				offsetY: d.offsetY ?? 0,
			}));
	}

	if (ps.pinnedPageId) {
		const page = await fetchPageByIdFromDatabase(deps.db, ps.pinnedPageId);

		if (page == null || page.userId !== user.id) {
			throw errors.noSuchPage();
		}

		profileUpdates.pinnedPageId = page.id;
	} else if (ps.pinnedPageId === null) {
		profileUpdates.pinnedPageId = null;
	}

	if (ps.fields) {
		profileUpdates.fields = ps.fields
			.filter(
				(x) =>
					typeof x.name === 'string' && x.name.trim() !== '' && typeof x.value === 'string' && x.value.trim() !== '',
			)
			.map((x) => ({ name: x.name.trim(), value: x.value.trim() }));
	}

	if (ps.alsoKnownAs) {
		if (me.movedToUri) {
			throw errors.yourAccountMoved();
		}

		const newAlsoKnownAs = new Set<string>();
		for (const line of ps.alsoKnownAs) {
			if (!line) {
				throw errors.noSuchUser();
			}

			const knownAs = await resolveAlsoKnownAsUser(deps, line);
			if (knownAs.id === me.id) {
				throw errors.forbiddenToSetYourself();
			}

			const toUrl = getUserUri(deps.config, knownAs);
			if (!toUrl) {
				throw errors.uriNull();
			}

			newAlsoKnownAs.add(toUrl);
		}

		updates.alsoKnownAs = newAlsoKnownAs.size > 0 ? Array.from(newAlsoKnownAs).join(',') : null;
	}

	const emojis: string[] = [];
	let tags: string[] = [];

	const newName = updates.name === undefined ? user.name : updates.name;
	const newDescription = profileUpdates.description === undefined ? profile.description : profileUpdates.description;
	const newFields = profileUpdates.fields === undefined ? profile.fields : profileUpdates.fields;
	const newFollowedMessage =
		profileUpdates.followedMessage === undefined ? profile.followedMessage : profileUpdates.followedMessage;

	if (newName != null) {
		let hasProhibitedWords = false;
		if (!(await userIsModerator(deps, user))) {
			hasProhibitedWords = isKeywordIncluded(newName, deps.meta.prohibitedWordsForNameOfUser);
		}
		if (hasProhibitedWords) {
			throw errors.nameContainsProhibitedWords();
		}

		const tokens = mfm.parseSimple(newName);
		emojis.push(...extractCustomEmojisFromMfm(tokens));
	}

	if (newDescription != null) {
		const tokens = mfm.parse(newDescription);
		emojis.push(...extractCustomEmojisFromMfm(tokens));
		tags = extractHashtags(tokens)
			.map((tag) => normalizeForSearch(tag))
			.splice(0, 32);
	}

	for (const field of newFields) {
		const nameTokens = mfm.parseSimple(field.name);
		const valueTokens = mfm.parseSimple(field.value);
		emojis.push(...extractCustomEmojisFromMfm(nameTokens), ...extractCustomEmojisFromMfm(valueTokens));
	}

	if (newFollowedMessage != null) {
		const tokens = mfm.parse(newFollowedMessage);
		emojis.push(...extractCustomEmojisFromMfm(tokens));
	}

	updates.emojis = [...new Set(emojis)].slice(0, MAX_USER_EMOJIS);
	updates.tags = tags;

	void updateUsertags(deps, user, tags).catch(() => {});

	const linkVerificationId = profileUpdates.fields === undefined ? null : genId();
	// 並行する保存と順に処理し、それぞれの保存が変えた内容を、直前の状態との差として確かめられるようにする。
	const saved = await deps.db.transaction(async (transaction) => {
		const tx = transaction as MiDrizzleDatabase;
		const lockedUser = (await lockUserByIdInDatabase(tx, user.id)) as MiLocalUser;
		const lockedProfile = await lockUserProfileByUserIdInDatabase(tx, user.id);

		await updateUserInDatabase(tx, user.id, updates);

		if (linkVerificationId != null) {
			// 欄に残る URL の印は、確認し直した結果が出るまで残す。
			const urls = new Set(newFields.map((field) => field.value));
			profileUpdates.verifiedLinks = lockedProfile.verifiedLinks.filter((url) => urls.has(url));
			await deps.redis.set(linkVerificationKey(user.id), linkVerificationId, 'EX', LINK_VERIFICATION_TTL_SECONDS);
		}
		if (Object.keys(profileUpdates).length > 0) {
			await updateUserProfileInDatabase(tx, user.id, profileUpdates);
		}

		const freshUser = (await fetchUserByIdOrFailFromDatabase(tx, user.id)) as MiLocalUser;
		const updatedProfile = await fetchUserProfileByUserIdOrFailFromDatabase(tx, user.id);
		const changed = await publicAccountChanged(
			{ ...deps, db: tx },
			{ user: lockedUser, profile: lockedProfile },
			{ user: freshUser, profile: updatedProfile },
		);

		return {
			freshUser,
			updatedProfile,
			accountUpdateOutboxId: changed ? await enqueueAccountUpdateDeliveryInOutbox(tx, deps.config, user.id) : null,
			// 鍵の解除と一括承認ジョブは同じ transaction で確定し、どちらか一方だけが残らないようにする。
			acceptAllOutboxId:
				user.isLocked && ps.isLocked === false
					? await enqueueAcceptAllFollowRequestsInOutbox(tx, deps.config, user)
					: null,
		};
	});
	deps.publishInternalEvent?.('localUserUpdated', { id: user.id });

	const iObj = await packMeDetailed(deps, saved.freshUser, { includeSecrets: isSecure });

	deps.publishInternalEvent?.('updateUserProfile', saved.updatedProfile);

	deps.publishMainStream?.(user.id, 'meUpdated', iObj);

	if (saved.acceptAllOutboxId != null) await publishDbOutboxRowEagerly(deps.db, deps.dbQueue, saved.acceptAllOutboxId);

	if (saved.accountUpdateOutboxId != null) publishAccountUpdateDeliveryAfterCommit(deps, saved.accountUpdateOutboxId);

	if (linkVerificationId != null) {
		const urls = new Set(newFields.map((field) => field.value).filter((value) => value.startsWith('https://')));
		for (const url of urls) {
			void verifyLink(deps, url, user, linkVerificationId).catch((error: unknown) => {
				accountUpdateLogger.error('Failed to save the result of the profile link verification', { e: error });
			});
		}
	}

	return iObj;
}
