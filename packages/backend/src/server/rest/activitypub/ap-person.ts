/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Params } from '../validation.js';
import { toPuny } from '@/misc/to-puny.js';
import { z } from 'zod';
import { toArray, toSingle } from '@/misc/prelude/array.js';
import { truncate } from '@/misc/truncate.js';
import { checkHttps } from '@/misc/check-https.js';
import { MAX_USER_EMOJIS } from '@/const.js';
import { sliceCodePoints, sliceCodeUnits } from '@/misc/slice-code-points.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { genId } from '@/misc/id/gen-id.js';
import { misskeyId } from '@/misc/zod-params.js';
import { omitUndefined } from '@/misc/clone.js';
import { createMfmService } from '@/core/mfm/mfm-service.js';
import { createApMfmService } from '@/core/activitypub/ap-mfm-service.js';
import { extractApHashtags } from '@/core/activitypub/models/tag.js';
import {
	getApId,
	getApType,
	getOneApHrefNullable,
	isActor,
	isDocument,
	isEmoji,
	isPropertyValue,
} from '@/core/activitypub/type.js';
import type { IActor, IObject } from '@/core/activitypub/type.js';
import { FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import {
	fetchLocalUserByUsernameFromDatabase,
	fetchUserByIdFromDatabase,
	fetchUserByUriFromDatabase,
	fetchUserByUsernameAndHostFromDatabase,
	lockUserByIdInDatabase,
	updateUserIfNotDeletedInDatabase,
	updateUserInDatabase,
	updateUserLastFetchedAtInDatabase,
	updateUserUriByUsernameAndHostInDatabase,
	createUserWithProfileAndPublickeyInDatabase,
} from '@/core/user/user-store.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { isDuplicateKeyValueError } from '@/misc/is-duplicate-key-value-error.js';
import {
	fetchUserPublickeyByUserIdFromDatabase,
	updateUserPublickeyInDatabase,
} from '@/core/user/user-publickey-store.js';
import { updateUserProfileInDatabase } from '@/core/user/user-profile-store.js';
import { updateFollowingsByFollowerIdInDatabase } from '@/core/user/following-store.js';
import {
	listEmojisByHostAndNamesFromDatabase,
	updateEmojiByHostAndNameInDatabase,
	insertEmojiInDatabase,
} from '@/core/emoji/emoji-store.js';
import { fetchDriveFileByIdOrFailFromDatabase, updateDriveFileInDatabase } from '@/core/drive/drive-file-store.js';
import { adjustInstanceUsersCountInDatabase } from '@/core/instance/instance-store.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { StatusError } from '@/misc/status-error.js';
import { getDriveFilePublicUrl } from '@/core/drive/drive-file-public-url.js';
import { query as urlQuery } from '@/misc/prelude/url.js';
import type { Config } from '@/config.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiEmoji } from '@/models/Emoji.js';
import type { MiLocalUser, MiRemoteUser, MiUser } from '@/models/User.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import {
	extractDbHost,
	fetchUserFromApId,
	isSelfHost,
	parseLocalApUri,
	resolveApObject,
	resolveCollection,
} from './ap-resolve.js';
import type { ApResolveDependencies, AuthUser } from './ap-resolve.js';
import { ApiError } from '../error.js';
import { acceptsMove, commitAccountMove, runAccountMoveEagerly } from '../account/account-move.js';
import type { AccountMoveDependencies } from '../account/account-move.js';
import { uploadDriveFileFromUrl } from '../drive/drive-file-upload.js';
import { parseDeclaredMedia } from './declared-media.js';
import type { DriveFileUploadDependencies } from '../drive/drive-file-upload.js';
import { updateUsertags } from '../account/account-update.js';
import { fetchRolePolicies } from '../../../core/role/role-policy.js';
import { parseApiParams } from '../validation.js';
import { fetchOrRegisterInstance } from '@/core/note/note-creation-service.js';
import type { RelationshipQueue } from '@/core/queue/queues.js';

export type ApPersonDependencies = ApResolveDependencies &
	DriveFileUploadDependencies & {
		relationshipQueue: RelationshipQueue;
	};

const nameLength = 128;
const summaryLength = 2048;

function serializeAlsoKnownAs(value: string[] | null | undefined): string | null | undefined {
	return value == null ? value : value.join(',');
}

