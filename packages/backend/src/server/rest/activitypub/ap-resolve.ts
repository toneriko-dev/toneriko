/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { toPuny } from '@/misc/to-puny.js';
import { isHostInAllowList, isHostInDenyList } from '@/misc/host-list.js';
import { parseUntrustedHtml } from '@/misc/parse-untrusted-html.js';
import type { Config } from '@/config.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { ApRequestCreator } from '@/core/activitypub/ap-request.js';
import { FetchAllowSoftFailMask, assertActivityMatchesUrl } from '@/core/activitypub/misc/check-against-url.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import { isCollectionOrOrderedCollection, getApId } from '@/core/activitypub/type.js';
import type { ICollection, IObject, IOrderedCollection } from '@/core/activitypub/type.js';
import { fetchOrCreateSystemAccountInDatabase } from '@/core/system-account/system-account-logic.js';
import { fetchFollowRequestByIdFromDatabase } from '@/core/user/follow-request-store.js';
import {
	fetchNoteByIdFromDatabase,
	fetchNoteByIdOrFailFromDatabase,
	fetchNoteByUriFromDatabase,
} from '@/core/note/note-store.js';
import { fetchNoteReactionByIdOrFailFromDatabase } from '@/core/note/note-reaction-store.js';
import { fetchPollByNoteIdOrFailFromDatabase } from '@/core/note/poll-store.js';
import {
	fetchLocalUserByIdFromDatabase,
	fetchRemoteUserByIdFromDatabase,
	fetchUserByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	fetchUserByUriFromDatabase,
} from '@/core/user/user-store.js';
import { fetchUserKeypairFromDatabaseCached } from '@/core/user/user-keypair-store.js';
import { fetchUserPublickeyByKeyIdFromDatabase } from '@/core/user/user-publickey-store.js';
import type { MiUserPublickey } from '@/models/UserPublickey.js';
import { genId } from '@/misc/id/gen-id.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import type { MiNote } from '@/models/Note.js';
import type { MiLocalUser, MiRemoteUser, MiUser } from '@/models/User.js';
import { addActivityContext, renderCreate, renderLike, renderNote } from '../../../core/activitypub/notes-ap.js';
import { renderPerson } from '../account/account-update.js';
import type { AccountUpdateDependencies } from '../account/account-update.js';

export type ApResolveDependencies = AccountUpdateDependencies & {
	httpRequestService: HttpRequestService;
};

type LocalApUriParseResult =
	| {
			local: true;
			id: string | undefined;
			type: string | undefined;
			rest?: string;
	  }
	| {
			local: false;
			uri: string;
	  };

export function extractDbHost(uri: string): string {
	const url = new URL(uri);
	return toPuny(url.host);
}

function punyHost(url: string): string {
	const urlObj = new URL(url);
	return `${toPuny(urlObj.hostname)}${urlObj.port.length > 0 ? ':' + urlObj.port : ''}`;
}

export function isSelfHost(config: Pick<Config, 'runtime'>, host: string | null): boolean {
	if (host == null) {
		return true;
	}
	return toPuny(config.runtime.host) === toPuny(host);
}

export function isFederationAllowedHost(
	config: Pick<Config, 'runtime'>,
	meta: Pick<import('@/models/entities.js').MiMeta, 'federation' | 'federationHosts' | 'blockedHosts'>,
	host: string,
): boolean {
	if (isSelfHost(config, host)) {
		return true;
	}
	if (meta.federation === 'none') {
		return false;
	}
	if (meta.federation === 'specified' && !isHostInAllowList(meta.federationHosts, host)) {
		return false;
	}
	if (isHostInDenyList(meta.blockedHosts, host)) {
		return false;
	}
	return true;
}

export function isFederationAllowedUri(
	config: Pick<Config, 'runtime'>,
	meta: Pick<import('@/models/entities.js').MiMeta, 'federation' | 'federationHosts' | 'blockedHosts'>,
	uri: string,
): boolean {
	return isFederationAllowedHost(config, meta, extractDbHost(uri));
}

