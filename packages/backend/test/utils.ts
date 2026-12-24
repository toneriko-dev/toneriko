/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type { ClientOptions } from 'ws';
import WebSocket from 'ws';
import * as htmlParser from 'node-html-parser';
import type * as misskey from 'misskey-js';
import { DEFAULT_POLICIES } from '@/core/role/role-policies.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import type { ErrorBody } from '@/server/rest/error.js';
import { omitUndefined } from '@/misc/clone.js';
import { resolveStreamingUrl, resolveTargetUrl, startJobQueue, testTarget } from './target.js';
import { expect } from 'vitest';

export { resolveStreamingUrl, resolveTargetUrl, startJobQueue } from './target.js';
export type { TestJobQueueRuntime } from './target.js';

export interface UserToken {
	token: string;
	bearer?: boolean;
}

export type SystemWebhookPayload = {
	server: string;
	hookId: string;
	eventId: string;
	createdAt: string;
	type: string;
	body: any;
};

export const port = Number(testTarget.transportUrl.port || (testTarget.transportUrl.protocol === 'https:' ? 443 : 80));
export const origin = testTarget.instanceUrl.origin;
export const host = testTarget.instanceUrl.host;
export const oauthClientPort = testTarget.oauthClientPort;

export const WEBHOOK_HOST = 'http://localhost:15080';
export const WEBHOOK_PORT = 15_080;

export type ApiRequest<
	E extends keyof misskey.Endpoints,
	P extends misskey.Endpoints[E]['req'] = misskey.Endpoints[E]['req'],
> = {
	endpoint: E;
	parameters: P;
	user: UserToken | undefined;
};

/** ポーリングのデフォルト値。timeout は問い合わせ時間ぶんの余裕を含む。待ちが長い対象は timeout だけ上書きする。 */
export const POLL = { timeout: 5000, interval: 100 } as const;

export const successfulApiCall = async <E extends keyof misskey.Endpoints, P extends misskey.Endpoints[E]['req']>(
	request: ApiRequest<E, P>,
	assertion: {
		status?: number;
	} = {},
): Promise<misskey.api.SwitchCaseResponseType<E, P>> => {
	const { endpoint, parameters, user } = request;
	const res = await api(endpoint, parameters, user);
	const status = assertion.status ?? (res.body == null ? 204 : 200);
	expect(res.status, inspect(res.body, { depth: 5, colors: true })).toBe(status);

	return res.body as misskey.api.SwitchCaseResponseType<E, P>;
};

export const failedApiCall = async <E extends keyof misskey.Endpoints, P extends misskey.Endpoints[E]['req']>(
	request: ApiRequest<E, P>,
	assertion: {
		status: number;
		code: string;
		id: string;
	},
): Promise<void> => {
	const { endpoint, parameters, user } = request;
	const { status, code, id } = assertion;
	const res = await api(endpoint, parameters, user);
	expect(res.status, inspect(res.body)).toBe(status);
	assert.ok(res.body);
	expect(castAsError(res.body as any).error.code, inspect(res.body)).toBe(code);
	expect(castAsError(res.body as any).error.id, inspect(res.body)).toBe(id);
};