function validateActor(config: Pick<Config, 'instance'>, x: IObject, uri: string): IActor {
	const expectHost = punyHostOfUrl(uri);

	if (!isActor(x)) {
		throw new Error(`invalid Actor type '${x.type}'`);
	}

	if (!(typeof x.id === 'string' && x.id.length > 0)) {
		throw new Error('invalid Actor: wrong id');
	}

	if (!(typeof x.inbox === 'string' && x.inbox.length > 0)) {
		throw new Error('invalid Actor: wrong inbox');
	}

	if (punyHostOfUrl(x.inbox) !== expectHost) {
		throw new Error('invalid Actor: inbox has different host');
	}

	const sharedInboxObject = x.sharedInbox ?? (x.endpoints ? x.endpoints.sharedInbox : undefined);
	if (sharedInboxObject != null) {
		const sharedInbox = getApId(sharedInboxObject);
		if (!(typeof sharedInbox === 'string' && sharedInbox.length > 0 && new URL(sharedInbox).host === expectHost)) {
			delete x.sharedInbox;
			if (x.endpoints?.sharedInbox) {
				delete x.endpoints.sharedInbox;
			}
		}
	}

	for (const collection of ['outbox', 'followers', 'following'] as (keyof IActor)[]) {
		const xCollection = (x as IActor)[collection];
		if (xCollection != null) {
			const collectionUri = getApId(xCollection);
			if (typeof collectionUri === 'string' && collectionUri.length > 0) {
				if (punyHostOfUrl(collectionUri) !== expectHost) {
					throw new Error(`invalid Actor: ${collection} has different host`);
				}
			} else if (collectionUri != null) {
				throw new Error(`invalid Actor: wrong ${collection}`);
			}
		}
	}

	if (
		!(
			typeof x.preferredUsername === 'string' &&
			x.preferredUsername.length > 0 &&
			x.preferredUsername.length <= 128 &&
			/^\w([\w-.]*\w)?$/.test(x.preferredUsername)
		)
	) {
		throw new Error('invalid Actor: wrong username');
	}

	if (x.name) {
		if (!(typeof x.name === 'string' && x.name.length > 0)) {
			throw new Error('invalid Actor: wrong name');
		}
		x.name = truncate(x.name, nameLength);
	} else if (x.name === '') {
		delete x.name;
	}
	if (x.summary) {
		if (!(typeof x.summary === 'string' && x.summary.length > 0)) {
			throw new Error('invalid Actor: wrong summary');
		}
		x.summary = truncate(x.summary, summaryLength);
	}

	const idHost = punyHostOfUrl(x.id);
	if (idHost !== expectHost) {
		throw new Error('invalid Actor: id has different host');
	}

	if (x.publicKey) {
		if (typeof x.publicKey.id !== 'string') {
			throw new Error('invalid Actor: publicKey.id is not a string');
		}

		const publicKeyIdHost = punyHostOfUrl(x.publicKey.id);
		if (publicKeyIdHost !== expectHost) {
			throw new Error('invalid Actor: publicKey.id has different host');
		}
	}

	return x;
}

function punyHostOfUrl(url: string): string {
	const urlObj = new URL(url);
	return `${toPuny(urlObj.hostname)}${urlObj.port.length > 0 ? ':' + urlObj.port : ''}`;
}

// リモートのプロフィールから受け付ける項目の数と長さ。閲覧のたびに全項目を解析・送信するため制限する。
const MAX_REMOTE_PROFILE_FIELDS = 16;
const MAX_REMOTE_PROFILE_FIELD_NAME_LENGTH = 256;
const MAX_REMOTE_PROFILE_FIELD_VALUE_LENGTH = 1500;
const MAX_REMOTE_PROFILE_FIELD_HTML_LENGTH = 8192;

function analyzeAttachments(
	config: Pick<Config, 'instance'>,
	attachments: IObject | IObject[] | undefined,
): { name: string; value: string }[] {
	const fields: { name: string; value: string }[] = [];

	if (Array.isArray(attachments)) {
		const mfmService = createMfmService(config as Config);
		for (const attachment of attachments) {
			if (fields.length === MAX_REMOTE_PROFILE_FIELDS) break;
			if (!isPropertyValue(attachment)) continue;
			const html = sliceCodeUnits(attachment.value, MAX_REMOTE_PROFILE_FIELD_HTML_LENGTH);
			fields.push({
				name: sliceCodePoints(attachment.name, MAX_REMOTE_PROFILE_FIELD_NAME_LENGTH),
				value: sliceCodePoints(mfmService.fromHtml(html), MAX_REMOTE_PROFILE_FIELD_VALUE_LENGTH),
			});
		}
	}

	return fields;
}

/** プロフィールの絵文字タグから、登録できるものを名前の重複なく上限まで取り出す。 */
function limitProfileEmojiTags(tags: IObject | IObject[] | undefined): IObject[] {
	const result = new Map<string, IObject>();
	for (const tag of toArray(tags)) {
		if (result.size >= MAX_USER_EMOJIS) break;
		if (!isEmoji(tag) || typeof tag.name !== 'string') continue;
		const url = (tag.icon as { url?: unknown } | undefined)?.url;
		if (typeof url !== 'string' || !checkHttps(url)) continue;
		const name = tag.name.replaceAll(':', '');
		if (!result.has(name)) result.set(name, tag);
	}
	return [...result.values()];
}