export function parseLocalApUri(
	config: { runtime: Pick<Config['runtime'], 'host'> },
	uri: string,
): LocalApUriParseResult {
	const url = new URL(uri);
	if (toPuny(url.host) !== toPuny(config.runtime.host)) {
		return { local: false, uri: url.href };
	}

	const [, type, id, ...rest] = url.pathname.split('/');
	return {
		local: true,
		type,
		id,
		...(rest.length === 0 ? {} : { rest: rest.join('/') }),
	};
}

export async function fetchNoteFromApId(
	deps: { config: Pick<Config, 'runtime'>; db: MiDrizzleDatabase },
	value: string | IObject,
): Promise<MiNote | null> {
	const parsed = parseLocalApUri(deps.config, getApId(value));
	if (parsed.local) {
		if (parsed.type !== 'notes' || parsed.id == null) {
			return null;
		}
		return await fetchNoteByIdFromDatabase(deps.db, parsed.id);
	}
	return await fetchNoteByUriFromDatabase(deps.db, parsed.uri);
}

export async function fetchUserFromApId(
	deps: { config: Pick<Config, 'runtime'>; db: MiDrizzleDatabase },
	value: string | IObject,
): Promise<MiLocalUser | MiRemoteUser | null> {
	const parsed = parseLocalApUri(deps.config, getApId(value));
	if (parsed.local) {
		if (parsed.type !== 'users' || parsed.id == null) {
			return null;
		}
		const user = await fetchUserByIdFromDatabase(deps.db, parsed.id);
		return user == null || user.isDeleted ? null : (user as MiLocalUser);
	}
	const user = await fetchUserByUriFromDatabase(deps.db, parsed.uri);
	return user == null || user.isDeleted ? null : (user as MiRemoteUser);
}

export type AuthUser = {
	user: MiRemoteUser;
	key: MiUserPublickey | null;
};

export async function fetchAuthUserFromKeyId(deps: { db: MiDrizzleDatabase }, keyId: string): Promise<AuthUser | null> {
	const key = await fetchUserPublickeyByKeyIdFromDatabase(deps.db, keyId);
	if (key == null) {
		return null;
	}

	const user = await fetchUserByIdFromDatabase(deps.db, key.userId);
	if (user == null || user.isDeleted) {
		return null;
	}

	return { user: user as MiRemoteUser, key };
}

function renderQuestion(
	config: Pick<Config, 'instance'>,
	user: { id: MiUser['id'] },
	note: { id: string; text: string | null },
	poll: { multiple: boolean; choices: string[]; votes: number[] },
): Record<string, unknown> {
	return {
		type: 'Question',
		id: `${config.instance.url}/questions/${note.id}`,
		actor: `${config.instance.url}/users/${user.id}`,
		content: note.text ?? '',
		[poll.multiple ? 'anyOf' : 'oneOf']: poll.choices.map((text, i) => ({
			name: text,
			_misskey_votes: poll.votes[i],
			replies: {
				type: 'Collection',
				totalItems: poll.votes[i],
			},
		})),
	};
}

function renderFollow(
	config: Pick<Config, 'instance'>,
	follower: MiLocalUser | MiRemoteUser,
	followee: MiLocalUser | MiRemoteUser,
	requestId?: string | null,
): Record<string, unknown> {
	const uri = (user: MiLocalUser | MiRemoteUser) =>
		user.host != null ? user.uri! : `${config.instance.url}/users/${user.id}`;
	return {
		id: requestId ?? `${config.instance.url}/follows/${follower.id}/${followee.id}`,
		type: 'Follow',
		actor: uri(follower),
		object: uri(followee),
	};
}

