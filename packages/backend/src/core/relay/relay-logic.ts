/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, randomUUID } from 'node:crypto';
import { toPuny } from '@/misc/to-puny.js';
import type { Config } from '@/config.js';
import { CONTEXT } from '@/core/activitypub/misc/contexts.js';
import type { IFollow, IObject, IUndo } from '@/core/activitypub/type.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import { commitWithDeliveries } from '@/core/queue/queue-outbox-store.js';
import type { DeliverQueue } from '@/core/queue/queues.js';
import {
	createRelayInDatabase,
	deleteRelayFromDatabase,
	fetchRelayByInboxFromDatabase,
	invalidateRelayCache,
} from '@/core/relay/relay-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import type { MiRelay } from '@/models/Relay.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';

type RelayActivityConfig = Pick<Config, 'runtime' | 'instance' | 'queues'>;

export type RelaySideEffectDependencies = {
	config: RelayActivityConfig;
	db: MiDrizzleDatabase;
	genId: () => MiRelay['id'];
	fetchRelayActor: () => Promise<MiLocalUser>;
	deliverQueue: DeliverQueue;
};

function genLocalUserUri(config: Pick<Config, 'instance'>, userId: MiUser['id']): string {
	return `${config.instance.url}/users/${userId}`;
}

function isUriLocal(config: Pick<Config, 'runtime'>, uri: string): boolean {
	try {
		return toPuny(new URL(uri).host) === toPuny(config.runtime.host);
	} catch {
		return false;
	}
}

function renderFollowRelay(config: Pick<Config, 'instance'>, relay: MiRelay, relayActor: MiLocalUser): IFollow {
	return {
		id: `${config.instance.url}/activities/follow-relay/${relay.id}`,
		type: 'Follow',
		actor: genLocalUserUri(config, relayActor.id),
		object: 'https://www.w3.org/ns/activitystreams#Public',
	};
}

function renderUndo(config: RelayActivityConfig, object: string | IObject, user: { id: MiUser['id'] }): IUndo {
	const id =
		typeof object !== 'string' && typeof object.id === 'string' && isUriLocal(config, object.id)
			? `${object.id}/undo`
			: undefined;

	return {
		type: 'Undo',
		...(id ? { id } : {}),
		actor: genLocalUserUri(config, user.id),
		object,
		published: new Date().toISOString(),
	};
}

function addContext<T extends IObject>(config: Pick<Config, 'instance'>, x: T): T & { '@context': any; id: string } {
	if (typeof x === 'object' && x.id == null) {
		x.id = `${config.instance.url}/${randomUUID()}`;
	}

	return { '@context': CONTEXT, ...(x as T & { id: string }) };
}

/** 登録と解除は、同じリレーへ行った順に届ける。inbox の長さは列の上限を超えるので hash にする。 */
function relayOrderingKey(inbox: string): string {
	return `relay:${createHash('sha256').update(inbox).digest('hex')}`;
}

export async function addRelayWithSideEffects(deps: RelaySideEffectDependencies, inbox: string): Promise<MiRelay> {
	const relayActor = await deps.fetchRelayActor();
	return await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		const relay = await createRelayInDatabase(db, {
			id: deps.genId(),
			inbox,
			status: 'requesting',
		});
		const activity = addContext(deps.config, renderFollowRelay(deps.config, relay, relayActor));
		await enqueueDelivery(createDeliverJob(deps.config, relayActor, activity, relay.inbox, false), {
			orderingKey: relayOrderingKey(inbox),
		});
		return relay;
	});
}

export async function removeRelayWithSideEffects(deps: RelaySideEffectDependencies, inbox: string): Promise<void> {
	const relayActor = await deps.fetchRelayActor();
	await commitWithDeliveries(deps, async (db, enqueueDelivery) => {
		const relay = await fetchRelayByInboxFromDatabase(db, inbox);
		if (relay == null || !(await deleteRelayFromDatabase(db, relay.id))) {
			throw new Error('relay not found');
		}
		const undo = renderUndo(deps.config, renderFollowRelay(deps.config, relay, relayActor), relayActor);
		await enqueueDelivery(createDeliverJob(deps.config, relayActor, addContext(deps.config, undo), inbox, false), {
			orderingKey: relayOrderingKey(inbox),
		});
	});
	invalidateRelayCache();
}