export async function extractEmojis(
	deps: ApPersonDependencies,
	tags: IObject | IObject[],
	host: string,
): Promise<MiEmoji[]> {
	const punyHost = toPuny(host);
	const emojiTags = toArray(tags)
		.filter(isEmoji)
		.filter((tag) => {
			const url: unknown = toSingle(tag.icon)?.url;
			return typeof url === 'string' && checkHttps(url);
		});

	const existingEmojis = await listEmojisByHostAndNamesFromDatabase(
		deps.db,
		punyHost,
		emojiTags.map((tag) => tag.name.replaceAll(':', '')),
	);
	const existingEmojiByName = new Map(existingEmojis.map((emoji) => [emoji.name, emoji]));

	return await Promise.all(
		emojiTags.map(async (tag): Promise<MiEmoji> => {
			const name = tag.name.replaceAll(':', '');
			const icon = toSingle(tag.icon) as { url?: string } | undefined;

			const exists = existingEmojiByName.get(name);

			if (exists) {
				if (
					exists.updatedAt == null ||
					(tag.id != null && exists.uri == null) ||
					new Date(tag.updated) > exists.updatedAt ||
					icon?.url !== exists.originalUrl
				) {
					const emoji = await updateEmojiByHostAndNameInDatabase(
						deps.db,
						punyHost,
						name,
						omitUndefined({
							uri: tag.id,
							originalUrl: icon?.url,
							publicUrl: icon?.url,
							updatedAt: new Date(),
							license: tag._misskey_license?.freeText ?? null,
						}),
					);
					if (emoji == null) {
						throw new Error('emoji update failed');
					}
					return emoji;
				}

				return exists;
			}

			return await insertEmojiInDatabase(deps.db, {
				id: genId(),
				host: punyHost,
				name,
				uri: tag.id,
				// isEmoji の型ガードにより icon.url は存在する。
				originalUrl: icon!.url!,
				publicUrl: icon!.url!,
				updatedAt: new Date(),
				aliases: [],
				license: tag._misskey_license?.freeText ?? null,
			});
		}),
	);
}

export async function resolveImage(
	deps: ApPersonDependencies,
	actor: MiRemoteUser,
	value: string | IObject,
	/**
	 * 相手の申告 (種類・寸法・blurhash) で登録し、保存しないなら中身を取得しない。ノートの添付で使う。
	 * アバター・バナーは画面が読み込み中に blurhash を使うが、多くの実装が申告しないので取得して計算する。
	 */
	options: {
		useDeclaredMetadata: boolean;
		/**
		 * 申告された代替テキストをファイル ID ごとに入れる (書き込みは呼び出し元)。登録済みのファイルは代替テキストを
		 * 更新しないので、ノートの編集で同じ URL のまま代替テキストだけ直されたときに使う。
		 */
		declaredComments?: Map<MiDriveFile['id'], string | null>;
	} = { useDeclaredMetadata: false },
): Promise<MiDriveFile | null> {
	if (actor.isSuspended) {
		throw new Error('actor has been suspended');
	}

	const image = await resolveApObject(deps, value);

	if (!isDocument(image)) {
		return null;
	}
	if (image.url == null || typeof image.url !== 'string') {
		return null;
	}
	if (!checkHttps(image.url)) {
		return null;
	}

	const shouldBeCached = deps.meta.cacheRemoteFiles && (deps.meta.cacheRemoteSensitiveFiles || !image.sensitive);

	const comment = truncate(image.name ?? undefined, 512);
	try {
		const file = await uploadDriveFileFromUrl(
			deps,
			omitUndefined({
				url: image.url,
				user: actor,
				uri: image.url,
				sensitive: image.sensitive,
				isLink: !shouldBeCached,
				declared: options.useDeclaredMetadata ? parseDeclaredMedia(image) : null,
				comment,
			}),
		);
		options.declaredComments?.set(file.id, comment ?? null);

		if (!file.isLink || file.url === image.url) {
			return file;
		}

		await updateDriveFileInDatabase(deps.db, file.id, { url: image.url, uri: image.url });
		return await fetchDriveFileByIdOrFailFromDatabase(deps.db, file.id);
	} catch {
		return null;
	}
}

async function resolveAvatarAndBanner(
	deps: ApPersonDependencies,
	user: MiRemoteUser,
	icon: unknown,
	image: unknown,
): Promise<
	Partial<Pick<MiRemoteUser, 'avatarId' | 'bannerId' | 'avatarUrl' | 'bannerUrl' | 'avatarBlurhash' | 'bannerBlurhash'>>
> {
	const [avatar, banner] = await Promise.all(
		[icon, image].map(async (img) => {
			if (Array.isArray(img)) {
				img = img.find((item: unknown) => item && (item as { url?: unknown }).url) ?? null;
			}

			if (img == null || (typeof img === 'object' && (img as { url?: unknown }).url == null)) {
				return { id: null, url: null, blurhash: null };
			}

			return await resolveImage(deps, user, img as string | IObject).catch(() => null);
		}),
	);

	if (
		((avatar != null && avatar.id != null) || (banner != null && banner.id != null)) &&
		!(await fetchRolePolicies(deps, user)).canUpdateBioMedia
	) {
		return {};
	}

	return {
		...(avatar
			? {
					avatarId: avatar.id,
					avatarUrl: avatar.url
						? getDriveFilePublicUrl(avatar as MiDriveFile, { config: deps.config, meta: deps.meta, mode: 'avatar' })
						: null,
					avatarBlurhash: (avatar as { blurhash?: string | null }).blurhash ?? null,
				}
			: {}),
		...(banner
			? {
					bannerId: banner.id,
					bannerUrl: banner.url
						? getDriveFilePublicUrl(banner as MiDriveFile, { config: deps.config, meta: deps.meta })
						: null,
					bannerBlurhash: (banner as { blurhash?: string | null }).blurhash ?? null,
				}
			: {}),
	} as Partial<
		Pick<MiRemoteUser, 'avatarId' | 'bannerId' | 'avatarUrl' | 'bannerUrl' | 'avatarBlurhash' | 'bannerBlurhash'>
	>;
}

