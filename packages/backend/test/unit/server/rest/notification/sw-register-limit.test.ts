/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { loadConfig } from '@/config.js';
import { listSwSubscriptionsByUserIdFromDatabase } from '@/core/sw/sw-subscription-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { swSubscription } from '@/db/schema/sw-subscription.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import {
	handleApiSwRegister,
	handleApiSwShowRegistration,
	handleApiSwUpdateRegistration,
} from '@/server/rest/notification/sw.js';

const LIMIT = 32;

describe('sw/register の登録の数', () => {
	let runtime: RuntimeDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	async function createUser(): Promise<MiLocalUser> {
		const id = genId();
		return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username: `sw${id}`, usernameLower: `sw${id}` },
			profile: { userId: id },
		})) as MiLocalUser;
	}

	const register = async (user: MiLocalUser, name: string, auth = 'auth') =>
		await handleApiSwRegister(runtime, user, {
			endpoint: `https://push.example.test/${name}`,
			auth,
			publickey: 'key',
			sendReadMessage: false,
		});

	const names = async (user: MiLocalUser) =>
		(await runtime.db.select().from(swSubscription).where(eq(swSubscription.userId, user.id)))
			.map((row) => row.endpoint.split('/').at(-1)!)
			.sort((a, b) => Number(a) - Number(b));

	test('上限までは全部残し、超えたら古い登録から入れ替える', async () => {
		const user = await createUser();
		const other = await createUser();
		await register(other, '0');
		for (let i = 0; i < LIMIT; i++) {
			await register(user, String(i));
		}
		expect(await names(user)).toHaveLength(LIMIT);

		expect((await register(user, String(LIMIT))).state).toBe('subscribed');
		expect(await names(user)).toEqual(Array.from({ length: LIMIT }, (_, i) => String(i + 1)));
		expect(await names(other)).toEqual(['0']);

		// 登録済みの購読をもう一度登録しても、ほかの登録は減らない。
		expect((await register(user, '5')).state).toBe('already-subscribed');
		expect((await register(user, '5', 'renewed')).state).toBe('subscribed');
		expect(await names(user)).toHaveLength(LIMIT);
	});

	test('同時に登録しても上限を超えない', async () => {
		const user = await createUser();
		await Promise.all(Array.from({ length: LIMIT + 8 }, (_, i) => register(user, String(i))));
		expect(await names(user)).toHaveLength(LIMIT);
	});

	/** 上限の適用前から残っている、上限より多い登録。名前は古い順の番号。 */
	async function insertRegistrations(user: MiLocalUser, count: number) {
		await runtime.db.insert(swSubscription).values(
			Array.from({ length: count }, () => genId())
				.sort()
				.map((id, i) => ({
					id,
					userId: user.id,
					endpoint: `https://push.example.test/${i}`,
					auth: 'auth',
					publickey: 'key',
				})),
		);
	}

	const targets = async (user: MiLocalUser) =>
		(await listSwSubscriptionsByUserIdFromDatabase(runtime.db, user.id)).map((row) => row.endpoint.split('/').at(-1)!);

	const show = async (user: MiLocalUser, name: string) =>
		await handleApiSwShowRegistration(runtime, user, { endpoint: `https://push.example.test/${name}` });

	test('送る対象に入らない登録は未登録として返し、登録し直すと送る対象に入る', async () => {
		const user = await createUser();
		await insertRegistrations(user, LIMIT + 1);

		expect(await targets(user)).not.toContain('0');
		expect(await show(user, '0')).toBeNull();
		await expect(
			handleApiSwUpdateRegistration(runtime, user, {
				endpoint: 'https://push.example.test/0',
				sendReadMessage: true,
			}),
		).rejects.toMatchObject({ code: 'NO_SUCH_REGISTRATION' });
		expect(await show(user, '1')).not.toBeNull();

		await register(user, '0');
		expect((await targets(user))[0]).toBe('0');
		expect(await show(user, '0')).not.toBeNull();
		expect(await names(user)).toHaveLength(LIMIT);
	});

	test('上限まで埋まっているときに登録し直した端末は、続けて端末が加わっても残る', async () => {
		const user = await createUser();
		await insertRegistrations(user, LIMIT);
		await register(user, '0', 'renewed');
		await register(user, 'new');
		expect((await targets(user)).slice(0, 2)).toEqual(['new', '0']);

		// 最も古い登録のし直しと、新しい端末の登録が重なっても、成功を返した端末は残る。
		const oldest = (await targets(user)).at(-1)!;
		await Promise.all([register(user, oldest), register(user, 'another')]);
		expect(await targets(user)).toEqual(expect.arrayContaining([oldest, 'another']));
	});

	test('上限より多く残っている登録には、新しいものから上限の件数まで送る', async () => {
		const user = await createUser();
		const ids = Array.from({ length: LIMIT + 3 }, () => genId()).sort();
		await runtime.db.insert(swSubscription).values(
			ids.map((id) => ({
				id,
				userId: user.id,
				endpoint: `https://push.example.test/${id}`,
				auth: 'auth',
				publickey: 'key',
			})),
		);
		const listed = await listSwSubscriptionsByUserIdFromDatabase(runtime.db, user.id);
		expect(listed.map((row) => row.id)).toEqual(ids.slice(3).reverse());
	});
});
