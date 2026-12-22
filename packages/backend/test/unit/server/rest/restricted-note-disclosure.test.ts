/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import type { IObject } from '@/core/activitypub/type.js';
import { createAvatarDecorationInDatabase } from '@/core/avatar-decoration/avatar-decoration-store.js';
import { noteFavoriteExistsInDatabase } from '@/core/note/note-favorite-store.js';
import { handleQueueNotePostCreate } from '@/core/note/note-creation-service.js';
import type { NoteCreationDependencies } from '@/core/note/note-creation-service.js';
import {
	createNoteInDatabase,
	fetchNoteByIdOrFailFromDatabase,
	listReplyNotesFromDatabase,
} from '@/core/note/note-store.js';
import type { DbNotePostCreateStage } from '@/core/queue/types.js';
import { createRoleInDatabase } from '@/core/role/role-store.js';
import { createFollowingInDatabase } from '@/core/user/following-store.js';
import { createUserWithProfileAndPublickeyInDatabase, updateUserInDatabase } from '@/core/user/user-store.js';
import { createWebhookInDatabase } from '@/core/webhook/webhook-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiNote } from '@/models/Note.js';
import type { MiLocalUser, MiRemoteUser, MiUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { performOneActivity } from '@/server/activitypub/inbox-dispatch.js';
import type { InboxDispatchDependencies } from '@/server/activitypub/inbox-dispatch.js';
import { createNoteFromAp } from '@/server/rest/activitypub/ap-note.js';
import { handleApiGetAvatarDecorations } from '@/server/rest/avatar-decoration/avatar-decorations.js';
import { handleApiNotesFavoritesCreate } from '@/server/rest/note/notes.js';
import { StreamConnection } from '@/server/streaming/connection.js';
import { createFeedApp } from '@/server/web/feed.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';

describe('閲覧できないノートの内容を渡さない', () => {
	let runtime: RuntimeDependencies;
	let deps: InboxDispatchDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		deps = { ...runtime, logger: runtime.loggerService.getLogger('test-note-disclosure') };
		runtime.meta.federation = 'all';
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	async function createUser(host: string | null = null): Promise<MiUser> {
		const id = genId();
		return await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id,
				username: `disclosure${id}`,
				usernameLower: `disclosure${id}`,
				host,
				...(host == null
					? {}
					: {
							uri: `https://${host}/users/${id}`,
							inbox: `https://${host}/users/${id}/inbox`,
							lastFetchedAt: new Date(),
						}),
			},
			profile: { userId: id },
		});
	}

	async function createNote(user: MiUser, values: Partial<MiNote> = {}): Promise<MiNote> {
		const id = values.id ?? genId();
		await createNoteInDatabase(runtime.db, {
			id,
			userId: user.id,
			userHost: user.host,
			text: 'secret body',
			visibility: 'public',
			...values,
		} as Parameters<typeof createNoteInDatabase>[1]);
		return await fetchNoteByIdOrFailFromDatabase(runtime.db, id);
	}

	const noteUri = (note: MiNote) => `${runtime.config.instance.url}/notes/${note.id}`;

	const receive = async (actor: MiUser, extra: Record<string, unknown>) =>
		await createNoteFromAp(
			deps,
			{
				type: 'Note',
				id: `${new URL(actor.uri!).origin}/notes/${genId()}`,
				attributedTo: actor.uri!,
				content: 'remote note',
				to: [PUBLIC],
				...extra,
			},
			actor as MiRemoteUser,
			new Set(),
			true,
		);

	describe('リモートのノートからの参照', () => {
		test.each<[string, Partial<MiNote>, boolean]>([
			['公開', {}, true],
			['フォロワー限定', { visibility: 'followers' }, false],
			['指定公開', { visibility: 'specified' }, false],
			['ローカルのみ', { localOnly: true }, false],
		])('%sのローカルノートへの返信は、閲覧できるときだけ結び付ける', async (_, values, linked) => {
			const parent = await createNote(await createUser(), values);
			const reply = await receive(await createUser('reply.example'), { inReplyTo: noteUri(parent) });

			expect(reply?.text).toBe('remote note');
			expect(reply?.replyId).toBe(linked ? parent.id : null);
		});

		test('フォロワー限定のノートへの、フォロワーからの返信は結び付ける', async () => {
			const author = await createUser();
			const parent = await createNote(author, { visibility: 'followers' });
			const actor = await createUser('reply-follower.example');
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: actor.id,
				followerHost: actor.host,
				followeeId: author.id,
				followeeHost: null,
			});

			expect((await receive(actor, { inReplyTo: noteUri(parent) }))?.replyId).toBe(parent.id);
		});

		test.each([
			[false, true],
			[true, false],
		])('localOnly=%s のローカルノートの引用を結び付けるか: %s', async (localOnly, linked) => {
			const target = await createNote(await createUser(), { localOnly });
			const quote = await receive(await createUser('quote.example'), { _misskey_quote: noteUri(target) });

			expect(quote?.text).toBe('remote note');
			expect(quote?.renoteId).toBe(linked ? target.id : null);
		});

		test('ローカルのみのノートの Announce は受け付けない', async () => {
			const target = await createNote(await createUser(), { localOnly: true });
			const actor = await createUser('announce.example');
			const announce = async (note: MiNote) =>
				await performOneActivity(
					deps,
					actor as MiRemoteUser,
					{
						type: 'Announce',
						id: `https://announce.example/activities/${genId()}`,
						actor: actor.uri!,
						object: noteUri(note),
						to: [PUBLIC],
					} as IObject,
					new Set(),
				);

			expect(await announce(target)).toMatch(/^skip: /);
			expect((await fetchNoteByIdOrFailFromDatabase(runtime.db, target.id)).renoteCount).toBe(0);
		});
	});

	describe('返信・リノートの通知', () => {
		async function runStage(note: MiNote, stage: DbNotePostCreateStage) {
			const published: { userId: string; type: string; body: unknown }[] = [];
			const webhookJobs: { userId: string; type: string }[] = [];
			await handleQueueNotePostCreate(
				{
					...deps,
					publishMainStream: (userId: string, type: string, body: unknown) => {
						published.push({ userId, type, body });
					},
					userWebhookDeliverQueue: {
						add: async (_name: string, data: { userId: string; type: string }) => {
							webhookJobs.push({ userId: data.userId, type: data.type });
						},
					},
				} as unknown as NoteCreationDependencies,
				{ noteId: note.id, mentionedUserIds: [], reply: null, renote: null, silent: false, stage },
			);
			return { published, webhookJobs };
		}

		test.each<['reply' | 'renote', boolean]>([
			['reply', true],
			['reply', false],
			['renote', true],
			['renote', false],
		])('%s: 相手が閲覧できる=%s のときだけ配信と webhook に載せる', async (type, visible) => {
			const recipient = await createUser();
			const target = await createNote(recipient);
			await createWebhookInDatabase(runtime.db, {
				id: genId(),
				userId: recipient.id,
				name: 'hook',
				on: ['reply', 'renote'],
				url: 'https://webhook.example.test/',
				secret: 'secret',
			});
			const note = await createNote(await createUser(), {
				visibility: 'specified',
				visibleUserIds: visible ? [recipient.id] : [],
				...(type === 'reply'
					? { replyId: target.id, replyUserId: recipient.id }
					: { renoteId: target.id, renoteUserId: recipient.id }),
			});

			const { published } = await runStage(note, 'notifications');
			const { webhookJobs } = await runStage(note, 'webhooks');

			expect(published.filter((event) => event.type === type)).toEqual(
				visible
					? [{ userId: recipient.id, type, body: expect.objectContaining({ id: note.id, text: 'secret body' }) }]
					: [],
			);
			expect(webhookJobs).toEqual(visible ? [{ userId: recipient.id, type }] : []);
		});
	});

	test('指定公開のノートは、本文でメンションされただけの利用者の一覧に出さない', async () => {
		const parent = await createNote(await createUser());
		const [mentioned, addressed] = [await createUser(), await createUser()];
		const author = await createUser();
		const reply = { replyId: parent.id, replyUserId: parent.userId, mentions: [mentioned.id] };
		const specified = await createNote(author, {
			...reply,
			visibility: 'specified',
			visibleUserIds: [addressed.id],
		});
		const followers = await createNote(author, { ...reply, visibility: 'followers' });
		const list = async (me: MiUser) =>
			(
				await listReplyNotesFromDatabase(runtime.db, {
					replyId: parent.id,
					limit: 10,
					sinceId: null,
					untilId: null,
					me,
					ugcVisibilityForVisitor: 'all',
					blockedHosts: [],
				})
			).map((note) => note.id);

		expect(await list(mentioned)).toEqual([followers.id]);
		expect(await list(addressed)).toEqual([specified.id]);
	});

	test('閲覧できないノートはお気に入りに入れられない', async () => {
		const me = (await createUser()) as MiLocalUser;
		const author = await createUser();
		const hidden = await createNote(author, { visibility: 'followers' });
		const visible = await createNote(author);
		const errors = {
			noSuchNote: () => new Error('noSuchNote'),
			alreadyFavorited: () => new Error('alreadyFavorited'),
		} as unknown as Parameters<typeof handleApiNotesFavoritesCreate>[3];
		const favorite = async (note: MiNote) =>
			await handleApiNotesFavoritesCreate(
				runtime as unknown as Parameters<typeof handleApiNotesFavoritesCreate>[0],
				me,
				{ noteId: note.id },
				errors,
			);

		await expect(favorite(hidden)).rejects.toThrow('noSuchNote');
		await favorite(visible);
		expect(await noteFavoriteExistsInDatabase(runtime.db, me.id, visible.id)).toBe(true);
	});

	test.each(['makeNotesHiddenBefore', 'makeNotesFollowersOnlyBefore'] as const)(
		'%s で隠れるノートは Web フィードに載せない',
		async (setting) => {
			const user = await createUser();
			await createNote(user, { text: 'feed secret' });
			const app = createFeedApp(runtime);
			const get = async () => await (await app.request(`${runtime.config.instance.url}/@${user.username}.atom`)).text();

			expect(await get()).toContain('feed secret');
			await updateUserInDatabase(runtime.db, user.id, { [setting]: Math.floor(Date.now() / 1000) + 60 });
			expect(await get()).not.toContain('feed secret');
		},
	);

	async function createRole(values: { isPublic: boolean; isExplorable: boolean }) {
		return await createRoleInDatabase(runtime.db, {
			id: genId(),
			updatedAt: new Date(),
			lastUsedAt: new Date(),
			name: 'role',
			description: '',
			...values,
		} as Parameters<typeof createRoleInDatabase>[1]);
	}

	test('非公開ロールのタイムラインは配信しない', async () => {
		const roles = {
			open: await createRole({ isPublic: true, isExplorable: true }),
			private: await createRole({ isPublic: false, isExplorable: true }),
		};
		const connection = new StreamConnection(runtime, null, null);
		await connection.init();
		const subscriber = new EventEmitter();
		const raw: string[] = [];
		connection.listen(subscriber, (message) => raw.push(message));
		await connection.connectChannel('open', { roleId: roles.open.id }, 'roleTimeline', false);
		await connection.connectChannel('private', { roleId: roles.private.id }, 'roleTimeline', false);

		const note = {
			id: genId(),
			createdAt: new Date().toISOString(),
			userId: genId(),
			user: { id: genId(), host: null },
			visibility: 'public',
			text: 'role note',
		};
		for (const role of Object.values(roles)) {
			subscriber.emit(`roleTimelineStream:${role.id}`, { type: 'note', body: note });
		}

		await vi.waitFor(() => expect(raw).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(raw.map((message) => JSON.parse(message).body.id)).toEqual(['open']);
		connection.dispose();
	});

	test('非公開ロールの ID は、未ログインのアイコンデコレーション一覧に出さない', async () => {
		const open = await createRole({ isPublic: true, isExplorable: false });
		const hidden = await createRole({ isPublic: false, isExplorable: false });
		const id = genId();
		await createAvatarDecorationInDatabase(runtime.db, {
			id,
			name: 'decoration',
			description: '',
			url: 'https://example.test/decoration.png',
			roleIdsThatCanBeUsedThisDecoration: [open.id, hidden.id],
		});
		const roleIds = async (me: MiUser | null) =>
			(await handleApiGetAvatarDecorations(runtime, me)).find((decoration) => decoration.id === id)
				?.roleIdsThatCanBeUsedThisDecoration;

		expect(await roleIds(null)).toEqual([open.id]);
		expect(await roleIds(await createUser())).toEqual([open.id, hidden.id]);
	});
});