async function isPublicCollection(
	deps: ApPersonDependencies,
	collection: string | IObject | undefined,
	history: Set<string>,
): Promise<boolean> {
	if (collection) {
		const resolved = await resolveCollection(deps, collection, history);
		const rec = resolved as { first?: unknown; items?: unknown; orderedItems?: unknown };
		if (rec.first || rec.items || rec.orderedItems) {
			return true;
		}
	}

	return false;
}

export type UpdatePersonDependencies = ApPersonDependencies & AccountMoveDependencies;

/**
 * updatePerson が movedToUri の新規出現・変更を検知したときに呼ぶ。
 * 移行先が移行元を alsoKnownAs で承認している場合だけ、移行先を返す。
 */
async function resolveRemoteMove(
	deps: UpdatePersonDependencies,
	src: MiRemoteUser,
	movePreventUris: string[] = [],
): Promise<{ dst: MiUser } | string> {
	if (!src.movedToUri) {
		return 'skip: no movedToUri';
	}
	if (src.uri === src.movedToUri) {
		return 'skip: movedTo itself (src)';
	}
	if (movePreventUris.length > 10) {
		return 'skip: too many moves';
	}

	let dst: MiLocalUser | MiRemoteUser | null = await fetchPerson(deps, src.movedToUri);

	if (dst && dst.host != null) {
		if (movePreventUris.includes(src.movedToUri)) {
			return 'skip: circular move';
		}

		// 連鎖移行を最新状態まで追跡し、循環検出用の URI を引き継ぐ。
		await updatePerson(deps, src.movedToUri, dst as MiRemoteUser, [...movePreventUris, src.uri]);
		dst = (await fetchPerson(deps, src.movedToUri)) ?? dst;
	} else if (dst == null) {
		if (isSelfHost(deps.config, extractDbHost(src.movedToUri))) {
			return 'failed: movedTo is local but not found';
		}
		dst = await resolvePerson(deps, src.movedToUri);
	}

	const dstUri = getUserUriForApPerson(deps.config, dst);
	if (dst.movedToUri === dstUri) {
		return 'skip: movedTo itself (dst)';
	}
	if (src.movedToUri !== dstUri) {
		return 'skip: missmatch uri';
	}
	if (dst.movedToUri === src.uri) {
		return 'skip: dst.movedToUri === src.uri';
	}
	if (!dst.alsoKnownAs || dst.alsoKnownAs.length === 0) {
		return 'skip: dst.alsoKnownAs is empty';
	}
	if (!dst.alsoKnownAs.includes(src.uri)) {
		return 'skip: alsoKnownAs does not include from.uri';
	}

	return { dst };
}

/**
 * リモートユーザーの再取得だけではピン留めノート一覧は更新しない。
 * 移行先を一時的に取得できないときは、引っ越しを保存せずに moveUnresolved を返す。次に更新するときに、もう一度確かめる。
 */
