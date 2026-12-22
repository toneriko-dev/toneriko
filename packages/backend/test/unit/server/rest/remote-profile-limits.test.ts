/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { MAX_USER_EMOJIS } from '@/const.js';
import type { IObject } from '@/core/activitypub/type.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import {
	createUserWithProfileAndPublickeyInDatabase,
	fetchUserByIdOrFailFromDatabase,
} from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser, MiRemoteUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiIUpdate, iUpdateParamDef } from '@/server/rest/account/account-update.js';
import { updatePerson } from '@/server/rest/activitypub/ap-person.js';
import { parseApiParams } from '@/server/rest/validation.js';

describe('プロフィールの上限', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		runtime.meta.federation = 'all';
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	async function createUser(host: string | null) {
		const id = genId();
		return await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id,
				username: `limits${id}`,
				usernameLower: `limits${id}`,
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

	test('リモートのプロフィールの項目と絵文字を、数と長さの上限まで取り込む', async () => {
		const host = `limits-${genId()}.example`;
		const user = (await createUser(host)) as MiRemoteUser;
		const emoji = (name: string, url = `https://${host}/${name}.png`) => ({
			type: 'Emoji',
			name: `:${name}:`,
			icon: { type: 'Image', url },
			updated: new Date(0).toISOString(),
		});
		const names = Array.from({ length: MAX_USER_EMOJIS + 20 }, (_, i) => `e${i}`);

		await updatePerson(
			{
				...runtime,
				logger: runtime.loggerService.getLogger('test-profile-limits'),
				httpRequestService: Object.assign(Object.create(runtime.httpRequestService), {
					getActivityJson: vi.fn().mockRejectedValue(new Error('offline in test')),
					send: vi.fn().mockRejectedValue(new Error('offline in test')),
				}),
			},
			user.uri,
			user,
			[],
			{
				type: 'Person',
				id: user.uri,
				inbox: user.inbox,
				preferredUsername: user.username,
				tag: [emoji('unsafe', 'ftp://example.com/unsafe.png'), emoji('e0'), ...names.map((name) => emoji(name))],
				attachment: [
					{ type: 'Note' },
					...Array.from({ length: 40 }, (_, i) => ({
						type: 'PropertyValue',
						name: `${i}`.padEnd(2, '-') + '🌱'.repeat(1000),
						value: `<p>${'値'.repeat(20_000)}</p>`,
					})),
				],
			} as unknown as IObject,
		);

		expect((await fetchUserByIdOrFailFromDatabase(runtime.db, user.id)).emojis).toEqual(
			names.slice(0, MAX_USER_EMOJIS),
		);
		const { fields } = await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id);
		expect(fields).toHaveLength(16);
		expect(fields[0]).toEqual({ name: `0-${'🌱'.repeat(254)}`, value: '値'.repeat(1500) });
	});

	test('ローカルの利用者の絵文字は、重複を除いて上限まで保存する', async () => {
		const user = (await createUser(null)) as MiLocalUser;
		const names = Array.from({ length: MAX_USER_EMOJIS + 20 }, (_, i) => `e${i}`);
		await handleApiIUpdate(
			runtime,
			user,
			null,
			parseApiParams(iUpdateParamDef, { description: [':e0::e0:', ...names.map((name) => `:${name}:`)].join(' ') }),
			{} as Parameters<typeof handleApiIUpdate>[4],
		);
		expect((await fetchUserByIdOrFailFromDatabase(runtime.db, user.id)).emojis).toEqual(
			names.slice(0, MAX_USER_EMOJIS),
		);
	});
});