async function resolveLocalApObject(deps: ApResolveDependencies, url: string): Promise<IObject> {
	const parsed = parseLocalApUri(deps.config, url);
	if (!parsed.local) {
		throw new IdentifiableError('02b40cd0-fa92-4b0c-acc9-fb2ada952ab8', 'resolveLocal: not local');
	}
	if (parsed.id == null) {
		throw new IdentifiableError('7a5d2fc0-94bc-4db6-b8b8-1bf24a2e23d0', `resolveLocal: type ${parsed.type} unhandled`);
	}

	switch (parsed.type) {
		case 'notes': {
			const note = await fetchNoteByIdOrFailFromDatabase(deps.db, parsed.id);
			if (parsed.rest === 'activity') {
				const rendered = await renderNote(deps, note, true);
				return addActivityContext(deps.config, renderCreate(deps.config, rendered, note)) as unknown as IObject;
			}
			return (await renderNote(deps, note, true)) as unknown as IObject;
		}
		case 'users': {
			const user = await fetchUserByIdOrFailFromDatabase(deps.db, parsed.id);
			return (await renderPerson(deps, user as MiLocalUser)) as unknown as IObject;
		}
		case 'questions': {
			const note = await fetchNoteByIdOrFailFromDatabase(deps.db, parsed.id);
			const poll = await fetchPollByNoteIdOrFailFromDatabase(deps.db, parsed.id);
			return renderQuestion(deps.config, { id: note.userId }, note, poll) as unknown as IObject;
		}
		case 'likes': {
			const reaction = await fetchNoteReactionByIdOrFailFromDatabase(deps.db, parsed.id);
			return addActivityContext(
				deps.config,
				await renderLike(deps, reaction, { uri: null, id: reaction.noteId }),
			) as unknown as IObject;
		}
		case 'follows': {
			const followRequest = await fetchFollowRequestByIdFromDatabase(deps.db, parsed.id);
			if (followRequest == null) {
				throw new IdentifiableError('a9d946e5-d276-47f8-95fb-f04230289bb0', 'resolveLocal: invalid follow request ID');
			}
			const [follower, followee] = await Promise.all([
				fetchLocalUserByIdFromDatabase(deps.db, followRequest.followerId),
				fetchRemoteUserByIdFromDatabase(deps.db, followRequest.followeeId),
			]);
			if (follower == null || followee == null) {
				throw new IdentifiableError(
					'06ae3170-1796-4d93-a697-2611ea6d83b6',
					'resolveLocal: follower or followee does not exist',
				);
			}
			return addActivityContext(deps.config, renderFollow(deps.config, follower, followee, url)) as unknown as IObject;
		}
		default:
			throw new IdentifiableError(
				'7a5d2fc0-94bc-4db6-b8b8-1bf24a2e23d0',
				`resolveLocal: type ${parsed.type} unhandled`,
			);
	}
}

async function signedGet(
	deps: ApResolveDependencies,
	url: string,
	user: { id: MiUser['id'] },
	allowSoftfail: FetchAllowSoftFailMask,
	followAlternate = true,
): Promise<IObject> {
	const keypair = await fetchUserKeypairFromDatabaseCached(deps.db, user.id);

	const req = await ApRequestCreator.createSignedGet({
		key: {
			privateKeyPem: keypair.privateKey,
			keyId: `${deps.config.instance.url}/users/${user.id}#main-key`,
		},
		url,
		additionalHeaders: {},
	});

	const res = await deps.httpRequestService.send(
		url,
		{
			method: req.request.method,
			headers: req.request.headers,
		},
		{
			throwErrorWhenResponseNotOk: true,
		},
	);

	const contentType = res.headers.get('content-type');

	if (res.ok && (contentType ?? '').split(';', 1)[0]?.trimEnd().toLowerCase() === 'text/html' && followAlternate) {
		const html = await res.text();

		try {
			const document = parseUntrustedHtml(html);
			const alternate = document.querySelector('head > link[rel="alternate"][type="application/activity+json"]');
			if (alternate) {
				const href = alternate.getAttribute('href');
				if (href && punyHost(url) === punyHost(href)) {
					return await signedGet(deps, href, user, allowSoftfail, false);
				}
			}
		} catch {
			// 解析・URL 検証・alternate の取得に失敗した場合も、元の応答の Content-Type 検証へ進む。
		}
	}

	validateContentTypeSetAsActivityPub(res);
	const finalUrl = res.url;
	const activity = (await res.json()) as IObject;
	assertActivityMatchesUrl(url, activity, finalUrl, allowSoftfail);

	return activity;
}

export type SignedPostDependencies = {
	config: Pick<Config, 'instance'>;
	db: MiDrizzleDatabase;
	httpRequestService: Pick<HttpRequestService, 'send'>;
};