export async function updatePerson(
	deps: UpdatePersonDependencies,
	uri: string,
	exist: MiRemoteUser,
	movePreventUris: string[] = [],
	hint?: IObject,
): Promise<{ moveUnresolved: boolean }> {
	const history = new Set<string>();
	// Update に埋め込まれた Person を優先し、中間キャッシュから古い情報を再取得しない。
	const object = hint ?? (await resolveApObject(deps, uri, FetchAllowSoftFailMask.Strict, history));

	const person = validateActor(deps.config, object, uri);

	const emojis = await extractEmojis(deps, limitProfileEmojiTags(person.tag), exist.host).catch(() => [] as MiEmoji[]);
	const emojiNames = emojis.map((emoji) => emoji.name);

	const fields = analyzeAttachments(deps.config, person.attachment ?? []);

	const tags = extractApHashtags(person.tag).slice(0, 32).map(normalizeForSearch);

	const [followingVisibility, followersVisibility] = await Promise.all(
		[isPublicCollection(deps, person.following, history), isPublicCollection(deps, person.followers, history)].map(
			(p): Promise<'public' | 'private' | undefined> =>
				p
					.then((isPublic) => (isPublic ? 'public' : 'private') as 'public' | 'private')
					.catch((err) => {
						if (!(err instanceof StatusError) || err.isRetryable) {
							// 一時的なエラーでは既存の公開設定を保持する。
							return undefined;
						}
						return 'private';
					}),
		),
	);

	const bday = (person as { 'vcard:bday'?: string })['vcard:bday']?.match(/^\d{4}-\d{2}-\d{2}/);

	const url = getOneApHrefNullable(person.url);

	if (person.id == null) {
		throw new Error('Refusing to update person without id');
	}

	if (url != null) {
		if (!checkHttps(url)) {
			throw new Error('unexpected schema of person url: ' + url);
		}

		if (punyHostOfUrl(url) !== punyHostOfUrl(person.id)) {
			throw new Error(`person url <> uri host mismatch: ${url} <> ${person.id}`);
		}
	}

	const updates = {
		lastFetchedAt: new Date(),
		inbox: person.inbox,
		sharedInbox: person.sharedInbox ?? person.endpoints?.sharedInbox ?? null,
		followersUri: person.followers ? getApId(person.followers) : undefined,
		featured: person.featured ? getApId(person.featured) : undefined,
		emojis: emojiNames,
		name: truncate(person.name, nameLength),
		tags,
		isBot: getApType(object) === 'Service' || getApType(object) === 'Application',
		isCat: (person as { isCat?: unknown }).isCat === true,
		isLocked: person.manuallyApprovesFollowers,
		movedToUri: person.movedTo ?? null,
		alsoKnownAs: person.alsoKnownAs ? toArray(person.alsoKnownAs) : null,
		isExplorable: person.discoverable,
		...(await resolveAvatarAndBanner(deps, exist, person.icon, person.image).catch(() => ({}))),
	};

	const moving = (() => {
		if (exist.movedToUri === null && updates.movedToUri) {
			return true;
		}
		if (exist.movedToUri !== null && updates.movedToUri !== null && exist.movedToUri !== updates.movedToUri) {
			return true;
		}
		return false;
	})();

	const updatesWithMove = moving ? { ...updates, movedAt: new Date() } : updates;
	// 移行カスケードの再実行は 14 日間隔に制限する。
	const cascades = moving && (exist.movedAt == null || exist.movedAt.getTime() + 1000 * 60 * 60 * 24 * 14 < Date.now());
	// カスケードするときは、移行先を確かめた後に、引っ越しの記録と後続の処理の予定を一緒に保存する。
	// 先に記録だけを保存すると、途中で止まったときに、次の Update が引っ越しを検知できない。
	const { alsoKnownAs, ...userUpdates } = cascades ? { ...updates, movedToUri: undefined } : updatesWithMove;
	const serializedAlsoKnownAs = serializeAlsoKnownAs(alsoKnownAs);
	const updated = await updateUserIfNotDeletedInDatabase(
		deps.db,
		exist.id,
		omitUndefined({
			...userUpdates,
			...(serializedAlsoKnownAs === undefined ? {} : { alsoKnownAs: serializedAlsoKnownAs }),
		}),
	);
	if (!updated) {
		return { moveUnresolved: false };
	}

	if (person.publicKey) {
		await updateUserPublickeyInDatabase(deps.db, exist.id, {
			keyId: person.publicKey.id,
			keyPem: person.publicKey.publicKeyPem,
		});
	}

	let description: string | null = null;
	if (person._misskey_summary) {
		description = truncate(person._misskey_summary, summaryLength);
	} else if (person.summary) {
		description = createApMfmService(createMfmService(deps.config as Config)).htmlToMfm(
			truncate(person.summary, summaryLength),
			person.tag,
		);
	}

	await updateUserProfileInDatabase(
		deps.db,
		exist.id,
		omitUndefined({
			url,
			fields,
			description,
			followedMessage: person._misskey_followedMessage != null ? truncate(person._misskey_followedMessage, 256) : null,
			followingVisibility,
			followersVisibility,
			birthday: bday?.[0] ?? null,
			location: (person as { 'vcard:Address'?: string })['vcard:Address'] ?? null,
		}),
	);

	deps.publishInternalEvent?.('remoteUserUpdated', { id: exist.id });

	await updateUsertags(deps, exist, tags);

	await updateFollowingsByFollowerIdInDatabase(deps.db, exist.id, {
		followerSharedInbox: person.sharedInbox ?? person.endpoints?.sharedInbox ?? null,
	});

	if (!cascades) return { moveUnresolved: false };
	const mergedUpdated = { ...exist, ...updatesWithMove } as MiRemoteUser;
	let move: { dst: MiUser } | string;
	try {
		move = await resolveRemoteMove(deps, mergedUpdated, movePreventUris);
	} catch (error) {
		const isPermanent = error instanceof IdentifiableError || (error instanceof StatusError && !error.isRetryable);
		if (!isPermanent) return { moveUnresolved: true };
		move = 'failed';
	}
	const isUnchanged = (current: MiUser) =>
		!current.isDeleted &&
		current.movedToUri === exist.movedToUri &&
		current.movedAt?.getTime() === exist.movedAt?.getTime();
	const record = { movedToUri: mergedUpdated.movedToUri, movedAt: mergedUpdated.movedAt };
	let outboxIds: string[] = [];
	if (typeof move === 'string') {
		await deps.db.transaction(async (transaction) => {
			const tx = transaction as MiDrizzleDatabase;
			if (isUnchanged(await lockUserByIdInDatabase(tx, exist.id))) await updateUserInDatabase(tx, exist.id, record);
		});
	} else {
		outboxIds = await commitAccountMove(deps, exist.id, move.dst.id, async (tx, src, dst) => {
			// 同じ引っ越しを知らせる Update と Move を同時に処理しても、1 回だけ引き継ぐ。
			if (!isUnchanged(src)) return false;
			await updateUserInDatabase(tx, exist.id, record);
			return !src.isSuspended && dst.movedToUri !== exist.uri && acceptsMove(dst, exist.uri);
		});
	}
	deps.publishInternalEvent?.('remoteUserUpdated', { id: exist.id });
	await runAccountMoveEagerly(deps, outboxIds);
	return { moveUnresolved: false };
}

