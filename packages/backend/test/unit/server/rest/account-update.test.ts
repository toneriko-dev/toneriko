/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { enqueueAccountUpdateDeliveryInOutbox } from '@/core/account/account-update-delivery.js';
import { createAvatarDecorationInDatabase } from '@/core/avatar-decoration/avatar-decoration-store.js';
import { createDriveFileInDatabase } from '@/core/drive/drive-file-store.js';
import { createPageInDatabase } from '@/core/page/page-store.js';
import type { DeliverJobData } from '@/core/queue/types.js';
import { createFollowingInDatabase } from '@/core/user/following-store.js';
import {
	createUserWithProfileAndPublickeyInDatabase,
	fetchUserByIdOrFailFromDatabase,
	updateUserInDatabase,
} from '@/core/user/user-store.js';
import {
	fetchUserProfileByUserIdOrFailFromDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import { queueOutbox } from '@/db/schema/queue-outbox.js';
import { emoji } from '@/db/schema/emoji.js';
import { userKeypair } from '@/db/schema/user-keypair.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import {
	handleApiIUpdate,
	handleQueueDeliverAccountUpdate,
	iUpdateParamDef,
	renderPerson,
} from '@/server/rest/account/account-update.js';
import { handleApiAdminUpdateProxyAccount } from '@/server/rest/admin/admin-accounts.js';
import {
	handleApiAdminUnsetUserAvatar,
	handleApiAdminUnsetUserBanner,
} from '@/server/rest/admin/admin-user-maintenance.js';
import { endpointMetas } from '@/server/rest/contracts/i.js';
import type { ContractErrors } from '@/server/rest/endpoint-contract.js';
import { ApiError } from '@/server/rest/error.js';
import { parseApiParams } from '@/server/rest/validation.js';
import {
	clearAccountUpdates,
	countScheduledAccountUpdates,
	listAccountUpdateDeliveries,
	runScheduledAccountUpdates,
} from './account-update-delivery.js';

const SHARED_INBOX = 'https://shared.example.test/inbox';
const PERSONAL_INBOX = 'https://personal.example.test/users/1/inbox';

type UpdateParams = Record<string, unknown>;

let runtime: RuntimeDependencies;
let keypair: { publicKey: string; privateKey: string };

const errors = Object.fromEntries(
	Object.entries(endpointMetas['i/update'].meta.errors).map(([key, value]) => [
		key,
		() => new ApiError({ status: 400, ...value }),
	]),
) as ContractErrors<(typeof endpointMetas)['i/update']>;

beforeAll(async () => {
	runtime = await createRuntimeDependencies(loadConfig());
	keypair = generateKeyPairSync('rsa', {
		modulusLength: 2048,
		publicKeyEncoding: { type: 'spki', format: 'pem' },
		privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
	});
});

afterAll(async () => {
	await runtime.dispose();
});

async function createLocalUser(): Promise<MiLocalUser> {
	const id = genId();
	const user = (await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
		user: { id, username: `iupdate${id}`, usernameLower: `iupdate${id}` },
		profile: { userId: id },
	})) as MiLocalUser;
	await runtime.db.insert(userKeypair).values({ userId: id, ...keypair });
	return user;
}

/** 同じサーバーの 2 人と、共有 inbox を持たない 1 人の、計 3 人のリモートのフォロワーを付ける。 */
async function addRemoteFollowers(user: MiLocalUser): Promise<void> {
	for (const { host, inbox, sharedInbox } of [
		{ host: 'shared.example.test', inbox: 'https://shared.example.test/users/1/inbox', sharedInbox: SHARED_INBOX },
		{ host: 'shared.example.test', inbox: 'https://shared.example.test/users/2/inbox', sharedInbox: SHARED_INBOX },
		{ host: 'personal.example.test', inbox: PERSONAL_INBOX, sharedInbox: null },
	]) {
		const id = genId();
		await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id,
				username: `follower${id}`,
				usernameLower: `follower${id}`,
				host,
				uri: `https://${host}/users/${id}`,
				inbox,
				sharedInbox,
			},
			profile: { userId: id },
		});
		await createFollowingInDatabase(runtime.db, {
			id: genId(),
			followerId: id,
			followeeId: user.id,
			followerHost: host,
			followerInbox: inbox,
			followerSharedInbox: sharedInbox,
		});
	}
}

