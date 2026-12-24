/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import type { ECDH } from 'node:crypto';
import push from 'web-push';
import { registerSwSubscriptionInDatabase } from '@/core/sw/sw-subscription-store.js';
import { createUserWithProfileAndPublickeyInDatabase } from '@/core/user/user-store.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';

type Observed = { type: string; body: Record<string, unknown> };

/** RFC 8291 の暗号文 (1 レコード) を、ブラウザと同じく購読の鍵で復号する。 */
function decryptPush(body: Buffer, keys: { ecdh: ECDH; auth: Buffer }): Observed {
	const salt = body.subarray(0, 16);
	const serverKey = body.subarray(21, 21 + body[20]!);
	const encrypted = body.subarray(21 + body[20]!);
	const info = Buffer.concat([Buffer.from('WebPush: info\0'), keys.ecdh.getPublicKey(), serverKey]);
	const secret = Buffer.from(hkdfSync('sha256', keys.ecdh.computeSecret(serverKey), keys.auth, info, 32));
	const derive = (name: string, length: number) =>
		Buffer.from(hkdfSync('sha256', secret, salt, `Content-Encoding: ${name}\0`, length));
	const decipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
	decipher.setAuthTag(encrypted.subarray(-16));
	const plain = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
	return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
}

/** 利用者ごとに、画面への配信と、Push サービスへ送る内容を集める。外部へは送信しない。 */
export function observeNotifications(runtime: RuntimeDependencies) {
	const vapid = push.generateVAPIDKeys();
	const subscriptionKeys = new Map<string, { ecdh: ECDH; auth: Buffer }>();
	const streams = new Map<string, Observed[]>();
	const pushes = new Map<string, (Observed & { bytes: number })[]>();
	const append = <T>(map: Map<string, T[]>, key: string, value: T) => map.set(key, [...(map.get(key) ?? []), value]);

	return {
		deps: {
			...runtime,
			// VAPID の subject は https か mailto に限られ、テスト設定の http では送る内容を作れない。
			config: { ...runtime.config, instance: { ...runtime.config.instance, url: 'https://misskey.local' } },
			meta: {
				...runtime.meta,
				enableServiceWorker: true,
				swPublicKey: vapid.publicKey,
				swPrivateKey: vapid.privateKey,
			},
			publishMainStream: (userId: string, type: string, body?: unknown) =>
				append(streams, userId, { type, body: body as Record<string, unknown> }),
			httpRequestService: {
				...runtime.httpRequestService,
				send: async (endpoint: string, { body }: { body: Buffer }) => {
					const userId = endpoint.split('/').at(-1)!;
					append(pushes, userId, { ...decryptPush(body, subscriptionKeys.get(userId)!), bytes: body.length });
					return new Response(null, { status: 201 });
				},
			},
		} as unknown as RuntimeDependencies,
		streamed: (userId: string, type: string) =>
			(streams.get(userId) ?? []).filter((event) => event.type === type).map((event) => event.body),
		pushed: (userId: string) => pushes.get(userId) ?? [],
		/** Push を購読した利用者を作る。 */
		createNotifiee: async (
			notificationRecieveConfig: MiUserProfile['notificationRecieveConfig'],
			profile: Partial<Pick<MiUserProfile, 'mutedInstances' | 'mutedWords' | 'hardMutedWords'>> = {},
		): Promise<MiLocalUser> => {
			const id = genId();
			const user = await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
				user: { id, username: `notify${id}`, usernameLower: `notify${id}` },
				profile: { ...profile, userId: id, notificationRecieveConfig },
			});
			const ecdh = createECDH('prime256v1');
			const auth = randomBytes(16);
			subscriptionKeys.set(id, { ecdh, auth });
			await registerSwSubscriptionInDatabase(runtime.db, {
				id: genId(),
				userId: id,
				endpoint: `https://push.invalid/${id}`,
				auth: auth.toString('base64url'),
				publickey: ecdh.generateKeys().toString('base64url'),
			});
			return user as MiLocalUser;
		},
	};
}