/**
 * ピン留めノート一覧・インスタンスメタデータ・チャートは、この経路では取得・更新しない。
 * 連合統計が有効な場合のインスタンス登録とユーザー数更新は、ユーザー作成の完了を待たせずに行う。
 */
export async function createPerson(
	deps: ApPersonDependencies,
	uri: string,
	history = new Set<string>(),
): Promise<MiRemoteUser> {
	const host = punyHostOfUrl(uri);
	if (host === toPuny(deps.config.runtime.host)) {
		throw new StatusError('cannot resolve local user', 400, 'cannot resolve local user');
	}

	const object = await resolveApObject(deps, uri, FetchAllowSoftFailMask.Strict, history);
	if (object.id == null) {
		throw new Error('invalid object.id: ' + object.id);
	}

	const person = validateActor(deps.config, object, uri);

	if (person.id == null) {
		throw new Error('Refusing to create person without id');
	}
	if (person.preferredUsername == null) {
		throw new Error('Refusing to create person without preferredUsername');
	}

	const fields = analyzeAttachments(deps.config, person.attachment ?? []);
	const tags = extractApHashtags(person.tag).slice(0, 32).map(normalizeForSearch);
	const isBot = getApType(object) === 'Service' || getApType(object) === 'Application';

	const [followingVisibility, followersVisibility] = await Promise.all(
		[isPublicCollection(deps, person.following, history), isPublicCollection(deps, person.followers, history)].map(
			(p): Promise<'public' | 'private'> =>
				p.then((isPublic) => (isPublic ? 'public' : 'private') as 'public' | 'private').catch(() => 'private' as const),
		),
	);

	const bday = (person as { 'vcard:bday'?: string })['vcard:bday']?.match(/^\d{4}-\d{2}-\d{2}/);
	const url = getOneApHrefNullable(person.url);

	if (url != null && !checkHttps(url)) {
		throw new Error('unexpected schema of person url: ' + url);
	}

	const emojis = await extractEmojis(deps, limitProfileEmojiTags(person.tag), host)
		.then((_emojis) => _emojis.map((emoji) => emoji.name))
		.catch(() => [] as string[]);

	let description: string | null = null;
	if (person._misskey_summary) {
		description = truncate(person._misskey_summary, summaryLength);
	} else if (person.summary) {
		description = createApMfmService(createMfmService(deps.config as Config)).htmlToMfm(
			truncate(person.summary, summaryLength),
			person.tag,
		);
	}

	let user: MiRemoteUser;
	const userId = genId();
	try {
		user = (await createUserWithProfileAndPublickeyInDatabase(deps.db, {
			user: omitUndefined({
				id: userId,
				avatarId: null,
				bannerId: null,
				lastFetchedAt: new Date(),
				name: truncate(person.name, nameLength),
				isLocked: person.manuallyApprovesFollowers,
				movedToUri: person.movedTo ?? null,
				movedAt: person.movedTo ? new Date() : null,
				alsoKnownAs: serializeAlsoKnownAs(person.alsoKnownAs ? toArray(person.alsoKnownAs) : null),
				isExplorable: person.discoverable,
				username: person.preferredUsername,
				usernameLower: person.preferredUsername.toLowerCase(),
				host,
				inbox: person.inbox,
				sharedInbox: person.sharedInbox ?? person.endpoints?.sharedInbox ?? null,
				followersUri: person.followers ? getApId(person.followers) : undefined,
				featured: person.featured ? getApId(person.featured) : undefined,
				uri: person.id,
				tags,
				isBot,
				isCat: (person as { isCat?: unknown }).isCat === true,
				requireSigninToViewContents:
					(person as { requireSigninToViewContents?: unknown }).requireSigninToViewContents === true,
				makeNotesFollowersOnlyBefore:
					(person as { makeNotesFollowersOnlyBefore?: number | null }).makeNotesFollowersOnlyBefore ?? null,
				makeNotesHiddenBefore: (person as { makeNotesHiddenBefore?: number | null }).makeNotesHiddenBefore ?? null,
				emojis,
			}),
			profile: {
				userId,
				description,
				followedMessage:
					person._misskey_followedMessage != null ? truncate(person._misskey_followedMessage, 256) : null,
				url,
				fields,
				followingVisibility,
				followersVisibility,
				birthday: bday?.[0] ?? null,
				location: (person as { 'vcard:Address'?: string })['vcard:Address'] ?? null,
				userHost: host,
			},
			...(person.publicKey
				? {
						publickey: {
							userId,
							keyId: person.publicKey.id,
							keyPem: person.publicKey.publicKeyPem,
						},
					}
				: {}),
		})) as MiRemoteUser;
	} catch (e) {
		if (isDuplicateKeyValueError(e)) {
			// alias URI が正規 URI と同じユーザーを指す場合は既存レコードを使う。
			const u = await fetchUserByUriFromDatabase(deps.db, person.id);
			if (u == null) {
				throw new Error('already registered', { cause: e });
			}
			user = u as MiRemoteUser;
		} else {
			throw e;
		}
	}

	if (deps.meta.enableStatsForFederatedInstances) {
		fetchOrRegisterInstance(deps, host)
			.then(async (i) => {
				await adjustInstanceUsersCountInDatabase(deps.db, i.id, 1);
			})
			.catch(() => {});
	}

	await updateUsertags(deps, user, tags);

	try {
		const updates = await resolveAvatarAndBanner(deps, user, person.icon, person.image);
		await updateUserInDatabase(deps.db, user.id, updates);
		user = { ...user, ...updates };
	} catch {
		// アバター／バナー取得の失敗はユーザー作成自体を失敗させない。
	}

	return user;
}

