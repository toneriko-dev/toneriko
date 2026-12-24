/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash, randomUUID } from 'node:crypto';
import * as assert from 'node:assert';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
	announcementReadExistsInDatabase,
	channelFavoriteExistsInDatabase,
	channelFollowingExistsInDatabase,
	channelMutingExistsInDatabase,
	clipFavoriteExistsInDatabase,
	countAntennasByUserIdFromDatabase,
	createAbuseUserReportInDatabase,
	createAnnouncementInDatabase,
	createAnnouncementReadInDatabase,
	createAvatarDecorationInDatabase,
	createBlockingInDatabase,
	createChannelFavoriteInDatabase,
	createChannelFollowingInDatabase,
	createChannelInDatabase,
	createChannelMutingInDatabase,
	createClipInDatabase,
	createDriveFileInDatabase,
	createDriveFolderInDatabase,
	createFlashInDatabase,
	createFollowingInDatabase,
	createFollowRequestInDatabase,
	createInstanceInDatabase,
	createLocalSignupAccount,
	createModerationLogInDatabase,
	createNoteDraftInDatabase,
	createNoteInDatabase,
	createNoteReactionInDatabase,
	createPageInDatabase,
	createPasswordResetRequestInDatabase,
	createPollInDatabase,
	createRegistrationTicketInDatabase,
	createRelayInDatabase,
	createRetentionAggregationInDatabase,
	createRoleAssignmentInDatabase,
	createRoleInDatabase,
	createSigninInDatabase,
	registerSwSubscriptionInDatabase,
	createUserInDatabase,
	createUserListInDatabase,
	createUserListMembershipInDatabase,
	createUserPendingInDatabase,
	createUserSecurityKeyInDatabase,
	createUserWithProfileAndPublickeyInDatabase,
	createWebhookInDatabase,
	DEFAULT_POLICIES,
	deleteBlockingByIdFromDatabase,
	deleteQueueOutboxesByIds,
	deleteUserListByIdFromDatabase,
	dispatchQueueOutbox,
	fetchAbuseUserReportByIdOrFailFromDatabase,
	fetchBlockingByBlockerIdAndBlockeeIdFromDatabase,
	fetchDriveFileByIdFromDatabase,
	fetchDriveFileByUrlFromDatabase,
	fetchDriveFolderByIdFromDatabase,
	updateDriveFolderInDatabase,
	fetchEmojiByIdFromDatabase,
	fetchEmojiByIdOrFailFromDatabase,
	fetchFlashByIdFromDatabase,
	fetchFollowingByFollowerIdAndFolloweeIdFromDatabase,
	fetchFollowRequestFromDatabase,
	fetchGalleryPostByIdFromDatabase,
	fetchInstanceByHostFromDatabase,
	fetchLocalUserByUsernameFromDatabase,
	fetchMetaFromDatabase,
	fetchMutingByMuterIdAndMuteeIdFromDatabase,
	fetchNoteByIdFromDatabase,
	fetchNoteDraftByIdFromDatabase,
	fetchPollByNoteIdOrFailFromDatabase,
	fetchQueueOutboxByIdFromDatabase,
	fetchRelayByInboxFromDatabase,
	fetchRenoteMutingFromDatabase,
	fetchRoleAssignmentByUserIdAndRoleIdFromDatabase,
	fetchSystemWebhookByIdFromDatabase,
	fetchUserByIdOrFailFromDatabase,
	fetchUserListByIdAndUserIdFromDatabase,
	fetchUserListByNameAndUserIdFromDatabase,
	fetchUserProfileByUserIdOrFailFromDatabase,
	fetchWebhookByIdAndUserIdFromDatabase,
	flashLikeExistsInDatabase,
	genId,
	insertEmojiInDatabase,
	insertHashtags,
	insertQueueOutboxes,
	insertUserIps,
	isPromoNoteExists,
	isPromoReadExists,
	listModerationLogsFromDatabase,
	listPollVotesByNoteAndUserFromDatabase,
	listUserNotePiningsByUserIdFromDatabase,
	openTestDatabase,
	pageLikeExistsInDatabase,
	RootUserAlreadyAssignedError,
	updateChannelInDatabase,
	updateDriveFileInDatabase,
	updateUserProfileInDatabase,
	userListFavoriteExistsInDatabase,
	userListMembershipExistsInDatabase,
} from '../fixtures.js';
import type { TestDatabase } from '../fixtures.js';
import {
	api,
	castAsError,
	createAppToken,
	origin,
	POLL,
	post,
	relativeFetch,
	role,
	signup,
	simpleGet,
	uploadFile,
} from '../utils.js';
import type * as misskey from 'misskey-js';
import { createEndpointsContext, getAt } from '../endpoints-context.js';
import type { EndpointsContext } from '../endpoints-context.js';

// 判別可能ユニオンの分岐を確定させる箇所だけ node:assert を使う。expect の matcher は `asserts` 述語を持たず、
// 判別子を検査しても後続のプロパティアクセスが型エラーになる。

