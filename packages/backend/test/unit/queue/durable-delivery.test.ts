/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { createEventPublishers } from '@/core/events.js';
import {
	createDbQueue,
	createDeliverQueue,
	createPostScheduledNoteQueue,
	createRelationshipQueue,
	createUserWebhookDeliverQueue,
} from '@/core/queue/queues.js';
import { createDeliverJob } from '@/core/queue/deliver-queue.js';
import type { DbJobMap, DeliverJobData } from '@/core/queue/types.js';
import {
	abandonQueueOutboxDeadLetter,
	retryQueueJob,
	retryQueueOutboxDeadLetter,
} from '@/core/queue/queue-admin-logic.js';
import {
	dispatchQueueOutbox,
	enqueueDbJobInOutbox,
	enqueueDeliverJobInOutbox,
	enqueueOrderedDeliverJobsInOutbox,
	publishAfterCommit,
} from '@/core/queue/queue-outbox-store.js';
import {
	enqueueActivityBroadcastInOutbox,
	enqueueQuestionUpdateInOutbox,
	handleQueueBroadcastActivity,
	handleQueueDeliverQuestionUpdate,
} from '@/core/activitypub/notes-ap.js';
import type { IAccept, IActivity, ICreate, IReject } from '@/core/activitypub/type.js';
import { createAntennaInDatabase, fetchAntennaByIdFromDatabase } from '@/core/antenna/antenna-store.js';
import { createRoleInDatabase } from '@/core/role/role-store.js';
import {
	createRoleAssignmentInDatabase,
	listRoleAssignmentsByUserIdFromDatabase,
} from '@/core/role/role-assignment-store.js';
import { createBlockingInDatabase, blockingExistsInDatabase } from '@/core/user/blocking-store.js';
import {
	createFollowingInDatabase,
	deleteFollowingAndUpdateUserCountsByIdFromDatabase,
	fetchFollowingByFollowerIdAndFolloweeIdFromDatabase,
	followingExistsInDatabase,
	lockFollowingUserPairInDatabase,
} from '@/core/user/following-store.js';
import {
	createUserWithProfileAndPublickeyInDatabase,
	fetchUserByIdOrFailFromDatabase,
} from '@/core/user/user-store.js';
import { createNote, fetchAndCreateNote } from '@/core/note/note-creation-service.js';
import { createNotePostProcessing } from '@/core/note/note-post-processing.js';
import { FanoutTimelinePush } from '@/core/note/fanout-timeline-push.js';
import { createNoteInDatabase, fetchNoteByIdFromDatabase } from '@/core/note/note-store.js';
import { following } from '@/db/schema/following.js';
import { createPollInDatabase, fetchPollByNoteIdOrFailFromDatabase } from '@/core/note/poll-store.js';
import { listPollVotesByNoteAndUserFromDatabase } from '@/core/note/poll-vote-store.js';
import { addRelayWithSideEffects, removeRelayWithSideEffects } from '@/core/relay/relay-logic.js';
import type { RelaySideEffectDependencies } from '@/core/relay/relay-logic.js';
import {
	createRelayInDatabase,
	deleteRelayFromDatabase,
	fetchRelayByInboxFromDatabase,
	listRelaysFromDatabase,
} from '@/core/relay/relay-store.js';
import { fetchOrCreateSystemAccountInDatabase } from '@/core/system-account/system-account-logic.js';
import { createFollowRequestInDatabase, followRequestExistsInDatabase } from '@/core/user/follow-request-store.js';
import {
	countNoteDraftsByUserIdFromDatabase,
	createNoteDraftInDatabase,
	fetchNoteDraftByIdFromDatabase,
} from '@/core/note/note-draft-store.js';
import {
	createAbuseUserReportInDatabase,
	fetchAbuseUserReportByIdFromDatabase,
} from '@/core/abuse/abuse-user-report-store.js';
import { deleteAccountWithSideEffects } from '@/core/account/delete-account-logic.js';
import { fetchUserProfileByUserIdOrFailFromDatabase } from '@/core/user/user-profile-store.js';
import * as systemAccountRuntime from '@/core/system-account/system-account-runtime.js';
import { note } from '@/db/schema/note.js';
import { userNotePining } from '@/db/schema/user-note-pining.js';
import { poll } from '@/db/schema/poll.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { blocking as blockingTable } from '@/db/schema/blocking.js';
import { muting } from '@/db/schema/muting.js';
import { relay } from '@/db/schema/relay.js';
import { userList } from '@/db/schema/user-list.js';
import { userListMembership } from '@/db/schema/user-list-membership.js';
import { userKeypair } from '@/db/schema/user-keypair.js';
import { userProfile } from '@/db/schema/user-profile.js';
import { user } from '@/db/schema/user.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser, MiRemoteUser, MiUser } from '@/models/User.js';
import { ApiError } from '@/server/rest/error.js';
import {
	followWithSideEffects,
	handleQueueRelationshipBlock,
	handleQueueRelationshipFollow,
} from '@/queue/handlers/relationship.js';
import { handleQueuePostScheduledNote } from '@/queue/handlers/post-scheduled-note.js';
import { performOneActivity } from '@/server/activitypub/inbox-dispatch.js';
import { createQueueWorkers } from '@/queue/worker.js';
import type { QueueShellDependencies, QueueWorkers } from '@/queue/worker.js';
import { blockUser, handleApiBlockingCreate, handleApiBlockingDelete } from '@/server/rest/account/account-blocking.js';
import { resolveDatabasePoolSize, resolveHostProcessCounts } from '@/misc/process-topology.js';
import { handleApiIMove, handleQueueAccountMove } from '@/server/rest/account/account-move.js';
import { handleApiIPin, handleApiIUnpin } from '@/server/rest/account/account-pin.js';
import { handleApiIUpdate, iUpdateParamDef } from '@/server/rest/account/account-update.js';
import { endpointMetas as iContracts } from '@/server/rest/contracts/i.js';
import { endpointMetas as notesContracts } from '@/server/rest/contracts/notes.js';
import { contractErrors } from '@/server/rest/endpoint-definition.js';
import { handleApiAdminSuspendUser, handleApiAdminUnsuspendUser } from '@/server/rest/admin/admin-user-suspension.js';
import { handleApiAdminForwardAbuseUserReport } from '@/server/rest/admin/admin-abuse-reports.js';
import {
	handleApiNotesDraftsCreate,
	handleApiNotesDraftsUpdate,
	notesDraftsCreateParamDef,
	notesDraftsUpdateParamDef,
} from '@/server/rest/note/note-drafts.js';
import { parseApiParams } from '@/server/rest/validation.js';
import { handleApiNotesCreate, notesCreateParamDef } from '@/server/rest/note/notes-create.js';
import { handleApiNotesDelete } from '@/server/rest/note/notes-delete.js';
import { handleApiNotesPollsVote } from '@/server/rest/note/notes-polls-vote.js';
import {
	acceptFollowRequest,
	handleApiFollowingCreate,
	handleApiFollowingDelete,
	handleApiFollowingInvalidate,
	handleApiFollowingRequestsAccept,
	handleApiFollowingRequestsCancel,
	handleApiFollowingRequestsReject,
} from '@/server/rest/user/following.js';

type Received = { path: string; activity: { id: string; type: string; object: unknown } };

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (address == null || typeof address === 'string') throw new Error('TCP address is required');
	return address.port;
}

async function close(server: Server): Promise<void> {
	await new Promise<void>((resolve, reject) => server.close((error) => (error == null ? resolve() : reject(error))));
}