export async function fetchPerson(deps: ApPersonDependencies, uri: string): Promise<MiLocalUser | MiRemoteUser | null> {
	if (uri.startsWith(`${deps.config.instance.url}/`)) {
		const id = uri.split('/').pop();
		if (id == null) {
			return null;
		}
		const u = await fetchUserByIdFromDatabase(deps.db, id);
		return u as MiLocalUser | null;
	}

	return (await fetchUserByUriFromDatabase(deps.db, uri)) as MiLocalUser | MiRemoteUser | null;
}

export async function resolvePerson(
	deps: ApPersonDependencies,
	uri: string,
	history = new Set<string>(),
): Promise<MiLocalUser | MiRemoteUser> {
	const exist = await fetchPerson(deps, uri);
	if (exist) {
		return exist;
	}

	return await createPerson(deps, uri, history);
}

/** inbox の署名者解決で使う。未登録の Person は取得・登録し、削除済みユーザーは返さない。 */
export async function fetchAuthUserFromApId(deps: ApPersonDependencies, uri: string): Promise<AuthUser | null> {
	const user = (await resolvePerson(deps, uri)) as MiRemoteUser;
	if (user.isDeleted) {
		return null;
	}

	const key = await fetchUserPublickeyByUserIdFromDatabase(deps.db, user.id);
	return { user, key };
}

function getUserUriForApPerson(config: Pick<Config, 'instance'>, user: MiLocalUser | MiRemoteUser): string {
	return user.host == null ? `${config.instance.url}/users/${user.id}` : user.uri;
}

/**
 * dst の alsoKnownAs を辿り、movedToUri が dst を指す旧アカウントが実在するかを調べる。
 */
export async function validateAlsoKnownAs(
	deps: ApPersonDependencies,
	dstInput: MiLocalUser | MiRemoteUser,
	check: (
		oldUser: MiLocalUser | MiRemoteUser | null,
		newUser: MiLocalUser | MiRemoteUser,
	) => boolean | Promise<boolean> = () => true,
	instant = false,
): Promise<MiLocalUser | MiRemoteUser | null> {
	let dst = dstInput;
	let resultUser: MiLocalUser | MiRemoteUser | null = null;

	if (dst.host != null) {
		if (Date.now() - (dst.lastFetchedAt?.getTime() ?? 0) > 10 * 1000) {
			await updatePerson(deps, dst.uri, dst);
		}
		dst = (await fetchPerson(deps, dst.uri)) ?? dst;
	}

	if (!dst.alsoKnownAs || dst.alsoKnownAs.length === 0) {
		return null;
	}

	const dstUri = getUserUriForApPerson(deps.config, dst);

	for (const srcUri of dst.alsoKnownAs) {
		try {
			let src = await fetchPerson(deps, srcUri);
			// このサーバーに存在しない旧アカウントにはフォロー関係がないため対象外とする。
			if (!src) {
				continue;
			}

			if (dst.host != null && src.host != null) {
				if (Date.now() - (src.lastFetchedAt?.getTime() ?? 0) > 10 * 1000) {
					await updatePerson(deps, srcUri, src);
				}
				src = (await fetchPerson(deps, srcUri)) ?? src;
			}

			if (src.movedToUri === dstUri) {
				if (await check(resultUser, src)) {
					resultUser = src;
				}
				if (instant && resultUser) {
					return resultUser;
				}
			}
		} catch {
			/* エラーが発生した候補は対象外とする。 */
		}
	}

	return resultUser;
}

export const federationUpdateRemoteUserParamDef = z.object({
	userId: misskeyId(),
});

