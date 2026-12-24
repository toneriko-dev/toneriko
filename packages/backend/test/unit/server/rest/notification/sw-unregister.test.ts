/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { registerSwSubscriptionInDatabase } from '@/core/sw/sw-subscription-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { swSubscription } from '@/db/schema/sw-subscription.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { handleApiSwUnregister } from '@/server/rest/notification/sw.js';

describe('sw/unregister', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	async function createSubscriptions() {
		const endpoint = `https://push.example.test/${genId()}`;
		const users: MiLocalUser[] = [];
		for (let i = 0; i < 2; i++) {
			const id = genId();
			users.push(
				(await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
					user: { id, username: `sw${id}`, usernameLower: `sw${id}` },
					profile: { userId: id },
				})) as MiLocalUser,
			);
			await registerSwSubscriptionInDatabase(runtime.db, {
				id: genId(),
				userId: id,
				endpoint,
				auth: 'auth',
				publickey: 'key',
				sendReadMessage: false,
			});
		}
		const remaining = async () =>
			(await runtime.db.select().from(swSubscription).where(eq(swSubscription.endpoint, endpoint)))
				.map((row) => row.userId)
				.sort();
		return { params: { endpoint, auth: 'auth', publickey: 'key' }, users, remaining };
	}

	test('購読の鍵が一致しない要求では消さない', async () => {
		const { params, users, remaining } = await createSubscriptions();
		await handleApiSwUnregister(runtime, null, { ...params, auth: 'other' });
		await handleApiSwUnregister(runtime, null, { ...params, publickey: 'other' });
		expect(await remaining()).toEqual(users.map((user) => user.id).sort());
	});

	test('ログイン中は自分の登録だけ、未ログインでは同じ購読の登録をすべて消す', async () => {
		const { params, users, remaining } = await createSubscriptions();
		await handleApiSwUnregister(runtime, users[0]!, params);
		expect(await remaining()).toEqual([users[1]!.id]);

		const all = await createSubscriptions();
		await handleApiSwUnregister(runtime, null, all.params);
		expect(await all.remaining()).toEqual([]);
	});
});