async function setup(getHtml: (url: string) => Promise<string> = async () => '') {
	const user = await createLocalUser();
	await addRemoteFollowers(user);
	const queue = { rejects: false };
	const addBulk = async () => {
		if (queue.rejects) throw new Error('queue unavailable');
		return [];
	};
	const deps = {
		...runtime,
		httpRequestService: { ...runtime.httpRequestService, getHtml },
		dbQueue: { addBulk } as unknown as RuntimeDependencies['dbQueue'],
	};
	const update = async (params: UpdateParams) =>
		await handleApiIUpdate(deps, user, null, parseApiParams(iUpdateParamDef, params), errors);
	return {
		user,
		deps,
		queue,
		update,
		person: async () =>
			await renderPerson(deps, (await fetchUserByIdOrFailFromDatabase(runtime.db, user.id)) as MiLocalUser),
		verifiedLinks: async () => (await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id)).verifiedLinks,
		/** 前回から後の保存で予定された配送が count 件だけであることを確かめ、実行したときの inbox ごとの配送を返す。 */
		expectDeliveries: async (count: number): Promise<DeliverJobData[]> => {
			expect(await countScheduledAccountUpdates(runtime.db, user.id)).toBe(count);
			await runScheduledAccountUpdates(deps, user.id);
			const deliveries = await listAccountUpdateDeliveries(runtime.db, user.id);
			await clearAccountUpdates(runtime.db, user.id);
			return deliveries;
		},
	};
}

async function createImage(user: MiLocalUser): Promise<string> {
	const id = genId();
	await createDriveFileInDatabase(runtime.db, {
		id,
		md5: 'dummy',
		name: 'test.png',
		type: 'image/png',
		size: 100,
		storedInternal: true,
		url: `https://files.example.test/${id}.png`,
		accessKey: `access-${id}`,
		userId: user.id,
		userHost: null,
	});
	return id;
}

async function createPage(user: MiLocalUser): Promise<string> {
	const id = genId();
	await createPageInDatabase(runtime.db, {
		id,
		updatedAt: new Date(),
		title: 'test page',
		name: `test-page-${id}`,
		alignCenter: false,
		font: 'sans-serif',
		userId: user.id,
		visibility: 'public',
	});
	return id;
}

async function createDecoration(): Promise<{ id: string }[]> {
	const id = genId();
	await createAvatarDecorationInDatabase(runtime.db, { id, name: id, description: '', url: 'https://example.test/d' });
	return [{ id }];
}

/**
 * i/update の全項目。作成直後の利用者の値から変わる値と、その変更を連合先へ届けるかどうか。
 * collection は、Actor には載らないが、相手が Update を受けて読み直す一覧の公開範囲。
 */
const parameterCases: Record<
	string,
	{ value: unknown | ((user: MiLocalUser) => Promise<unknown>); reaches: 'actor' | 'collection' | 'none' }