describe('Endpoints', () => {
	let alice: misskey.entities.SignupResponse;
	let bob: misskey.entities.SignupResponse;
	let db: TestDatabase;
	let context: EndpointsContext;

	beforeAll(
		async () => {
			context = await createEndpointsContext();
			({ alice, bob, db } = context);
		},
		1000 * 60 * 2,
	);

	afterAll(async () => {
		await context.close();
	});

	describe('channel read endpoints', () => {
		test('featured, owned, followed, and my-favorites preserve caller-scoped flags', async () => {
			const stamp = Date.now().toString(36);
			const owned = await createChannelInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `hono-owned-${stamp}`,
				description: 'hono owned channel',
				lastNotedAt: new Date('2024-01-01T00:00:00.000Z'),
			});
			const followed = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `hono-followed-${stamp}`,
				description: 'hono followed channel',
				lastNotedAt: new Date('2024-01-02T00:00:00.000Z'),
			});
			const archived = await createChannelInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `hono-archived-${stamp}`,
				description: 'hono archived channel',
				lastNotedAt: new Date('2024-01-03T00:00:00.000Z'),
				isArchived: true,
			});
			await createChannelFollowingInDatabase(db, {
				id: genId(),
				followerId: alice.id,
				followeeId: followed.id,
			});
			await createChannelFavoriteInDatabase(db, {
				id: genId(),
				userId: alice.id,
				channelId: followed.id,
			});
			await createChannelMutingInDatabase(db, {
				id: genId(),
				userId: alice.id,
				channelId: followed.id,
			});

			const featuredAnonymous = await api('channels/featured', {});
			expect(featuredAnonymous.status).toBe(200);
			const anonymousFeatured = (featuredAnonymous.body as any[]).find((channel) => channel.id === followed.id);
			assert.ok(anonymousFeatured);
			expect(Object.hasOwn(anonymousFeatured, 'isFollowing')).toBe(false);
			expect((featuredAnonymous.body as any[]).some((channel) => channel.id === archived.id)).toBe(false);

			const featured = await api('channels/featured', {}, alice);
			expect(featured.status).toBe(200);
			const featuredFollowed = (featured.body as any[]).find((channel) => channel.id === followed.id);
			assert.ok(featuredFollowed);
			expect(featuredFollowed.isFollowing).toBe(true);
			expect(featuredFollowed.isFavorited).toBe(true);
			expect(featuredFollowed.isMuting).toBe(true);

			const ownedList = await api('channels/owned', { limit: 20 }, alice);
			expect(ownedList.status).toBe(200);
			expect((ownedList.body as any[]).some((channel) => channel.id === owned.id)).toBe(true);
			expect((ownedList.body as any[]).some((channel) => channel.id === archived.id)).toBe(false);

			const followedList = await api('channels/followed', { limit: 20 }, alice);
			expect(followedList.status).toBe(200);
			expect(
				(followedList.body as any[])
					.filter((channel) => channel.id === followed.id)
					.map((channel) => channel.isFollowing),
			).toStrictEqual([true]);

			const favorites = await api('channels/my-favorites', {}, alice);
			expect(favorites.status).toBe(200);
			const favorite = (favorites.body as any[]).find((channel) => channel.id === followed.id);
			assert.ok(favorite);
			expect(favorite.isFavorited).toBe(true);
		});
	});

	describe('channel write endpoints', () => {
		const createOwnedDriveFile = async (userId: string, seed: string) => {
			const md5 = createHash('md5').update(seed).digest('hex');
			return await createDriveFileInDatabase(db, {
				id: genId(),
				userId,
				userHost: null,
				md5,
				name: `${seed}.png`,
				type: 'image/png',
				size: 11,
				storedInternal: true,
				url: `${origin}/files/${md5}`,
			});
		};

		test('create and update return packed channels with caller-scoped flags', async () => {
			const owner = await signup({ username: `honochnowner${Date.now().toString(36)}` });
			const createdBanner = await createOwnedDriveFile(owner.id, `hono-channel-create-${Date.now()}`);
			const created = await api(
				'channels/create',
				{
					name: `hono-channel-create-${Date.now().toString(36)}`,
					description: 'hono channel create target',
					bannerId: createdBanner.id,
					color: '#123456',
					isSensitive: true,
					allowRenoteToExternal: false,
				},
				owner,
			);
			expect(created.status).toBe(200);
			expect(created.body.userId).toBe(owner.id);
			expect(created.body.description).toBe('hono channel create target');
			expect(created.body.bannerId).toBe(createdBanner.id);
			expect(created.body.color).toBe('#123456');
			expect(created.body.isSensitive).toBe(true);
			expect(created.body.allowRenoteToExternal).toBe(false);
			expect(created.body.isFollowing).toBe(false);
			expect(created.body.isFavorited).toBe(false);
			expect(created.body.isMuting).toBe(false);

			const updatedBanner = await createOwnedDriveFile(owner.id, `hono-channel-update-${Date.now()}`);
			const pinnedNoteId = '000000000000000000000001';
			const updated = await api(
				'channels/update',
				{
					channelId: created.body.id,
					name: 'hono channel updated',
					description: null,
					bannerId: updatedBanner.id,
					isArchived: true,
					pinnedNoteIds: [pinnedNoteId],
					color: '#654321',
					isSensitive: false,
					allowRenoteToExternal: true,
				},
				owner,
			);
			expect(updated.status).toBe(200);
			expect(updated.body.id).toBe(created.body.id);
			expect(updated.body.name).toBe('hono channel updated');
			expect(updated.body.description).toBeNull();
			expect(updated.body.bannerId).toBe(updatedBanner.id);
			expect(updated.body.isArchived).toBe(true);
			expect(updated.body.pinnedNoteIds).toStrictEqual([pinnedNoteId]);
			expect(updated.body.color).toBe('#654321');
			expect(updated.body.isSensitive).toBe(false);
			expect(updated.body.allowRenoteToExternal).toBe(true);
		});

		test('keeps legacy channel create file validation errors', async () => {
			const now = Date.now();
			const requester = await signup({ username: `honochreq${now.toString(36)}` });
			const fileOwner = await signup({ username: `honochfile${now.toString(36)}` });
			const otherFile = await createOwnedDriveFile(fileOwner.id, `hono-channel-other-file-${now}`);
			const missingFile = await api(
				'channels/create',
				{
					name: 'hono channel missing file',
					bannerId: otherFile.id,
				},
				requester,
			);
			expect(missingFile.status).toBe(400);
			expect(castAsError(missingFile.body as any).error.id).toBe('cd1e9f3e-5a12-4ab4-96f6-5d0a2cc32050');
		});

		test('keeps legacy channel update authorization and file errors', async () => {
			const now = Date.now();
			const owner = await signup({ username: `hcupown${now.toString(36)}` });
			const intruder = await signup({ username: `honochupintr${now.toString(36)}` });
			const target = await createChannelInDatabase(db, {
				id: genId(),
				userId: owner.id,
				name: `hono-update-target-${now.toString(36)}`,
				description: 'hono update target',
			});

			const missing = await api(
				'channels/update',
				{
					channelId: '000000000000000000000000',
					name: 'missing',
				},
				intruder,
			);
			expect(missing.status).toBe(400);
			expect(castAsError(missing.body as any).error.id).toBe('f9c5467f-d492-4c3c-9a8d-a70dacc86512');

			const denied = await api(
				'channels/update',
				{
					channelId: target.id,
					name: 'denied',
				},
				intruder,
			);
			expect(denied.status).toBe(400);
			expect(castAsError(denied.body as any).error.id).toBe('1fb7cb09-d46a-4fdf-b8df-057788cce513');

			const intruderFile = await createOwnedDriveFile(intruder.id, `hono-channel-intruder-file-${now}`);
			const missingFile = await api(
				'channels/update',
				{
					channelId: target.id,
					bannerId: intruderFile.id,
				},
				owner,
			);
			expect(missingFile.status).toBe(400);
			expect(castAsError(missingFile.body as any).error.id).toBe('e86c14a4-0da2-4032-8df3-e737a04c7f3b');

			const moderator = await signup({ username: `honomod${now.toString(36)}` });
			const moderatorRole = await createRoleInDatabase(db, {
				id: genId(now + 2),
				updatedAt: new Date(now),
				lastUsedAt: new Date(now),
				name: `channel moderator role ${now}`,
				description: 'channel moderator role',
				color: null,
				iconUrl: null,
				target: 'manual',
				condFormula: {
					id: 'ebef1684-672d-49b6-ad82-1b3ec3784f85',
					type: 'isRemote',
				},
				isPublic: false,
				isAdministrator: false,
				isModerator: true,
				isExplorable: false,
				asBadge: false,
				preserveAssignmentOnMoveAccount: false,
				canEditMembersByModerator: false,
				displayOrder: 1,
				policies: {},
			});
			await createRoleAssignmentInDatabase(db, {
				id: genId(now + 3),
				userId: moderator.id,
				roleId: moderatorRole.id,
				expiresAt: null,
			});

			const moderatorUpdate = await api(
				'channels/update',
				{
					channelId: target.id,
					name: 'moderator updated channel',
				},
				moderator,
			);
			expect(moderatorUpdate.status).toBe(200);
			expect(moderatorUpdate.body.id).toBe(target.id);
			expect(moderatorUpdate.body.name).toBe('moderator updated channel');
		});
	});

	describe('channel follow endpoints', () => {
		test('follow and unfollow update the channel following row', async () => {
			const target = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `hono-follow-${Date.now().toString(36)}`,
				description: 'hono follow target',
			});

			const followed = await api(
				'channels/follow',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(followed.status).toBe(204);
			expect(await channelFollowingExistsInDatabase(db, alice.id, target.id)).toBe(true);

			// (followerId, followeeId) は unique なので、二重フォローは 500 ではなく明示的なエラーになる
			const followedAgain = await api(
				'channels/follow',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(followedAgain.status).toBe(400);
			expect(castAsError(followedAgain.body as any).error.code).toBe('ALREADY_FOLLOWING');

			const unfollowed = await api(
				'channels/unfollow',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(unfollowed.status).toBe(204);
			expect(await channelFollowingExistsInDatabase(db, alice.id, target.id)).toBe(false);

			const unfollowedAgain = await api(
				'channels/unfollow',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(unfollowedAgain.status).toBe(204);
		});

		test('keeps legacy validation errors', async () => {
			const missingFollow = await api(
				'channels/follow',
				{
					channelId: '000000000000000000000000',
				},
				alice,
			);
			expect(missingFollow.status).toBe(400);
			expect(castAsError(missingFollow.body as any).error.id).toBe('c0031718-d573-4e85-928e-10039f1fbb68');

			const missingUnfollow = await api(
				'channels/unfollow',
				{
					channelId: '000000000000000000000000',
				},
				alice,
			);
			expect(missingUnfollow.status).toBe(400);
			expect(castAsError(missingUnfollow.body as any).error.id).toBe('19959ee9-0153-4c51-bbd9-a98c49dc59d6');
		});
	});

	describe('channel mute endpoints', () => {
		test('create, list, and delete preserve channel mute behavior', async () => {
			const stamp = Date.now().toString(36);
			const target = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `hono-mute-${stamp}`,
				description: 'hono mute target',
				lastNotedAt: new Date('2024-01-04T00:00:00.000Z'),
			});
			const expiredTarget = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `hono-expired-mute-${stamp}`,
				description: 'hono expired mute target',
				lastNotedAt: new Date('2024-01-05T00:00:00.000Z'),
			});
			await createChannelMutingInDatabase(db, {
				id: genId(),
				userId: alice.id,
				channelId: expiredTarget.id,
				expiresAt: new Date(Date.now() - 60_000),
			});

			const created = await api(
				'channels/mute/create',
				{
					channelId: target.id,
					expiresAt: Date.now() + 60_000,
				},
				alice,
			);
			expect(created.status).toBe(204);
			expect(await channelMutingExistsInDatabase(db, alice.id, target.id)).toBe(true);

			const duplicate = await api(
				'channels/mute/create',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(duplicate.status).toBe(400);
			expect(castAsError(duplicate.body as any).error.id).toBe('5a251978-769a-da44-3e89-3931e43bb592');

			const expiredDuplicate = await api(
				'channels/mute/create',
				{
					channelId: expiredTarget.id,
				},
				alice,
			);
			expect(expiredDuplicate.status).toBe(400);
			expect(castAsError(expiredDuplicate.body as any).error.id).toBe('5a251978-769a-da44-3e89-3931e43bb592');

			const list = await api('channels/mute/list', {}, alice);
			expect(list.status).toBe(200);
			const mutedChannels = list.body as any[];
			const muted = mutedChannels.find((channel) => channel.id === target.id);
			assert.ok(muted);
			expect(muted.isMuting).toBe(true);
			expect(mutedChannels.some((channel) => channel.id === expiredTarget.id)).toBe(false);

			const deleted = await api(
				'channels/mute/delete',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(deleted.status).toBe(204);
			expect(await channelMutingExistsInDatabase(db, alice.id, target.id)).toBe(false);

			const missingDelete = await api(
				'channels/mute/delete',
				{
					channelId: target.id,
				},
				alice,
			);
			expect(missingDelete.status).toBe(400);
			expect(castAsError(missingDelete.body as any).error.id).toBe('14d55962-6ea8-d990-1333-d6bef78dc2ab');
		});

		test('keeps legacy validation errors', async () => {
			const target = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `hono-mute-validation-${Date.now().toString(36)}`,
				description: 'hono mute validation target',
			});

			const missingCreate = await api(
				'channels/mute/create',
				{
					channelId: '000000000000000000000000',
				},
				alice,
			);
			expect(missingCreate.status).toBe(400);
			expect(castAsError(missingCreate.body as any).error.id).toBe('7174361e-d58f-31d6-2e7c-6fb830786a3f');

			const missingDelete = await api(
				'channels/mute/delete',
				{
					channelId: '000000000000000000000000',
				},
				alice,
			);
			expect(missingDelete.status).toBe(400);
			expect(castAsError(missingDelete.body as any).error.id).toBe('e7998769-6e94-d9c2-6b8f-94a527314aba');

			const pastExpiration = await api(
				'channels/mute/create',
				{
					channelId: target.id,
					expiresAt: Date.now() - 60_000,
				},
				alice,
			);
			expect(pastExpiration.status).toBe(400);
			expect(castAsError(pastExpiration.body as any).error.id).toBe('42b32236-df2c-a45f-fdbf-def67268f749');
		});
	});

	describe('チャンネルの固定ノート', () => {
		test('上限を超える件数と重複を断り、保存した順に返す', async () => {
			const now = Date.now();
			const channel = await createChannelInDatabase(db, { id: genId(), name: `pins ${now}`, userId: alice.id });
			const [first, second] = [await post(alice, { text: 'first' }), await post(alice, { text: 'second' })];
			const update = async (pinnedNoteIds: string[]) =>
				await api('channels/update', { channelId: channel.id, pinnedNoteIds }, alice);

			for (const invalid of [Array.from({ length: 51 }, () => genId()), [first.id, first.id]]) {
				const res = await update(invalid);
				expect(res.status).toBe(400);
				expect(castAsError(res.body as any).error.code).toBe('INVALID_PARAM');
			}

			expect((await update([second.id, first.id])).status).toBe(200);
			const shown = await api('channels/show', { channelId: channel.id });
			expect(shown.body.pinnedNoteIds).toEqual([second.id, first.id]);
			expect(shown.body.pinnedNotes?.map((note) => note.id)).toEqual([second.id, first.id]);
		});

		test('上限を超えて保存されている固定ノートは、先頭から上限までを重複なしで返す', async () => {
			const pinned = await post(alice, { text: 'pinned' });
			const beyond = await post(alice, { text: 'beyond the limit' });
			const filler = Array.from({ length: 48 }, () => genId());
			const channel = await createChannelInDatabase(db, {
				id: genId(),
				name: 'too many pins',
				userId: alice.id,
				pinnedNoteIds: [pinned.id, pinned.id, ...filler, beyond.id],
			});

			const shown = await api('channels/show', { channelId: channel.id });
			expect(shown.status).toBe(200);
			expect(shown.body.pinnedNoteIds).toEqual([pinned.id, ...filler]);
			expect(shown.body.pinnedNotes?.map((note) => note.id)).toEqual([pinned.id]);
		});
	});

	describe('channels/search', () => {
		let channelSearchFixture: {
			prefix: string;
			aaa: { id: string; name: string; description: string };
			ccc1: { id: string; name: string; description: string };
			ccc2: { id: string; name: string; description: string };
		} | null = null;

		async function ensureChannelSearchFixture() {
			if (channelSearchFixture != null) {
				return channelSearchFixture;
			}

			const prefix = `hono-search-${Date.now().toString(36)}`;
			const aaa = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `${prefix}-aaa`,
				description: `${prefix}-bbb`,
			});
			const ccc1 = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `${prefix}-ccc1`,
				description: `${prefix}-ddd1`,
			});
			const ccc2 = await createChannelInDatabase(db, {
				id: genId(),
				userId: bob.id,
				name: `${prefix}-ccc2`,
				description: `${prefix}-ddd2`,
			});

			const fixture = {
				prefix,
				aaa: { id: aaa.id, name: aaa.name, description: aaa.description! },
				ccc1: { id: ccc1.id, name: ccc1.name, description: ccc1.description! },
				ccc2: { id: ccc2.id, name: ccc2.name, description: ccc2.description! },
			};
			channelSearchFixture = fixture;
			return fixture;
		}

		test('空白検索で一覧を取得できる', async () => {
			const fixture = await ensureChannelSearchFixture();

			const res = await api(
				'channels/search',
				{
					query: '',
				},
				bob,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && Array.isArray(res.body)).toBe(true);
			const ids = new Set((res.body as any[]).map((channel) => channel.id));
			expect(ids.has(fixture.aaa.id)).toBe(true);
			expect(ids.has(fixture.ccc1.id)).toBe(true);
			expect(ids.has(fixture.ccc2.id)).toBe(true);
		});
		test('名前のみの検索で名前を複数検索できる', async () => {
			const fixture = await ensureChannelSearchFixture();
			const res = await api(
				'channels/search',
				{
					query: `${fixture.prefix}-ccc`,
					type: 'nameOnly',
				},
				bob,
			);

			expect(res.status).toBe(200);
			expect(new Set(res.body.map((channel) => channel.id))).toStrictEqual(new Set([fixture.ccc1.id, fixture.ccc2.id]));
		});
		test('名前のみの検索で説明は検索できない', async () => {
			const fixture = await ensureChannelSearchFixture();
			const res = await api(
				'channels/search',
				{
					query: fixture.aaa.description,
					type: 'nameOnly',
				},
				bob,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && Array.isArray(res.body)).toBe(true);
			expect(res.body).toHaveLength(0);
		});
		test('名前と説明の検索で名前を検索できる', async () => {
			const fixture = await ensureChannelSearchFixture();
			const res = await api(
				'channels/search',
				{
					query: fixture.ccc1.name,
				},
				bob,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && Array.isArray(res.body)).toBe(true);
			expect(res.body).toHaveLength(1);
			expect(getAt(res.body, 0).id).toBe(fixture.ccc1.id);
		});
		test('名前と説明での検索で説明を検索できる', async () => {
			const fixture = await ensureChannelSearchFixture();
			const res = await api(
				'channels/search',
				{
					query: fixture.ccc1.description,
				},
				bob,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && Array.isArray(res.body)).toBe(true);
			expect(res.body).toHaveLength(1);
			expect(getAt(res.body, 0).id).toBe(fixture.ccc1.id);
		});
	});

	describe('channels/show and channels/timeline', () => {
		test('channels/show はpinnedNotesを含み、channels/timelineはNO_SUCH_CHANNELと投稿一覧を維持する', async () => {
			const suffix = Date.now().toString(36).slice(-8);
			const owner = await signup({ username: `hcs${suffix}` });
			const channel = await createChannelInDatabase(db, {
				id: genId(),
				userId: owner.id,
				name: `hono-channel-show-${suffix}`,
				description: 'hono channel show test',
			});
			const pinnedNoteId = genId();
			await createNoteInDatabase(db, {
				id: pinnedNoteId,
				text: 'channel pinned note',
				userId: owner.id,
				userHost: null,
				visibility: 'public',
				channelId: channel.id,
			});
			await updateChannelInDatabase(db, channel.id, { pinnedNoteIds: [pinnedNoteId] });

			const shown = await api('channels/show', { channelId: channel.id });
			expect(shown.status).toBe(200);
			expect(shown.body.id).toBe(channel.id);
			expect(shown.body.pinnedNoteIds?.[0]).toBe(pinnedNoteId);
			expect(shown.body.pinnedNotes?.[0]?.id).toBe(pinnedNoteId);

			const missingChannel = await api('channels/show', { channelId: genId() });
			expect(missingChannel.status).toBe(400);
			expect(castAsError(missingChannel.body as any).error.code).toBe('NO_SUCH_CHANNEL');

			const timeline = await api('channels/timeline', { channelId: channel.id });
			expect(timeline.status).toBe(200);
			expect(timeline.body).toHaveLength(1);
			expect(getAt(timeline.body, 0).id).toBe(pinnedNoteId);
			expect(getAt(timeline.body, 0).channelId).toBe(channel.id);

			const missingTimeline = await api('channels/timeline', { channelId: genId() });
			expect(missingTimeline.status).toBe(400);
			expect(castAsError(missingTimeline.body as any).error.code).toBe('NO_SUCH_CHANNEL');
		});
	});

	describe('drive', () => {
		test('アップロード後にusageが増加し、capacityはrole policyのdriveCapacityMbと一致する', async () => {
			const suffix = Date.now().toString(36).slice(-8);
			const user = await signup({ username: `hdrv${suffix}` });

			const before = await api('drive', {}, user);
			expect(before.status).toBe(200);
			expect(before.body.usage).toBe(0);
			expect(before.body.capacity).toBe(1024 * 1024 * DEFAULT_POLICIES.driveCapacityMb);

			const uploaded = await uploadFile(user);
			expect(uploaded.status).toBe(200);

			const after = await api('drive', {}, user);
			expect(after.status).toBe(200);
			expect(after.body.usage).toBe(uploaded.body!.size);
		});
	});

	describe('drive/files の並び替え', () => {
		test('名前順は offset で続きを読み、全件を名前順に 1 回ずつ返す', async () => {
			const owner = await signup({ username: `hdsort${Date.now().toString(36)}` });
			const names = Array.from({ length: 15 }, () => randomUUID().slice(0, 8));
			for (const name of names) {
				const md5 = createHash('md5').update(`${owner.id}-${name}`).digest('hex');
				await createDriveFileInDatabase(db, {
					id: genId(),
					userId: owner.id,
					userHost: null,
					md5,
					name,
					type: 'image/png',
					size: 11,
					storedInternal: true,
					url: `${origin}/files/${md5}`,
				});
			}

			const page = async (offset: number) => {
				const res = await api('drive/files', { sort: '+name', limit: 10, offset }, owner);
				expect(res.status).toBe(200);
				return (res.body as { name: string }[]).map((file) => file.name);
			};
			const listed = [...(await page(0)), ...(await page(10))];
			expect(listed).toEqual([...names].sort().reverse());
		});
	});

	describe('drive/files/create', () => {
		const assignRole = async (userId: string, policies: Record<string, unknown>) => {
			const createdRole = await role(alice, {}, policies);

			const assign = await api(
				'admin/roles/assign',
				{
					userId,
					roleId: createdRole.id,
				},
				alice,
			);

			expect(assign.status).toBe(204);

			return createdRole;
		};

		const cleanupRole = async (userId: string, roleId: string) => {
			await api(
				'admin/roles/unassign',
				{
					userId,
					roleId,
				},
				alice,
			);

			await api(
				'admin/roles/delete',
				{
					roleId,
				},
				alice,
			);
		};

		test('ファイルに名前を付けられるが、拡張子は正しいものになる', async () => {
			const res = await uploadFile(alice, { name: 'Belmond.png' });

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && !Array.isArray(res.body)).toBe(true);
			expect(res.body!.name).toBe('Belmond.png.jpg');
		});

		test('multipart の手書き経路も meta どおりに認証と scope を検査する', async () => {
			const anonymous = await uploadFile(undefined);
			expect(anonymous.status).toBe(401);
			expect(castAsError(anonymous.body as any).error.code).toBe('CREDENTIAL_REQUIRED');

			const readOnly = await uploadFile({ token: await createAppToken(alice, ['read:drive']) } as typeof alice);
			expect(readOnly.status).toBe(403);
			expect(castAsError(readOnly.body as any).error.code).toBe('PERMISSION_DENIED');

			const writable = await uploadFile({ token: await createAppToken(alice, ['write:drive']) } as typeof alice);
			expect(writable.status).toBe(200);
			expect(writable.body!.userId).toBe(alice.id);
		});

		test('認証情報は、ヘッダーかファイルより前の i で受け取る', async () => {
			const attempt = async (order: ('i' | 'file' | 'name')[], headers: Record<string, string> = {}) => {
				const form = new FormData();
				for (const name of order) {
					if (name === 'i') {
						form.append('i', alice.token);
					} else if (name === 'name') {
						form.append('name', 'order.txt');
					} else {
						form.append('file', new Blob([`upload order ${order.join()}`]), 'order.txt');
					}
				}
				return await relativeFetch('api/drive/files/create', { method: 'POST', body: form, headers });
			};

			expect((await attempt(['i', 'file', 'name'])).status).toBe(200);
			expect((await attempt(['name', 'i', 'file'])).status).toBe(200);
			const bearer = { Authorization: `Bearer ${alice.token}` };
			expect((await attempt(['file', 'name'], bearer)).status).toBe(200);

			const late = await attempt(['file', 'i']);
			expect(late.status).toBe(401);
			expect(castAsError((await late.json()) as Record<string, unknown>).error.code).toBe('CREDENTIAL_REQUIRED');
		});

		test('認証できない大きなファイルにも、理由の分かる応答を返す', async () => {
			const form = new FormData();
			form.append('file', new Blob([new Uint8Array(20 * 1024 * 1024)]), 'large.bin');
			const res = await relativeFetch('api/drive/files/create', { method: 'POST', body: form });
			expect(res.status).toBe(401);
		});

		test('ファイル無しで怒られる', async () => {
			// @ts-expect-error params must not be empty
			const res = await api('drive/files/create', {}, alice);

			expect(res.status).toBe(400);
			assert.ok(res.body);
			expect(castAsError(res.body).error.code).toBe('INVALID_PARAM');
			expect(castAsError(res.body).error.kind).toBe('client');
		});

		test('multipart の項目が多すぎる・長すぎる要求と、複数のファイルを 413 で断る', async () => {
			const attempt = async (edit: (form: FormData) => void) => {
				const form = new FormData();
				form.append('i', alice.token);
				form.append('force', 'true');
				form.append('file', new Blob(['multipart limit']), 'limit.txt');
				edit(form);
				return (await relativeFetch('api/drive/files/create', { method: 'POST', body: form })).status;
			};

			expect(await attempt(() => {})).toBe(200);
			expect(
				await attempt((form) => {
					for (let i = 0; i < 17; i++) {
						form.append(`extra${i}`, 'x');
					}
				}),
			).toBe(413);
			expect(await attempt((form) => form.append('comment', 'x'.repeat(16 * 1024 + 1)))).toBe(413);
			expect(await attempt((form) => form.append('file2', new Blob(['second']), 'second.txt'))).toBe(413);
		});

		test('存在しないフォルダーにはファイルを作成できない', async () => {
			const res = await uploadFile(alice, { folderId: 'zzzzzzzzzzzzzzzzzzzzzzzzzz' });

			expect(res.status).toBe(400);
			assert.ok(res.body);
			expect(castAsError(res.body as unknown as Record<string, unknown>).error.code).toBe('NO_SUCH_FOLDER');
			expect(castAsError(res.body as unknown as Record<string, unknown>).error.id).toBe(
				'12e7caa8-224f-471d-978a-653a81cf4c90',
			);
		});

		test('SVGファイルを作成できる', async () => {
			const res = await uploadFile(alice, { path: 'image.svg' });

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && !Array.isArray(res.body)).toBe(true);
			expect(res.body!.name).toBe('image.svg');
			expect(res.body!.type).toBe('image/svg+xml');
		});

		for (const type of ['webp', 'avif']) {
			const mediaType = `image/${type}`;

			const getWebpublicType = async (user: misskey.entities.SignupResponse, fileId: string): Promise<string> => {
				// drive/files/create のレスポンスに webpublicType がないため、投稿経由で確認する。
				const res = await post(user, {
					text: mediaType,
					fileIds: [fileId],
				});
				const apRes = await simpleGet(`notes/${res.id}`, 'application/activity+json');
				expect(apRes.status).toBe(200);
				assert.ok(Array.isArray(apRes.body.attachment));
				return apRes.body.attachment[0].mediaType;
			};

			test(`透明な${type}ファイルを作成できる`, async () => {
				const path = `with-alpha.${type}`;
				const res = await uploadFile(alice, { path });

				expect(res.status).toBe(200);
				expect(res.body!.name).toBe(path);
				expect(res.body!.type).toBe(mediaType);

				const webpublicType = await getWebpublicType(alice, res.body!.id);
				expect(webpublicType).toBe('image/webp');
			});
		}

		test('uploadableFileTypes に含まれない MIME type は拒否される', async () => {
			const createdRole = await assignRole(bob.id, {
				uploadableFileTypes: {
					useDefault: false,
					priority: 1,
					value: ['image/png'],
				},
			});

			try {
				const res = await uploadFile(bob, { path: '192.jpg' });

				expect(res.status).toBe(400);
				assert.ok(res.body);
				expect(castAsError(res.body).error.code).toBe('UNALLOWED_FILE_TYPE');
			} finally {
				await cleanupRole(bob.id, createdRole.id);
			}
		});

		test('ワイルドカード許可とmaxFileSizeMbの境界で10バイトは受理し11バイトは拒否する', async () => {
			const allowAllTypesRole = await assignRole(bob.id, {
				uploadableFileTypes: {
					useDefault: false,
					priority: 1,
					value: ['*/*'],
				},
			});
			const tinyAttachmentRole = await assignRole(bob.id, {
				maxFileSizeMb: {
					useDefault: false,
					priority: 1,
					value: 10 / 1024 / 1024, // 10バイト
				},
			});

			try {
				const res = await uploadFile(bob, {
					blob: new Blob([new Uint8Array(10)]),
				});

				expect(res.status).toBe(200);

				const oversized = await uploadFile(bob, { blob: new Blob([new Uint8Array(11)]) });
				expect(oversized.status).toBe(413);
				assert.ok(oversized.body);
				expect(castAsError(oversized.body).error.code).toBe('MAX_FILE_SIZE_EXCEEDED');
			} finally {
				await cleanupRole(bob.id, tinyAttachmentRole.id);
				await cleanupRole(bob.id, allowAllTypesRole.id);
			}
		});
	});

	describe('drive/files/update', () => {
		test('親フォルダを無しにできる', async () => {
			const file = (await uploadFile(alice)).body;

			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;

			const moved = await api(
				'drive/files/update',
				{
					fileId: file!.id,
					folderId: folder.id,
				},
				alice,
			);
			expect(moved.status).toBe(200);
			expect(moved.body.folderId).toBe(folder.id);

			const res = await api(
				'drive/files/update',
				{
					fileId: file!.id,
					folderId: null,
				},
				alice,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && !Array.isArray(res.body)).toBe(true);
			expect(res.body.folderId).toBeNull();
		});

		test('他人のフォルダには入れられない', async () => {
			const file = (await uploadFile(alice)).body;
			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					bob,
				)
			).body;

			const res = await api(
				'drive/files/update',
				{
					fileId: file!.id,
					folderId: folder.id,
				},
				alice,
			);

			expect(res.status).toBe(400);
		});
	});

	describe('drive/folders/delete', () => {
		test('空フォルダを削除できる', async () => {
			const folder = await createDriveFolderInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `delete-folder-${Date.now()}`,
				parentId: null,
			});

			const res = await api(
				'drive/folders/delete',
				{
					folderId: folder.id,
				},
				alice,
			);

			expect(res.status).toBe(204);
			expect(await fetchDriveFolderByIdFromDatabase(db, folder.id)).toBeNull();
		});

		test('他人のフォルダを削除できない', async () => {
			const folder = await createDriveFolderInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `delete-other-user-folder-${Date.now()}`,
				parentId: null,
			});

			const res = await api(
				'drive/folders/delete',
				{
					folderId: folder.id,
				},
				bob,
			);

			expect(res.status).toBe(400);
			expect(castAsError(res.body as any).error.id).toBe('1069098f-c281-440f-b085-f9932edbe091');
			expect(await fetchDriveFolderByIdFromDatabase(db, folder.id)).not.toBeNull();
		});

		test('子フォルダがあるフォルダを削除できない', async () => {
			const parent = await createDriveFolderInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `delete-parent-folder-${Date.now()}`,
				parentId: null,
			});
			await createDriveFolderInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `delete-child-folder-${Date.now()}`,
				parentId: parent.id,
			});

			const res = await api(
				'drive/folders/delete',
				{
					folderId: parent.id,
				},
				alice,
			);

			expect(res.status).toBe(400);
			expect(castAsError(res.body as any).error.id).toBe('b0fc8a17-963c-405d-bfbc-859a487295e1');
			expect(await fetchDriveFolderByIdFromDatabase(db, parent.id)).not.toBeNull();
		});

		test('子ファイルがあるフォルダを削除できない', async () => {
			const parent = await createDriveFolderInDatabase(db, {
				id: genId(),
				userId: alice.id,
				name: `delete-file-parent-folder-${Date.now()}`,
				parentId: null,
			});
			await createDriveFileInDatabase(db, {
				id: genId(),
				userId: alice.id,
				userHost: null,
				md5: createHash('md5').update(`delete-folder-file-${Date.now()}`).digest('hex'),
				name: 'delete-folder-file.txt',
				type: 'text/plain',
				size: 11,
				storedInternal: true,
				url: `${origin}/files/delete-folder-file-${parent.id}`,
				folderId: parent.id,
			});

			const res = await api(
				'drive/folders/delete',
				{
					folderId: parent.id,
				},
				alice,
			);

			expect(res.status).toBe(400);
			expect(castAsError(res.body as any).error.id).toBe('b0fc8a17-963c-405d-bfbc-859a487295e1');
			expect(await fetchDriveFolderByIdFromDatabase(db, parent.id)).not.toBeNull();
		});
	});

	describe('drive/folders/update', () => {
		test('名前を更新できる', async () => {
			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;

			const res = await api(
				'drive/folders/update',
				{
					folderId: folder.id,
					name: 'new name',
				},
				alice,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && !Array.isArray(res.body)).toBe(true);
			expect(res.body.name).toBe('new name');
		});

		test('2 つのフォルダを互いの子へ同時に移しても循環しない', async () => {
			for (let i = 0; i < 10; i++) {
				const [a, b] = await Promise.all([
					api('drive/folders/create', { name: `cycle-a-${i}` }, alice).then((res) => res.body),
					api('drive/folders/create', { name: `cycle-b-${i}` }, alice).then((res) => res.body),
				]);
				const results = await Promise.all([
					api('drive/folders/update', { folderId: a.id, parentId: b.id }, alice),
					api('drive/folders/update', { folderId: b.id, parentId: a.id }, alice),
				]);
				expect(results.map((res) => res.status).sort()).toEqual([200, 400]);

				const [storedA, storedB] = await Promise.all([
					fetchDriveFolderByIdFromDatabase(db, a.id),
					fetchDriveFolderByIdFromDatabase(db, b.id),
				]);
				expect(storedA?.parentId === b.id && storedB?.parentId === a.id).toBe(false);
			}
		});

		test('既に循環しているフォルダでも表示と移動が終わる', { timeout: 15_000 }, async () => {
			const create = (name: string) => api('drive/folders/create', { name }, alice).then((res) => res.body);
			const [a, b, c] = await Promise.all([create('loop-a'), create('loop-b'), create('loop-c')]);
			await updateDriveFolderInDatabase(db, a.id, { name: 'loop-a', parentId: b.id });
			await updateDriveFolderInDatabase(db, b.id, { name: 'loop-b', parentId: a.id });

			const show = await api('drive/folders/show', { folderId: a.id }, alice);
			expect(show.status).toBe(200);
			const move = await api('drive/folders/update', { folderId: c.id, parentId: a.id }, alice);
			expect([200, 400]).toContain(move.status);

			// フォルダ付きのファイル一覧は、親をまとめて展開する別の経路を通る。
			const file = (await uploadFile(alice)).body!;
			expect((await api('drive/files/update', { fileId: file.id, folderId: a.id }, alice)).status).toBe(200);
			const files = await api('admin/drive/files', { userId: alice.id, limit: 100 }, alice);
			expect(files.status).toBe(200);
		});

		test('他人のフォルダを更新できない', async () => {
			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					bob,
				)
			).body;

			const res = await api(
				'drive/folders/update',
				{
					folderId: folder.id,
					name: 'new name',
				},
				alice,
			);

			expect(res.status).toBe(400);
		});

		test('親フォルダを付けてから無しに更新できる', async () => {
			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;
			const parentFolder = (
				await api(
					'drive/folders/create',
					{
						name: 'parent',
					},
					alice,
				)
			).body;
			const moved = await api(
				'drive/folders/update',
				{
					folderId: folder.id,
					parentId: parentFolder.id,
				},
				alice,
			);
			expect(moved.status).toBe(200);
			expect(moved.body.parentId).toBe(parentFolder.id);

			const res = await api(
				'drive/folders/update',
				{
					folderId: folder.id,
					parentId: null,
				},
				alice,
			);

			expect(res.status).toBe(200);
			expect(typeof res.body === 'object' && !Array.isArray(res.body)).toBe(true);
			expect(res.body.parentId).toBeNull();
		});

		test('他人のフォルダを親フォルダに設定できない', async () => {
			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;
			const parentFolder = (
				await api(
					'drive/folders/create',
					{
						name: 'parent',
					},
					bob,
				)
			).body;

			const res = await api(
				'drive/folders/update',
				{
					folderId: folder.id,
					parentId: parentFolder.id,
				},
				alice,
			);

			expect(res.status).toBe(400);
		});

		test('フォルダが循環するような構造にできない(再帰的)', async () => {
			const folderA = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;
			const folderB = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;
			const folderC = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;

			const movedB = await api(
				'drive/folders/update',
				{
					folderId: folderB.id,
					parentId: folderA.id,
				},
				alice,
			);
			expect(movedB.status).toBe(200);
			const movedC = await api(
				'drive/folders/update',
				{
					folderId: folderC.id,
					parentId: folderB.id,
				},
				alice,
			);
			expect(movedC.status).toBe(200);

			const res = await api(
				'drive/folders/update',
				{
					folderId: folderA.id,
					parentId: folderC.id,
				},
				alice,
			);

			expect(res.status).toBe(400);
		});

		test('フォルダが循環するような構造にできない(自身)', async () => {
			const folderA = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;

			const res = await api(
				'drive/folders/update',
				{
					folderId: folderA.id,
					parentId: folderA.id,
				},
				alice,
			);

			expect(res.status).toBe(400);
		});

		test('存在しない親フォルダを設定できない', async () => {
			const folder = (
				await api(
					'drive/folders/create',
					{
						name: 'test',
					},
					alice,
				)
			).body;

			const res = await api(
				'drive/folders/update',
				{
					folderId: folder.id,
					parentId: '000000000000000000000000',
				},
				alice,
			);

			expect(res.status).toBe(400);
		});

		test('存在しないフォルダを更新できない', async () => {
			const res = await api(
				'drive/folders/update',
				{
					folderId: '000000000000000000000000',
				},
				alice,
			);

			expect(res.status).toBe(400);
		});
	});
});
