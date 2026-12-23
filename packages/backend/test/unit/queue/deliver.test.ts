/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as Bull from 'bullmq';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import {
	createInstanceInDatabase,
	fetchInstanceByHostFromDatabase,
	updateInstanceInDatabase,
} from '@/core/instance/instance-store.js';
import { fetchOrCreateSystemAccountInDatabase } from '@/core/system-account/system-account-logic.js';
import { genId } from '@/misc/id/gen-id.js';
import { StatusError } from '@/misc/status-error.js';
import { DeliveryRightLostError } from '@/core/queue/delivery-right.js';
import { handleQueueDeliver } from '@/queue/handlers/deliver.js';
import type { QueueDeliverDependencies } from '@/queue/handlers/deliver.js';
import type { MiLocalUser } from '@/models/User.js';

describe('hono-queue-deliver', () => {
	let runtime: RuntimeDependencies;
	let actor: MiLocalUser;
	// meta.federation のデフォルト値は 'none' なので、配送経路を検証するテストは
	// 'all'に上書きする。
	let federatedDeps: QueueDeliverDependencies;

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
		actor = await fetchOrCreateSystemAccountInDatabase(
			{ db: runtime.db, meta: runtime.meta, genId: () => genId() },
			'actor',
		);
		// 配送成功後の非同期メタデータ取得が、実在しないテストホストへ接続しないよう無効化する。
		federatedDeps = {
			...runtime,
			meta: { ...runtime.meta, federation: 'all', enableStatsForFederatedInstances: false },
		};
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	test('配送開始後の停止と再開を次のジョブから反映する', async () => {
		const host = `honoqueuedeliver-suspended-${genId()}.example.com`;
		const instance = await createInstanceInDatabase(runtime.db, {
			id: genId(),
			host,
			firstRetrievedAt: new Date(),
			suspensionState: 'none',
		});
		const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
		const deps: QueueDeliverDependencies = {
			...federatedDeps,
			httpRequestService: { ...federatedDeps.httpRequestService, send },
		};
		const job = {
			user: { id: actor.id },
			content: '{}',
			digest: 'SHA-256=dummy',
			to: `https://${host}/inbox`,
			isSharedInbox: false,
		};
		expect(await handleQueueDeliver(deps, job)).toBe('Success');
		for (const suspensionState of ['manuallySuspended', 'autoSuspendedForNotResponding', 'goneSuspended'] as const) {
			send.mockClear();
			await updateInstanceInDatabase(runtime.db, instance.id, { suspensionState });
			expect(await handleQueueDeliver(deps, job)).toBe('skip (suspended)');
			expect(send).not.toHaveBeenCalled();
			await updateInstanceInDatabase(runtime.db, instance.id, { suspensionState: 'none' });
			expect(await handleQueueDeliver(deps, job)).toBe('Success');
			expect(send).toHaveBeenCalledOnce();
		}
	});

	test("meta.federationが'none'の場合はskip (blocked)を返す", async () => {
		const host = `honoqueuedeliver-blocked-${genId()}.example.com`;

		const result = await handleQueueDeliver(runtime, {
			user: { id: actor.id },
			content: '{}',
			digest: 'SHA-256=dummy',
			to: `https://${host}/inbox`,
			isSharedInbox: false,
		});

		expect(result).toBe('skip (blocked)');
	});

	test("自インスタンスと配送先の URL がどちらもポートを含んでも、meta.federation が 'none' なら送らない", async () => {
		const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
		const deps: QueueDeliverDependencies = {
			...runtime,
			config: { ...runtime.config, runtime: { ...runtime.config.runtime, host: 'localhost:3104' } },
			meta: { ...runtime.meta, federation: 'none' },
			httpRequestService: { ...runtime.httpRequestService, send },
		};

		const result = await handleQueueDeliver(deps, {
			user: { id: actor.id },
			content: '{}',
			digest: 'SHA-256=dummy',
			to: 'http://127.0.0.1:31040/users/r1/inbox',
			isSharedInbox: false,
		});

		expect(result).toBe('skip (blocked)');
		expect(send).not.toHaveBeenCalled();
	});

	test('meta.blockedHostsに含まれるホスト宛はskip (blocked)を返す', async () => {
		const host = `honoqueuedeliver-blocked-${genId()}.example.com`;

		const result = await handleQueueDeliver(
			{ ...federatedDeps, meta: { ...federatedDeps.meta, blockedHosts: [...federatedDeps.meta.blockedHosts, host] } },
			{
				user: { id: actor.id },
				content: '{}',
				digest: 'SHA-256=dummy',
				to: `https://${host}/inbox`,
				isSharedInbox: false,
			},
		);

		expect(result).toBe('skip (blocked)');
	});

	test('meta.blockedHosts のホスト名はポートや下位ドメインを変えても送らない', async () => {
		const host = `honoqueuedeliver-portblocked-${genId()}.example.com`;
		const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
		const deps: QueueDeliverDependencies = {
			...federatedDeps,
			meta: { ...federatedDeps.meta, blockedHosts: [host] },
			httpRequestService: { ...federatedDeps.httpRequestService, send },
		};

		for (const to of [`https://${host}:8443/inbox`, `https://sub.${host}:8443/inbox`]) {
			const result = await handleQueueDeliver(deps, {
				user: { id: actor.id },
				content: '{}',
				digest: 'SHA-256=dummy',
				to,
				isSharedInbox: false,
			});
			expect(result).toBe('skip (blocked)');
		}
		expect(send).not.toHaveBeenCalled();
	});

	test("meta.federation が 'specified' のとき、ポートの無い項目はホスト名で、ポートのある項目はポートまで照合する", async () => {
		const host = `honoqueuedeliver-allowed-${genId()}.example.com`;
		const send = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
		const deliverTo = (federationHosts: string[], to: string) =>
			handleQueueDeliver(
				{
					...federatedDeps,
					meta: { ...federatedDeps.meta, federation: 'specified', federationHosts },
					httpRequestService: { ...federatedDeps.httpRequestService, send },
				},
				{ user: { id: actor.id }, content: '{}', digest: 'SHA-256=dummy', to, isSharedInbox: false },
			);

		expect(await deliverTo([host], `https://${host}:8443/inbox`)).toBe('Success');
		// 項目に書いた既定のポートや先頭のゼロは、URL の形 (省略・除去) と同じものとして扱う。
		expect(await deliverTo([`${host}:443`], `https://${host}/inbox`)).toBe('Success');
		expect(await deliverTo([`${host}:08443`], `https://${host}:8443/inbox`)).toBe('Success');
		expect(await deliverTo([`${host}:8443`], `https://${host}:8443/inbox`)).toBe('Success');
		expect(send).toHaveBeenCalledTimes(4);
		send.mockClear();
		expect(await deliverTo([`${host}:8443`], `https://${host}:9443/inbox`)).toBe('skip (blocked)');
		expect(await deliverTo([`${host}:8443`], `https://${host}/inbox`)).toBe('skip (blocked)');
		expect(send).not.toHaveBeenCalled();
	});

	test('ジョブのロックを失って中断した通信は、相手の失敗として扱わない', async () => {
		const host = `honoqueuedeliver-lost-${genId()}.example.com`;
		const controller = new AbortController();
		const send = vi.fn(async (_url: string, args?: { signal?: AbortSignal }) => {
			controller.abort();
			args!.signal!.throwIfAborted();
			throw new Error('unreachable');
		});
		await expect(
			handleQueueDeliver(
				{ ...federatedDeps, httpRequestService: { ...federatedDeps.httpRequestService, send } },
				{
					user: { id: actor.id },
					content: '{}',
					digest: 'SHA-256=dummy',
					to: `https://${host}/inbox`,
					isSharedInbox: false,
				},
				{ signal: controller.signal, confirm: async () => null },
			),
		).rejects.toBeInstanceOf(DeliveryRightLostError);
		expect(await fetchInstanceByHostFromDatabase(runtime.db, host)).toBeNull();
	});

	test('4xx(リトライ不可)エラーの場合はUnrecoverableErrorを投げる', async () => {
		const host = `honoqueuedeliver-ng-${genId()}.example.com`;
		const send = vi.fn().mockRejectedValue(new StatusError('Not Found', 404, 'Not Found'));

		const deps: QueueDeliverDependencies = {
			...federatedDeps,
			httpRequestService: { ...federatedDeps.httpRequestService, send },
		};

		await expect(
			handleQueueDeliver(deps, {
				user: { id: actor.id },
				content: '{}',
				digest: 'SHA-256=dummy',
				to: `https://${host}/inbox`,
				isSharedInbox: false,
			}),
		).rejects.toBeInstanceOf(Bull.UnrecoverableError);

		// インスタンス情報更新は非同期なので、DB破棄前に isNotResponding=true の書き込み完了を待つ。
		await expect
			.poll(async () => (await fetchInstanceByHostFromDatabase(runtime.db, host))?.isNotResponding, {
				timeout: 10_000,
			})
			.toBe(true);
	});
});
