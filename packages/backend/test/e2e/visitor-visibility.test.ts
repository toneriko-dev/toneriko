/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { Redis } from 'ioredis';
import WebSocket from 'ws';
import type * as misskey from 'misskey-js';
import {
	GLOBAL_NOTES_RANKING_WINDOW,
	incrementFeaturedRanking,
	PER_USER_NOTES_RANKING_WINDOW,
} from '@/core/featured/featured-ranking.js';
import { fixtureConfig } from '../fixtures.js';
import type { UserToken } from '../utils.js';
import {
	api,
	channel,
	clip,
	POLL,
	post,
	react,
	relativeFetch,
	resolveStreamingUrl,
	role,
	signup,
	successfulApiCall,
} from '../utils.js';

type Setting = 'all' | 'local' | 'none';
type Viewer = UserToken | undefined;
type Note = misskey.entities.Note;

const settings: Setting[] = ['all', 'local', 'none'];
/** 設定ごとに、未ログインの閲覧者に見えるべき投稿者 (ローカル・リモート)。 */
const visibleAuthors = { all: ['local', 'remote'], local: ['local'], none: [] } as const;

/** 流れないことを確かめるときに、流れるはずの処理が終わってから待つ時間。 */
const ABSENCE_WAIT_MS = 500;

describe('ugcVisibilityForVisitor (未ログインの閲覧者に見せる範囲)', () => {
	const remoteHost = 'visitor-remote.example.com';
	const tag = 'visitorvisibility';
	let root: misskey.entities.SignupResponse;
	let viewer: misskey.entities.SignupResponse;
	let local: misskey.entities.SignupResponse;
	let remote: misskey.entities.SignupResponse;
	let localNote: Note;
	let remoteNote: Note;
	let localChannelNote: Note;
	let remoteChannelNote: Note;
	/** ローカルとリモートの順に、localNote へ付いた返信・引用。 */
	let replies: Note[];
	let quotes: Note[];
	/** 返信先に remoteNote、その先に localNote を持つ投稿。 */
	let leaf: Note;
	let remoteParent: Note;
	let channelId: string;
	let clipId: string;
	let roleId: string;

	const setVisibility = async (value: Setting) => {
		await successfulApiCall({
			endpoint: 'admin/update-meta',
			parameters: { ugcVisibilityForVisitor: value },
			user: root,
		});
	};
	const ids = (notes: { id: string }[]) => notes.map((note) => note.id).sort();

	beforeAll(async () => {
		root = await signup({ username: 'root' });
		viewer = await signup({ username: 'viewer' });
		local = await signup({ username: 'localauthor' });
		remote = await signup({ username: 'remoteauthor', host: remoteHost });
		await successfulApiCall({
			endpoint: 'admin/roles/update-default-policies',
			parameters: { policies: { canSearchNotes: true } },
			user: root,
		});

		// 既定では連合が無効で、outbox が 403 を返す。
		await successfulApiCall({ endpoint: 'admin/update-meta', parameters: { federation: 'all' }, user: root });

		localNote = await post(local, { text: `${tag} local #${tag}` });
		remoteNote = await post(remote, { text: `${tag} remote #${tag}` });

		channelId = (await channel(root, { name: 'visitor' })).id;
		localChannelNote = await post(local, { text: 'channel local', channelId });
		remoteChannelNote = await post(remote, { text: 'channel remote', channelId });

		replies = [
			await post(local, { text: 'reply local', replyId: localNote.id }),
			await post(remote, { text: 'reply remote', replyId: localNote.id }),
		];
		quotes = [
			await post(local, { text: 'quote local', renoteId: localNote.id }),
			await post(remote, { text: 'quote remote', renoteId: localNote.id }),
		];
		remoteParent = replies[1]!;
		leaf = await post(local, { text: 'leaf', replyId: remoteParent.id });

		roleId = (await role(root, { isPublic: true, isExplorable: true })).id;
		for (const user of [local, remote]) {
			await successfulApiCall({ endpoint: 'admin/roles/assign', parameters: { roleId, userId: user.id }, user: root });
		}

		clipId = (await clip(local, { isPublic: true })).id;
		for (const note of [localNote, remoteNote]) {
			await successfulApiCall({ endpoint: 'clips/add-note', parameters: { clipId, noteId: note.id }, user: local });
		}
		await successfulApiCall({ endpoint: 'i/pin', parameters: { noteId: localNote.id }, user: local });
		const rootNote = await post(root, { text: 'pinned by root' });
		await successfulApiCall({ endpoint: 'i/pin', parameters: { noteId: rootNote.id }, user: root });
		await successfulApiCall({ endpoint: 'i/update', parameters: { publicReactions: true }, user: viewer });

		for (const note of [localNote, remoteNote, localChannelNote, remoteChannelNote]) {
			await react(viewer, note, '👍');
		}

		// ハイライトの集計はリアクションの一部だけを抽出して数え、リモートの投稿は全体の集計に入れない。取り出す側の
		// 絞り込みを見るため、集計へ直接入れる。全体のハイライトは最初の取得から 30 分キャッシュされるので、先に入れる。
		const redis = new Redis(fixtureConfig.valkey.primary);
		try {
			for (const note of [localNote, remoteNote]) {
				await incrementFeaturedRanking(redis, 'featuredGlobalNotesRanking', GLOBAL_NOTES_RANKING_WINDOW, note.id, 1);
				const perUser = `featuredPerUserNotesRanking:${note.userId}`;
				await incrementFeaturedRanking(redis, perUser, PER_USER_NOTES_RANKING_WINDOW, note.id, 1);
			}
			for (const note of [localChannelNote, remoteChannelNote]) {
				const inChannelRanking = `featuredInChannelNotesRanking:${channelId}`;
				await incrementFeaturedRanking(redis, inChannelRanking, GLOBAL_NOTES_RANKING_WINDOW, note.id, 1);
			}
		} finally {
			redis.disconnect();
		}
	}, 120_000);

	afterAll(async () => {
		await setVisibility('all');
	});

	/** 投稿者のホストで絞る一覧。body の結果を、対になる投稿だけに絞って比べる。 */
	const authorFiltered: [string, () => { local: Note; remote: Note }, (viewer: Viewer) => Promise<Note[]>][] = [
		['notes', main, async (v) => (await api('notes', { limit: 100 }, v)).body],
		['notes/global-timeline', main, async (v) => (await api('notes/global-timeline', { limit: 100 }, v)).body],
		['notes/featured', main, async (v) => (await api('notes/featured', { limit: 100 }, v)).body],
		['notes/featured (channel)', inChannel, async (v) => (await api('notes/featured', { channelId }, v)).body],
		['notes/search', main, async (v) => (await api('notes/search', { query: tag, limit: 100 }, v)).body],
		['notes/search-by-tag', main, async (v) => (await api('notes/search-by-tag', { tag, limit: 100 }, v)).body],
		['channels/timeline', inChannel, async (v) => (await api('channels/timeline', { channelId, limit: 100 }, v)).body],
		['users/notes', main, async (v) => await ofBothAuthors('users/notes', v)],
		['users/featured-notes', main, async (v) => await ofBothAuthors('users/featured-notes', v)],
	];

	function main() {
		return { local: localNote, remote: remoteNote };
	}
	function inChannel() {
		return { local: localChannelNote, remote: remoteChannelNote };
	}
	async function ofBothAuthors(endpoint: 'users/notes' | 'users/featured-notes', v: Viewer): Promise<Note[]> {
		const results = await Promise.all([local, remote].map((user) => api(endpoint, { userId: user.id, limit: 100 }, v)));
		return results.flatMap((result) => result.body);
	}

	describe.each(settings)('%s', (setting) => {
		beforeAll(async () => {
			await setVisibility(setting);
		});

		describe.each([true, false])('enableFanoutTimeline: %s', (enableFanoutTimeline) => {
			beforeAll(async () => {
				await successfulApiCall({ endpoint: 'admin/update-meta', parameters: { enableFanoutTimeline }, user: root });
			});

			test.each(authorFiltered)('%s は見せてよい投稿者の投稿だけを返す', async (_, pair, fetchNotes) => {
				const notes = pair();
				const pick = async (v: Viewer) => {
					const found = new Map((await fetchNotes(v)).map((note) => [note.id, note]));
					return (['local', 'remote'] as const).filter((author) => {
						const note = found.get(notes[author].id);
						// 一覧に出るなら、本文も隠れずに出る。
						if (note != null) expect(note.text).toBe(notes[author].text);
						return note != null;
					});
				};
				expect(await pick(undefined)).toEqual(visibleAuthors[setting]);
				expect(await pick(viewer)).toEqual(['local', 'remote']);
			});

			test('notes/local-timeline は none のときだけ空になる', async () => {
				const fetchIds = async (v: Viewer) => ids((await api('notes/local-timeline', { limit: 100 }, v)).body);
				const visitor = await fetchIds(undefined);
				if (setting === 'none') expect(visitor).toEqual([]);
				else expect(visitor).toContain(localNote.id);
				expect(await fetchIds(viewer)).toContain(localNote.id);
			});

			test('連合先が読む outbox は設定で変わらない', async () => {
				const res = await relativeFetch(`users/${local.id}/outbox?page=true`, {
					headers: { Accept: 'application/activity+json' },
				});
				expect(res.status).toBe(200);
				const body = (await res.json()) as { orderedItems: { object: string | { id: string } }[] };
				const objectIds = body.orderedItems.map((item) =>
					typeof item.object === 'string' ? item.object : item.object.id,
				);
				expect(objectIds.some((id) => id.endsWith(`/notes/${localNote.id}`))).toBe(true);
			});
		});

		// ノートに付随する一覧は、local ではリモートの分も残し、none で全て隠す。
		const attached: [string, () => Note[], (viewer: Viewer) => Promise<{ id: string }[]>][] = [
			['notes/replies', () => replies, async (v) => (await api('notes/replies', { noteId: localNote.id }, v)).body],
			[
				'notes/children',
				() => [...replies, ...quotes],
				async (v) => (await api('notes/children', { noteId: localNote.id }, v)).body,
			],
			['notes/renotes', () => quotes, async (v) => (await api('notes/renotes', { noteId: localNote.id }, v)).body],
			[
				'notes/conversation',
				() => [remoteParent, localNote],
				async (v) => (await api('notes/conversation', { noteId: leaf.id }, v)).body,
			],
			['clips/notes', () => [localNote, remoteNote], async (v) => (await api('clips/notes', { clipId }, v)).body],
			[
				'users/reactions',
				() => [localNote, remoteNote, localChannelNote, remoteChannelNote],
				async (v) => (await api('users/reactions', { userId: viewer.id }, v)).body.map((reaction) => reaction.note),
			],
			[
				'notes/show-partial-bulk',
				() => [localNote, remoteNote],
				async (v) => (await api('notes/show-partial-bulk', { noteIds: [localNote.id, remoteNote.id] }, v)).body,
			],
		];
		test.each(attached)('%s は none のときだけ空になる', async (_, expected, fetchNotes) => {
			expect(ids(await fetchNotes(undefined))).toEqual(setting === 'none' ? [] : ids(expected()));
			expect(ids(await fetchNotes(viewer))).toEqual(ids(expected()));
		});

		test('users/get-frequently-replied-users は none のときだけ空になる', async () => {
			const fetchUserIds = async (v: Viewer) =>
				(await api('users/get-frequently-replied-users', { userId: remote.id }, v)).body.map((row) => row.user.id);
			expect(await fetchUserIds(undefined)).toEqual(setting === 'none' ? [] : [local.id]);
			expect(await fetchUserIds(viewer)).toEqual([local.id]);
		});

		test('notes/reactions は none のときだけ見せない', async () => {
			expect((await api('notes/reactions', { noteId: localNote.id })).status).toBe(setting === 'none' ? 400 : 200);
			expect((await api('notes/reactions', { noteId: localNote.id }, viewer)).status).toBe(200);
		});

		test('notes/show は見せてよい投稿者の投稿だけを返す', async () => {
			for (const [author, note] of Object.entries(main())) {
				const visible = (visibleAuthors[setting] as readonly string[]).includes(author);
				expect((await api('notes/show', { noteId: note.id })).status).toBe(visible ? 200 : 400);
				expect((await api('notes/show', { noteId: note.id }, viewer)).status).toBe(200);
			}
		});

		test('利用者の情報に付くピン留めノートは、none のときだけ中身を隠す', async () => {
			const pinnedOf = async (v: Viewer) => {
				const user = (await api('users/show', { userId: local.id }, v)).body as misskey.entities.UserDetailed;
				return user.pinnedNotes.map((note) => ({ id: note.id, text: note.text }));
			};
			expect(await pinnedOf(undefined)).toEqual([
				{ id: localNote.id, text: setting === 'none' ? null : localNote.text },
			]);
			expect(await pinnedOf(viewer)).toEqual([{ id: localNote.id, text: localNote.text }]);
		});

		test('閲覧者を渡さずに組み立てるログイン中の応答では、ピン留めノートを隠さない', async () => {
			expect((await api('following/create', { userId: local.id }, viewer)).status).toBe(200);
			try {
				const following = await api('users/following', { userId: viewer.id }, viewer);
				expect(following.body.map((row) => row.followee?.pinnedNotes[0]?.text)).toEqual([localNote.text]);
				const visitor = await api('users/following', { userId: viewer.id });
				expect(visitor.body.map((row) => row.followee?.pinnedNotes[0]?.text)).toEqual([
					setting === 'none' ? null : localNote.text,
				]);
			} finally {
				await api('following/delete', { userId: local.id }, viewer);
			}

			const logs = await api('admin/show-moderation-logs', { limit: 1 }, root);
			expect(logs.body.map((log) => log.user?.pinnedNotes[0]?.text)).toEqual(['pinned by root']);
		});

		test.each(['atom', 'rss', 'json'])('%s フィードは見せてよい利用者のものだけを返す', async (format) => {
			const statusOf = async (acct: string) => (await relativeFetch(`@${acct}.${format}`)).status;
			expect({
				local: await statusOf('localauthor'),
				remote: await statusOf(`remoteauthor@${remoteHost}`),
			}).toEqual({
				local: setting === 'none' ? 404 : 200,
				remote: setting === 'all' ? 200 : 404,
			});
		});

		test('ストリーミングは見せてよい投稿者の投稿と、見せてよいノートの更新だけを流す', async () => {
			const connect = async (user: UserToken | null) =>
				await openStream(user, {
					global: { channel: 'globalTimeline' },
					local: { channel: 'localTimeline' },
					hashtag: { channel: 'hashtag', params: { q: [[`stream${tag}`]] } },
					channel: { channel: 'channel', params: { channelId } },
					role: { channel: 'roleTimeline', params: { roleId } },
				});
			const visitor = await connect(null);
			const signedIn = await connect(viewer);
			try {
				for (const stream of [visitor, signedIn]) {
					stream.send('subNote', { id: localNote.id });
				}
				const notes = {
					local: await post(local, { text: `#stream${tag}` }),
					remote: await post(remote, { text: `#stream${tag}` }),
				};
				const channelNotes = {
					local: await post(local, { text: 'x', channelId }),
					remote: await post(remote, { text: 'x', channelId }),
				};
				await react(local, localNote, '🎉');
				await api('notes/reactions/delete', { noteId: localNote.id }, local);

				const expectedFor = (authors: readonly ('local' | 'remote')[]) => ({
					global: authors.map((author) => notes[author].id),
					local: authors.filter((author) => author === 'local').map((author) => notes[author].id),
					hashtag: authors.map((author) => notes[author].id),
					channel: authors.map((author) => channelNotes[author].id),
					role: authors.flatMap((author) => [notes[author].id, channelNotes[author].id]).sort(),
				});
				await vi.waitFor(() => {
					expect(signedIn.noteIds()).toEqual(expectedFor(['local', 'remote']));
					expect(signedIn.updates()).toEqual(['reacted', 'unreacted']);
				}, POLL);
				await new Promise((resolve) => setTimeout(resolve, ABSENCE_WAIT_MS));
				expect(visitor.noteIds()).toEqual(expectedFor(visibleAuthors[setting]));
				expect(visitor.updates()).toEqual(setting === 'none' ? [] : ['reacted', 'unreacted']);
			} finally {
				visitor.close();
				signedIn.close();
			}
		});
	});
});