> = {
	name: { value: 'new name', reaches: 'actor' },
	description: { value: 'new description #tag', reaches: 'actor' },
	followedMessage: { value: 'thanks', reaches: 'actor' },
	location: { value: 'Tokyo', reaches: 'actor' },
	birthday: { value: '2000-01-02', reaches: 'actor' },
	lang: { value: 'ja-JP', reaches: 'none' },
	avatarId: { value: createImage, reaches: 'actor' },
	avatarDecorations: { value: createDecoration, reaches: 'none' },
	bannerId: { value: createImage, reaches: 'actor' },
	fields: { value: [{ name: 'site', value: 'https://example.com/' }], reaches: 'actor' },
	isLocked: { value: true, reaches: 'actor' },
	isExplorable: { value: false, reaches: 'actor' },
	hideOnlineStatus: { value: true, reaches: 'none' },
	publicReactions: { value: false, reaches: 'none' },
	carefulBot: { value: true, reaches: 'none' },
	autoAcceptFollowed: { value: false, reaches: 'none' },
	followApprovalLocalSeconds: { value: 3600, reaches: 'none' },
	followApprovalRemoteSeconds: { value: 3600, reaches: 'none' },
	noCrawle: { value: true, reaches: 'none' },
	preventAiLearning: { value: false, reaches: 'none' },
	requireSigninToViewContents: { value: true, reaches: 'actor' },
	makeNotesFollowersOnlyBefore: { value: -3600, reaches: 'actor' },
	makeNotesHiddenBefore: { value: -3600, reaches: 'actor' },
	isBot: { value: true, reaches: 'actor' },
	isCat: { value: true, reaches: 'actor' },
	injectFeaturedNote: { value: false, reaches: 'none' },
	receiveAnnouncementEmail: { value: false, reaches: 'none' },
	alwaysMarkNsfw: { value: true, reaches: 'none' },
	autoSensitive: { value: true, reaches: 'none' },
	followingVisibility: { value: 'private', reaches: 'collection' },
	followersVisibility: { value: 'followers', reaches: 'collection' },
	chatScope: { value: 'none', reaches: 'none' },
	pinnedPageId: { value: createPage, reaches: 'none' },
	mutedWords: { value: [['spam']], reaches: 'none' },
	hardMutedWords: { value: [['spam']], reaches: 'none' },
	mutedInstances: { value: ['muted.example.test'], reaches: 'none' },
	notificationRecieveConfig: { value: { follow: { type: 'never' } }, reaches: 'none' },
	emailNotificationTypes: { value: ['mention'], reaches: 'none' },
	alsoKnownAs: { value: async () => [`@${(await createLocalUser()).username}`], reaches: 'actor' },
};