export const api = async <E extends keyof misskey.Endpoints, P extends misskey.Endpoints[E]['req']>(
	path: E,
	params: P,
	me?: UserToken,
): Promise<{
	status: number;
	headers: Headers;
	body: misskey.api.SwitchCaseResponseType<E, P>;
}> => {
	const bodyAuth: Record<string, string> = {};
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
	};

	if (me?.bearer) {
		headers['Authorization'] = `Bearer ${me.token}`;
	} else if (me) {
		bodyAuth['i'] = me.token;
	}

	const res = await relativeFetch(`api/${path}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(Object.assign(bodyAuth, params)),
		redirect: 'manual',
	});

	const body =
		res.headers.get('content-type') === 'application/json; charset=utf-8'
			? ((await res.json()) as misskey.api.SwitchCaseResponseType<E, P>)
			: null;

	return {
		status: res.status,
		headers: res.headers,
		// 非 JSON 応答では実際の body は null だが、このヘルパーの戻り値型は成功時の SDK 型に合わせる。
		body: body!,
	};
};

export const relativeFetch = async (path: string, init?: RequestInit | undefined) => {
	return await fetch(resolveTargetUrl(path), init);
};

export function randomString(chars = 'abcdefghijklmnopqrstuvwxyz0123456789', length = 16) {
	let randomString = '';
	for (let i = 0; i < length; i++) {
		randomString += chars[Math.floor(Math.random() * chars.length)];
	}
	return randomString;
}

function timeoutPromise<T>(p: Promise<T>, timeout: number): Promise<T> {
	return Promise.race([
		p,
		new Promise((reject) => {
			setTimeout(() => {
				reject(new Error('timed out'));
			}, timeout);
		}) as never,
	]);
}

export const signup = async (
	params?: Partial<misskey.Endpoints['signup']['req']>,
): Promise<NonNullable<misskey.Endpoints['signup']['res']>> => {
	const q = {
		username: randomString(),
		password: 'test',
		...params,
	};

	const res = await api('signup', q);
	if (res.body == null) throw new Error('signup is waiting for an email confirmation');

	return res.body;
};

export const post = async (
	user: UserToken,
	params: misskey.Endpoints['notes/create']['req'],
): Promise<misskey.entities.Note> => {
	const q = params;

	const res = await api('notes/create', q, user);

	// このヘルパーは成功レスポンスを前提とするため、API 型で null 許容の createdNote に非 null アサーションが必要。
	return (res.body ? res.body.createdNote : null)!;
};

export const createAppToken = async (user: UserToken, permissions: (typeof misskey.permissions)[number][]) => {
	const res = await api(
		'miauth/gen-token',
		{
			session: randomUUID(),
			permission: permissions,
		},
		user,
	);

	return (res.body as misskey.entities.MiauthGenTokenResponse).token;
};

export const hiddenNote = (note: misskey.entities.Note): misskey.entities.Note => {
	const temp: misskey.entities.Note = {
		...note,
		fileIds: [],
		files: [],
		text: null,
		cw: null,
		isHidden: true,
	};
	delete temp.visibleUserIds;
	delete temp.poll;
	return temp;
};

export const react = async (user: UserToken, note: misskey.entities.Note, reaction: string): Promise<void> => {
	await api(
		'notes/reactions/create',
		{
			noteId: note.id,
			reaction,
		},
		user,
	);
};

export const userList = async (
	user: UserToken,
	userList: Partial<misskey.entities.UserList> = {},
): Promise<misskey.entities.UserList> => {
	const res = await api(
		'users/lists/create',
		{
			name: 'test',
			...userList,
		},
		user,
	);
	return res.body;
};

export const page = async (
	user: UserToken,
	page: Partial<misskey.entities.Page> = {},
): Promise<misskey.entities.Page> => {
	const res = await api(
		'pages/create',
		{
			alignCenter: false,
			content: [
				{
					id: '2be9a64b-5ada-43a3-85f3-ec3429551ded',
					text: 'Hello World!',
					type: 'text',
				},
			],
			eyeCatchingImageId: null,
			font: 'sans-serif' as any,
			hideTitleWhenPinned: false,
			name: '1678594845072',
			script: '',
			summary: null,
			title: '',
			variables: [],
			...page,
		},
		user,
	);
	return res.body;
};

export const play = async (
	user: UserToken,
	play: Partial<misskey.entities.Flash> = {},
): Promise<misskey.entities.Flash> => {
	const res = await api(
		'flash/create',
		{
			permissions: [],
			script: 'test',
			summary: '',
			title: 'test',
			...play,
		},
		user,
	);
	return res.body;
};

export const clip = async (
	user: UserToken,
	clip: Partial<misskey.entities.Clip> = {},
): Promise<misskey.entities.Clip> => {
	const res = await api(
		'clips/create',
		{
			description: null,
			isPublic: true,
			name: 'test',
			...clip,
		},
		user,
	);
	return res.body;
};

export const galleryPost = async (
	user: UserToken,
	galleryPost: Partial<misskey.entities.GalleryPost> = {},
): Promise<misskey.entities.GalleryPost> => {
	const res = await api(
		'gallery/posts/create',
		{
			description: null,
			fileIds: [],
			isSensitive: false,
			title: 'test',
			...galleryPost,
		},
		user,
	);
	return res.body;
};

export const channel = async (
	user: UserToken,
	channel: Partial<misskey.entities.Channel> = {},
): Promise<misskey.entities.Channel> => {
	const res = await api(
		'channels/create',
		{
			bannerId: null,
			description: null,
			name: 'test',
			...channel,
		},
		user,
	);
	return res.body;
};

export const role = async (
	user: UserToken,
	role: Partial<misskey.entities.Role> = {},
	policies: any = {},
): Promise<misskey.entities.Role> => {
	const res = await api(
		'admin/roles/create',
		{
			asBadge: false,
			canEditMembersByModerator: false,
			color: null,
			condFormula: {
				id: 'ebef1684-672d-49b6-ad82-1b3ec3784f85',
				type: 'isRemote',
			} as any,
			description: '',
			displayOrder: 0,
			iconUrl: null,
			isAdministrator: false,
			isModerator: false,
			isPublic: false,
			name: 'New Role',
			target: 'manual',
			policies: {
				...Object.fromEntries(
					Object.entries(DEFAULT_POLICIES).map(([k, v]) => [
						k,
						{
							priority: 0,
							useDefault: true,
							value: v,
						},
					]),
				),
				...policies,
			},
			...role,
		},
		user,
	);
	return res.body;
};

interface UploadOptions {
	path?: string | URL;
	name?: string;
	folderId?: string;
	blob?: Blob;
}

export const uploadFile = async (
	user?: UserToken,
	{ path, name, folderId, blob }: UploadOptions = {},
): Promise<{
	status: number;
	headers: Headers;
	body: misskey.entities.DriveFile | null;
}> => {
	const absPath =
		path == null
			? new URL('resources/192.jpg', import.meta.url)
			: isAbsolute(path.toString())
				? new URL(path)
				: new URL(path, new URL('resources/', import.meta.url));

	const formData = new FormData();
	const headers: Record<string, string> = {};
	// 認証はファイルを受け取る前に行われるため、i はファイルより先に置く。
	if (user?.bearer) {
		headers['Authorization'] = `Bearer ${user.token}`;
	} else if (user) {
		formData.append('i', user.token);
	}

	formData.append('file', blob ?? new Blob([new Uint8Array(await readFile(absPath))]), basename(absPath.toString()));

	formData.append('force', 'true');
	if (name) {
		formData.append('name', name);
	}
	if (folderId) {
		formData.append('folderId', folderId);
	}

	const res = await relativeFetch('api/drive/files/create', {
		method: 'POST',
		body: formData,
		headers,
	});

	const body = res.status !== 204 ? ((await res.json()) as misskey.Endpoints['drive/files/create']['res']) : null;
	return {
		status: res.status,
		headers: res.headers,
		body,
	};
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type UploadedDriveFile = Pick<misskey.entities.DriveFile, 'id' | 'name' | 'type'>;

export function parseUploadedDriveFile(value: unknown): UploadedDriveFile {
	if (
		!isRecord(value) ||
		typeof value['id'] !== 'string' ||
		typeof value['name'] !== 'string' ||
		typeof value['type'] !== 'string'
	) {
		throw new Error('urlUploadFinished did not include a valid file');
	}

	return {
		id: value['id'],
		name: value['name'],
		type: value['type'],
	};
}

export const uploadUrl = async (user: UserToken, url: string): Promise<UploadedDriveFile> => {
	const marker = Math.random().toString();

	const catcher = makeStreamCatcher(
		user,
		'main',
		(msg) => msg.type === 'urlUploadFinished' && msg.body['marker'] === marker,
		(msg) => parseUploadedDriveFile(msg.body['file']),
		60 * 1000,
	);

	await api(
		'drive/files/upload-from-url',
		{
			url,
			marker,
			force: true,
		},
		user,
	);

	return catcher;
};

export type StreamMessageBody = Record<string, unknown>;

export type StreamMessage = Record<string, any> & {
	type: string;
	body: StreamMessageBody;
};

function isStreamMessage(value: unknown): value is StreamMessage {
	return isRecord(value) && typeof value['type'] === 'string' && isRecord(value['body']);
}

export function connectStream<C extends keyof misskey.Channels>(
	user: UserToken,
	channel: C,
	listener: (message: StreamMessage) => any,
	params?: misskey.Channels[C]['params'],
): Promise<WebSocket> {
	return new Promise((res, rej) => {
		const url = resolveStreamingUrl();
		const options: ClientOptions = {};
		if (user.bearer) {
			options.headers = { Authorization: `Bearer ${user.token}` };
		} else {
			url.searchParams.set('i', user.token);
		}
		const ws = new WebSocket(url, options);

		// Bunランタイムのws互換実装は 'unexpected-response' を発火せず 'error' になる。
		// どちらも拾わないと接続失敗時にPromiseが永久に未解決となりテストがタイムアウトする
		ws.on('unexpected-response', (req, res) => rej(res));
		ws.on('error', (err) => rej(err));
		ws.on('open', () => {
			ws.on('message', (data) => {
				let msg: unknown;
				try {
					msg = JSON.parse(data.toString());
				} catch {
					return;
				}
				if (!isRecord(msg) || typeof msg['type'] !== 'string' || !isRecord(msg['body'])) {
					return;
				}

				if (msg['type'] === 'channel' && msg['body']['id'] === 'a' && isStreamMessage(msg['body'])) {
					listener(msg['body']);
				} else if (msg['type'] === 'connected' && msg['body']['id'] === 'a') {
					res(ws);
				}
			});

			ws.send(
				JSON.stringify({
					type: 'connect',
					body: {
						channel,
						id: 'a',
						pong: true,
						params,
					},
				}),
			);
		});
	});
}

/**
 * 流れないことを確かめるときの待ち時間。trgr の完了から数える。流れる場合の到着は trgr の完了から
 * 数 ms 以内に収まる。
 */
const STREAM_ABSENCE_WAIT_MS = 500;

export const waitFire = async <C extends keyof misskey.Channels>(
	user: UserToken,
	channel: C,
	trgr: () => any,
	cond: (msg: StreamMessage) => boolean,
	params?: misskey.Channels[C]['params'],
	timeout = STREAM_ABSENCE_WAIT_MS,
) => {
	let ws: WebSocket | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		let callback: (msg: StreamMessage) => void;
		const receivedPromise = new Promise<boolean>((resolve) => {
			callback = (msg: StreamMessage) => {
				if (cond(msg)) {
					resolve(true);
				}
			};
		});

		ws = await connectStream(user, channel, callback!, params);
		await trgr();

		return await Promise.race([
			receivedPromise,
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), timeout);
			}),
		]);
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
		if (ws) {
			ws.terminate();
		}
	}
};

/**
 * WebSocketストリームから特定条件の通知を拾うプロミスを生成する。
 * @param user ユーザー認証情報
 * @param channel チャンネル
 * @param cond 条件
 * @param extractor 取り出し処理
 * @param timeout ミリ秒タイムアウト
 * @returns 時間内に正常に処理できた場合に通知からextractorを通した値を得る
 */
export function makeStreamCatcher<T>(
	user: UserToken,
	channel: keyof misskey.Channels,
	cond: (message: StreamMessage) => boolean,
	extractor: (message: StreamMessage) => T,
	timeout = 60 * 1000,
): Promise<T> {
	let ws: WebSocket | undefined;
	const p = new Promise<T>((resolve, reject) => {
		void connectStream(user, channel, (msg) => {
			try {
				if (cond(msg)) {
					resolve(extractor(msg));
				}
			} catch (error) {
				reject(error);
			}
		}).then((socket) => {
			ws = socket;
		}, reject);
	}).finally(() => {
		ws?.close();
	});

	return timeoutPromise(p, timeout);
}

export type SimpleGetResponse = {
	status: number;
	body: any | null;
	type: string | null;
	location: string | null;
};
export const simpleGet = async (
	path: string,
	accept = '*/*',
	cookie: any = undefined,
	bodyExtractor: (res: Response) => Promise<string | null> = (_) => Promise.resolve(null),
): Promise<SimpleGetResponse> => {
	const res = await relativeFetch(path, {
		headers: {
			Accept: accept,
			Cookie: cookie,
		},
		redirect: 'manual',
	});

	const jsonTypes = ['application/json; charset=utf-8', 'application/activity+json; charset=utf-8'];
	const htmlTypes = ['text/html; charset=utf-8'];

	if (
		res.ok &&
		(accept.startsWith('application/activity+json') ||
			(accept.startsWith('application/ld+json') && accept.includes('https://www.w3.org/ns/activitystreams')))
	) {
		validateContentTypeSetAsActivityPub(res);
	}

	const body = jsonTypes.includes(res.headers.get('content-type') ?? '')
		? await res.json()
		: htmlTypes.includes(res.headers.get('content-type') ?? '')
			? htmlParser.parse(await res.text())
			: await bodyExtractor(res);

	return {
		status: res.status,
		body,
		type: res.headers.get('content-type'),
		location: res.headers.get('location'),
	};
};

/**
 * ページサイズを変えて取得結果と expected の順序・内容を照合する。
 * 降順では until カーソルを、offsetBy === 'offset' では数値 offset も検証する。
 * @param expected API の返却順と一致する期待値
 * @param fetchEntities ページング条件を受け取る API 呼び出し
 * @param offsetBy カーソルに使うキー、または数値 offset
 * @param ordering 'desc' の場合だけ until カーソルの検証を実行する
 */
export async function testPaginationConsistency<Entity extends { id: string; createdAt?: string }>(
	expected: Entity[],
	fetchEntities: (paginationParam: {
		limit?: number;
		offset?: number;
		sinceId?: string;
		untilId?: string;
		sinceDate?: number;
		untilDate?: number;
	}) => Promise<Entity[]>,
	offsetBy: 'offset' | 'id' | 'createdAt' = 'id',
	ordering: 'desc' | 'asc' = 'desc',
): Promise<void> {
	const rangeToParam = (p: { limit?: number; until?: Entity; since?: Entity }): object => {
		if (offsetBy === 'id') {
			return omitUndefined({ limit: p.limit, sinceId: p.since?.id, untilId: p.until?.id });
		}
		const sinceDate = p.since?.createdAt !== undefined ? new Date(p.since.createdAt).getTime() : undefined;
		const untilDate = p.until?.createdAt !== undefined ? new Date(p.until.createdAt).getTime() : undefined;
		return omitUndefined({ limit: p.limit, sinceDate, untilDate });
	};

	for (const limit of [1, 5, 10, 100, undefined]) {
		if (ordering === 'desc') {
			let last = await fetchEntities(omitUndefined({ limit }));
			const actual: Entity[] = [];
			while (last.length !== 0) {
				actual.push(...last);
				last = await fetchEntities(rangeToParam(omitUndefined({ limit, until: last.at(-1) })));
			}
			expect(actual.map(({ id, createdAt }) => id + ':' + createdAt)).toStrictEqual(
				expected.map(({ id, createdAt }) => id + ':' + createdAt),
			);
		}

		if (offsetBy === 'offset') {
			let last = await fetchEntities(omitUndefined({ limit, offset: 0 }));
			let offset = limit ?? 10;
			const actual: Entity[] = [];
			while (last.length !== 0) {
				actual.push(...last);
				last = await fetchEntities(omitUndefined({ limit, offset }));
				offset += limit ?? 10;
			}
			expect(actual.map(({ id, createdAt }) => id + ':' + createdAt)).toStrictEqual(
				expected.map(({ id, createdAt }) => id + ':' + createdAt),
			);
		}
	}
}

export async function initTestDb(justBorrow = false, _initEntities?: unknown[]) {
	if (process.env['NODE_ENV'] !== 'test') {
		throw new Error('NODE_ENV is not a test');
	}

	if (!justBorrow) {
		const { resetTestDatabase } = await import('./fixtures.js');
		await resetTestDatabase();
	}

	return {
		destroy: async () => {},
	};
}

export async function sendEnvUpdateRequest(params: { key: string; value?: string }) {
	const res = await fetch(new URL('env', testTarget.controlUrl), {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(params),
	});

	if (res.status !== 200) {
		throw new Error('server env update failed.');
	}
}

export async function sendEnvResetRequest() {
	const res = await fetch(new URL('env-reset', testTarget.controlUrl), {
		method: 'POST',
		body: JSON.stringify({}),
	});

	if (res.status !== 200) {
		throw new Error('server env reset failed.');
	}
}

// 実行時の検証は行わないため、エラーレスポンスを確認する異常系アサーションに限って使う。
export function castAsError(obj: unknown): ErrorBody {
	return obj as ErrorBody;
}

/**
 * 送出されないことを確かめるときの待ち時間。操作の完了から数える。送出される場合の到着は
 * 操作の開始から百数十 ms 以内に収まる。
 */
const WEBHOOK_ABSENCE_WAIT_MS = 1000;

/** postAction の完了と webhook の受信を両方待つ。完了後 WEBHOOK_ABSENCE_WAIT_MS 以内に届かなければ 'timeout' で失敗する。 */
export async function captureWebhook<T = SystemWebhookPayload>(
	postAction: () => Promise<void>,
	port = WEBHOOK_PORT,
): Promise<T> {
	let resolveBody: (value: string) => void = () => {};
	const received = new Promise<string>((resolve) => {
		resolveBody = resolve;
	});
	const server = createServer((req, res) => {
		if (req.url !== '/') {
			res.statusCode = 404;
			res.end();
			return;
		}

		const chunks: Buffer[] = [];
		req.on('data', (chunk) => {
			chunks.push(Buffer.from(chunk));
		});
		req.on('end', () => {
			res.statusCode = 200;
			res.end('ok');
			resolveBody(Buffer.concat(chunks).toString('utf8'));
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, resolve);
	});
	let timeoutHandle: NodeJS.Timeout | undefined;
	try {
		await postAction();
		const result = await Promise.race([
			received,
			new Promise<never>((_, reject) => {
				timeoutHandle = setTimeout(() => reject(new Error('timeout')), WEBHOOK_ABSENCE_WAIT_MS);
			}),
		]);
		return JSON.parse(result) as T;
	} finally {
		clearTimeout(timeoutHandle);
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
		});
	}
}