/** connections の全チャンネルへ 1 本の WebSocket でつなぐ。user が null なら未ログイン。 */
async function openStream(
	user: UserToken | null,
	connections: Record<string, { channel: string; params?: Record<string, unknown> }>,
) {
	const url = resolveStreamingUrl();
	if (user != null) url.searchParams.set('i', user.token);
	const ws = new WebSocket(url);
	const messages: { type: string; body: { id: string; type: string; body: { id: string } } }[] = [];
	ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
	await new Promise<void>((resolve, reject) => {
		ws.on('open', () => resolve());
		ws.on('error', reject);
	});
	const send = (type: string, body: Record<string, unknown>) => ws.send(JSON.stringify({ type, body }));
	for (const [id, connection] of Object.entries(connections)) {
		send('connect', { id, pong: true, ...connection });
	}
	await vi.waitFor(() => {
		const connected = messages.filter((message) => message.type === 'connected').map((message) => message.body.id);
		expect(connected.sort()).toEqual(Object.keys(connections).sort());
	}, POLL);
	return {
		send,
		noteIds: () =>
			Object.fromEntries(
				Object.keys(connections).map((id) => [
					id,
					messages
						.filter((message) => message.type === 'channel' && message.body.id === id && message.body.type === 'note')
						.map((message) => message.body.body.id)
						.sort(),
				]),
			),
		updates: () => messages.filter((message) => message.type === 'noteUpdated').map((message) => message.body.type),
		close: () => ws.terminate(),
	};
}