describe('i/update の配送', () => {
	test('i/update の全項目について、連合先へ届けるかどうかを確かめている', () => {
		expect(Object.keys(parameterCases).sort()).toEqual(Object.keys(iUpdateParamDef.shape).sort());
	});

	test.concurrent.each(Object.entries(parameterCases))(
		'%s は、連合先に見える内容が変わるときだけ届ける',
		async (key, { value, reaches }) => {
			const { user, update, person, expectDeliveries } = await setup();
			const next = typeof value === 'function' ? await value(user) : value;

			const before = await person();
			await update({ [key]: next });
			const changesActor = JSON.stringify(before) !== JSON.stringify(await person());
			expect(changesActor).toBe(reaches === 'actor');
			await expectDeliveries(reaches === 'none' ? 0 : 1);

			// 2 回目は同じ値の保存になる。
			await update({ [key]: next });
			await expectDeliveries(0);
		},
	);

	test('公開の項目と非公開の項目を同時に変えると、異なる inbox ごとに 1 回だけ、最新の Actor を届ける', async () => {
		const { user, update, expectDeliveries } = await setup();

		await update({ location: 'Osaka', isBot: true, mutedWords: [['spam']], lang: 'ja-JP' });

		const deliveries = await expectDeliveries(1);
		expect(deliveries.map(({ to, isSharedInbox }) => [to, isSharedInbox]).sort()).toEqual([
			[PERSONAL_INBOX, false],
			[SHARED_INBOX, true],
		]);
		for (const delivery of deliveries) {
			expect(delivery.user).toEqual({ id: user.id });
			expect(JSON.parse(delivery.content)).toMatchObject({
				type: 'Update',
				object: { type: 'Service', 'vcard:Address': 'Osaka' },
			});
		}
	});

	test('アイコン・バナー・移行元・鍵・bot は、外したときも届ける', async () => {
		const { user, update, expectDeliveries } = await setup();
		await update({
			avatarId: await createImage(user),
			bannerId: await createImage(user),
			alsoKnownAs: [`@${(await createLocalUser()).username}`],
			isLocked: true,
			isBot: true,
		});
		await expectDeliveries(1);

		for (const params of [
			{ avatarId: null },
			{ bannerId: null },
			{ alsoKnownAs: [] },
			{ isLocked: false },
			{ isBot: false },
		]) {
			await update(params);
			await expectDeliveries(1);
		}
	});

	test('フォロワー限定と非公開の間の変更は、連合先からはどちらも取得できないので届けない', async () => {
		const { update, expectDeliveries } = await setup();
		await update({ followersVisibility: 'followers' });
		await expectDeliveries(1);
		await update({ followersVisibility: 'private' });
		await expectDeliveries(0);
		await update({ followersVisibility: 'public' });
		await expectDeliveries(1);
	});

	test('更新日時の無い絵文字を名前に使っていても、関係のない変更では届けない', async () => {
		const { user, deps, update, expectDeliveries } = await setup();
		const name = `iupdate_${genId()}`;
		await runtime.db.insert(emoji).values({ id: genId(), name, originalUrl: 'https://example.test/e.png' });
		await updateUserInDatabase(runtime.db, user.id, { name: `:${name}:`, emojis: [name] });
		const person = await renderPerson(
			deps,
			(await fetchUserByIdOrFailFromDatabase(runtime.db, user.id)) as MiLocalUser,
		);
		expect(person['tag']).toMatchObject([{ type: 'Emoji', name: `:${name}:` }]);

		for (let i = 0; i < 5; i++) await update({ mutedWords: [[`spam${i}`]] });
		await expectDeliveries(0);
	});

	test('同時に保存しても、最後に確定した内容を届け損なわない', async () => {
		const { user, update, expectDeliveries } = await setup();
		await Promise.all(['a', 'b', 'a', 'b', 'a', 'b'].map((location) => update({ location })));
		const saved = (await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id)).location;
		const scheduled = await countScheduledAccountUpdates(runtime.db, user.id);
		const deliveries = await expectDeliveries(scheduled);
		expect(deliveries.map(({ content }) => JSON.parse(content).object['vcard:Address'])).toEqual([saved, saved]);
	});

	test('続けて予定を保存しても、発行を待つ予定は最新の 1 つだけになる', async () => {
		const { user, deps, expectDeliveries } = await setup();
		const outboxIds: string[] = [];
		for (let i = 0; i < 5; i++) {
			outboxIds.push(
				await deps.db.transaction(
					async (transaction) =>
						await enqueueAccountUpdateDeliveryInOutbox(transaction as typeof deps.db, deps.config, user.id),
				),
			);
		}
		const rows = await runtime.db
			.select({ id: queueOutbox.id })
			.from(queueOutbox)
			.where(eq(queueOutbox.orderingKey, `accountUpdate:${user.id}`));
		expect(rows).toEqual([{ id: outboxIds.at(-1) }]);
		expect(await expectDeliveries(1)).toHaveLength(2);
	});

	test('名前と説明を一緒に変えている間に送る Actor は、いつも同じ保存の組になる', async () => {
		const { user, deps, update } = await setup();
		await update({ name: 'v0', description: 'v0' });
		const saved = new AbortController();
		const saves = (async () => {
			for (let i = 1; i <= 60; i++) await update({ name: `v${i}`, description: `v${i}` });
		})().finally(() => saved.abort());
		const pairs: [string, string][] = [];
		const read = async () => {
			while (!saved.signal.aborted) {
				await deps.db
					.transaction(async (transaction) => {
						const db = transaction as typeof deps.db;
						await handleQueueDeliverAccountUpdate({ ...deps, db }, { user: { id: user.id } });
						const { content } = (await listAccountUpdateDeliveries(db, user.id)).at(-1)!;
						const { object } = JSON.parse(content) as { object: { name: string; _misskey_summary: string } };
						pairs.push([object.name, object._misskey_summary]);
						throw new Error('rollback');
					})
					.catch((error: Error) => {
						if (error.message !== 'rollback') throw error;
					});
			}
		};
		await Promise.all([saves, read(), read()]);
		await clearAccountUpdates(runtime.db, user.id);
		expect(pairs.length).toBeGreaterThan(10);
		expect(pairs.filter(([name, summary]) => name !== summary)).toEqual([]);
	});

	test.each([
		{ title: '読み込んだ後に掛かった鍵を外す保存は、一括承認を予定する', known: false, saved: true, scheduled: 1 },
		{ title: '読み込んだ後に外れた鍵を外す保存は、一括承認を予定しない', known: true, saved: false, scheduled: 0 },
	])('$title', async ({ known, saved, scheduled }) => {
		const { user, queue, update } = await setup();
		await updateUserInDatabase(runtime.db, user.id, { isLocked: known });
		const locked = Promise.withResolvers<number>();
		const release = Promise.withResolvers<void>();
		const saving = runtime.db.transaction(async (transaction) => {
			await updateUserInDatabase(transaction as typeof runtime.db, user.id, { isLocked: saved });
			const { rows } = await transaction.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
			locked.resolve(rows[0]!.pid);
			await release.promise;
		});
		const pid = await locked.promise;
		// 一括承認の予定を、キューに渡さずに残す。
		queue.rejects = true;
		const unlocking = update({ isLocked: false });
		// 利用者を読み込み、利用者の行のロックを待つまで進める。
		await vi.waitFor(async () => {
			const { rows } = await runtime.db.execute<{ waiting: number }>(
				sql`SELECT count(*)::integer AS waiting FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`,
			);
			expect(rows[0]!.waiting).toBeGreaterThan(0);
		});
		release.resolve();
		await saving;
		await unlocking;
		const jobs = and(
			eq(queueOutbox.name, 'acceptAllFollowRequests'),
			sql`${queueOutbox.data} -> 'user' ->> 'id' = ${user.id}`,
		);
		expect(await runtime.db.delete(queueOutbox).where(jobs).returning()).toHaveLength(scheduled);
		await clearAccountUpdates(runtime.db, user.id);
	});

	test('キューが受け取りを拒否しても、設定と配送の予定を保存して応答する', async () => {
		const { user, update, queue, expectDeliveries } = await setup();
		queue.rejects = true;

		await expect(update({ location: 'Nagoya' })).resolves.toMatchObject({ location: 'Nagoya' });
		expect((await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id)).location).toBe('Nagoya');

		const deliveries = await expectDeliveries(1);
		expect(deliveries.map(({ content }) => JSON.parse(content).object['vcard:Address'])).toEqual(['Nagoya', 'Nagoya']);
	});
});