describe('durable delivery', () => {
	let config: Config;
	let runtime: RuntimeDependencies;
	let deps: QueueShellDependencies;
	/** キュー用の Valkey との接続だけが切れた状態。登録は接続エラーで失敗する。 */
	let outage: Pick<
		RuntimeDependencies,
		'deliverQueue' | 'dbQueue' | 'relationshipQueue' | 'userWebhookDeliverQueue' | 'postScheduledNoteQueue'
	>;
	let receiver: Server;
	let receiverPort: number;
	let workers: QueueWorkers | undefined;
	let received: Received[] = [];
	/** 相手のサーバーの応答。応答を遅らせる・失敗させるテストで差し替える。 */
	let respond: (activity: Received['activity'], path: string) => Promise<number>;

	beforeAll(async () => {
		config = loadConfig();
		config.valkey.jobQueue = { ...config.valkey.jobQueue, prefix: `durable-delivery-${process.pid}` };
		config.queues.backoff.initialDelayMs = 1000;
		runtime = await createRuntimeDependencies(config);
		runtime.meta.federation = 'all';
		runtime.meta.enableStatsForFederatedInstances = false;
		deps = {
			...runtime,
			...createEventPublishers({ config, publish: (host, message) => runtime.redisForPub.publish(host, message) }),
			logger: runtime.loggerService.getLogger('durable-delivery-test'),
		};
		outage = {
			deliverQueue: createDeliverQueue(config),
			dbQueue: createDbQueue(config),
			relationshipQueue: createRelationshipQueue(config),
			userWebhookDeliverQueue: createUserWebhookDeliverQueue(config),
			postScheduledNoteQueue: createPostScheduledNoteQueue(config),
		};
		for (const queue of Object.values(outage)) {
			queue.on('error', () => {});
			await queue.waitUntilReady();
			// BullMQ の型は使うコマンドだけを宣言するが、実体は ioredis のクライアント。
			((await queue.getBackend().client) as unknown as Redis).disconnect();
		}
		receiver = createServer((request, response) => {
			void (async () => {
				const body = await text(request);
				if (request.headers['digest'] !== `SHA-256=${createHash('sha256').update(body).digest('base64')}`) {
					response.writeHead(400).end('invalid digest');
					return;
				}
				const activity = JSON.parse(body) as Received['activity'];
				const status = await respond(activity, request.url!);
				received.push({ path: request.url!, activity });
				response.writeHead(status).end();
			})();
		});
		receiverPort = await listen(receiver);
		await runtime.db.delete(queueOutbox);
	});

	beforeEach(() => {
		received = [];
		respond = async () => 202;
	});

	afterEach(async () => {
		await workers?.stop();
		workers = undefined;
		await runtime.db.delete(queueOutbox);
		// 残ったリレーには、後のテストの投稿の削除も届く。
		for (const { id } of await listRelaysFromDatabase(runtime.db)) await deleteRelayFromDatabase(runtime.db, id);
		// 残ったフォローの共有 inbox には、アカウントの削除も届く。
		await runtime.db.delete(following);
		await runtime.deliverQueue.obliterate({ force: true });
		await runtime.postScheduledNoteQueue.obliterate({ force: true });
		await runtime.relationshipQueue.obliterate({ force: true });
	});

	afterAll(async () => {
		receiver.closeAllConnections();
		await close(receiver);
		await Promise.all(Object.values(outage).map((queue) => queue.close()));
		await runtime.dispose();
	});

	async function startWorkers(): Promise<void> {
		workers = createQueueWorkers(deps);
		await workers.start();
	}

	async function createLocalUser(): Promise<MiLocalUser> {
		const id = genId();
		await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: { id, username: `durable${id}`, usernameLower: `durable${id}` },
			profile: { userId: id },
		});
		await runtime.db.insert(userKeypair).values({ userId: id, ...(await genRsaKeyPair()) });
		return (await fetchUserByIdOrFailFromDatabase(runtime.db, id)) as MiLocalUser;
	}

	async function createRemoteUser(): Promise<MiUser & { host: string; uri: string; inbox: string }> {
		const id = genId();
		const origin = `http://127.0.0.1:${receiverPort}`;
		return (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id,
				username: `durable${id}`,
				usernameLower: `durable${id}`,
				host: `127.0.0.1:${receiverPort}`,
				uri: `${origin}/users/${id}`,
				inbox: `${origin}/users/${id}/inbox`,
				lastFetchedAt: new Date(),
			},
			profile: { userId: id },
		})) as MiUser & { host: string; uri: string; inbox: string };
	}

	async function createLocalNote(user: MiLocalUser): Promise<string> {
		const id = genId();
		await createNoteInDatabase(runtime.db, { id, userId: user.id, text: 'durable', visibility: 'public' });
		return id;
	}

	async function pendingTypes(): Promise<string[]> {
		const rows = await runtime.db.select().from(queueOutbox).orderBy(queueOutbox.createdAt);
		return rows.map((row) => {
			if (row.name === 'deliverAccountUpdate' || row.name === 'deliverQuestionUpdate') return 'Update';
			const data = row.data as { activity?: { type: string }; data?: { content: string } };
			return data.activity?.type ?? (JSON.parse(data.data!.content) as { type: string }).type;
		});
	}

	/** 1 件目が届いた後、余分な配送が無いことをポーリング 2 周分だけ見る。 */
	async function expectDeliveredOnce(expected: { path: string; type: string }): Promise<void> {
		await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
		await delay(2200);
		expect(received.map(({ path, activity }) => ({ path, type: activity.type }))).toEqual([expected]);
		await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
	}

	type Operation = {
		type: string;
		run: (deps: QueueShellDependencies) => Promise<unknown>;
		/** DB に操作の結果が残っているか。 */
		applied: () => Promise<boolean>;
		/** もう一度実行すると、相手へ送り直す操作。 */
		repeatable?: boolean;
	};

	async function createRequest(follower: MiUser, followee: MiUser): Promise<string | null> {
		const requestId = follower.host == null ? null : `${follower.uri}/follows/${genId()}`;
		await createFollowRequestInDatabase(runtime.db, {
			id: genId(),
			followerId: follower.id,
			followeeId: followee.id,
			requestId,
		});
		return requestId;
	}

	async function addFollower(local: MiLocalUser, remote: MiUser, sharedInbox: string | null = null): Promise<void> {
		await createFollowingInDatabase(runtime.db, {
			id: genId(),
			followerId: remote.id,
			followeeId: local.id,
			followerHost: remote.host,
			followerInbox: remote.inbox,
			followerSharedInbox: sharedInbox,
		});
	}

	const updateProfile = async (deps: QueueShellDependencies, local: MiLocalUser, params: Record<string, unknown>) =>
		await handleApiIUpdate(
			deps,
			local,
			null,
			parseApiParams(iUpdateParamDef, params),
			contractErrors(iContracts['i/update']),
		);

	const savedLocation = async (local: MiLocalUser) =>
		(await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, local.id)).location;

	const requestExists = async (follower: MiUser, followee: MiUser) =>
		await followRequestExistsInDatabase(runtime.db, follower.id, followee.id);

	const isPinned = async (noteId: string) =>
		(await runtime.db.select().from(userNotePining).where(eq(userNotePining.noteId, noteId))).length > 0;

	const savedVotes = async (noteId: string) => (await fetchPollByNoteIdOrFailFromDatabase(runtime.db, noteId)).votes;

	async function createLocalPoll(
		author: MiLocalUser,
		attributes: Partial<typeof note.$inferInsert> = {},
		expiresAt: Date | null = null,
	) {
		const id = genId();
		await createNoteInDatabase(runtime.db, {
			id,
			userId: author.id,
			text: 'poll',
			hasPoll: true,
			visibility: 'public',
			...attributes,
		});
		await createPollInDatabase(runtime.db, {
			noteId: id,
			choices: ['a', 'b'],
			votes: [0, 0],
			multiple: false,
			expiresAt,
			noteVisibility: 'public',
			userId: author.id,
			userHost: null,
		});
		return id;
	}

	const vote = async (deps: QueueShellDependencies, voter: MiLocalUser, noteId: string, choice: number) =>
		await handleApiNotesPollsVote(deps, voter, { noteId, choice }, contractErrors(notesContracts['notes/polls/vote']));

	async function receiveVote(deps: QueueShellDependencies, voter: MiUser, noteId: string, name: string): Promise<void> {
		const id = `${voter.uri}#votes/${genId()}`;
		await performOneActivity(
			deps,
			voter as MiRemoteUser,
			{
				type: 'Create',
				id: `${id}/activity`,
				actor: voter.uri!,
				object: {
					id,
					type: 'Note',
					attributedTo: voter.uri!,
					to: [`${config.instance.url}/users/owner`],
					inReplyTo: `${config.instance.url}/notes/${noteId}`,
					name,
				},
			} as unknown as ICreate,
			new Set(),
		);
	}

	const operations: Record<string, (local: MiLocalUser, remote: MiUser) => Promise<Operation>> = {
		投稿の削除: async (local, remote) => {
			const noteId = await createLocalNote(local);
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: remote.id,
				followeeId: local.id,
				followerHost: remote.host,
				followerInbox: remote.inbox,
			});
			return {
				type: 'Delete',
				run: (deps) => handleApiNotesDelete(deps, local, { noteId }, contractErrors(notesContracts['notes/delete'])),
				applied: async () => (await fetchNoteByIdFromDatabase(runtime.db, noteId)) == null,
			};
		},
		プロフィールの更新: async (local, remote) => {
			await addFollower(local, remote);
			return {
				type: 'Update',
				run: (deps) => updateProfile(deps, local, { location: 'Osaka' }),
				applied: async () => (await savedLocation(local)) === 'Osaka',
			};
		},
		フォロー解除: async (local, remote) => {
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: local.id,
				followeeId: remote.id,
				followeeHost: remote.host,
				followeeInbox: remote.inbox,
			});
			return {
				type: 'Undo',
				run: (deps) => handleApiFollowingDelete(deps, local, { userId: remote.id }),
				applied: async () => !(await followingExistsInDatabase(runtime.db, local.id, remote.id)),
			};
		},
		ブロック解除: async (local, remote) => {
			await createBlockingInDatabase(runtime.db, { id: genId(), blockerId: local.id, blockeeId: remote.id });
			return {
				type: 'Undo',
				run: (deps) => handleApiBlockingDelete(deps, local, { userId: remote.id }),
				applied: async () => !(await blockingExistsInDatabase(runtime.db, local.id, remote.id)),
			};
		},
		フォロー: async (local, remote) => ({
			type: 'Follow',
			run: (deps) => handleApiFollowingCreate(deps, local, { userId: remote.id }),
			applied: async () => await requestExists(local, remote),
			repeatable: true,
		}),
		フォロー申請の取り消し: async (local, remote) => {
			await createRequest(local, remote);
			return {
				type: 'Undo',
				run: (deps) => handleApiFollowingRequestsCancel(deps, local, { userId: remote.id }),
				applied: async () => !(await requestExists(local, remote)),
			};
		},
		フォロー申請の拒否: async (local, remote) => {
			await createRequest(remote, local);
			return {
				type: 'Reject',
				run: (deps) => handleApiFollowingRequestsReject(deps, local, { userId: remote.id }),
				applied: async () => !(await requestExists(remote, local)),
			};
		},
		フォロー申請の承認: async (local, remote) => {
			await createRequest(remote, local);
			return {
				type: 'Accept',
				run: (deps) => handleApiFollowingRequestsAccept(deps, local, { userId: remote.id }),
				applied: async () => await followingExistsInDatabase(runtime.db, remote.id, local.id),
			};
		},
		ブロック: async (local, remote) => ({
			type: 'Block',
			run: (deps) => handleApiBlockingCreate(deps, local, { userId: remote.id }),
			applied: async () => await blockingExistsInDatabase(runtime.db, local.id, remote.id),
		}),
		リモートの投稿への投票: async (local, remote) => {
			const noteId = genId();
			await createNoteInDatabase(runtime.db, {
				id: noteId,
				userId: remote.id,
				userHost: remote.host,
				uri: `${remote.uri}/notes/${noteId}`,
				hasPoll: true,
				visibility: 'public',
			});
			await createPollInDatabase(runtime.db, {
				noteId,
				choices: ['a', 'b'],
				votes: [0, 0],
				multiple: false,
				noteVisibility: 'public',
				userId: remote.id,
				userHost: remote.host,
			});
			return {
				type: 'Create',
				run: (deps) =>
					handleApiNotesPollsVote(
						deps,
						local,
						{ noteId, choice: 1 },
						contractErrors(notesContracts['notes/polls/vote']),
					),
				applied: async () =>
					(await listPollVotesByNoteAndUserFromDatabase(runtime.db, noteId, local.id)).length === 1 &&
					(await fetchPollByNoteIdOrFailFromDatabase(runtime.db, noteId)).votes[1] === 1,
			};
		},
		ピン留め: async (local, remote) => {
			await addFollower(local, remote);
			const noteId = await createLocalNote(local);
			return {
				type: 'Add',
				run: (deps) => handleApiIPin(deps, local, { noteId }),
				applied: async () => await isPinned(noteId),
			};
		},
		ピン留めの解除: async (local, remote) => {
			await addFollower(local, remote);
			const noteId = await createLocalNote(local);
			await runtime.db.insert(userNotePining).values({ id: genId(), userId: local.id, noteId });
			return {
				type: 'Remove',
				run: (deps) => handleApiIUnpin(deps, local, { noteId }),
				applied: async () => !(await isPinned(noteId)),
				repeatable: true,
			};
		},
		ローカルの投稿への投票: async (local, remote) => {
			await addFollower(local, remote);
			const [noteId, voter] = [await createLocalPoll(local), await createLocalUser()];
			return {
				type: 'Update',
				run: (deps) => vote(deps, voter, noteId, 1),
				applied: async () => (await savedVotes(noteId))[1] === 1,
			};
		},
		相手のサーバーから届いた投票: async (local, remote) => {
			await addFollower(local, remote);
			const [noteId, voter] = [await createLocalPoll(local), await createRemoteUser()];
			return {
				type: 'Update',
				run: (deps) => receiveVote(deps, voter, noteId, 'b'),
				applied: async () => (await savedVotes(noteId))[1] === 1,
			};
		},
		通報の転送: async (local, remote) => {
			const reportId = await createReport(remote);
			return {
				type: 'Flag',
				run: (deps) => handleApiAdminForwardAbuseUserReport(deps, local, { reportId }),
				applied: async () => (await isForwarded(reportId)) === true,
			};
		},
		リレーの登録: async (_local, remote) => ({
			type: 'Follow',
			run: (deps) => addRelayWithSideEffects(relayDeps(deps), remote.inbox!),
			applied: async () => (await fetchRelayByInboxFromDatabase(runtime.db, remote.inbox!)) != null,
		}),
		リレーの解除: async (_local, remote) => {
			await createRelayInDatabase(runtime.db, { id: genId(), inbox: remote.inbox!, status: 'accepted' });
			return {
				type: 'Undo',
				run: (deps) => removeRelayWithSideEffects(relayDeps(deps), remote.inbox!),
				applied: async () => (await fetchRelayByInboxFromDatabase(runtime.db, remote.inbox!)) == null,
			};
		},
	};

	async function createReport(targetUser: MiUser): Promise<string> {
		const reporter = await createLocalUser();
		const report = await createAbuseUserReportInDatabase(runtime.db, {
			id: genId(),
			targetUserId: targetUser.id,
			targetUserHost: targetUser.host,
			reporterId: reporter.id,
			reporterHost: null,
			comment: 'durable',
		});
		return report.id;
	}

	const isForwarded = async (reportId: string) =>
		(await fetchAbuseUserReportByIdFromDatabase(runtime.db, reportId))?.forwarded;

	function relayDeps(deps: QueueShellDependencies): RelaySideEffectDependencies {
		return {
			...deps,
			genId,
			fetchRelayActor: async () => await fetchOrCreateSystemAccountInDatabase({ ...deps, genId }, 'relay'),
		};
	}

	describe.each(Object.keys(operations))('%s', (name) => {
		async function prepare() {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			return { remote, operation: await operations[name]!(local, remote) };
		}

		test('キューが止まっている間の操作は、再開後に相手へ 1 回だけ届く', async () => {
			const { remote, operation } = await prepare();
			await operation.run({ ...deps, ...outage });

			expect(await operation.applied()).toBe(true);
			expect(await pendingTypes()).toEqual([operation.type]);
			expect(received).toEqual([]);

			await startWorkers();
			await expectDeliveredOnce({ path: new URL(remote.inbox!).pathname, type: operation.type });
		});

		test('配送の予定を保存できなければ、操作も残らない', async () => {
			const { operation } = await prepare();
			await runtime.db.execute(
				sql.raw('ALTER TABLE queue_outbox ADD CONSTRAINT "reject_durable_delivery" CHECK (false) NOT VALID'),
			);
			try {
				await expect(operation.run(deps)).rejects.toThrow();
			} finally {
				await runtime.db.execute(sql.raw('ALTER TABLE queue_outbox DROP CONSTRAINT "reject_durable_delivery"'));
			}
			expect(await operation.applied()).toBe(false);
			expect(await pendingTypes()).toEqual([]);
		});

		test('同時に 5 回送っても、相手へ届くのは 1 回だけ', async () => {
			const { remote, operation } = await prepare();
			if (operation.repeatable) return;
			await startWorkers();
			const results = await Promise.allSettled(Array.from({ length: 5 }, () => operation.run(deps)));
			expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
			await expectDeliveredOnce({ path: new URL(remote.inbox!).pathname, type: operation.type });
		});
	});

	describe('プロフィールの更新', () => {
		/** 新しい配送が来なくなるまで待ち、届いた Update の場所の欄を、宛先ごとに届いた順で返す。 */
		async function receivedLocations(count: number): Promise<Record<string, string[]>> {
			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
			await delay(3200);
			const locations: Record<string, string[]> = {};
			for (const { path, activity } of received) {
				if (activity.type !== 'Update') continue;
				(locations[path] ??= []).push((activity.object as Record<string, string>)['vcard:Address']!);
			}
			return locations;
		}

		test('キューが止まっている間に何度変えても、再開後に、異なる inbox ごとに最新の内容が 1 回だけ届く', async () => {
			const local = await createLocalUser();
			const [first, second, third] = [await createRemoteUser(), await createRemoteUser(), await createRemoteUser()];
			const shared = `http://127.0.0.1:${receiverPort}/shared-${genId()}`;
			await addFollower(local, first, shared);
			await addFollower(local, second, shared);
			await addFollower(local, third);
			for (const location of ['Osaka', 'Nagoya', 'Kyoto'])
				await updateProfile({ ...deps, ...outage }, local, { location });
			expect(received).toEqual([]);

			await startWorkers();
			expect(await receivedLocations(2)).toEqual({
				[new URL(shared).pathname]: ['Kyoto'],
				[new URL(third.inbox).pathname]: ['Kyoto'],
			});
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		});

		test('古い内容を送っている間に変えても、新しい内容はその後に届く', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const release = Promise.withResolvers<void>();
			const sending = vi.fn();
			respond = async (activity) => {
				sending();
				if ((activity.object as Record<string, string>)['vcard:Address'] === 'Osaka') await release.promise;
				return 202;
			};
			await startWorkers();
			await updateProfile(deps, local, { location: 'Osaka' });
			await vi.waitFor(() => expect(sending).toHaveBeenCalled(), { timeout: 15_000 });
			await updateProfile(deps, local, { location: 'Kyoto' });
			await delay(3000);
			expect(sending).toHaveBeenCalledTimes(1);
			release.resolve();
			expect(await receivedLocations(2)).toEqual({ [new URL(remote.inbox).pathname]: ['Osaka', 'Kyoto'] });
		});

		test('再試行を待っている古い内容は、変えた後には届かない', async () => {
			config.queues.backoff.initialDelayMs = 4000;
			try {
				const local = await createLocalUser();
				const remote = await createRemoteUser();
				await addFollower(local, remote);
				respond = async () => 503;
				await startWorkers();
				await updateProfile(deps, local, { location: 'Osaka' });
				await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
				respond = async () => 202;
				received = [];
				await updateProfile(deps, local, { location: 'Kyoto' });
				await receivedLocations(1);
				await delay(5000);
				expect(await receivedLocations(1)).toEqual({ [new URL(remote.inbox).pathname]: ['Kyoto'] });
			} finally {
				config.queues.backoff.initialDelayMs = 1000;
			}
		}, 40_000);

		test('送る直前で止まった worker がロックを失うと、新しい内容が届いた後に、古い内容を送らない', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const release = Promise.withResolvers<void>();
			const paused = vi.fn();
			const { send } = runtime.httpRequestService;
			workers = createQueueWorkers({
				...deps,
				httpRequestService: {
					...runtime.httpRequestService,
					send: async (...args: Parameters<typeof send>) => {
						if ((args[1]?.body as string).includes('Osaka')) {
							paused();
							await release.promise;
						}
						return await send(...args);
					},
				},
			});
			await workers.start();
			await updateProfile(deps, local, { location: 'Osaka' });
			await vi.waitFor(() => expect(paused).toHaveBeenCalled(), { timeout: 15_000 });
			// ロックの期限が切れた状態。
			const [stopped] = await runtime.deliverQueue.getJobs(['active']);
			const client = (await runtime.deliverQueue.getBackend().client) as unknown as Redis;
			expect(await client.del(`${runtime.deliverQueue.toKey(stopped!.id!)}:lock`)).toBe(1);
			await updateProfile(deps, local, { location: 'Kyoto' });
			expect(await receivedLocations(1)).toEqual({ [new URL(remote.inbox).pathname]: ['Kyoto'] });
			release.resolve();
			await delay(1500);
			expect(await receivedLocations(1)).toEqual({ [new URL(remote.inbox).pathname]: ['Kyoto'] });
		}, 40_000);

		test.each([
			{ from: '共有 inbox', to: '個別の inbox', switchTo: null },
			{ from: '個別の inbox', to: '共有 inbox', switchTo: 'shared' },
		])(
			'再試行を待つ間に宛先が変わっても ( $from から $to )、古い内容は後から届かない',
			async ({ switchTo }) => {
				config.queues.backoff.initialDelayMs = 4000;
				try {
					const local = await createLocalUser();
					const remote = await createRemoteUser();
					const shared = `http://127.0.0.1:${receiverPort}/shared-${genId()}`;
					await addFollower(local, remote, switchTo == null ? shared : null);
					respond = async () => 503;
					await startWorkers();
					await updateProfile(deps, local, { location: 'Osaka' });
					await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
					respond = async () => 202;
					received = [];
					await runtime.db
						.update(following)
						.set({ followerSharedInbox: switchTo == null ? null : shared })
						.where(eq(following.followeeId, local.id));
					await updateProfile(deps, local, { location: 'Kyoto' });
					await receivedLocations(1);
					await delay(5000);
					expect(await receivedLocations(1)).toEqual({
						[new URL(switchTo == null ? remote.inbox : shared).pathname]: ['Kyoto'],
					});
				} finally {
					config.queues.backoff.initialDelayMs = 1000;
				}
			},
			40_000,
		);

		test('新しい予定に置き換えた仕事は、キューにも残さない', async () => {
			const local = await createLocalUser();
			await updateProfile(deps, local, { location: 'Osaka' });
			const [old] = await vi.waitFor(async () => {
				const rows = await runtime.db.select().from(queueOutbox);
				expect(rows).toMatchObject([{ state: 'published' }]);
				return rows;
			});
			expect(await runtime.dbQueue.getJob(`outbox-${old!.id}`)).toBeDefined();
			await updateProfile(deps, local, { location: 'Kyoto' });
			await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);
			expect(await runtime.dbQueue.getJob(`outbox-${old!.id}`)).toBeUndefined();
			const rows = await runtime.db.select().from(queueOutbox);
			expect(rows).toHaveLength(1);
			await runtime.dbQueue.getJob(`outbox-${rows[0]!.id}`).then(async (job) => await job?.remove());
		});

		test('同時に変えても、最後に届くのは最後に保存した内容になる', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			respond = async () => {
				await delay(Math.random() * 300);
				return 202;
			};
			await startWorkers();
			await Promise.all(Array.from({ length: 12 }, (_, i) => updateProfile(deps, local, { location: `city ${i}` })));
			const locations = (await receivedLocations(1))[new URL(remote.inbox).pathname]!;
			expect(locations.at(-1)).toBe(await savedLocation(local));
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		});

		test('失敗が確定した古い内容は、新しい内容が届いた後に再試行できない', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			respond = async () => 400;
			await startWorkers();
			await updateProfile(deps, local, { location: 'Osaka' });
			await vi.waitFor(
				async () => expect(await runtime.db.select().from(queueOutbox)).toMatchObject([{ state: 'deadLetter' }]),
				{ timeout: 15_000 },
			);
			respond = async () => 202;
			await updateProfile(deps, local, { location: 'Kyoto' });
			expect(await receivedLocations(2)).toEqual({ [new URL(remote.inbox).pathname]: ['Osaka', 'Kyoto'] });
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		});

		test('リモートのフォロワーがいなければ、何も送らず、予定も残らない', async () => {
			const local = await createLocalUser();
			await updateProfile({ ...deps, ...outage }, local, { location: 'Osaka' });
			await startWorkers();
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			await delay(1200);
			expect(received).toEqual([]);
		});

		test('届ける前にアカウントを削除したら、Delete の後に Update を送らない', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			const shared = `http://127.0.0.1:${receiverPort}/shared-${genId()}`;
			await addFollower(local, remote, shared);
			await startWorkers();
			// Update は、再試行を待つ間に削除と重なる。
			respond = async () => 503;
			await updateProfile(deps, local, { location: 'Osaka' });
			await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
			respond = async () => 202;
			received = [];
			await deleteAccountWithSideEffects(deps, local);
			await updateProfile(deps, local, { location: 'Kyoto' }).catch(() => {});
			// 削除は、ほかの利用者のフォロワーがいる共有 inbox にも届く。
			const types = () =>
				received.filter(({ path }) => path === new URL(shared).pathname).map(({ activity }) => activity.type);
			await vi.waitFor(() => expect(types()).not.toEqual([]), { timeout: 15_000 });
			await delay(4000);
			expect(types()).toEqual(['Delete']);
		}, 40_000);

		test('届ける前に凍結して解除しても、変えた内容は届く', async () => {
			const local = await createLocalUser();
			const [remote, moderator] = [await createRemoteUser(), await createLocalUser()];
			await addFollower(local, remote);
			const stopped = { ...deps, ...outage };
			await updateProfile(stopped, local, { location: 'Osaka' });
			await handleApiAdminSuspendUser(stopped, moderator, { userId: local.id });
			await handleApiAdminUnsuspendUser(stopped, moderator, { userId: local.id });
			await startWorkers();
			expect(await receivedLocations(1)).toEqual({ [new URL(remote.inbox).pathname]: ['Osaka'] });
		});

		test('引っ越しは、キューが止まっている間に保存しても、Update と Move が 1 回ずつ届く', async () => {
			const local = await createLocalUser();
			const [remote, destination] = [await createRemoteUser(), await createRemoteUser()];
			await addFollower(local, remote);
			// リレーには送らない。
			await createRelayInDatabase(runtime.db, {
				id: genId(),
				inbox: `http://127.0.0.1:${receiverPort}/relay-${genId()}`,
				status: 'accepted',
			});
			await runtime.db
				.update(user)
				.set({ alsoKnownAs: `${config.instance.url}/users/${local.id}` })
				.where(eq(user.id, destination.id));
			await updateProfile({ ...deps, ...outage }, local, { location: 'Osaka' });
			await handleApiIMove(
				{ ...deps, ...outage },
				local,
				{ moveToAccount: `@${destination.username}@${destination.host}` },
				contractErrors(iContracts['i/move']),
			);
			await startWorkers();
			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
			await delay(3200);
			expect(received.map(({ activity }) => activity.type).sort()).toEqual(['Move', 'Update']);
			expect(received.every(({ path }) => path === new URL(remote.inbox).pathname)).toBe(true);
			expect(received.find(({ activity }) => activity.type === 'Update')!.activity.object).toMatchObject({
				movedTo: destination.uri,
				'vcard:Address': 'Osaka',
			});
		});
	});

	describe('引っ越しの後続の処理', () => {
		const actorUri = (id: string) => `${config.instance.url}/users/${id}`;

		async function follow(follower: MiUser, followee: MiUser): Promise<void> {
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: followee.id,
				followeeHost: followee.host,
			});
			await runtime.db
				.update(user)
				.set({ followingCount: sql`${user.followingCount} + 1` })
				.where(eq(user.id, follower.id));
			await runtime.db
				.update(user)
				.set({ followersCount: sql`${user.followersCount} + 1` })
				.where(eq(user.id, followee.id));
		}

		async function mute(muter: MiUser, mutee: MiUser, expiresAt: Date | null): Promise<void> {
			await runtime.db.insert(muting).values({ id: genId(), muterId: muter.id, muteeId: mutee.id, expiresAt });
		}

		async function createList(owner: MiUser, members: MiUser[]): Promise<string> {
			const id = genId();
			await runtime.db.insert(userList).values({ id, userId: owner.id, name: 'move' });
			for (const member of members) {
				await runtime.db
					.insert(userListMembership)
					.values({ id: genId(), userListId: id, userId: member.id, userListUserId: owner.id });
			}
			return id;
		}

		const membersOf = async (listId: string) =>
			(await runtime.db.select().from(userListMembership).where(eq(userListMembership.userListId, listId)))
				.map((row) => row.userId)
				.sort();
		const mutesOf = async (muter: MiUser) =>
			(await runtime.db.select().from(muting).where(eq(muting.muterId, muter.id)).orderBy(muting.id)).map((row) => [
				row.muteeId,
				row.expiresAt,
			]);
		const countsOf = async (target: MiUser) => {
			const { followersCount, followingCount } = await fetchUserByIdOrFailFromDatabase(runtime.db, target.id);
			return { followersCount, followingCount };
		};
		const pendingMoves = async () =>
			(await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.name, 'accountMove'))).map(
				(row) => row.data as DbJobMap['accountMove'],
			);
		const listRelationshipJobs = async () =>
			(await runtime.relationshipQueue.getJobs(['waiting', 'delayed']))
				.map(({ name, data }) => [name, data.from.id, data.to.id])
				.sort();

		async function allowMove(source: MiUser, destination: MiUser): Promise<void> {
			await runtime.db
				.update(user)
				.set({ alsoKnownAs: actorUri(source.id) })
				.where(eq(user.id, destination.id));
		}

		const move = async (source: MiLocalUser, destination: MiUser, queues: Partial<typeof outage> = outage) =>
			await handleApiIMove(
				{ ...deps, ...queues },
				source,
				{ moveToAccount: `@${destination.username}${destination.host == null ? '' : `@${destination.host}`}` },
				contractErrors(iContracts['i/move']),
			);

		test('キューが止まっている間に引っ越しても、再開後に設定と関係を引き継ぐ', async () => {
			const [source, destination, follower, blocker, followee] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await allowMove(source, destination);
			await follow(follower, source);
			await follow(source, followee);
			await follow(followee, source);
			await createBlockingInDatabase(runtime.db, { id: genId(), blockerId: blocker.id, blockeeId: source.id });
			const [roleId, antennaId] = [genId(), genId()];
			await createRoleInDatabase(runtime.db, {
				id: roleId,
				name: 'move',
				description: '',
				updatedAt: new Date(),
				lastUsedAt: new Date(),
				preserveAssignmentOnMoveAccount: true,
			});
			await createRoleAssignmentInDatabase(runtime.db, { id: genId(), userId: source.id, roleId });
			await createAntennaInDatabase(runtime.db, {
				id: antennaId,
				userId: follower.id,
				name: 'move',
				src: 'users',
				users: [`@${source.username}`],
				withFile: false,
				keywords: [[]],
				excludeKeywords: [[]],
				lastUsedAt: new Date(),
			});
			// 移行先にも期限付きのミュートがあるときは、長く続くほうを残す。
			const [soon, later] = [new Date(Date.now() + 3_600_000), new Date(Date.now() + 7_200_000)];
			await mute(follower, source, null);
			await mute(follower, destination, soon);
			await mute(blocker, source, soon);
			await mute(blocker, destination, later);
			await mute(followee, source, later);
			const list = await createList(follower, [source]);
			const listWithBoth = await createList(blocker, [source, destination]);

			await move(source, destination);

			expect(await pendingMoves()).toEqual([
				{ srcId: source.id, movedToUri: actorUri(destination.id), movePreventUris: [] },
			]);

			await startWorkers();
			await vi.waitFor(
				async () => {
					expect(await followingExistsInDatabase(runtime.db, follower.id, destination.id)).toBe(true);
					expect(await followingExistsInDatabase(runtime.db, followee.id, destination.id)).toBe(true);
					expect(await blockingExistsInDatabase(runtime.db, blocker.id, destination.id)).toBe(true);
					expect(await followingExistsInDatabase(runtime.db, source.id, followee.id)).toBe(false);
				},
				{ timeout: 30_000 },
			);
			expect((await listRoleAssignmentsByUserIdFromDatabase(runtime.db, destination.id)).map((a) => a.roleId)).toEqual([
				roleId,
			]);
			expect((await fetchAntennaByIdFromDatabase(runtime.db, antennaId))!.users).toEqual([
				`@${source.username}`,
				`@${destination.username}`,
			]);
			expect(await countsOf(source)).toEqual({ followersCount: 0, followingCount: 0 });
			expect(await mutesOf(follower)).toEqual([
				[source.id, null],
				[destination.id, null],
			]);
			expect(await mutesOf(blocker)).toEqual([
				[source.id, soon],
				[destination.id, later],
			]);
			expect(await mutesOf(followee)).toEqual([
				[source.id, later],
				[destination.id, later],
			]);
			expect(await membersOf(list)).toEqual([source.id, destination.id].sort());
			expect(await membersOf(listWithBoth)).toEqual([source.id, destination.id].sort());
			expect(await countsOf(follower)).toEqual({ followersCount: 0, followingCount: 1 });
			expect(await countsOf(destination)).toEqual({ followersCount: 2, followingCount: 0 });
			expect(await countsOf(followee)).toEqual({ followersCount: 0, followingCount: 1 });
			await vi.waitFor(async () => expect(await runtime.db.select().from(queueOutbox)).toEqual([]), {
				timeout: 15_000,
			});
			expect(await runtime.relationshipQueue.getFailed()).toEqual([]);
		}, 60_000);

		test('移行先がリモートのとき、フォロー申請、Move、Update は、どの順番でも 1 回ずつ届く', async () => {
			const [source, follower] = [await createLocalUser(), await createLocalUser()];
			const [destination, remoteFollower] = [await createRemoteUser(), await createRemoteUser()];
			await allowMove(source, destination);
			await follow(follower, source);
			await addFollower(source, remoteFollower);

			await move(source, destination);
			await startWorkers();

			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(3), { timeout: 30_000 });
			await delay(3200);
			const pathOf = (url: string) => new URL(url).pathname;
			expect(received.map(({ path, activity }) => `${activity.type} ${path}`).sort()).toEqual([
				`Follow ${pathOf(destination.inbox)}`,
				`Move ${pathOf(remoteFollower.inbox)}`,
				`Update ${pathOf(remoteFollower.inbox)}`,
			]);
			expect(await followRequestExistsInDatabase(runtime.db, follower.id, destination.id)).toBe(true);
		}, 60_000);

		async function saveMove(source: MiUser, destination: MiUser): Promise<DbJobMap['accountMove']> {
			const movedToUri = actorUri(destination.id);
			await runtime.db.update(user).set({ movedToUri, movedAt: new Date() }).where(eq(user.id, source.id));
			return { srcId: source.id, movedToUri, movePreventUris: [] };
		}

		test('途中で止まって再実行しても、件数は変わらず、対象者ごとに 1 つだけ登録する', async () => {
			const [source, destination, follower, blocker, followee, moved] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await follow(follower, source);
			// 移行先が移行元をフォローしていても、自分自身はフォローさせない。
			await follow(destination, source);
			await follow(source, followee);
			await follow(source, moved);
			await createBlockingInDatabase(runtime.db, { id: genId(), blockerId: blocker.id, blockeeId: source.id });
			// 先に引っ越した相手の件数は、既に 0 になっている。
			await saveMove(moved, await createLocalUser());
			await runtime.db.update(user).set({ followersCount: 0, followingCount: 0 }).where(eq(user.id, moved.id));
			const data = await saveMove(source, destination);

			// キューが受け取った後に接続が切れた状態。
			const relationshipQueue = {
				addBulk: async (...args: Parameters<typeof runtime.relationshipQueue.addBulk>) => {
					await runtime.relationshipQueue.addBulk(...args);
					throw new Error('stopped');
				},
			} as unknown as typeof runtime.relationshipQueue;
			await expect(handleQueueAccountMove({ ...deps, relationshipQueue }, 'outbox-move', data)).rejects.toThrow(
				'incomplete',
			);
			await handleQueueAccountMove(deps, 'outbox-move', data);

			expect(await listRelationshipJobs()).toEqual(
				[
					['block', blocker.id, destination.id],
					['follow', follower.id, destination.id],
					['unfollow', source.id, followee.id],
					['unfollow', source.id, moved.id],
				].sort(),
			);
			for (const target of [source, destination, follower, followee, moved]) {
				expect(await countsOf(target)).toEqual({ followersCount: 0, followingCount: 0 });
			}
		});

		test('キューが止まっている間に利用者が変えた関係と設定に従って引き継ぐ', async () => {
			const [source, destination] = [await createLocalUser(), await createLocalUser()];
			await allowMove(source, destination);
			const [left, unblocked, muter, waiting] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			for (const follower of [left, waiting]) await follow(follower, source);
			await createBlockingInDatabase(runtime.db, { id: genId(), blockerId: unblocked.id, blockeeId: source.id });
			await mute(muter, source, null);

			await move(source, destination);
			const row = await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(runtime.db, left.id, source.id);
			await deleteFollowingAndUpdateUserCountsByIdFromDatabase(runtime.db, row!.id, left.id, source.id);
			await runtime.db.delete(blockingTable).where(eq(blockingTable.blockerId, unblocked.id));
			await runtime.db.delete(muting).where(eq(muting.muterId, muter.id));
			await handleQueueAccountMove(deps, 'outbox-move', (await pendingMoves())[0]!);

			expect(await listRelationshipJobs()).toEqual([['follow', waiting.id, destination.id]]);
			expect(await mutesOf(muter)).toEqual([]);
			expect(await countsOf(left)).toEqual({ followersCount: 0, followingCount: 0 });
		});

		test.each([null, 'https://example.test/users/other'])(
			'移行先が %s に変わった後は、前の引っ越しを引き継がない',
			async (movedToUri) => {
				const [source, destination, follower] = [
					await createLocalUser(),
					await createLocalUser(),
					await createLocalUser(),
				];
				await follow(follower, source);
				const data = await saveMove(source, destination);
				await runtime.db.update(user).set({ movedToUri }).where(eq(user.id, source.id));
				await handleQueueAccountMove(deps, 'outbox-move', data);
				expect(await listRelationshipJobs()).toEqual([]);
				expect(await countsOf(follower)).toEqual({ followersCount: 0, followingCount: 1 });
			},
		);

		test.each(['ミュート', 'フォロー'])(
			'%sの引き継ぎと、2 人の行をロックする操作は、互いに待ち合わせない',
			async (relation) => {
				// 通常の操作と同じく、ID の小さい利用者から順にロックする。
				const [first, second] = [await createLocalUser(), await createLocalUser()];
				const other = await createLocalUser();
				const [source, destination] = relation === 'ミュート' ? [other, second] : [second, other];
				if (relation === 'ミュート') await mute(first, source, null);
				else await follow(first, source);
				const data = await saveMove(source, destination);

				let inheriting: Promise<void> | undefined;
				await runtime.db.transaction(async (tx) => {
					await tx.select().from(user).where(eq(user.id, first.id)).for('update');
					inheriting = handleQueueAccountMove(deps, 'outbox-move', data);
					inheriting.catch(() => {});
					await vi.waitFor(async () => {
						const waiting = await runtime.db.execute(
							sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
						);
						expect(waiting.rows.length).toBeGreaterThan(0);
					});
					await tx.select().from(user).where(eq(user.id, second.id)).for('update');
				});
				await inheriting;

				if (relation === 'ミュート') {
					expect(await mutesOf(first)).toEqual([
						[source.id, null],
						[destination.id, null],
					]);
				} else {
					expect(await countsOf(first)).toEqual({ followersCount: 0, followingCount: 0 });
				}
			},
		);

		test('ふだんは応答の前に引き継ぎ、その後に移行先の設定を外しても戻らない', async () => {
			const [source, destination, follower, muter] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await allowMove(source, destination);
			await follow(follower, source);
			await mute(muter, source, null);
			await mute(muter, destination, null);
			const list = await createList(muter, [source, destination]);
			const anotherList = await createList(follower, [source]);

			await move(source, destination, {});

			expect(await pendingMoves()).toEqual([]);
			expect(await membersOf(anotherList)).toEqual([source.id, destination.id].sort());
			expect(await countsOf(source)).toEqual({ followersCount: 0, followingCount: 0 });
			expect(await countsOf(follower)).toEqual({ followersCount: 0, followingCount: 0 });
			expect(await listRelationshipJobs()).toEqual([['follow', follower.id, destination.id]]);

			await runtime.db.delete(muting).where(eq(muting.muteeId, destination.id));
			await runtime.db.delete(userListMembership).where(eq(userListMembership.userId, destination.id));
			await startWorkers();
			await vi.waitFor(
				async () => expect(await followingExistsInDatabase(runtime.db, follower.id, destination.id)).toBe(true),
				{ timeout: 30_000 },
			);
			expect(await mutesOf(muter)).toEqual([[source.id, null]]);
			expect(await membersOf(list)).toEqual([source.id]);
		}, 60_000);

		test('その場で引き継いでいる間は、worker が同じ予定を動かさない', async () => {
			const [source, destination, follower] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await allowMove(source, destination);
			await follow(follower, source);
			await startWorkers();
			let moving: Promise<unknown> | undefined;
			await runtime.db.transaction(async (tx) => {
				await tx.select().from(user).where(eq(user.id, follower.id)).for('update');
				moving = move(source, destination, {});
				moving.catch(() => {});
				await vi.waitFor(async () => expect(await pendingMoves()).toHaveLength(1));
				// worker は 1 秒ごとに予定を探す。
				await delay(2500);
				const rows = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.name, 'accountMove'));
				expect(rows).toMatchObject([{ state: 'ready' }]);
			});
			await moving;
			expect(await pendingMoves()).toEqual([]);
		}, 60_000);

		test.each(['論理削除', '物理削除'])('移行先が%sされていても、移行元の件数とフォローを整理する', async (kind) => {
			const [source, destination, follower, followee] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await follow(follower, source);
			await follow(source, followee);
			const data = await saveMove(source, destination);
			if (kind === '論理削除') {
				await runtime.db.update(user).set({ isDeleted: true }).where(eq(user.id, destination.id));
			} else {
				await runtime.db.delete(user).where(eq(user.id, destination.id));
			}
			await handleQueueAccountMove(deps, 'outbox-move', data);
			expect(await listRelationshipJobs()).toEqual([['unfollow', source.id, followee.id]]);
			for (const target of [source, follower, followee]) {
				expect(await countsOf(target)).toEqual({ followersCount: 0, followingCount: 0 });
			}
		});

		test('ミュートの保存が途中で失敗しても、保存した分はすべて知らせる', async () => {
			const [source, destination] = [await createLocalUser(), await createLocalUser()];
			const muterIds = Array.from({ length: 501 }, () => genId());
			await runtime.db
				.insert(user)
				.values(muterIds.map((id) => ({ id, username: `muter${id}`, usernameLower: `muter${id}` })));
			await runtime.db
				.insert(muting)
				.values(muterIds.map((muterId) => ({ id: genId(), muterId, muteeId: source.id, expiresAt: null })));
			const data = await saveMove(source, destination);
			const notified: string[] = [];
			const publishInternalEvent = ((type: string, value: { muterId: string }) => {
				if (type === 'mute') notified.push(value.muterId);
			}) as NonNullable<typeof deps.publishInternalEvent>;
			let transactions = 0;
			const db = Object.assign(Object.create(runtime.db), {
				transaction: async (...args: Parameters<typeof runtime.db.transaction>) => {
					if (++transactions === 2) throw new Error('stopped');
					return await runtime.db.transaction(...args);
				},
			}) as typeof runtime.db;
			await expect(handleQueueAccountMove({ ...deps, db, publishInternalEvent }, 'outbox-move', data)).rejects.toThrow(
				'incomplete',
			);
			expect(notified).toHaveLength(500);
			await handleQueueAccountMove({ ...deps, publishInternalEvent }, 'outbox-move', data);
			expect(notified.sort()).toEqual(muterIds.sort());
		});

		test('再実行がすべて失敗した予定はデッドレターに残り、管理画面から再試行できる', async () => {
			const [source, destination, follower] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await follow(follower, source);
			const data = await saveMove(source, destination);
			let isAvailable = false;
			const relationshipQueue = new Proxy(runtime.relationshipQueue, {
				get(target, key) {
					if (key === 'addBulk' && !isAvailable) return async () => await Promise.reject(new Error('stopped'));
					const value: unknown = Reflect.get(target, key);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
			await enqueueDbJobInOutbox(runtime.db, 'accountMove', data, { attempts: 1, removeOnFail: false });
			workers = createQueueWorkers({ ...deps, relationshipQueue });
			await workers.start();
			const rows = async () => await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.name, 'accountMove'));
			await vi.waitFor(async () => expect(await rows()).toMatchObject([{ state: 'deadLetter' }]), { timeout: 20_000 });

			isAvailable = true;
			const [row] = await rows();
			expect(await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision)).toBe(true);
			await vi.waitFor(
				async () => expect(await followingExistsInDatabase(runtime.db, follower.id, destination.id)).toBe(true),
				{ timeout: 20_000 },
			);
			expect(await pendingMoves()).toEqual([]);
		}, 60_000);

		test('DB の接続が 1 本でも、再実行を終える', async () => {
			const [source, destination, follower] = [
				await createLocalUser(),
				await createLocalUser(),
				await createLocalUser(),
			];
			await follow(follower, source);
			const data = await saveMove(source, destination);
			const limited = structuredClone(config);
			const { http, queue, total } = resolveHostProcessCounts(limited);
			limited.database.pool.maximumConnectionsPerHost = Math.min(http + queue, total);
			expect(resolveDatabasePoolSize(limited)).toBe(1);
			const limitedRuntime = await createRuntimeDependencies(limited);
			const limitedWorkers = createQueueWorkers({ ...deps, ...limitedRuntime });
			try {
				await enqueueDbJobInOutbox(runtime.db, 'accountMove', data, { attempts: 1 });
				await limitedWorkers.start();
				await vi.waitFor(async () => expect(await pendingMoves()).toEqual([]), { timeout: 20_000 });
				expect(await countsOf(source)).toEqual({ followersCount: 0, followingCount: 0 });
				await vi.waitFor(
					async () => expect(await followingExistsInDatabase(runtime.db, follower.id, destination.id)).toBe(true),
					{ timeout: 20_000 },
				);
			} finally {
				await limitedWorkers.stop();
				await limitedRuntime.dispose();
			}
		}, 60_000);

		test('同時に届いた引っ越しの要求は、1 つだけを受け付ける', async () => {
			const [source, first, second] = [await createLocalUser(), await createLocalUser(), await createLocalUser()];
			await allowMove(source, first);
			await allowMove(source, second);
			await follow(await createLocalUser(), source);

			const results = await Promise.allSettled([move(source, first), move(source, second)]);

			const rejected = results.filter((result) => result.status === 'rejected');
			expect(rejected).toHaveLength(1);
			expect(rejected[0]!.reason).toBeInstanceOf(ApiError);
			expect((rejected[0]!.reason as ApiError).code).toBe('ALREADY_MOVED');
			expect(await pendingMoves()).toHaveLength(1);
		});
	});

	describe('ピン留め', () => {
		type PinActivity = { type: string; object: string; signature?: unknown };
		const pathOf = (url: string) => new URL(url).pathname;
		/** 新しい配送が来なくなるまで待ち、届いた操作を、宛先ごとに届いた順で返す。 */
		async function receivedPins(count: number): Promise<Record<string, string[]>> {
			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
			await delay(2500);
			const pins: Record<string, string[]> = {};
			for (const { path, activity } of received) {
				const { type, object } = activity as unknown as PinActivity;
				(pins[path] ??= []).push(`${type} ${object.split('/').at(-1)}`);
			}
			return pins;
		}

		test('キューが止まっている間の追加と解除は、再開後に、フォロワーとリレーへ操作した順に届く', async () => {
			const local = await createLocalUser();
			const [first, second] = [await createRemoteUser(), await createRemoteUser()];
			await addFollower(local, first);
			await addFollower(local, second);
			const relayInbox = `http://127.0.0.1:${receiverPort}/relay-${genId()}`;
			await createRelayInDatabase(runtime.db, { id: genId(), inbox: relayInbox, status: 'accepted' });
			const [a, b] = [await createLocalNote(local), await createLocalNote(local)];
			const stopped = { ...deps, ...outage };
			await handleApiIPin(stopped, local, { noteId: a });
			await handleApiIUnpin(stopped, local, { noteId: a });
			await handleApiIPin(stopped, local, { noteId: b });
			await handleApiIPin(stopped, local, { noteId: a });
			expect(received).toEqual([]);

			// 応答の速さが違っても、宛先の中の順番は変わらない。
			respond = async () => {
				await delay(Math.random() * 200);
				return 202;
			};
			await startWorkers();
			const expected = [`Add ${a}`, `Remove ${a}`, `Add ${b}`, `Add ${a}`];
			expect(await receivedPins(12)).toEqual({
				[pathOf(first.inbox)]: expected,
				[pathOf(second.inbox)]: expected,
				[pathOf(relayInbox)]: expected,
			});
			for (const { path, activity } of received) {
				expect((activity as unknown as PinActivity).signature != null).toBe(path === pathOf(relayInbox));
			}
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		}, 60_000);

		test('解除の再試行を待つ間に別の投稿をピン留めしても、解除が先に届く', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const [a, b] = [await createLocalNote(local), await createLocalNote(local)];
			await runtime.db.insert(userNotePining).values({ id: genId(), userId: local.id, noteId: a });
			respond = async () => (received.length === 0 ? 503 : 202);
			await startWorkers();
			await handleApiIUnpin(deps, local, { noteId: a });
			await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
			await handleApiIPin(deps, local, { noteId: b });
			expect(await receivedPins(3)).toEqual({ [pathOf(remote.inbox)]: [`Remove ${a}`, `Remove ${a}`, `Add ${b}`] });
		}, 40_000);

		/** 相手のサーバーのピン留めの一覧。上限を超える追加は、受け取った後に捨てる。 */
		function remotePins(limit: number, initial: string[] = []) {
			const pins = new Set(initial);
			return {
				list: () => [...pins].sort(),
				apply: (activity: Received['activity']) => {
					const { type, object } = activity as unknown as PinActivity;
					if (type !== 'Add' && type !== 'Remove') return;
					const noteId = object.split('/').at(-1)!;
					if (type === 'Remove') pins.delete(noteId);
					else if (pins.size < limit) pins.add(noteId);
				},
			};
		}
		const isRemove = (activity: Received['activity']) => activity.type === 'Remove';
		const pinDirectly = async (local: MiLocalUser, noteId: string) =>
			await runtime.db.insert(userNotePining).values({ id: genId(), userId: local.id, noteId });
		const failedRows = async () =>
			await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.state, 'deadLetter'));
		const expectNothingPending = async () =>
			await vi.waitFor(async () => expect(await runtime.db.select().from(queueOutbox)).toEqual([]), {
				timeout: 20_000,
			});

		test('取り消された追加の失敗は消え、ほかの投稿の失敗は残って、後から再試行できる', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const [a, b] = [await createLocalNote(local), await createLocalNote(local)];
			respond = async () => 400;
			await startWorkers();
			await handleApiIPin(deps, local, { noteId: a });
			await handleApiIPin(deps, local, { noteId: b });
			await vi.waitFor(async () => expect(await failedRows()).toHaveLength(2), { timeout: 15_000 });
			respond = async () => 202;
			received = [];
			await handleApiIUnpin(deps, local, { noteId: a });
			expect(await receivedPins(1)).toEqual({ [pathOf(remote.inbox)]: [`Remove ${a}`] });
			const rows = await runtime.db.select().from(queueOutbox);
			expect(rows).toMatchObject([{ state: 'deadLetter' }]);
			expect(JSON.stringify(rows[0]!.data)).toContain(b);
			expect(await retryQueueOutboxDeadLetter(runtime, rows[0]!.id, rows[0]!.revision)).toBe(true);
			expect(await receivedPins(2)).toEqual({ [pathOf(remote.inbox)]: [`Remove ${a}`, `Add ${b}`] });
			await expectNothingPending();
		}, 40_000);

		test('失敗が確定した解除は、ほかの投稿の追加が届いても残り、管理画面から再試行できる', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const [a, b] = [await createLocalNote(local), await createLocalNote(local)];
			await pinDirectly(local, a);
			respond = async (activity) => (isRemove(activity) ? 400 : 202);
			await startWorkers();
			await handleApiIUnpin(deps, local, { noteId: a });
			await vi.waitFor(async () => expect(await failedRows()).toHaveLength(1), { timeout: 15_000 });
			await handleApiIPin(deps, local, { noteId: b });
			expect(await receivedPins(2)).toEqual({ [pathOf(remote.inbox)]: [`Remove ${a}`, `Add ${b}`] });
			const [row] = await failedRows();
			respond = async () => 202;
			expect(await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision)).toBe(true);
			expect(await receivedPins(3)).toEqual({ [pathOf(remote.inbox)]: [`Remove ${a}`, `Add ${b}`, `Remove ${a}`] });
			await expectNothingPending();
		}, 40_000);

		test('失敗が確定した解除は、同じ投稿を追加し直している間は再試行できない', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const a = await createLocalNote(local);
			await pinDirectly(local, a);
			const sending = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			respond = async (activity) => {
				if (isRemove(activity)) return 400;
				sending.resolve();
				await release.promise;
				return 202;
			};
			await startWorkers();
			await handleApiIUnpin(deps, local, { noteId: a });
			const [row] = await vi.waitFor(
				async () => {
					const rows = await failedRows();
					expect(rows).toHaveLength(1);
					return rows;
				},
				{ timeout: 15_000 },
			);
			await handleApiIPin(deps, local, { noteId: a });
			await sending.promise;
			try {
				expect(await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision)).toBe(false);
			} finally {
				release.resolve();
			}
			await receivedPins(2);
			await expectNothingPending();
		}, 40_000);

		test('同じサーバーの 1 つの宛先が再試行を待っていても、ほかの宛先には次の操作を送る', async () => {
			const local = await createLocalUser();
			const [healthy, failing] = [await createRemoteUser(), await createRemoteUser()];
			await addFollower(local, healthy);
			await addFollower(local, failing);
			const a = await createLocalNote(local);
			let recovered = false;
			respond = async (_activity, path) => (path === pathOf(failing.inbox) && !recovered ? 503 : 202);
			await startWorkers();
			await handleApiIPin(deps, local, { noteId: a });
			await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 15_000 });
			await handleApiIUnpin(deps, local, { noteId: a });
			await vi.waitFor(
				() =>
					expect(
						received.filter(({ path }) => path === pathOf(healthy.inbox)).map(({ activity }) => activity.type),
					).toEqual(['Add', 'Remove']),
				{ timeout: 5000 },
			);
			expect(received.some(({ path, activity }) => path === pathOf(failing.inbox) && isRemove(activity))).toBe(false);
			recovered = true;
			await expectNothingPending();
			expect((await receivedPins(1))[pathOf(failing.inbox)]!.slice(-2)).toEqual([`Add ${a}`, `Remove ${a}`]);
		}, 60_000);

		describe('宛先ごとの配送を作れないまま失敗が確定した操作', () => {
			/** 宛先ごとの配送の保存だけを失敗させ、操作の予定を失敗として確定させる。操作した順の行を返す。 */
			async function failExpansion(local: MiLocalUser, operations: ['pin' | 'unpin', string][]) {
				await runtime.db.execute(
					sql.raw(`
						CREATE FUNCTION test_refuse_pins() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
						CREATE TRIGGER refuse_pins BEFORE INSERT ON queue_outbox FOR EACH ROW
							WHEN (NEW."orderingKey" LIKE 'pinning:${local.id}#%') EXECUTE FUNCTION test_refuse_pins();
					`),
				);
				try {
					for (const [operation, noteId] of operations) {
						await (operation === 'pin' ? handleApiIPin : handleApiIUnpin)({ ...deps, ...outage }, local, { noteId });
					}
					await runtime.db.update(queueOutbox).set({ opts: { attempts: 1, removeOnComplete: true } });
					await startWorkers();
					await vi.waitFor(async () => expect(await failedRows()).toHaveLength(operations.length), {
						timeout: 20_000,
					});
					return await runtime.db.select().from(queueOutbox).orderBy(queueOutbox.orderingSequence);
				} finally {
					await runtime.db.execute(sql`DROP FUNCTION test_refuse_pins() CASCADE`);
				}
			}
			const retry = async (row: { id: string; revision: number }) =>
				await retryQueueOutboxDeadLetter(runtime, row.id, row.revision);
			async function setup(noteCount: number) {
				const local = await createLocalUser();
				const remote = await createRemoteUser();
				await addFollower(local, remote);
				const noteIds: string[] = [];
				for (let i = 0; i < noteCount; i++) noteIds.push(await createLocalNote(local));
				return { local, path: pathOf(remote.inbox), noteIds };
			}

			test.each([
				{ title: '古い方', order: [0, 1], accepted: [false, true] },
				{ title: '新しい方', order: [1, 0], accepted: [true, false] },
			])(
				'追加と解除の両方が失敗しても、$title から再試行して、最後は解除になる',
				async ({ order, accepted }) => {
					const { local, path, noteIds } = await setup(1);
					const a = noteIds[0]!;
					const rows = await failExpansion(local, [
						['pin', a],
						['unpin', a],
					]);
					const results: boolean[] = [];
					for (const index of order) {
						results.push(await retry(rows[index]!));
						if (results.at(-1)) await receivedPins(1);
					}
					expect(results).toEqual(accepted);
					expect(await receivedPins(1)).toEqual({ [path]: [`Remove ${a}`] });
					await expectNothingPending();
				},
				60_000,
			);

			test.each([
				{ title: '古い順', order: [0, 1, 2] },
				{ title: '新しい順', order: [2, 1, 0] },
				{ title: '途中から', order: [1, 0, 2] },
			])(
				'ほかの投稿の失敗が混じっていても、$title に再試行して、一覧が保存した状態と一致する',
				async ({ order }) => {
					const { local, noteIds } = await setup(2);
					const [a, b] = noteIds as [string, string];
					const rows = await failExpansion(local, [
						['pin', a],
						['pin', b],
						['unpin', a],
					]);
					const pins = remotePins(5);
					respond = async (activity) => {
						pins.apply(activity);
						return 202;
					};
					for (const index of order) await retry(rows[index]!);
					await receivedPins(2);
					await expectNothingPending();
					expect(pins.list()).toEqual([b]);
				},
				60_000,
			);

			test('同じ投稿の後の操作が済んだら、前の操作は消える', async () => {
				const { local, path, noteIds } = await setup(1);
				const a = noteIds[0]!;
				const [row] = await failExpansion(local, [['pin', a]]);
				await handleApiIUnpin(deps, local, { noteId: a });
				expect(await receivedPins(1)).toEqual({ [path]: [`Remove ${a}`] });
				expect(await retry(row!)).toBe(false);
				await expectNothingPending();
			}, 60_000);

			test('同じ投稿の後の操作を破棄したら、前の操作も消える', async () => {
				const { local, noteIds } = await setup(1);
				const rows = await failExpansion(local, [
					['pin', noteIds[0]!],
					['unpin', noteIds[0]!],
				]);
				expect(await abandonQueueOutboxDeadLetter(runtime, rows[1]!.id, rows[1]!.revision)).toBe(true);
				await expectNothingPending();
				expect(received).toEqual([]);
			}, 60_000);

			test('ほかの投稿の後の操作が届いても残り、管理画面から再試行できる', async () => {
				const { local, path, noteIds } = await setup(2);
				const [a, b] = noteIds as [string, string];
				await pinDirectly(local, a);
				const [row] = await failExpansion(local, [['unpin', a]]);
				await handleApiIPin(deps, local, { noteId: b });
				expect(await receivedPins(1)).toEqual({ [path]: [`Add ${b}`] });
				expect(await retry(row!)).toBe(true);
				expect(await receivedPins(2)).toEqual({ [path]: [`Add ${b}`, `Remove ${a}`] });
				await expectNothingPending();
			}, 60_000);
		});

		test('ピン留めした投稿を消した後の追加は、解除より後に届く', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const [a, b] = [await createLocalNote(local), await createLocalNote(local)];
			await pinDirectly(local, a);
			const pins = remotePins(1, [a]);
			let refusals = 0;
			// 枠を空ける活動は、投稿の Delete も解除も、最初の 2 回は受け付けない。
			respond = async (activity) => {
				if (activity.type !== 'Add' && refusals < 2) {
					refusals++;
					return 503;
				}
				pins.apply(activity);
				return 202;
			};
			await startWorkers();
			await handleApiNotesDelete(deps, local, { noteId: a }, contractErrors(notesContracts['notes/delete']));
			await handleApiIPin(deps, local, { noteId: b });
			await expectNothingPending();
			await vi.waitFor(() => expect(received.map(({ activity }) => activity.type)).toContain('Delete'));
			expect(pins.list()).toEqual([b]);
			const accepted = received
				.filter(({ activity }) => activity.type !== 'Delete')
				.map(({ activity }) => activity.type);
			expect(accepted.slice(-2)).toEqual(['Remove', 'Add']);
		}, 40_000);

		test.each([
			{ title: 'ピン留めしていない投稿', attributes: { visibility: 'public' as const }, pinned: false },
			{ title: '連合しない投稿', attributes: { localOnly: true }, pinned: true },
			{ title: 'フォロワー限定の投稿', attributes: { visibility: 'followers' as const }, pinned: true },
		])('$title を消しても、解除は送らない', async ({ attributes, pinned }) => {
			const local = await createLocalUser();
			await addFollower(local, await createRemoteUser());
			const noteId = await createLocalNote(local);
			await runtime.db.update(note).set(attributes).where(eq(note.id, noteId));
			if (pinned) await pinDirectly(local, noteId);
			const stopped = { ...deps, ...outage };
			await handleApiNotesDelete(stopped, local, { noteId }, contractErrors(notesContracts['notes/delete']));
			expect(await pendingTypes()).not.toContain('Remove');
		});

		test('同じ投稿の追加と解除が同時に来ても、最後に届く操作は保存した状態と一致する', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const noteIds = await Promise.all(Array.from({ length: 4 }, async () => await createLocalNote(local)));
			await Promise.allSettled(
				noteIds.flatMap((noteId) =>
					Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? handleApiIPin : handleApiIUnpin)(deps, local, { noteId })),
				),
			);
			await startWorkers();
			await vi.waitFor(async () => expect(await runtime.db.select().from(queueOutbox)).toEqual([]), {
				timeout: 60_000,
			});
			const pins = (await receivedPins(1))[pathOf(remote.inbox)]!;
			for (const noteId of noteIds) {
				const last = pins.filter((pin) => pin.endsWith(noteId)).at(-1);
				expect(last).toBe(`${(await isPinned(noteId)) ? 'Add' : 'Remove'} ${noteId}`);
			}
		}, 90_000);

		test('連合しない投稿のピン留めは、相手に送る予定を作らない', async () => {
			const local = await createLocalUser();
			await addFollower(local, await createRemoteUser());
			for (const attributes of [{ localOnly: true }, { visibility: 'followers' as const }]) {
				const noteId = genId();
				await createNoteInDatabase(runtime.db, {
					id: noteId,
					userId: local.id,
					text: 'local',
					visibility: 'public',
					...attributes,
				});
				await handleApiIPin({ ...deps, ...outage }, local, { noteId });
				expect(await isPinned(noteId)).toBe(true);
			}
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		});
	});

	describe('アンケートの結果', () => {
		const expectNothingLeft = async () =>
			await vi.waitFor(async () => expect(await runtime.db.select().from(queueOutbox)).toEqual([]), {
				timeout: 15_000,
			});
		type Question = { type: string; oneOf: { replies: { totalItems: number } }[] };
		async function receivedResults(count: number): Promise<Record<string, number[][]>> {
			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(count), { timeout: 30_000 });
			await delay(3200);
			const results: Record<string, number[][]> = {};
			for (const { path, activity } of received) {
				const question = activity.object as Question;
				expect({ activity: activity.type, object: question.type }).toEqual({ activity: 'Update', object: 'Question' });
				(results[path] ??= []).push(question.oneOf.map(({ replies }) => replies.totalItems));
			}
			return results;
		}

		test('キューが止まっている間の投票は、再開後に、最新の結果が宛先ごとに 1 回だけ届く', async () => {
			const local = await createLocalUser();
			const [follower, mentioned] = [await createRemoteUser(), await createRemoteUser()];
			await addFollower(local, follower);
			const relayInbox = `http://127.0.0.1:${receiverPort}/relay-${genId()}`;
			await createRelayInDatabase(runtime.db, { id: genId(), inbox: relayInbox, status: 'accepted' });
			const noteId = await createLocalPoll(local, { mentions: [mentioned.id] });
			const stopped = { ...deps, ...outage };
			await vote(stopped, await createLocalUser(), noteId, 0);
			await vote(stopped, await createLocalUser(), noteId, 1);
			await receiveVote(stopped, follower, noteId, 'b');
			expect(received).toEqual([]);

			await startWorkers();
			expect(await receivedResults(3)).toEqual(
				Object.fromEntries([follower.inbox, mentioned.inbox, relayInbox].map((to) => [new URL(to).pathname, [[1, 2]]])),
			);
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		}, 40_000);

		test('同時に投票しても、最後に届くのは最後の結果になる', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const noteId = await createLocalPoll(local);
			const voters = await Promise.all(Array.from({ length: 10 }, async () => await createLocalUser()));
			respond = async () => {
				await delay(Math.random() * 300);
				return 202;
			};
			await startWorkers();
			await Promise.all(voters.map((voter, i) => vote(deps, voter, noteId, i % 2)));
			expect(await savedVotes(noteId)).toEqual([5, 5]);
			const results = (await receivedResults(1))[new URL(remote.inbox).pathname]!;
			expect(results.at(-1)).toEqual([5, 5]);
		}, 40_000);

		test('再試行を待っている古い結果は、次の投票の後には届かない', async () => {
			config.queues.backoff.initialDelayMs = 4000;
			try {
				const local = await createLocalUser();
				const remote = await createRemoteUser();
				await addFollower(local, remote);
				const noteId = await createLocalPoll(local);
				respond = async () => 503;
				await startWorkers();
				await vote(deps, await createLocalUser(), noteId, 0);
				await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
				respond = async () => 202;
				received = [];
				await vote(deps, await createLocalUser(), noteId, 0);
				await receivedResults(1);
				await delay(5000);
				expect(await receivedResults(1)).toEqual({ [new URL(remote.inbox).pathname]: [[2, 0]] });
			} finally {
				config.queues.backoff.initialDelayMs = 1000;
			}
		}, 40_000);

		test.each([{ to: '個別の inbox' }, { to: '共有 inbox' }])(
			'再試行を待つ間に宛先が $to に変わっても、古い結果は後から届かない',
			async ({ to }) => {
				config.queues.backoff.initialDelayMs = 4000;
				try {
					const local = await createLocalUser();
					const remote = await createRemoteUser();
					const shared = `http://127.0.0.1:${receiverPort}/shared-${genId()}`;
					const toShared = to === '共有 inbox';
					// メンションした相手には個別の inbox に、フォロワーになっている間は共有 inbox に送る。
					await runtime.db.update(user).set({ sharedInbox: shared }).where(eq(user.id, remote.id));
					const noteId = await createLocalPoll(local, { mentions: [remote.id] });
					if (!toShared) await addFollower(local, remote, shared);
					respond = async () => 503;
					await startWorkers();
					await vote(deps, await createLocalUser(), noteId, 0);
					await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
					const [{ path: previous }] = received as [Received];
					respond = async () => 202;
					received = [];
					if (toShared) await addFollower(local, remote, shared);
					else await runtime.db.delete(following).where(eq(following.followeeId, local.id));
					await vote(deps, await createLocalUser(), noteId, 0);
					await receivedResults(1);
					await delay(5000);
					const results = await receivedResults(1);
					expect(Object.keys(results)).not.toContain(previous);
					expect(Object.values(results)).toEqual([[[2, 0]]]);
				} finally {
					config.queues.backoff.initialDelayMs = 1000;
				}
			},
			40_000,
		);

		describe('作者が過去の投稿の公開範囲を狭めたとき', () => {
			const restrict = async (local: MiLocalUser, values: Partial<typeof user.$inferInsert>) =>
				await runtime.db.update(user).set(values).where(eq(user.id, local.id));
			const expectFollowersOnlyAudience = (local: MiLocalUser, mentioned: MiUser[] = []) => {
				const audience = {
					to: [`${config.instance.url}/users/${local.id}/followers`],
					cc: mentioned.map(({ uri }) => uri),
				};
				for (const { activity } of received) {
					expect(activity).toMatchObject({ ...audience, object: audience });
				}
			};
			const mentioning = (...users: MiUser[]) => ({
				mentions: users.map(({ id }) => id),
				mentionedRemoteUsers: JSON.stringify(users.map(({ uri, username, host }) => ({ uri, username, host }))),
			});
			/** 配送の予定を増やさずに、票数だけを変える。 */
			const setVotes = async (noteId: string, votes: number[]) =>
				await runtime.db.update(poll).set({ votes }).where(eq(poll.noteId, noteId));
			const createQuotingPoll = async (local: MiLocalUser, quoted: MiUser, attributes = {}) => {
				const renoteId = genId();
				await createNoteInDatabase(runtime.db, {
					id: renoteId,
					userId: quoted.id,
					userHost: quoted.host,
					uri: `${quoted.uri}/notes/${renoteId}`,
					text: 'target',
					visibility: 'public',
				});
				return await createLocalPoll(local, {
					renoteId,
					renoteUserId: quoted.id,
					renoteUserHost: quoted.host,
					...attributes,
				});
			};
			const addRelay = async () => {
				const inbox = `http://127.0.0.1:${receiverPort}/relay-${genId()}`;
				await createRelayInDatabase(runtime.db, { id: genId(), inbox, status: 'accepted' });
				return new URL(inbox).pathname;
			};

			test.each(['public', 'followers', 'specified'] as const)(
				'結果を届ける前に作者だけの投稿 (元は %s) になったら、誰にも送らない',
				async (visibility) => {
					const local = await createLocalUser();
					const [mentioned, later] = [await createRemoteUser(), await createRemoteUser()];
					await addRelay();
					const recipients = { mentions: [mentioned.id], visibleUserIds: [mentioned.id] };
					const noteId = await createLocalPoll(local, { visibility, ...recipients });
					await vote({ ...deps, ...outage }, local, noteId, 0);
					await restrict(local, { makeNotesHiddenBefore: Math.floor(Date.now() / 1000) + 60 });
					await addFollower(local, later);
					await startWorkers();
					await expectNothingLeft();
					expect(received).toEqual([]);
				},
				20_000,
			);

			test('結果を届ける前にフォロワー限定の投稿になったら、リレーには送らない', async () => {
				const local = await createLocalUser();
				const follower = await createRemoteUser();
				await addFollower(local, follower);
				await addRelay();
				const noteId = await createLocalPoll(local);
				await vote({ ...deps, ...outage }, local, noteId, 0);
				await restrict(local, { makeNotesFollowersOnlyBefore: Math.floor(Date.now() / 1000) + 60 });
				await startWorkers();
				expect(await receivedResults(1)).toEqual({ [new URL(follower.inbox).pathname]: [[1, 0]] });
				expectFollowersOnlyAudience(local);
				await expectNothingLeft();
			}, 20_000);

			test('再試行を待つ間にフォロワー限定の投稿になったら、リレーへの再試行だけをやめる', async () => {
				const local = await createLocalUser();
				const follower = await createRemoteUser();
				await addFollower(local, follower);
				await addRelay();
				const noteId = await createLocalPoll(local);
				respond = async () => 503;
				await startWorkers();
				await vote(deps, local, noteId, 0);
				await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 15_000 });
				await restrict(local, { makeNotesFollowersOnlyBefore: Math.floor(Date.now() / 1000) + 60 });
				await setVotes(noteId, [1, 2]);
				respond = async () => 202;
				received = [];
				expect(await receivedResults(1)).toEqual({ [new URL(follower.inbox).pathname]: [[1, 2]] });
				expectFollowersOnlyAudience(local);
				await expectNothingLeft();
			}, 20_000);

			test('配送を登録した後にフォロワー限定の投稿になったら、今も読める相手にだけ、今の範囲の本文を送る', async () => {
				const local = await createLocalUser();
				const [follower, removed, sharing, mentioned] = [
					await createRemoteUser(),
					await createRemoteUser(),
					await createRemoteUser(),
					await createRemoteUser(),
				];
				const shared = `http://127.0.0.1:${receiverPort}/shared-${genId()}`;
				await addFollower(local, follower);
				await addFollower(local, removed);
				await addFollower(local, sharing, shared);
				await addRelay();
				const noteId = await createLocalPoll(local, mentioning(mentioned));
				await vote({ ...deps, ...outage }, local, noteId, 0);
				await runtime.db.delete(queueOutbox);
				await handleQueueDeliverQuestionUpdate(deps, { noteId });
				expect(await runtime.db.select().from(queueOutbox)).toHaveLength(5);

				await restrict(local, { makeNotesFollowersOnlyBefore: Math.floor(Date.now() / 1000) + 60 });
				await runtime.db.delete(following).where(eq(following.followerId, removed.id));
				await runtime.db.delete(following).where(eq(following.followerId, sharing.id));
				await setVotes(noteId, [1, 2]);
				await startWorkers();
				expect(await receivedResults(2)).toEqual({
					[new URL(follower.inbox).pathname]: [[1, 2]],
					[new URL(mentioned.inbox).pathname]: [[1, 2]],
				});
				expectFollowersOnlyAudience(local, [mentioned]);
				await expectNothingLeft();
			}, 20_000);

			test.each(
				(['作る前', '作った後'] as const).flatMap((timing) =>
					(['引用しただけの相手', 'フォロワー', 'メンション先', '返信先'] as const).map((relation) => ({
						timing,
						relation,
					})),
				),
			)(
				'宛先ごとの配送を $timing にフォロワー限定の投稿になったら、引用元の作者には、読める相手のときだけ送る ($relation)',
				async ({ timing, relation }) => {
					const local = await createLocalUser();
					const [follower, quoted] = [await createRemoteUser(), await createRemoteUser()];
					await addFollower(local, follower);
					if (relation === 'フォロワー') await addFollower(local, quoted);
					const mentioned = relation === 'メンション先' ? [quoted] : [];
					const noteId = await createQuotingPoll(local, quoted, {
						...mentioning(...mentioned),
						...(relation === '返信先' ? { replyUserId: quoted.id, replyUserHost: quoted.host } : {}),
					});
					await vote({ ...deps, ...outage }, local, noteId, 0);
					if (timing === '作った後') {
						await runtime.db.delete(queueOutbox);
						await handleQueueDeliverQuestionUpdate(deps, { noteId });
						expect(await runtime.db.select().from(queueOutbox)).toHaveLength(2);
					}
					await restrict(local, { makeNotesFollowersOnlyBefore: Math.floor(Date.now() / 1000) + 60 });
					await setVotes(noteId, [1, 2]);
					await startWorkers();
					const readers = relation === '引用しただけの相手' ? [follower] : [follower, quoted];
					expect(await receivedResults(readers.length)).toEqual(
						Object.fromEntries(readers.map(({ inbox }) => [new URL(inbox).pathname, [[1, 2]]])),
					);
					expectFollowersOnlyAudience(local, mentioned);
					await expectNothingLeft();
				},
				20_000,
			);

			test.each(['public', 'home'] as const)('範囲が %s のままなら、引用しただけの相手にも送る', async (visibility) => {
				const local = await createLocalUser();
				const quoted = await createRemoteUser();
				const noteId = await createQuotingPoll(local, quoted, { visibility });
				await vote({ ...deps, ...outage }, local, noteId, 0);
				await startWorkers();
				expect(await receivedResults(1)).toEqual({ [new URL(quoted.inbox).pathname]: [[1, 0]] });
				await expectNothingLeft();
			});

			test.each(['public', 'home'] as const)(
				'送る直前にフォロワー限定の投稿 (元は %s) になっても、広い範囲の本文を送らない',
				async (visibility) => {
					const local = await createLocalUser();
					const follower = await createRemoteUser();
					await addFollower(local, follower);
					const noteId = await createLocalPoll(local, { visibility });
					const { send } = runtime.httpRequestService;
					const bodies: string[] = [];
					workers = createQueueWorkers({
						...deps,
						httpRequestService: {
							...runtime.httpRequestService,
							send: async (...args: Parameters<typeof send>) => {
								if (bodies.length === 0) {
									await restrict(local, { makeNotesFollowersOnlyBefore: Math.floor(Date.now() / 1000) + 60 });
									await setVotes(noteId, [1, 2]);
								}
								bodies.push(args[1]?.body as string);
								return await send(...args);
							},
						},
					});
					await workers.start();
					await vote(deps, local, noteId, 0);
					expect(await receivedResults(1)).toEqual({ [new URL(follower.inbox).pathname]: [[1, 2]] });
					// 組み立てた本文には Public が入っていたが、送らずに作り直した。
					expect(bodies[0]).toContain('#Public');
					expectFollowersOnlyAudience(local);
					await expectNothingLeft();
				},
				20_000,
			);

			test('再試行を待つ間に作者だけの投稿になったら、再試行しない', async () => {
				const local = await createLocalUser();
				await addFollower(local, await createRemoteUser());
				const noteId = await createLocalPoll(local);
				respond = async () => 503;
				await startWorkers();
				await vote(deps, local, noteId, 0);
				await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
				await restrict(local, { makeNotesHiddenBefore: Math.floor(Date.now() / 1000) + 60 });
				respond = async () => 202;
				await expectNothingLeft();
				expect(received).toHaveLength(1);
			}, 20_000);
		});

		test('再試行を待つ間に投稿を消したら、Delete の後に結果を送らない', async () => {
			const local = await createLocalUser();
			await addFollower(local, await createRemoteUser());
			const noteId = await createLocalPoll(local);
			respond = async (activity) => (activity.type === 'Update' ? 503 : 202);
			await startWorkers();
			await vote(deps, local, noteId, 0);
			await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
			await handleApiNotesDelete(deps, local, { noteId }, contractErrors(notesContracts['notes/delete']));
			await vi.waitFor(() => expect(received.at(-1)!.activity.type).toBe('Delete'), { timeout: 15_000 });
			const count = received.length;
			await expectNothingLeft();
			expect(received).toHaveLength(count);
		}, 20_000);

		test.each([
			{ key: 'endTime', offsetMs: 3_600_000 },
			{ key: 'closed', offsetMs: -1000 },
		])('期限のある投票は、リレーに送る署名付きの本文でも $key が日時になる', async ({ key, offsetMs }) => {
			const local = await createLocalUser();
			const follower = await createRemoteUser();
			await addFollower(local, follower);
			const relayInbox = `http://127.0.0.1:${receiverPort}/relay-${genId()}`;
			await createRelayInDatabase(runtime.db, { id: genId(), inbox: relayInbox, status: 'accepted' });
			const expiresAt = new Date(Date.now() + offsetMs);
			const noteId = await createLocalPoll(local, {}, expiresAt);
			await enqueueQuestionUpdateInOutbox(runtime.db, config, { id: noteId, userHost: null, localOnly: false });
			await startWorkers();
			await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 15_000 });
			for (const { path, activity } of received) {
				expect((activity.object as Record<string, unknown>)[key]).toBe(expiresAt.toISOString());
				expect('signature' in activity).toBe(path === new URL(relayInbox).pathname);
			}
		});

		test('連合しない投稿への投票は、相手に送る予定を作らない', async () => {
			const local = await createLocalUser();
			await addFollower(local, await createRemoteUser());
			const noteId = await createLocalPoll(local, { localOnly: true });
			await vote({ ...deps, ...outage }, await createLocalUser(), noteId, 0);
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		});

		test('結果を届ける前に投稿を消したら、結果は送らない', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await addFollower(local, remote);
			const noteId = await createLocalPoll(local);
			const stopped = { ...deps, ...outage };
			await vote(stopped, await createLocalUser(), noteId, 0);
			await handleApiNotesDelete(stopped, local, { noteId }, contractErrors(notesContracts['notes/delete']));
			await startWorkers();
			await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Delete' });
		});
	});

	describe('投稿の保存後の反映', () => {
		const requiredStages = ['antennas', 'fanout'];
		const readRows = async () => {
			const rows = await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.name, 'notePostCreate'));
			return rows.map((row) => ({ ...row, stage: (row.data as { stage: string }).stage }));
		};
		const readRequiredRows = async () =>
			(await readRows())
				.filter((row) => requiredStages.includes(row.stage))
				.toSorted((a, b) => a.stage.localeCompare(b.stage));
		const notesOf = async (userId: string) =>
			(await runtime.db.select({ id: note.id }).from(note).where(eq(note.userId, userId))).map(({ id }) => id);
		const notificationTypesOf = async (userId: string) =>
			(await runtime.redis.xrange(`notificationTimeline:${userId}`, '-', '+')).map(
				([, fields]) => (JSON.parse(fields[1]!) as { type: string }).type,
			);

		async function disconnectTimelines(): Promise<void> {
			const ended = new Promise<void>((resolve) => runtime.redisForTimelines.once('end', () => resolve()));
			runtime.redisForTimelines.disconnect();
			await ended;
		}

		afterEach(async () => {
			if (runtime.redisForTimelines.status === 'end') await runtime.redisForTimelines.connect();
		});

		/** 投稿者、投稿を通知するフォロワー、投稿者を対象にするアンテナ。 */
		async function createAudience() {
			const author = await createLocalUser();
			const follower = await createLocalUser();
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: author.id,
				followerHost: null,
				followeeHost: null,
				notify: 'normal',
			});
			const antennaId = genId();
			await createAntennaInDatabase(runtime.db, {
				id: antennaId,
				lastUsedAt: new Date(),
				userId: follower.id,
				name: 'durable',
				src: 'users',
				users: [`@${author.username}`],
				withFile: false,
				isActive: true,
			});
			return {
				author,
				follower,
				timelines: [`userTimeline:${author.id}`, `homeTimeline:${follower.id}`, `antennaTimeline:${antennaId}`],
			};
		}

		async function expectReflectedOnce(
			{ author, follower, timelines }: Awaited<ReturnType<typeof createAudience>>,
			noteId: string,
		): Promise<void> {
			await runtime.redisForTimelines.connect();
			// 取得済みのままの段も、リースが切れた後の状態にする。
			await runtime.db
				.update(queueOutbox)
				.set({ leaseExpiresAt: new Date(0) })
				.where(eq(queueOutbox.state, 'publishing'));
			await startWorkers();
			const read = async () =>
				await Promise.all(timelines.map((name) => runtime.redisForTimelines.lrange(`list:${name}`, 0, -1)));
			await vi.waitFor(async () => expect(await read()).toEqual(timelines.map(() => [noteId])), { timeout: 15_000 });
			await vi.waitFor(async () => expect(await notificationTypesOf(follower.id)).toEqual(['note']), {
				timeout: 15_000,
			});
			await delay(2200);
			expect(await read()).toEqual(timelines.map(() => [noteId]));
			expect(await notificationTypesOf(follower.id)).toEqual(['note']);
			expect(await notesOf(author.id)).toEqual([noteId]);
			expect((await fetchUserByIdOrFailFromDatabase(runtime.db, author.id)).notesCount).toBe(1);
		}

		/** その場の反映が失敗し、回復に使う予定も失われた状態。行ロックの解放を待つ DELETE が、失敗の直後に消す。 */
		function loseOutboxDuringFanout() {
			let deleted: Promise<unknown> | undefined;
			const flush = vi.spyOn(FanoutTimelinePush.prototype, 'flush').mockImplementationOnce(async () => {
				deleted = runtime.db.delete(queueOutbox).execute();
				await delay(300);
				throw new Error('timeline write failed');
			});
			return async () => {
				flush.mockRestore();
				await deleted;
			};
		}

		async function createPost(author: MiLocalUser) {
			const notePostProcessing = createNotePostProcessing(() => {}, 2);
			try {
				return await handleApiNotesCreate(
					{ ...deps, notePostProcessing },
					author,
					parseApiParams(notesCreateParamDef, { text: 'saved', visibility: 'home', localOnly: true }),
					contractErrors(notesContracts['notes/create']),
				);
			} finally {
				await notePostProcessing.close();
			}
		}

		async function createDueDraft(author: MiLocalUser) {
			const scheduledAt = new Date(Date.now() - 1000);
			const id = genId();
			await createNoteDraftInDatabase(runtime.db, {
				id,
				userId: author.id,
				text: 'scheduled',
				visibility: 'home',
				localOnly: true,
				pollMultiple: false,
				scheduledAt,
				isActuallyScheduled: true,
			});
			return { noteDraftId: id, scheduledAt: scheduledAt.getTime() };
		}

		test('タイムライン用の Valkey が止まっていても保存した投稿を返し、復旧後に 1 回分だけ反映する', async () => {
			const audience = await createAudience();
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			await disconnectTimelines();
			const { createdNote } = await createPost(audience.author);

			expect(await notesOf(audience.author.id)).toEqual([createdNote.id]);
			expect(await readRequiredRows()).toMatchObject(
				requiredStages.map((stage) => ({ stage, state: 'ready', lastError: { message: 'Connection is closed.' } })),
			);
			expect(logged.mock.calls.map(([message]) => message)).toContain(
				`Failed to complete post-create batch for note ${createdNote.id}`,
			);
			logged.mockRestore();
			await expectReflectedOnce(audience, createdNote.id);
		});

		test('反映の予定が消えていても保存した投稿を返し、消えた段をログに残す', async () => {
			const { author } = await createAudience();
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			const settle = loseOutboxDuringFanout();
			try {
				const { createdNote } = await createPost(author);
				await settle();
				expect(await notesOf(author.id)).toEqual([createdNote.id]);
				expect(await readRequiredRows()).toEqual([]);
				await vi.waitFor(() =>
					expect(logged.mock.calls.map(([message]) => String(message))).toEqual(
						expect.arrayContaining([
							`Failed to complete post-create batch for note ${createdNote.id}`,
							...requiredStages.map((stage) =>
								expect.stringMatching(`^Post-create ${stage} for note ${createdNote.id} .* is missing$`),
							),
						]),
					),
				);
			} finally {
				await settle();
				logged.mockRestore();
			}
		});

		const deadLettered = {
			state: 'deadLetter',
			deadLetterReason: 'deliveryFailed',
			leaseToken: null,
			leaseExpiresAt: null,
		} as const;
		const takenOver = () => ({ leaseToken: genId(), leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000) });

		/** 保存してからその場で反映するまでの間に、段ごとの予定を変えて投稿する。undefined の段は変えない。 */
		async function createPostWithOutbox(
			author: MiLocalUser,
			change: (stage: string) => typeof deadLettered | ReturnType<typeof takenOver> | undefined,
		) {
			return await fetchAndCreateNote(
				deps,
				author,
				{
					createdAt: new Date(),
					replyId: null,
					renoteId: null,
					fileIds: [],
					text: 'saved',
					cw: null,
					visibility: 'home',
					visibleUserIds: [],
					channelId: null,
					localOnly: true,
					reactionAcceptance: null,
					poll: null,
				},
				async (insert) => {
					const persisted = await insert(runtime.db);
					for (const { outboxId, data } of persisted.outboxJobs) {
						const values = change(data.stage);
						if (values != null) {
							await runtime.db.update(queueOutbox).set(values).where(eq(queueOutbox.id, outboxId));
						}
					}
					return persisted;
				},
			);
		}

		test.each(requiredStages)(
			'%s の段だけが失敗で確定していても保存した投稿を返し、どちらの段の予定も残してログに残す',
			async (deadStage) => {
				const { author } = await createAudience();
				const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
				try {
					const created = await createPostWithOutbox(author, (stage) =>
						stage === deadStage ? deadLettered : takenOver(),
					);
					expect(await notesOf(author.id)).toEqual([created.id]);
					expect(await readRequiredRows()).toMatchObject(
						requiredStages.map((stage) => ({ stage, state: stage === deadStage ? 'deadLetter' : 'publishing' })),
					);
					await vi.waitFor(() =>
						expect(logged.mock.calls.map(([message]) => String(message))).toContainEqual(
							expect.stringMatching(`^Post-create ${deadStage} for note ${created.id} .* is deadLetter$`),
						),
					);
				} finally {
					logged.mockRestore();
				}
			},
		);

		test.each(
			requiredStages.flatMap((stage) => [
				{ stage, state: 'deadLetter' as const },
				{ stage, state: 'publishing' as const },
			]),
		)(
			'$stage の段だけが別の実行者に渡っても ($state)、その場で終えた段は未完了として記録しない',
			async ({ stage: handedOver, state }) => {
				const { author } = await createAudience();
				const messages: string[] = [];
				const record = (message: unknown) => void messages.push(String(message));
				const errors = vi.spyOn(console, 'error').mockImplementation(record);
				const warnings = vi.spyOn(console, 'warn').mockImplementation(record);
				try {
					const created = await createPostWithOutbox(author, (stage) => {
						if (stage !== handedOver) return undefined;
						return state === 'deadLetter' ? deadLettered : takenOver();
					});
					expect(await readRequiredRows()).toMatchObject([{ stage: handedOver, state }]);
					const unsettled = () => messages.filter((message) => message.startsWith('Post-create '));
					await vi.waitFor(() => expect(unsettled()).not.toEqual([]));
					expect(unsettled()).toEqual([
						expect.stringMatching(`^Post-create ${handedOver} for note ${created.id} .* is ${state}$`),
					]);
				} finally {
					errors.mockRestore();
					warnings.mockRestore();
				}
			},
		);

		test('予約投稿は、反映に失敗しても投稿の成功だけを通知し、復旧後に 1 回分だけ反映する', async () => {
			const audience = await createAudience();
			const job = await createDueDraft(audience.author);
			await disconnectTimelines();
			await handleQueuePostScheduledNote(deps, job, true);

			const noteIds = await notesOf(audience.author.id);
			expect(noteIds).toHaveLength(1);
			expect(await fetchNoteDraftByIdFromDatabase(runtime.db, job.noteDraftId)).toBeNull();
			await vi.waitFor(async () =>
				expect(await notificationTypesOf(audience.author.id)).toEqual(['scheduledNotePosted']),
			);
			await handleQueuePostScheduledNote(deps, job, true);
			await expectReflectedOnce(audience, noteIds[0]!);
			expect(await notificationTypesOf(audience.author.id)).toEqual(['scheduledNotePosted']);
		});

		test('予約投稿は、反映の予定が消えていても、失敗ではなく成功を 1 回だけ通知する', async () => {
			const { author } = await createAudience();
			const job = await createDueDraft(author);
			const settle = loseOutboxDuringFanout();
			try {
				await handleQueuePostScheduledNote(deps, job, true);
			} finally {
				await settle();
			}
			expect(await notesOf(author.id)).toHaveLength(1);
			await handleQueuePostScheduledNote(deps, job, true);
			await vi.waitFor(async () => expect(await notificationTypesOf(author.id)).toEqual(['scheduledNotePosted']));
			await delay(200);
			expect(await notificationTypesOf(author.id)).toEqual(['scheduledNotePosted']);
		});

		test('予約投稿を保存できなければ、最後の試行で失敗を通知し、下書きを残す', async () => {
			const { author } = await createAudience();
			const job = await createDueDraft(author);
			const transaction = vi.spyOn(runtime.db, 'transaction').mockRejectedValueOnce(new Error('commit failed'));
			await expect(handleQueuePostScheduledNote(deps, job, true)).rejects.toThrow('commit failed');
			transaction.mockRestore();
			expect(await notesOf(author.id)).toEqual([]);
			expect(await fetchNoteDraftByIdFromDatabase(runtime.db, job.noteDraftId)).not.toBeNull();
			await vi.waitFor(async () => expect(await notificationTypesOf(author.id)).toEqual(['scheduledNotePostFailed']));
		});

		test('連合から受信した投稿は、反映に失敗するとエラーで再試行させ、再試行で増やさない', async () => {
			const author = await createRemoteUser();
			const uri = `${author.uri}/notes/${genId()}`;
			const receive = async () =>
				await performOneActivity(
					deps,
					author as MiRemoteUser,
					{
						type: 'Create',
						id: `${uri}/activity`,
						actor: author.uri,
						object: {
							id: uri,
							type: 'Note',
							attributedTo: author.uri,
							to: ['https://www.w3.org/ns/activitystreams#Public'],
							content: 'received',
							published: new Date().toISOString(),
						},
					} as unknown as ICreate,
					new Set(),
				);
			await disconnectTimelines();
			await expect(receive()).rejects.toThrow('Connection is closed.');
			const noteIds = await notesOf(author.id);
			expect(noteIds).toHaveLength(1);
			await runtime.redisForTimelines.connect();
			await receive();
			expect(await notesOf(author.id)).toEqual(noteIds);
		});
	});

	test('投稿の削除は、フォロワーと、返信した相手の両方へ 1 回ずつ届く', async () => {
		const local = await createLocalUser();
		const [follower, replier] = [await createRemoteUser(), await createRemoteUser()];
		await operations['投稿の削除']!(local, follower);
		const noteId = await createLocalNote(local);
		await createNoteInDatabase(runtime.db, {
			id: genId(),
			userId: replier.id,
			userHost: replier.host,
			replyId: noteId,
			replyUserId: local.id,
			text: 'reply',
			visibility: 'public',
		});
		await handleApiNotesDelete(
			{ ...deps, ...outage },
			local,
			{ noteId },
			contractErrors(notesContracts['notes/delete']),
		);
		await startWorkers();
		await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 15_000 });
		await delay(2200);
		expect(received.map(({ path }) => path).sort()).toEqual(
			[follower, replier].map(({ inbox }) => new URL(inbox).pathname).sort(),
		);
		expect(new Set(received.map(({ activity }) => activity.id)).size).toBe(1);
	});

	test('発行の途中でプロセスが止まっても、リースが切れた後に 1 回だけ届く', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		await operations['投稿の削除']!(local, remote);
		const outboxId = await enqueueActivityBroadcastInOutbox(runtime.db, {
			user: { id: local.id },
			activity: { id: `${config.instance.url}/${genId()}`, type: 'Delete' },
			visibility: 'public',
			directRecipients: [],
		});
		// 宛先のジョブを登録した後、保存した行を片付ける前に止まった状態。
		const [row] = await runtime.db
			.update(queueOutbox)
			.set({ state: 'publishing', leaseToken: 'stopped', leaseExpiresAt: new Date(0) })
			.where(eq(queueOutbox.id, outboxId))
			.returning();
		await handleQueueBroadcastActivity(deps, `outbox-${outboxId}`, row!.data);
		await startWorkers();
		await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Delete' });
	});

	test.each([
		{ visibility: 'public', renote: false, audience: ['follower', 'relay'] },
		{ visibility: 'home', renote: false, audience: ['follower'] },
		{ visibility: 'followers', renote: false, audience: ['follower'] },
		{ visibility: 'followers', renote: true, audience: ['follower'] },
		{ visibility: 'specified', renote: false, audience: ['visibleUser'] },
	] as const)(
		'投稿の削除は、投稿を配った相手に届く ($visibility, リノート: $renote)',
		async ({ visibility, renote, audience }) => {
			const local = await createLocalUser();
			const [author, follower, visibleUser] = [
				await createRemoteUser(),
				await createRemoteUser(),
				await createRemoteUser(),
			];
			await operations['投稿の削除']!(local, follower);
			const relayInbox = `http://127.0.0.1:${receiverPort}/relay-${genId()}`;
			await createRelayInDatabase(runtime.db, { id: genId(), inbox: relayInbox, status: 'accepted' });
			const targetId = genId();
			await createNoteInDatabase(runtime.db, {
				id: targetId,
				userId: author.id,
				userHost: author.host,
				uri: `${author.uri}/notes/${targetId}`,
				text: 'target',
				visibility: 'public',
			});
			const noteId = genId();
			await createNoteInDatabase(runtime.db, {
				id: noteId,
				userId: local.id,
				visibility,
				visibleUserIds: visibility === 'specified' ? [visibleUser.id] : [],
				...(renote
					? { renoteId: targetId, renoteUserId: author.id, renoteUserHost: author.host }
					: { text: 'reply', replyId: targetId, replyUserId: author.id, replyUserHost: author.host }),
			});
			await handleApiNotesDelete(
				{ ...deps, ...outage },
				local,
				{ noteId },
				contractErrors(notesContracts['notes/delete']),
			);
			await startWorkers();
			const inboxes = { follower: follower.inbox, relay: relayInbox, visibleUser: visibleUser.inbox };
			const expected = [author.inbox, ...audience.map((name) => inboxes[name])];
			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(expected.length), { timeout: 15_000 });
			await delay(2200);
			expect(received.map(({ path }) => path).sort()).toEqual(expected.map((inbox) => new URL(inbox).pathname).sort());
			expect(new Set(received.map(({ activity }) => activity.type))).toEqual(new Set([renote ? 'Undo' : 'Delete']));
		},
	);

	test.each(['public', 'home', 'followers', 'specified'] as const)(
		'投稿の削除は、投稿の作成と同じ相手に届く (%s)',
		async (visibility) => {
			const local = await createLocalUser();
			const [follower, mentioned, visibleUser, author] = [
				await createRemoteUser(),
				await createRemoteUser(),
				await createRemoteUser(),
				await createRemoteUser(),
			];
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: follower.id,
				followeeId: local.id,
				followerHost: follower.host,
				followerInbox: follower.inbox,
			});
			const targetId = genId();
			await createNoteInDatabase(runtime.db, {
				id: targetId,
				userId: author.id,
				userHost: author.host,
				uri: `${author.uri}/notes/${targetId}`,
				text: 'target',
				visibility: 'public',
			});
			await startWorkers();
			const created = await createNote(deps, local, {
				text: 'reply',
				visibility,
				visibleUsers: visibility === 'specified' ? [visibleUser] : [],
				reply: await fetchNoteByIdFromDatabase(runtime.db, targetId),
				apMentions: [mentioned],
				files: [],
				localOnly: false,
				createdAt: null,
				renote: null,
				poll: null,
				cw: null,
				channel: null,
				reactionAcceptance: null,
			});
			/** 新しい配送が来なくなるまで待ち、届いた相手を返す。 */
			const audience = async (type: string) => {
				await vi.waitFor(() => expect(received.some(({ activity }) => activity.type === type)).toBe(true), {
					timeout: 15_000,
				});
				await delay(2200);
				return received
					.filter(({ activity }) => activity.type === type)
					.map(({ path }) => path)
					.sort();
			};
			const createdFor = await audience('Create');
			await handleApiNotesDelete(deps, local, { noteId: created.id }, contractErrors(notesContracts['notes/delete']));
			expect(await audience('Delete')).toEqual(createdFor);
		},
	);

	test('投稿の削除は、配る前にフォロワーとリレーが入れ替わっても、削除した時点の相手へ届く', async () => {
		const local = await createLocalUser();
		const [before, after] = [await createRemoteUser(), await createRemoteUser()];
		const operation = await operations['投稿の削除']!(local, before);
		const relayInbox = (name: string) => `http://127.0.0.1:${receiverPort}/${name}`;
		const relayId = genId();
		await runtime.db.insert(relay).values({ id: relayId, inbox: relayInbox('relay-before'), status: 'accepted' });
		try {
			await operation.run({ ...deps, ...outage });
			await runtime.db.delete(following).where(eq(following.followeeId, local.id));
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: after.id,
				followeeId: local.id,
				followerHost: after.host,
				followerInbox: after.inbox,
			});
			await runtime.db
				.update(relay)
				.set({ inbox: relayInbox('relay-after') })
				.where(eq(relay.id, relayId));
			await startWorkers();
			await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2), { timeout: 15_000 });
			await delay(2200);
			expect(received.map(({ path }) => path).sort()).toEqual([new URL(before.inbox).pathname, '/relay-before'].sort());
		} finally {
			await runtime.db.delete(relay).where(eq(relay.id, relayId));
		}
	});

	test('宛先ごとの配送を登録できないまま再試行が尽きても、SQL に残り、管理画面から再開できる', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		const operation = await operations['投稿の削除']!(local, remote);
		await operation.run({ ...deps, ...outage });
		await runtime.db.update(queueOutbox).set({ opts: { attempts: 1, removeOnComplete: true, removeOnFail: false } });
		const refused = vi.spyOn(runtime.deliverQueue, 'addBulk').mockRejectedValue(new Error('unavailable'));
		try {
			await startWorkers();
			await vi.waitFor(() => expect(refused).toHaveBeenCalled(), { timeout: 15_000 });
			await vi.waitFor(
				async () =>
					expect(await runtime.db.select().from(queueOutbox)).toMatchObject([
						{ state: 'deadLetter', lastError: { message: 'unavailable' } },
					]),
				{ timeout: 5000 },
			);
		} finally {
			refused.mockRestore();
		}
		const [row] = await runtime.db.select().from(queueOutbox);
		expect(await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision)).toBe(true);
		await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Delete' });
	});

	test('即時の発行の枠が埋まっていても、投稿の削除はポーリングで届く', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		const operation = await operations['投稿の削除']!(local, remote);
		const release = Promise.withResolvers<void>();
		for (let i = 0; i < 4; i++) publishAfterCommit('occupied', async () => await release.promise);
		const skipped = vi.fn(async () => {});
		try {
			publishAfterCommit('skipped', skipped);
			await operation.run(deps);
			await startWorkers();
			await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Delete' });
		} finally {
			release.resolve();
		}
		await delay(100);
		expect(skipped).not.toHaveBeenCalled();
	});

	describe('通常の配送がキューの終了記録を消したとき', () => {
		/** 配送を 1 件終わらせ、outbox との照合より先に、件数の上限を超える通常の配送を終わらせる。 */
		async function settleBeforeReconciliation(status: number, count: number): Promise<string> {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			respond = async () => status;
			const render = () => {
				const id = `${config.instance.url}/${genId()}`;
				return { id, job: createDeliverJob(config, local, { type: 'Undo', id } as IActivity, remote.inbox, false)! };
			};
			const target = render();
			await enqueueDeliverJobInOutbox(runtime.db, target.job);
			await startWorkers();
			await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
			await runtime.db.update(queueOutbox).set({ availableAt: sql`clock_timestamp() + interval '3 seconds'` });
			await runtime.deliverQueue.addBulk(Array.from({ length: count }, () => render().job));
			await vi.waitFor(() => expect(received.length).toBeGreaterThan(count), { timeout: 15_000 });
			await delay(5000);
			return target.id;
		}

		test('届いた配送を、もう一度送らない', async () => {
			const id = await settleBeforeReconciliation(202, 31);
			expect(received.filter(({ activity }) => activity.id === id)).toHaveLength(1);
			expect(await pendingTypes()).toEqual([]);
		});

		test('失敗が確定した配送を、もう一度送らず、失敗として残す', async () => {
			const id = await settleBeforeReconciliation(400, 101);
			expect(received.filter(({ activity }) => activity.id === id)).toHaveLength(1);
			expect(await runtime.db.select().from(queueOutbox)).toMatchObject([{ state: 'deadLetter' }]);
		});
	});

	/** 2 人の行をロックした transaction が確定した後の状態で、操作を確定させる。 */
	async function runWhileLocked<T>(
		change: (db: RuntimeDependencies['db']) => Promise<unknown>,
		[a, b]: [MiUser, MiUser],
		run: () => Promise<T>,
		/** 操作を始めさせる前に、ロックした transaction で行う変更。 */
		prepare: (db: RuntimeDependencies['db']) => Promise<unknown> = async () => {},
	): Promise<PromiseSettledResult<T>> {
		const locked = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		const changing = runtime.db.transaction(async (transaction) => {
			const tx = transaction as RuntimeDependencies['db'];
			await lockFollowingUserPairInDatabase(tx, a.id, b.id);
			await prepare(tx);
			locked.resolve();
			await ready.promise;
			await change(tx);
		});
		await locked.promise;
		const running = Promise.allSettled([run()]);
		await vi.waitFor(async () => {
			const waiting = await runtime.db.execute(
				sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
			);
			expect(waiting).toHaveLength(1);
		});
		ready.resolve();
		await changing;
		return (await running)[0];
	}

	/** 送信待ちの activity を、登録した順に返す。 */
	async function pendingActivities(): Promise<{ id: string; type: string; object: { id?: string } }[]> {
		const rows = await runtime.db.select().from(queueOutbox).orderBy(queueOutbox.orderingSequence);
		return rows.map((row) => JSON.parse((row.data as { data: { content: string } }).data.content));
	}

	/** 届いた順に、activity の ID と、それが指す activity の ID。 */
	const receivedReferences = () =>
		received.map(({ activity }) => [activity.type, activity.id, (activity.object as { id?: string }).id]);

	describe.each([
		{ name: 'フォローと取り消し', does: 'フォロー', undoes: 'フォロー申請の取り消し' },
		{ name: 'ブロックと解除', does: 'ブロック', undoes: 'ブロック解除' },
		{ name: 'リレーの登録と解除', does: 'リレーの登録', undoes: 'リレーの解除' },
	])('$name', ({ does, undoes }) => {
		const run: Record<string, (deps: QueueShellDependencies, local: MiLocalUser, remote: MiUser) => Promise<unknown>> =
			{
				フォロー: (deps, local, { id }) => handleApiFollowingCreate(deps, local, { userId: id }),
				フォロー申請の取り消し: (deps, local, { id }) => handleApiFollowingRequestsCancel(deps, local, { userId: id }),
				ブロック: (deps, local, { id }) => handleApiBlockingCreate(deps, local, { userId: id }),
				ブロック解除: (deps, local, { id }) => handleApiBlockingDelete(deps, local, { userId: id }),
				リレーの登録: (deps, _local, { inbox }) => addRelayWithSideEffects(relayDeps(deps), inbox!),
				リレーの解除: (deps, _local, { inbox }) => removeRelayWithSideEffects(relayDeps(deps), inbox!),
			};

		test('送る前に取り消した操作は送らず、取り消しとその後の操作を順に送る', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			for (const step of [does, undoes, does]) await run[step]!({ ...deps, ...outage }, local, remote);
			const [first, undo, second] = await pendingActivities();
			expect(undo!.object.id).toBe(first!.id);
			expect(second!.id).not.toBe(first!.id);
			await startWorkers();
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			expect(received.map(({ activity }) => activity.id)).toEqual([undo!.id, second!.id]);
		});

		test('届いた操作の取り消しは、その後にやり直して取り消しても、元の操作を指して届く', async () => {
			const local = await createLocalUser();
			const remote = await createRemoteUser();
			await run[does]!({ ...deps, ...outage }, local, remote);
			await startWorkers();
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			await workers!.stop();
			for (const step of [undoes, does, undoes]) await run[step]!({ ...deps, ...outage }, local, remote);
			const [undoFirst, second, undoSecond] = await pendingActivities();
			await startWorkers();
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			const firstId = received[0]!.activity.id;
			expect(receivedReferences().slice(1)).toEqual([
				['Undo', undoFirst!.id, firstId],
				['Undo', undoSecond!.id, second!.id],
			]);
			expect(undoFirst!.id).not.toBe(undoSecond!.id);
		});
	});

	test('同じ相手からの別のフォロー要求には、それぞれに返事が届く', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		const requestIds = [1, 2].map((n) => `${remote.uri}/follows/${n}`);
		for (const requestId of requestIds) {
			await followWithSideEffects({ ...deps, ...outage }, remote as MiRemoteUser, local, { requestId });
		}
		await startWorkers();
		await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
		expect(receivedReferences().map(([type, , target]) => [type, target])).toEqual(
			requestIds.map((requestId) => ['Accept', requestId]),
		);
	});

	test('申請をやり直しても元の申請と同じ Follow を送り、取り消すと相手に申請が残らない', async () => {
		const [local, remote] = [await createLocalUser(), await createRemoteUser()];
		const stopped = { ...deps, ...outage };
		await handleApiFollowingCreate(stopped, local, { userId: remote.id });
		await handleApiFollowingCreate(stopped, local, { userId: remote.id });
		const [first, second] = await pendingActivities();
		expect(second!.id).toBe(first!.id);
		await handleApiFollowingRequestsCancel(stopped, local, { userId: remote.id });
		await startWorkers();
		await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
		expect(receivedReferences().map(([type, , target]) => [type, target])).toEqual([['Undo', first!.id]]);
	});

	describe('相手からの返答は、それが指す Follow にだけ効く', () => {
		const answer = async (type: 'Accept' | 'Reject', remote: MiUser, local: MiUser, followId: string) =>
			await performOneActivity(
				deps,
				remote as MiRemoteUser,
				{
					type,
					id: `${remote.uri}/${type}/${genId()}`,
					actor: remote.uri!,
					object: {
						type: 'Follow',
						id: followId,
						actor: `${config.instance.url}/users/${local.id}`,
						object: remote.uri!,
					},
				} as IAccept | IReject,
				new Set(),
			);

		/** 申請し、取り消してから、もう一度申請する。それぞれの Follow の ID を返す。 */
		async function followTwice(local: MiLocalUser, remote: MiUser): Promise<[string, string]> {
			const stopped = { ...deps, ...outage };
			await handleApiFollowingCreate(stopped, local, { userId: remote.id });
			await handleApiFollowingRequestsCancel(stopped, local, { userId: remote.id });
			await handleApiFollowingCreate(stopped, local, { userId: remote.id });
			const follows = (await pendingActivities()).filter(({ type }) => type === 'Follow');
			return [follows[0]!.id, follows[1]!.id];
		}

		test.each(['Accept', 'Reject'] as const)('取り消した申請への %s は、今の申請を変えない', async (type) => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			const [previous, current] = await followTwice(local, remote);
			const answered = answer(type, remote, local, previous);
			if (type === 'Accept') await expect(answered).rejects.toMatchObject({ code: 'NO_FOLLOW_REQUEST' });
			else expect(await answered).toBe('skip: answers another follow');
			expect(await requestExists(local, remote)).toBe(true);
			expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(false);

			await answer(type, remote, local, current);
			expect(await requestExists(local, remote)).toBe(false);
			expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(type === 'Accept');
		});

		test('取り消した申請への Reject は、今のフォローを解除しない', async () => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			const [previous, current] = await followTwice(local, remote);
			await answer('Accept', remote, local, current);
			await answer('Reject', remote, local, previous);
			expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(true);
			await answer('Reject', remote, local, current);
			expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(false);
		});

		test('申請のやり直しより先に承認が確定したら、フォローは元の Follow のまま残り、その Reject で解除される', async () => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			const stopped = { ...deps, ...outage };
			await handleApiFollowingCreate(stopped, local, { userId: remote.id });
			const [follow] = await pendingActivities();
			const result = await runWhileLocked(
				async (db) => await acceptFollowRequest({ ...deps, db }, remote, local, follow!.id),
				[local, remote],
				() => handleApiFollowingCreate(stopped, local, { userId: remote.id }),
			);
			expect(result).toMatchObject({ status: 'rejected', reason: { code: 'ALREADY_FOLLOWING' } });
			expect((await pendingActivities()).map(({ id }) => id)).toEqual([follow!.id]);
			expect(await answer('Reject', remote, local, follow!.id)).toBe('ok');
			expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(false);
			expect(await requestExists(local, remote)).toBe(false);
		});

		test.each([
			{ name: '元の Follow の ID が保存されていないフォロー', known: false },
			{ name: '相手が独自に付けた ID を指す返答', known: true },
		])('$name は、2 人の組だけで照合して解除する', async ({ known }) => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			const own = `${config.instance.url}/follows/${genId()}`;
			await createFollowingInDatabase(runtime.db, {
				id: genId(),
				followerId: local.id,
				followeeId: remote.id,
				requestId: known ? own : null,
				followeeHost: remote.host,
				followeeInbox: remote.inbox,
			});
			await answer('Reject', remote, local, known ? `${remote.uri}/follows/1` : own);
			expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(false);
		});
	});

	describe('成立したフォローの解除', () => {
		const delivered = async (count: number) => {
			await vi.waitFor(() => expect(received).toHaveLength(count), { timeout: 15_000 });
			return received[count - 1]!.activity;
		};

		test('自分からの解除は、送った Follow を指して届く', async () => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			await startWorkers();
			for (const count of [1, 3]) {
				await handleApiFollowingCreate(deps, local, { userId: remote.id });
				const follow = await delivered(count);
				await acceptFollowRequest(deps, remote, local);
				await handleApiFollowingDelete(deps, local, { userId: remote.id });
				expect(await delivered(count + 1)).toMatchObject({ type: 'Undo', object: { type: 'Follow', id: follow.id } });
			}
			expect(new Set(received.map(({ activity }) => activity.id)).size).toBe(4);
		});

		test('フォロワーの解除は、相手が最後に送った Follow を指して届く', async () => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			await startWorkers();
			for (const [index, name] of ['first', 'second'].entries()) {
				const requestId = `${remote.uri}/follows/${name}`;
				await followWithSideEffects(deps, remote as MiRemoteUser, local, { requestId });
				expect(await delivered(index + 1)).toMatchObject({ type: 'Accept', object: { id: requestId } });
			}
			await handleApiFollowingInvalidate(deps, local, { userId: remote.id });
			expect(await delivered(3)).toMatchObject({
				type: 'Reject',
				object: { type: 'Follow', id: `${remote.uri}/follows/second` },
			});
		});

		test.each([
			{ name: '自分からの解除', byFollower: true },
			{ name: 'フォロワーの解除', byFollower: false },
		])('$name は、処理の途中で解除されて新しく成立したフォローを残す', async ({ byFollower }) => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			const [follower, followee] = byFollower ? [local, remote] : [remote, local];
			const establish = async (db: RuntimeDependencies['db']) => {
				const id = genId();
				await createFollowingInDatabase(db, { id, followerId: follower.id, followeeId: followee.id });
				return id;
			};
			await establish(runtime.db);
			let current: string | undefined;
			const unfollow = byFollower ? handleApiFollowingDelete : handleApiFollowingInvalidate;
			const result = await runWhileLocked(
				async (db) => {
					await db.delete(following).where(eq(following.followerId, follower.id));
					current = await establish(db);
				},
				[local, remote],
				() => unfollow(deps, local, { userId: remote.id }),
			);
			expect(result).toMatchObject({ status: 'rejected' });
			expect(
				(await fetchFollowingByFollowerIdAndFolloweeIdFromDatabase(runtime.db, follower.id, followee.id))?.id,
			).toBe(current);
			expect(await pendingTypes()).toEqual([]);
		});

		test('元の Follow の ID が保存されていない関係は、2 人の ID から決まる Follow を指して届く', async () => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			const operation = await operations['フォロー解除']!(local, remote);
			await startWorkers();
			await operation.run(deps);
			expect(await delivered(1)).toMatchObject({
				type: 'Undo',
				object: { id: `${config.instance.url}/follows/${local.id}/${remote.id}` },
			});
		});
	});

	test('拒否が届く前に新しい申請を承認すると、拒否と承認が、それぞれの申請を指して順に届く', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		const rejected = await createRequest(remote, local);
		await handleApiFollowingRequestsReject({ ...deps, ...outage }, local, { userId: remote.id });
		const accepted = await createRequest(remote, local);
		await handleApiFollowingRequestsAccept({ ...deps, ...outage }, local, { userId: remote.id });
		await startWorkers();
		await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
		expect(receivedReferences().map(([type, , target]) => [type, target])).toEqual([
			['Reject', rejected],
			['Accept', accepted],
		]);
	});

	test('通報の転送は、署名するアカウントを取得できなければ転送済みにならず、やり直せる', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		const reportId = await createReport(remote);
		const fetchActor = vi
			.spyOn(systemAccountRuntime, 'fetchOrCreateSystemAccount')
			.mockRejectedValueOnce(new Error('unavailable'));
		try {
			await expect(handleApiAdminForwardAbuseUserReport(deps, local, { reportId })).rejects.toThrow('unavailable');
		} finally {
			fetchActor.mockRestore();
		}
		expect(await isForwarded(reportId)).toBe(false);

		await startWorkers();
		await handleApiAdminForwardAbuseUserReport(deps, local, { reportId });
		await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Flag' });
	});

	describe('キューが止まっている間の予約投稿', () => {
		const create = async (deps: QueueShellDependencies, me: MiLocalUser, scheduledAt: number) =>
			(
				await handleApiNotesDraftsCreate(
					deps,
					me,
					parseApiParams(notesDraftsCreateParamDef, { text: 'scheduled', scheduledAt, isActuallyScheduled: true }),
					contractErrors(notesContracts['notes/drafts/create']),
				)
			).createdDraft;
		const notesOf = async (me: MiLocalUser) =>
			(await runtime.db.select().from(note).where(eq(note.userId, me.id))).map(({ text }) => text);

		test('作成した予約は、再開後に 1 回だけ投稿される', async () => {
			const me = await createLocalUser();
			const draft = await create({ ...deps, ...outage }, me, Date.now() + 1500);
			expect(await runtime.postScheduledNoteQueue.getJobs()).toEqual([]);
			expect(await notesOf(me)).toEqual([]);

			await startWorkers();
			await vi.waitFor(async () => expect(await notesOf(me)).toEqual(['scheduled']), { timeout: 15_000 });
			await delay(2200);
			expect(await notesOf(me)).toEqual(['scheduled']);
			expect(await fetchNoteDraftByIdFromDatabase(runtime.db, draft.id)).toBeNull();
		});

		test('ジョブの登録を予定できなければ、予約の下書きも残らない', async () => {
			const me = await createLocalUser();
			await runtime.db.execute(
				sql.raw('ALTER TABLE queue_outbox ADD CONSTRAINT "reject_durable_delivery" CHECK (false) NOT VALID'),
			);
			try {
				await expect(create(deps, me, Date.now() + 60_000)).rejects.toThrow();
			} finally {
				await runtime.db.execute(sql.raw('ALTER TABLE queue_outbox DROP CONSTRAINT "reject_durable_delivery"'));
			}
			expect(await countNoteDraftsByUserIdFromDatabase(runtime.db, me.id)).toBe(0);
		});

		const update = async (deps: QueueShellDependencies, me: MiLocalUser, draftId: string, scheduledAt: number) =>
			await handleApiNotesDraftsUpdate(
				deps,
				me,
				parseApiParams(notesDraftsUpdateParamDef, { draftId, scheduledAt }),
				contractErrors(notesContracts['notes/drafts/update']),
			);

		/** 時刻を過ぎるまで待ち、投稿が 1 件だけで、下書きが残っていないことを見る。 */
		async function expectPostedOnce(me: MiLocalUser, draftId: string, until: number): Promise<void> {
			await vi.waitFor(async () => expect(await notesOf(me)).toEqual(['scheduled']), { timeout: 15_000 });
			await delay(Math.max(0, until + 1500 - Date.now()));
			expect(await notesOf(me)).toEqual(['scheduled']);
			expect(await fetchNoteDraftByIdFromDatabase(runtime.db, draftId)).toBeNull();
		}

		test('日時を早めた予約は、再開後に新しい日時で投稿され、元の日時には投稿されない', async () => {
			const me = await createLocalUser();
			const first = Date.now() + 5000;
			const draft = await create(deps, me, first);
			const { updatedDraft } = await update({ ...deps, ...outage }, me, draft.id, first - 3500);
			expect(updatedDraft.scheduledAt).toBe(first - 3500);
			await startWorkers();
			await expectPostedOnce(me, draft.id, first);
			expect(await runtime.postScheduledNoteQueue.getJobs(['delayed', 'waiting'])).toEqual([]);
			expect(await runtime.db.select().from(queueOutbox)).toEqual([]);
		});

		test('同時に別の日時へ変えて元に戻しても、最後に保存した日時に 1 回だけ投稿される', async () => {
			const me = await createLocalUser();
			const first = Date.now() + 5000;
			const draft = await create(deps, me, first);
			// 1 つ目の更新を、古いジョブを片付ける直前で遅らせる。
			const getJob = runtime.postScheduledNoteQueue.getJob.bind(runtime.postScheduledNoteQueue);
			const cleaning = Promise.withResolvers<void>();
			const paused = vi.spyOn(runtime.postScheduledNoteQueue, 'getJob').mockImplementationOnce(async (id) => {
				cleaning.resolve();
				await delay(1000);
				return await getJob(id);
			});
			try {
				const away = update(deps, me, draft.id, first + 1500);
				await cleaning.promise;
				await Promise.all([away, update(deps, me, draft.id, first)]);
			} finally {
				paused.mockRestore();
			}
			const jobs = await runtime.postScheduledNoteQueue.getJobs(['delayed', 'waiting']);
			expect(jobs.map((job) => job.data.scheduledAt)).toEqual([first]);
			await startWorkers();
			await expectPostedOnce(me, draft.id, first + 1500);
		});

		test('ジョブを登録できないまま再試行が尽きても、予定が SQL に残り、管理画面から再開できる', async () => {
			const me = await createLocalUser();
			const scheduledAt = Date.now() + 1500;
			const draft = await create({ ...deps, ...outage }, me, scheduledAt);
			await runtime.db.update(queueOutbox).set({ opts: { attempts: 1, removeOnComplete: true, removeOnFail: false } });
			const refused = vi.spyOn(runtime.postScheduledNoteQueue, 'add').mockRejectedValue(new Error('unavailable'));
			try {
				await startWorkers();
				await vi.waitFor(
					async () =>
						expect(await runtime.db.select().from(queueOutbox)).toMatchObject([
							{ state: 'deadLetter', lastError: { message: 'unavailable' } },
						]),
					{ timeout: 8000 },
				);
			} finally {
				refused.mockRestore();
			}
			const [row] = await runtime.db.select().from(queueOutbox);
			expect(await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision)).toBe(true);
			await expectPostedOnce(me, draft.id, scheduledAt);
		});
	});

	describe('フォローは、保存する時点の相手の状態に従う', () => {
		const relations = async (follower: MiUser, followee: MiUser) => ({
			following: await followingExistsInDatabase(runtime.db, follower.id, followee.id),
			request: await requestExists(follower, followee),
			followersCount: (await fetchUserByIdOrFailFromDatabase(runtime.db, followee.id)).followersCount,
		});
		const none = { following: false, request: false, followersCount: 0 };
		const block = (blocker: MiUser, blockee: MiUser) => async (db: RuntimeDependencies['db']) =>
			await createBlockingInDatabase(db, { id: genId(), blockerId: blocker.id, blockeeId: blockee.id });

		test.each([
			{ name: '相手をブロックしている', blocks: true, code: 'BLOCKING' },
			{ name: '相手にブロックされている', blocks: false, code: 'BLOCKED' },
		])('フォローは成立しない: $name', async ({ blocks, code }) => {
			const [me, target] = [await createLocalUser(), await createLocalUser()];
			const change = blocks ? block(me, target) : block(target, me);
			const result = await runWhileLocked(change, [me, target], () =>
				handleApiFollowingCreate(deps, me, { userId: target.id }),
			);
			expect(result).toMatchObject({ status: 'rejected', reason: { code } });
			expect(await relations(me, target)).toEqual(none);
		});

		const suspend = (target: MiUser) => async (db: RuntimeDependencies['db']) =>
			await db.update(user).set({ isSuspended: true }).where(eq(user.id, target.id));
		const becomeBot = (follower: MiUser) => async (db: RuntimeDependencies['db']) =>
			await db.update(user).set({ isBot: true }).where(eq(user.id, follower.id));
		const lockAccount = (target: MiUser) => async (db: RuntimeDependencies['db']) =>
			await db.update(user).set({ isLocked: true }).where(eq(user.id, target.id));

		test.each([
			{
				name: 'ブロックしている利用者は拒否する',
				change: (local: MiUser, remote: MiUser) => block(local, remote),
				value: 'rejected: blocked',
				expected: none,
				delivered: ['Reject'],
			},
			{
				name: '凍結中の利用者は拒否する',
				change: (local: MiUser) => suspend(local),
				value: 'rejected: suspended',
				expected: none,
				delivered: ['Reject'],
			},
			{
				name: 'フォローする側がブロックしていれば成立しない',
				change: (local: MiUser, remote: MiUser) => block(remote, local),
				value: 'skip: follower is blocking followee',
				expected: none,
				delivered: [],
			},
			{
				name: '承認制の利用者には申請になる',
				change: (local: MiUser) => lockAccount(local),
				value: 'ok: follow request created',
				expected: { ...none, request: true },
				delivered: [],
			},
			{
				name: '新しいアカウントのフォローを承認制にした利用者には申請になる',
				change: (local: MiUser) => async (db: RuntimeDependencies['db']) => {
					await db
						.update(userProfile)
						.set({ followApprovalRemoteSeconds: 3600 })
						.where(eq(userProfile.userId, local.id));
				},
				value: 'ok: follow request created',
				expected: { ...none, request: true },
				delivered: [],
			},
			{
				name: 'bot のフォローを承認制にしている利用者には、bot なら申請になる',
				change: (_local: MiUser, remote: MiUser) => becomeBot(remote),
				value: 'ok: follow request created',
				expected: { ...none, request: true },
				delivered: [],
			},
		])('リモートからのフォローを、$name', async ({ change, value, expected, delivered }) => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			await runtime.db.update(userProfile).set({ carefulBot: true }).where(eq(userProfile.userId, local.id));
			const result = await runWhileLocked(change(local, remote), [local, remote], () =>
				followWithSideEffects(deps, remote as MiRemoteUser, local, { requestId: `${remote.uri}/follows/1` }),
			);
			expect(result).toEqual({ status: 'fulfilled', value });
			expect(await relations(remote, local)).toEqual(expected);
			await startWorkers();
			await delay(2200);
			expect(received.map(({ activity }) => activity.type)).toEqual(delivered);
		});

		test('フォローしている相手だけを自動で承認する利用者は、フォローしていない相手を承認しない', async () => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			await lockAccount(local)(runtime.db);
			await runtime.db.update(userProfile).set({ autoAcceptFollowed: true }).where(eq(userProfile.userId, local.id));
			await createFollowingInDatabase(runtime.db, { id: genId(), followerId: local.id, followeeId: remote.id });
			const followee = (await fetchUserByIdOrFailFromDatabase(runtime.db, local.id)) as MiLocalUser;
			const result = await runWhileLocked(
				async (db) => await db.delete(following).where(eq(following.followerId, local.id)),
				[local, remote],
				() => followWithSideEffects(deps, remote as MiRemoteUser, followee, { requestId: `${remote.uri}/follows/1` }),
			);
			expect(result).toEqual({ status: 'fulfilled', value: 'ok: follow request created' });
			expect(await relations(remote, local)).toEqual({ ...none, request: true });
		});

		/** ロックを待たせている間に、対象の利用者が申請を承認する。 */
		const approve = (follower: MiUser, followee: MiUser) => async (db: RuntimeDependencies['db']) =>
			await acceptFollowRequest({ ...deps, db }, followee, follower);

		test.each([
			{
				name: 'API',
				follow: (me: MiLocalUser, target: MiUser): Promise<unknown> =>
					handleApiFollowingCreate(deps, me, { userId: target.id }),
				reason: { code: 'ALREADY_FOLLOWING' },
			},
			{
				name: 'ジョブ',
				follow: (me: MiLocalUser, target: MiUser): Promise<unknown> =>
					followWithSideEffects(deps, me, target as MiRemoteUser),
				reason: { message: 'already following' },
			},
		])('申請のやり直しは、先に承認されていれば、新しい申請を作らない: $name', async ({ follow, reason }) => {
			const [local, remote] = [await createLocalUser(), await createRemoteUser()];
			await handleApiFollowingCreate({ ...deps, ...outage }, local, { userId: remote.id });
			const sent = await pendingActivities();
			const result = await runWhileLocked(approve(local, remote), [local, remote], () => follow(local, remote));
			expect(result).toMatchObject({ status: 'rejected', reason });
			expect(await relations(local, remote)).toEqual({ following: true, request: false, followersCount: 1 });
			expect(await pendingActivities()).toEqual(sent);
		});

		test('承認と同時に届いた別の Follow は、申請として残さず、それぞれに承認を返す', async () => {
			const [created, remote] = [await createLocalUser(), await createRemoteUser()];
			await lockAccount(created)(runtime.db);
			const local = (await fetchUserByIdOrFailFromDatabase(runtime.db, created.id)) as MiLocalUser;
			const stopped = { ...deps, ...outage };
			const [first, second] = [`${remote.uri}/follows/1`, `${remote.uri}/follows/2`];
			await followWithSideEffects(stopped, remote as MiRemoteUser, local, { requestId: first });
			const result = await runWhileLocked(approve(remote, local), [local, remote], () =>
				followWithSideEffects(stopped, remote as MiRemoteUser, local, { requestId: second }),
			);
			expect(result).toEqual({ status: 'fulfilled', value: 'ok: already following' });
			expect(await relations(remote, local)).toEqual({ following: true, request: false, followersCount: 1 });
			expect((await pendingActivities()).map(({ type, object }) => [type, object.id])).toEqual([
				['Accept', first],
				['Accept', second],
			]);
		});

		test('承認の要らない相手への同時のフォローは、1 件だけ成立する', async () => {
			const [me, target] = [await createLocalUser(), await createLocalUser()];
			const result = await runWhileLocked(
				async (db) => await createFollowingInDatabase(db, { id: genId(), followerId: me.id, followeeId: target.id }),
				[me, target],
				() => handleApiFollowingCreate(deps, me, { userId: target.id }),
			);
			expect(result).toMatchObject({ status: 'rejected', reason: { code: 'ALREADY_FOLLOWING' } });
			expect(await relations(me, target)).toEqual({ ...none, following: true });
		});
	});

	test('ブロックが失敗したら、フォローも申請も解除されず、何も届かない', async () => {
		const local = await createLocalUser();
		const remote = await createRemoteUser();
		await operations['フォロー解除']!(local, remote);
		await createRequest(remote, local);
		await createBlockingInDatabase(runtime.db, { id: genId(), blockerId: local.id, blockeeId: remote.id });
		await expect(blockUser(deps, local, remote)).rejects.toThrow();
		expect(await followingExistsInDatabase(runtime.db, local.id, remote.id)).toBe(true);
		expect(await requestExists(remote, local)).toBe(true);
		expect(await pendingTypes()).toEqual([]);
	});

	describe('同じ orderingKey の配送', () => {
		let local: MiLocalUser;
		let remote: Awaited<ReturnType<typeof createRemoteUser>>;
		let orderingKey: string;

		beforeEach(async () => {
			[local, remote] = [await createLocalUser(), await createRemoteUser()];
			orderingKey = `follow:${local.id}:${remote.id}`;
		});

		const activityId = () => `${config.instance.url}/${genId()}`;

		/** target を渡すと、その活動への返事や打ち消しになる。 */
		async function enqueue(
			db: RuntimeDependencies['db'],
			type: string,
			target?: string,
		): Promise<{ id: string; outboxId: string }> {
			const id = activityId();
			const content = { type, id, ...(target == null ? {} : { object: { id: target } }) } as unknown as IActivity;
			const job = createDeliverJob(config, local, content, remote.inbox, false)!;
			return { id, outboxId: await enqueueDeliverJobInOutbox(db, job, { orderingKey }) };
		}

		const receivedTypes = () => received.map(({ activity }) => activity.type);

		test('再試行を待つ古い操作は、それを打ち消す操作の後に届かない', async () => {
			respond = async ({ type }) => (type === 'Follow' ? 503 : 202);
			await startWorkers();
			const { id } = await enqueue(runtime.db, 'Follow');
			await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
			await enqueue(runtime.db, 'Undo', id);
			await vi.waitFor(() => expect(received.at(-1)?.activity.type).toBe('Undo'), { timeout: 15_000 });
			const count = received.length;
			// Follow の次の再試行の時刻を過ぎるまで待つ。
			await delay(4000);
			expect(received).toHaveLength(count);
			expect(await pendingTypes()).toEqual([]);
		});

		describe('発行済みのジョブを、掃除より先に worker が始めるとき', () => {
			beforeEach(() => {
				vi.spyOn(runtime.deliverQueue, 'remove').mockRejectedValue(new Error('unavailable'));
			});
			afterEach(() => vi.restoreAllMocks());

			/** worker が始める前の、キューに登録しただけの状態にする。 */
			const publish = async () => await dispatchQueueOutbox(runtime.db, runtime.dbQueue, runtime.deliverQueue);

			test('一度も送っていない操作は、取り消した後に送らない', async () => {
				const follow = await enqueue(runtime.db, 'Follow');
				expect(await publish()).toBe(1);
				const undo = await enqueue(runtime.db, 'Undo', follow.id);
				await startWorkers();
				await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
				expect(received.map(({ activity }) => activity.id)).toEqual([undo.id]);
			});

			test('再試行を待つ操作は、取り消した後の再試行の時刻に送らない', async () => {
				respond = async ({ type }) => (type === 'Follow' ? 503 : 202);
				await startWorkers();
				const follow = await enqueue(runtime.db, 'Follow');
				const jobId = `outbox-${follow.outboxId}`;
				await vi.waitFor(async () => expect(await runtime.deliverQueue.getJobState(jobId)).toBe('delayed'), {
					timeout: 15_000,
				});
				const undo = await enqueue(runtime.db, 'Undo', follow.id);
				await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
				expect(received.map(({ activity }) => activity.id)).toEqual([follow.id, undo.id]);
			});

			test('送らずに捨てた操作は、別の対象の失敗を消さない', async () => {
				const failed = await enqueue(runtime.db, 'Accept', activityId());
				await runtime.db.update(queueOutbox).set({ state: 'deadLetter', deadLetterReason: 'deliveryFailed' });
				const target = activityId();
				await enqueue(runtime.db, 'Reject', target);
				expect(await publish()).toBe(1);
				const accept = await enqueue(runtime.db, 'Accept', target);
				await startWorkers();
				await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
				await vi.waitFor(async () => expect(await pendingTypes()).toEqual(['Accept']), { timeout: 15_000 });
				expect(received[0]!.activity.id).toBe(accept.id);
				expect(await runtime.db.select().from(queueOutbox)).toMatchObject([
					{ id: failed.outboxId, state: 'deadLetter' },
				]);
			});
		});

		test('対象が違う操作は、前の操作が再試行になっても、登録した順にすべて届く', async () => {
			const failed = new Set<string>();
			respond = async ({ id, type }) => {
				if (type !== 'Reject' || failed.has(id)) return 202;
				failed.add(id);
				return 503;
			};
			await enqueue(runtime.db, 'Reject', activityId());
			await enqueue(runtime.db, 'Accept', activityId());
			await enqueue(runtime.db, 'Accept', activityId());
			await startWorkers();
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 20_000 });
			expect(receivedTypes()).toEqual(['Reject', 'Reject', 'Accept', 'Accept']);
		});

		test('時計が巻き戻っても、登録した順の最後の操作だけが残る', async () => {
			const follow = await enqueue(runtime.db, 'Follow');
			const undo = await enqueue(runtime.db, 'Undo', follow.id);
			await runtime.db
				.update(queueOutbox)
				.set({ createdAt: new Date(Date.now() - 60_000) })
				.where(eq(queueOutbox.id, undo.outboxId));
			await startWorkers();
			await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Undo' });
		});

		test('時計が巻き戻っても、発行済みの古い操作の後に新しい操作を送る', async () => {
			respond = async ({ type }) => (type === 'Follow' ? 503 : 202);
			await startWorkers();
			const follow = await enqueue(runtime.db, 'Follow');
			await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
			await runtime.db.transaction(async (transaction) => {
				const tx = transaction as RuntimeDependencies['db'];
				const undo = await enqueue(tx, 'Undo', follow.id);
				await tx
					.update(queueOutbox)
					.set({ createdAt: new Date(Date.now() - 60_000) })
					.where(eq(queueOutbox.id, undo.outboxId));
			});
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			expect(receivedTypes().at(-1)).toBe('Undo');
		});

		test.each([
			{ name: '同じ結果を伝える別の操作が届いても、再試行できる', type: 'Accept', kept: true },
			{ name: '逆の結果を伝える操作が届いた後は、再試行の対象に残らない', type: 'Reject', kept: false },
		])('失敗が確定した操作は次の操作を止めず、$name', async ({ type, kept }) => {
			const accept = await enqueue(runtime.db, 'Accept', activityId());
			respond = async ({ id }) => (id === accept.id ? 400 : 202);
			await startWorkers();
			const failed = async () => await runtime.db.select().from(queueOutbox).where(eq(queueOutbox.state, 'deadLetter'));
			await vi.waitFor(async () => expect(await failed()).toHaveLength(1), { timeout: 15_000 });
			const next = await enqueue(runtime.db, type, activityId());
			await vi.waitFor(() => expect(received.map(({ activity }) => activity.id)).toEqual([accept.id, next.id]), {
				timeout: 15_000,
			});
			await vi.waitFor(async () => expect(await runtime.db.select().from(queueOutbox)).toHaveLength(kept ? 1 : 0), {
				timeout: 15_000,
			});
			const jobs = async () => (await runtime.deliverQueue.getJobs()).map(({ id }) => id);
			await vi.waitFor(async () => expect(await jobs()).toEqual(kept ? [`outbox-${accept.outboxId}`] : []), {
				timeout: 15_000,
			});
			if (!kept) return;
			respond = async () => 202;
			const [row] = await failed();
			expect(await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision)).toBe(true);
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			expect(received.map(({ activity }) => activity.id)).toEqual([accept.id, next.id, accept.id]);
		});

		test.each(['一覧', 'ジョブ'])(
			'失敗を記録した後にキューが同じジョブを渡しても失敗のまま残り、%sから再試行すると 1 回だけ届く',
			async (from) => {
				const { outboxId } = await enqueue(runtime.db, 'Follow');
				const jobId = `outbox-${outboxId}`;
				await runtime.db
					.update(queueOutbox)
					.set({ state: 'deadLetter', deadLetterReason: 'deliveryFailed', lastError: { message: '400 Bad Request' } });
				const [row] = await runtime.db.select().from(queueOutbox);
				const envelope = row!.data as { name: string; data: DeliverJobData };
				await runtime.deliverQueue.add(envelope.name, envelope.data, { attempts: 12, jobId });
				await startWorkers();
				await vi.waitFor(async () => expect(await runtime.deliverQueue.getJobState(jobId)).toBe('failed'), {
					timeout: 15_000,
				});
				expect((await runtime.deliverQueue.getJob(jobId))?.failedReason).toBe('400 Bad Request');
				expect(received).toEqual([]);
				if (from === '一覧') expect(await retryQueueOutboxDeadLetter(runtime, outboxId, row!.revision)).toBe(true);
				else await retryQueueJob(runtime, 'deliver', jobId);
				await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Follow' });
			},
		);

		test('失敗した操作の再試行は、同時に登録している打ち消しの確定を待ち、確定したら断る', async () => {
			const follow = await enqueue(runtime.db, 'Follow');
			const [row] = await runtime.db
				.update(queueOutbox)
				.set({ state: 'deadLetter', deadLetterReason: 'deliveryFailed' })
				.returning();
			const result = await runWhileLocked(
				async () => {},
				[local, remote],
				async () => await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision),
				async (db) => await enqueue(db, 'Undo', follow.id),
			);
			expect(result).toEqual({ status: 'fulfilled', value: false });
			await startWorkers();
			await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Undo' });
		});

		test('失敗した配送の再試行は、同じ内容をまとめて登録している transaction の確定を待ち、確定したら断る', async () => {
			const group = `accountUpdateDelivery:${local.id}`;
			const enqueueUpdate = async (db: RuntimeDependencies['db']) => {
				const content = { type: 'Update', id: activityId(), object: { id: local.id } } as unknown as IActivity;
				const inboxes = [remote.inbox, `${remote.inbox}/another`];
				await enqueueOrderedDeliverJobsInOutbox(
					db,
					inboxes.map((inbox) => createDeliverJob(config, local, content, inbox, false)!),
					group,
				);
			};
			await enqueueUpdate(runtime.db);
			const [row] = await runtime.db
				.update(queueOutbox)
				.set({ state: 'deadLetter', deadLetterReason: 'deliveryFailed' })
				.returning();
			const result = await runWhileLocked(
				async () => {},
				[local, remote],
				async () => await retryQueueOutboxDeadLetter(runtime, row!.id, row!.revision),
				enqueueUpdate,
			);
			expect(result).toEqual({ status: 'fulfilled', value: false });
		});

		test('完了を記録した後にキューが同じジョブを渡しても、もう一度送らない', async () => {
			await startWorkers();
			const { outboxId } = await enqueue(runtime.db, 'Follow');
			await vi.waitFor(async () => expect(await pendingTypes()).toEqual([]), { timeout: 15_000 });
			const jobId = `outbox-${outboxId}`;
			// 完了したジョブは、清掃されるまでキューに残る。
			await vi.waitFor(async () => expect(await runtime.deliverQueue.getJob(jobId)).toBeUndefined(), {
				timeout: 15_000,
			});
			const job = createDeliverJob(
				config,
				local,
				{ type: 'Follow', id: activityId() } as IActivity,
				remote.inbox,
				false,
			)!;
			await runtime.deliverQueue.add(job.name, job.data, { ...job.opts, jobId });
			await delay(2200);
			expect(received).toHaveLength(1);
		});

		test('上限の件数を超える操作を取り消しても、取り消した操作は送らない', async () => {
			const pairs = Array.from({ length: 501 }, () => genId());
			const enqueueFor = async (pair: string, type: 'Follow' | 'Undo') => {
				const id = `${config.instance.url}/follows/${pair}`;
				const content = type === 'Follow' ? { type, id } : { type, id: `${id}/undo`, object: { id } };
				const job = createDeliverJob(config, local, content as unknown as IActivity, remote.inbox, false)!;
				await enqueueDeliverJobInOutbox(runtime.db, job, { orderingKey: `follow:${pair}` });
			};
			for (const type of ['Follow', 'Undo'] as const) {
				for (const pair of pairs) await enqueueFor(pair, type);
			}
			await startWorkers();
			await vi.waitFor(async () => expect(await runtime.db.$count(queueOutbox)).toBe(0), { timeout: 30_000 });
			expect(received).toHaveLength(501);
			expect(new Set(receivedTypes())).toEqual(new Set(['Undo']));
		}, 60_000);

		test('送信中の操作が終わるまで、新しい操作を送らない', async () => {
			const release = Promise.withResolvers<void>();
			const started: string[] = [];
			respond = async ({ type }) => {
				started.push(type);
				if (type === 'Follow') await release.promise;
				return 202;
			};
			await startWorkers();
			await enqueue(runtime.db, 'Follow');
			await vi.waitFor(() => expect(started).toEqual(['Follow']), { timeout: 15_000 });
			await enqueue(runtime.db, 'Undo');
			await delay(2200);
			expect(started).toEqual(['Follow']);
			release.resolve();
			await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 15_000 });
			expect(received.map(({ activity }) => activity.type)).toEqual(['Follow', 'Undo']);
		});

		test('先に始まった transaction が後からロックを取っても、確定した順の最後の操作だけを送る', async () => {
			const lock = async (db: RuntimeDependencies['db']) =>
				await lockFollowingUserPairInDatabase(db, local.id, remote.id);
			const firstCommitted = Promise.withResolvers<void>();
			const lateStarted = Promise.withResolvers<void>();
			let followId: string;
			const late = runtime.db.transaction(async (transaction) => {
				const tx = transaction as RuntimeDependencies['db'];
				await tx.execute(sql`SELECT 1`);
				lateStarted.resolve();
				await firstCommitted.promise;
				await lock(tx);
				await enqueue(tx, 'Undo', followId);
			});
			await lateStarted.promise;
			await runtime.db.transaction(async (transaction) => {
				const tx = transaction as RuntimeDependencies['db'];
				await lock(tx);
				followId = (await enqueue(tx, 'Follow')).id;
			});
			firstCommitted.resolve();
			await late;
			await startWorkers();
			await expectDeliveredOnce({ path: new URL(remote.inbox).pathname, type: 'Undo' });
		});
	});
});
