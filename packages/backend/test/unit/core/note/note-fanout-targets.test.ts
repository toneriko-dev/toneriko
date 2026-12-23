/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { createNote } from '@/core/note/note-creation-service.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { channel } from '@/db/schema/channel.js';
import { following } from '@/db/schema/following.js';
import { userListMembership } from '@/db/schema/user-list-membership.js';
import { userList } from '@/db/schema/user-list.js';
import { user } from '@/db/schema/user.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiChannel } from '@/models/Channel.js';
import type { MiLocalUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';

let runtime: RuntimeDependencies;
const userIds: string[] = [];

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
});

afterAll(async () => {
	await runtime.db.delete(user).where(inArray(user.id, userIds));
	await runtime.dispose();
});

async function createUser(): Promise<MiLocalUser> {
	const id = genId();
	userIds.push(id);
	return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
		user: { id, username: `fanout${id}`, usernameLower: `fanout${id}` },
		profile: { userId: id },
	})) as MiLocalUser;
}

async function post(author: MiLocalUser, target: MiChannel | null): Promise<string> {
	const note = await createNote(runtime, author, {
		createdAt: new Date(),
		text: 'fanout targets',
		cw: null,
		reply: null,
		renote: null,
		files: [],
		poll: null,
		localOnly: true,
		reactionAcceptance: null,
		visibility: 'public',
		visibleUsers: [],
		channel: target,
	});
	return note.id;
}

test('DB から読むリストとチャンネルのタイムラインは Redis に書かず、ホームとユーザーのタイムラインには書く', async () => {
	const [author, follower] = [await createUser(), await createUser()];
	const [listId, channelId] = [genId(), genId()];
	await runtime.db.insert(following).values({ id: genId(), followerId: follower.id, followeeId: author.id });
	await runtime.db.insert(userList).values({ id: listId, userId: follower.id, name: 'list' });
	await runtime.db
		.insert(userListMembership)
		.values({ id: genId(), userId: author.id, userListId: listId, userListUserId: follower.id });
	const [createdChannel] = await runtime.db
		.insert(channel)
		.values({ id: channelId, userId: author.id, name: 'channel' })
		.returning();

	const noteId = await post(author, null);
	const channelNoteId = await post(author, { ...createdChannel!, user: null, banner: null } as MiChannel);

	const timeline = async (name: string) => await runtime.redisForTimelines.lrange(`list:${name}`, 0, -1);
	expect(await timeline(`homeTimeline:${follower.id}`)).toEqual([noteId]);
	expect(await timeline(`userTimeline:${author.id}`)).toEqual([noteId]);
	expect(await timeline(`userTimelineWithChannel:${author.id}`)).toEqual([channelNoteId]);
	expect(await timeline(`userListTimeline:${listId}`)).toEqual([]);
	expect(await timeline(`channelTimeline:${channelId}`)).toEqual([]);
});