describe('i/update のリンク確認', () => {
	const SITE = 'https://site.example.test/';
	const OTHER = 'https://other.example.test/';
	const linkTo = (user: MiLocalUser) => `<a rel="me" href="${runtime.config.instance.url}/@${user.username}">me</a>`;
	const fieldsOf = (...urls: string[]) => ({ fields: urls.map((value) => ({ name: 'site', value })) });

	async function setupLinks() {
		const pages = new Map<string, () => Promise<string>>();
		const getHtml = vi.fn(async (url: string) => {
			const page = pages.get(url);
			if (page == null) throw new Error('unreachable');
			return await page();
		});
		return { ...(await setup(getHtml)), pages, getHtml };
	}

	test.each(["https://example.com/%E3%81%82?q=it's", SITE])(
		'相手のページにリンクがあれば印を付ける: %s',
		async (url) => {
			const { user, update, pages, verifiedLinks } = await setupLinks();
			pages.set(url, async () => linkTo(user));
			await update(fieldsOf(url, url));
			await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([url]));
		},
	);

	test('URL として解釈できない値は確認しない', async () => {
		const { update, getHtml, verifiedLinks } = await setupLinks();
		await update(fieldsOf('https://'));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(getHtml).not.toHaveBeenCalled();
		expect(await verifiedLinks()).toStrictEqual([]);
	});

	test('リンクの欄を送らない保存では、印を消さず、相手のページも取得しない', async () => {
		const { user, update, pages, getHtml, verifiedLinks } = await setupLinks();
		pages.set(SITE, async () => linkTo(user));
		await update(fieldsOf(SITE));
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([SITE]));
		getHtml.mockClear();

		await expect(update({ mutedWords: [['spam']], name: 'renamed' })).resolves.toMatchObject({
			verifiedLinks: [SITE],
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(getHtml).not.toHaveBeenCalled();
		expect(await verifiedLinks()).toStrictEqual([SITE]);
	});

	test('同じ値で保存し直すと、印を残したまま確認し直し、リンクが無くなっていたら消す', async () => {
		const { user, update, pages, verifiedLinks } = await setupLinks();
		pages.set(SITE, async () => linkTo(user));
		await update(fieldsOf(SITE));
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([SITE]));

		const page = Promise.withResolvers<string>();
		pages.set(SITE, () => page.promise);
		await expect(update(fieldsOf(SITE))).resolves.toMatchObject({ verifiedLinks: [SITE] });
		expect(await verifiedLinks()).toStrictEqual([SITE]);

		page.resolve('<a href="https://unrelated.example.test/">removed</a>');
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([]));
	});

	test('相手のページを読めなかったときは、今の印を保つ', async () => {
		const { user, update, pages, getHtml, verifiedLinks } = await setupLinks();
		pages.set(SITE, async () => linkTo(user));
		await update(fieldsOf(SITE));
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([SITE]));

		pages.delete(SITE);
		getHtml.mockClear();
		await update(fieldsOf(SITE, OTHER));
		await vi.waitFor(() => expect(getHtml).toHaveBeenCalledTimes(2));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await verifiedLinks()).toStrictEqual([SITE]);
	});

	test('欄から外した URL の印はすぐ消し、新しい URL は確認できるまで印を付けない', async () => {
		const { user, update, pages, verifiedLinks } = await setupLinks();
		pages.set(SITE, async () => linkTo(user));
		await update(fieldsOf(SITE));
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([SITE]));

		const page = Promise.withResolvers<string>();
		pages.set(OTHER, () => page.promise);
		await expect(update(fieldsOf(OTHER))).resolves.toMatchObject({ verifiedLinks: [] });
		page.resolve(linkTo(user));
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([OTHER]));
	});

	test.each([
		['欄を別の値に変えた', fieldsOf(OTHER), []],
		['同じ値で保存し直した', fieldsOf(SITE), []],
	])('確認中に%sとき、古い確認の結果で上書きしない', async (_, nextFields, expected) => {
		const { user, update, pages, getHtml, verifiedLinks } = await setupLinks();
		const stalePage = Promise.withResolvers<string>();
		pages.set(SITE, () => stalePage.promise);
		await update(fieldsOf(SITE));
		await vi.waitFor(() => expect(getHtml).toHaveBeenCalledTimes(1));

		pages.set(SITE, async () => 'no link');
		pages.set(OTHER, async () => 'no link');
		await update(nextFields);
		await vi.waitFor(() => expect(getHtml).toHaveBeenCalledTimes(2));

		stalePage.resolve(linkTo(user));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(await verifiedLinks()).toStrictEqual(expected);
	});

	test('同時に終わった複数の確認の結果を、互いに上書きしない', async () => {
		const { user, update, pages, verifiedLinks } = await setupLinks();
		const urls = Array.from({ length: 8 }, (_, i) => `https://site${i}.example.test/`);
		for (const url of urls) pages.set(url, async () => linkTo(user));
		await update(fieldsOf(...urls));
		await vi.waitFor(async () => expect((await verifiedLinks()).toSorted()).toStrictEqual(urls));
	});

	test('確認済みの印は Actor に載らないので、確認の結果では配送しない', async () => {
		const { user, update, person, pages, verifiedLinks, expectDeliveries } = await setupLinks();
		pages.set(SITE, async () => linkTo(user));
		await update(fieldsOf(SITE));
		await vi.waitFor(async () => expect(await verifiedLinks()).toStrictEqual([SITE]));
		await expectDeliveries(1);

		const verified = await person();
		await updateUserProfileInDatabase(runtime.db, user.id, { verifiedLinks: [] });
		expect(await person()).toStrictEqual(verified);
	});
});