export async function signedPost(
	deps: SignedPostDependencies,
	user: { id: MiUser['id'] },
	url: string,
	object: unknown,
	digest?: string,
	options: { signal?: AbortSignal; beforeRequest?: () => Promise<void> } = {},
): Promise<void> {
	const body = typeof object === 'string' ? object : JSON.stringify(object);

	const keypair = await fetchUserKeypairFromDatabaseCached(deps.db, user.id);

	const req = await ApRequestCreator.createSignedPost({
		key: {
			privateKeyPem: keypair.privateKey,
			keyId: `${deps.config.instance.url}/users/${user.id}#main-key`,
		},
		url,
		body,
		...(digest === undefined ? {} : { digest }),
		additionalHeaders: {},
	});

	await deps.httpRequestService.send(url, {
		method: req.request.method,
		headers: req.request.headers,
		body,
		...options,
	});
}

/** 同じ `history` で既に解決した URI か、解決の上限に達した。取り直しても結果は変わらない。 */
const ALREADY_RESOLVED_ERROR_ID = '0dc86cf6-7cd6-4e56-b1e6-5903d62d7ea5';
const RESOLVE_LIMIT_ERROR_ID = 'd592da9f-822f-4d91-83d7-4ceefabcf3d2';

export function isResolveHistoryError(error: unknown): boolean {
	return (
		error instanceof IdentifiableError &&
		(error.id === ALREADY_RESOLVED_ERROR_ID || error.id === RESOLVE_LIMIT_ERROR_ID)
	);
}

/**
 * 複数回の解決を跨いで再帰を防ぐ呼び出し元は、同じ `history` Set を明示的に使い回すこと。
 * 省略時は呼び出しごとに新しい Set を使うため、単発解決に限って使用できる。
 */
export async function resolveApObject(
	deps: ApResolveDependencies,
	value: string | IObject,
	allowSoftfail: FetchAllowSoftFailMask = FetchAllowSoftFailMask.Strict,
	history = new Set<string>(),
): Promise<IObject> {
	if (typeof value !== 'string') {
		return value;
	}

	if (value.includes('#')) {
		throw new IdentifiableError('b94fd5b1-0e3b-4678-9df2-dad4cd515ab2', `cannot resolve URL with fragment: ${value}`);
	}

	if (history.has(value)) {
		throw new IdentifiableError(ALREADY_RESOLVED_ERROR_ID, 'cannot resolve already resolved one');
	}
	if (history.size > 256) {
		throw new IdentifiableError(RESOLVE_LIMIT_ERROR_ID, `hit recursion limit: ${extractDbHost(value)}`);
	}
	history.add(value);

	const host = extractDbHost(value);
	if (isSelfHost(deps.config, host)) {
		return await resolveLocalApObject(deps, value);
	}

	if (!isFederationAllowedHost(deps.config, deps.meta, host)) {
		throw new IdentifiableError('09d79f9e-64f1-4316-9cfa-e75c4d091574', 'Instance is blocked');
	}

	const object = deps.meta.signToActivityPubGet
		? await signedGet(
				deps,
				value,
				await fetchOrCreateSystemAccountInDatabase({ db: deps.db, meta: deps.meta, genId }, 'actor'),
				allowSoftfail,
			)
		: await deps.httpRequestService.getActivityJson(value, undefined, allowSoftfail);

	const contextOk = Array.isArray(object['@context'])
		? (object['@context'] as unknown[]).includes('https://www.w3.org/ns/activitystreams')
		: object['@context'] === 'https://www.w3.org/ns/activitystreams';
	if (!contextOk) {
		throw new IdentifiableError('72180409-793c-4973-868e-5a118eb5519b', 'invalid response');
	}

	return object;
}

export async function resolveCollection(
	deps: ApResolveDependencies,
	value: string | IObject,
	history = new Set<string>(),
): Promise<ICollection | IOrderedCollection> {
	const collection =
		typeof value === 'string' ? await resolveApObject(deps, value, FetchAllowSoftFailMask.Strict, history) : value;

	if (isCollectionOrOrderedCollection(collection)) {
		return collection;
	}
	throw new IdentifiableError(
		'f100eccf-f347-43fb-9b45-96a0831fb635',
		`unrecognized collection type: ${collection.type}`,
	);
}