export async function handleApiFederationUpdateRemoteUser(
	deps: ApPersonDependencies,
	params: Params<typeof federationUpdateRemoteUserParamDef>,
): Promise<void> {
	const user = await fetchUserByIdFromDatabase(deps.db, params.userId);
	// runApiEndpoint が 500 に変換しないよう、入力不備は明示的な API エラーにする。
	if (user == null) {
		throw new ApiError({
			status: 400,
			message: 'No such user.',
			code: 'NO_SUCH_USER',
			id: '15348ddd-432d-49c2-8a5a-8069753becff',
		});
	}
	if (user.host == null) {
		throw new ApiError({
			status: 400,
			message: 'User is not a remote user.',
			code: 'NOT_REMOTE_USER',
			id: 'e3ad347a-2493-4f8f-bac0-f91c88daa754',
		});
	}

	await updatePerson(deps, user.uri!, user as MiRemoteUser);
}

type WebfingerLink = {
	href: string;
	rel?: string;
};

type WebfingerResult = {
	links: WebfingerLink[];
	subject: string;
};

const webfingerUrlRegex = /^https?:\/\//;
const webfingerAcctRegex = /^([^@]+)@(.*)/;

async function webfinger(
	deps: { httpRequestService: Pick<HttpRequestService, 'getJson'> },
	query: string,
): Promise<WebfingerResult> {
	let url: string;
	if (webfingerUrlRegex.test(query)) {
		const u = new URL(query);
		url = `${u.protocol}//${u.host}/.well-known/webfinger?${urlQuery({ resource: query })}`;
	} else {
		const m = query.match(webfingerAcctRegex);
		if (!m) {
			throw new Error(`Invalid query (${query})`);
		}
		const hostname = m[2];
		const useHttp =
			process.env['MISSKEY_WEBFINGER_USE_HTTP'] && process.env['MISSKEY_WEBFINGER_USE_HTTP'].toLowerCase() === 'true';
		url = `http${useHttp ? '' : 's'}://${hostname}/.well-known/webfinger?${urlQuery({ resource: `acct:${query}` })}`;
	}

	return await deps.httpRequestService.getJson<WebfingerResult>(url, 'application/jrd+json, application/json');
}

async function resolveSelf(
	deps: { httpRequestService: Pick<HttpRequestService, 'getJson'> },
	acctLower: string,
): Promise<WebfingerLink> {
	const finger = await webfinger(deps, acctLower).catch((err) => {
		throw new Error(`Failed to WebFinger for ${acctLower}: ${err.statusCode ?? err.message}`);
	});
	const self = finger.links.find((link) => link.rel != null && link.rel.toLowerCase() === 'self');
	if (!self) {
		throw new Error('self link not found');
	}
	return self;
}

/**
 * リモートユーザーが未登録ならWebFingerで解決して作成し、登録済みかつ
 * 24時間以上再取得していなければWebFinger→updatePersonForApiで再同期する。
 */
export async function resolveUser(
	deps: ApPersonDependencies,
	username: string,
	host: string | null,
): Promise<MiLocalUser | MiRemoteUser> {
	const usernameLower = username.toLowerCase();

	if (host == null || toPuny(host) === toPuny(deps.config.runtime.host)) {
		const localUser = await fetchLocalUserByUsernameFromDatabase(deps.db, usernameLower);
		if (localUser == null) {
			throw new Error('user not found');
		}
		return localUser;
	}

	const punyHost = toPuny(host);
	const user = (await fetchUserByUsernameAndHostFromDatabase(deps.db, usernameLower, punyHost)) as MiRemoteUser | null;

	const acctLower = `${usernameLower}@${punyHost}`;

	if (user == null) {
		const self = await resolveSelf(deps, acctLower);

		if (punyHostOfUrl(self.href) === toPuny(deps.config.runtime.host)) {
			const local = parseLocalApUri(deps.config, self.href);
			if (local.local && local.type === 'users') {
				const u = await fetchUserFromApId(deps, self.href);
				if (u == null) {
					throw new Error('local user not found');
				}
				return u as MiLocalUser;
			}
		}

		return await createPerson(deps, self.href);
	}

	if (user.lastFetchedAt == null || Date.now() - user.lastFetchedAt.getTime() > 1000 * 60 * 60 * 24) {
		// 到達不能なホストへの連続再試行を防ぐため、通信前に最終取得日時を更新する。
		await updateUserLastFetchedAtInDatabase(deps.db, user.id, new Date());

		const self = await resolveSelf(deps, acctLower);

		if (user.uri !== self.href) {
			// WebFinger の応答が変わった場合は acct と Person ID の対応を更新する。
			// DB のホストはポートを含むので、URL 側もポート込みの同じ形で比べる。
			if (punyHostOfUrl(self.href) !== punyHost) {
				throw new Error('Invalid uri');
			}

			await updateUserUriByUsernameAndHostInDatabase(deps.db, usernameLower, punyHost, self.href);
		}

		await updatePerson(deps, self.href, user);

		const resynced = await fetchUserByUriFromDatabase(deps.db, self.href);
		if (resynced == null) {
			throw new Error('user not found');
		}
		return resynced as MiLocalUser | MiRemoteUser;
	}

	return user;
}