describe('管理者によるプロフィールの変更の配送', () => {
	const images = [
		{ name: 'アイコン', column: 'avatarId', key: 'icon', unset: handleApiAdminUnsetUserAvatar },
		{ name: 'バナー', column: 'bannerId', key: 'image', unset: handleApiAdminUnsetUserBanner },
	] as const;

	test.each(images)('$name の解除を、キューが止まっていても届ける', async ({ column, key, unset }) => {
		const { user, deps, queue, update, person, expectDeliveries } = await setup();
		const moderator = await createLocalUser();
		await update({ [column]: await createImage(user) });
		await expectDeliveries(1);
		const before = await person();

		queue.rejects = true;
		await unset(deps, moderator, { userId: user.id });

		const after = await person();
		expect(after[key]).not.toEqual(before[key]);
		const deliveries = await expectDeliveries(1);
		expect(deliveries.map(({ to }) => to).sort()).toEqual([PERSONAL_INBOX, SHARED_INBOX]);
		for (const { content } of deliveries) {
			expect((JSON.parse(content) as { object: Record<string, unknown> }).object[key]).toEqual(after[key]);
		}

		await unset(deps, moderator, { userId: user.id });
		await expectDeliveries(0);
	});

	test.each(images)('リモートの利用者の$name の解除は、保存だけして届けない', async ({ column, unset }) => {
		const { deps } = await setup();
		const moderator = await createLocalUser();
		const id = genId();
		await createUserWithProfileAndPublickeyInDatabase(runtime.db, {
			user: {
				id,
				username: `remote${id}`,
				usernameLower: `remote${id}`,
				host: 'shared.example.test',
				uri: `https://shared.example.test/users/${id}`,
				inbox: `https://shared.example.test/users/${id}/inbox`,
			},
			profile: { userId: id },
		});
		await updateUserInDatabase(runtime.db, id, { [column]: await createImage(moderator) });

		await unset(deps, moderator, { userId: id });

		expect((await fetchUserByIdOrFailFromDatabase(runtime.db, id))[column]).toBeNull();
		expect(await countScheduledAccountUpdates(runtime.db, id)).toBe(0);
	});

	test('プロキシアカウントの説明は、変わったときだけ届ける', async () => {
		const { deps, queue } = await setup();
		const moderator = await createLocalUser();
		const update = async (params: { description?: string | null }) =>
			await handleApiAdminUpdateProxyAccount(deps, moderator, params);
		const description = `proxy ${genId()}`;

		queue.rejects = true;
		const proxy = await update({ description });
		expect(proxy.description).toBe(description);
		expect(await countScheduledAccountUpdates(runtime.db, proxy.id)).toBe(1);
		await clearAccountUpdates(runtime.db, proxy.id);

		await update({ description });
		await update({});
		expect(await countScheduledAccountUpdates(runtime.db, proxy.id)).toBe(0);
	});
});
