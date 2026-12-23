/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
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
import { emoji } from '@/db/schema/emoji.js';
import { userKeypair } from '@/db/schema/user-keypair.js';
import { genId } from '@/misc/id/gen-id.js';
import type { MiLocalUser } from '@/models/User.js';
import { handleApiIUpdate, iUpdateParamDef, renderPerson } from '@/server/rest/account/account-update.js';
import { endpointMetas } from '@/server/rest/contracts/i.js';
import type { ContractErrors } from '@/server/rest/endpoint-contract.js';
import { ApiError } from '@/server/rest/error.js';
import { parseApiParams } from '@/server/rest/validation.js';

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
	// 並行するテストの終了時に、vi.fn の記録は全テスト分が消される。配列で持つ。
	const queue = { batches: [] as { data: DeliverJobData }[][], rejects: false };
	const addBulk = async (jobs: { data: DeliverJobData }[]) => {
		if (queue.rejects) throw new Error('queue unavailable');
		queue.batches.push(jobs);
		return [];
	};
	const deliveredObjects = () => queue.batches.map((jobs) => JSON.parse(jobs[0]!.data.content).object);
	const deps = {
		...runtime,
		httpRequestService: { ...runtime.httpRequestService, getHtml },
		deliverQueue: { addBulk } as unknown as RuntimeDependencies['deliverQueue'],
	};
	const update = async (params: UpdateParams) =>
		await handleApiIUpdate(deps, user, null, parseApiParams(iUpdateParamDef, params), errors);
	let marker = 0;
	return {
		user,
		deps,
		queue,
		deliveredObjects,
		update,
		person: async () =>
			await renderPerson(deps, (await fetchUserByIdOrFailFromDatabase(runtime.db, user.id)) as MiLocalUser),
		verifiedLinks: async () => (await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id)).verifiedLinks,
		/**
		 * 前回から後の保存で、フォロワーへの配送が count 回だけ行われたことを確かめ、その内容を返す。
		 * 配送は応答の後に行うので、必ず届く変更を続けて保存し、それが届くまで待ってから数える。
		 */
		expectDeliveries: async (count: number, markerKey: 'name' | 'location' = 'name') => {
			marker++;
			const value = `marker ${marker}`;
			await update({ [markerKey]: value });
			await vi.waitFor(
				() => {
					const renderedKey = markerKey === 'name' ? 'name' : 'vcard:Address';
					expect(deliveredObjects().map((object) => object[renderedKey])).toContain(value);
					expect(queue.batches.length).toBeGreaterThan(count);
				},
				{ timeout: 10_000 },
			);
			// 余分な配送が、目印の配送より後に届く場合も数える。
			await new Promise((resolve) => setTimeout(resolve, 100));
			const deliveries = queue.batches.splice(0);
			expect(deliveries).toHaveLength(count + 1);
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

			// 確かめる項目そのものを、配送待ちの目印に使わない。
			const markerKey = key === 'name' ? 'location' : 'name';

			const before = await person();
			await update({ [key]: next });
			const changesActor = JSON.stringify(before) !== JSON.stringify(await person());
			expect(changesActor).toBe(reaches === 'actor');
			await expectDeliveries(reaches === 'none' ? 0 : 1, markerKey);

			// 2 回目は同じ値の保存になる。
			await update({ [key]: next });
			await expectDeliveries(0, markerKey);
		},
	);

	test('公開の項目と非公開の項目を同時に変えると、異なる inbox ごとに 1 回だけ、最新の Actor を届ける', async () => {
		const { user, update, expectDeliveries } = await setup();

		await update({ location: 'Osaka', isBot: true, mutedWords: [['spam']], lang: 'ja-JP' });

		const [jobs] = await expectDeliveries(1);
		expect(jobs!.map(({ data }) => [data.to, data.isSharedInbox]).sort()).toEqual([
			[PERSONAL_INBOX, false],
			[SHARED_INBOX, true],
		]);
		for (const { data } of jobs!) {
			expect(data.user).toEqual({ id: user.id });
			expect(JSON.parse(data.content)).toMatchObject({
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
		const { user, deps, update, queue } = await setup();
		const name = `iupdate_${genId()}`;
		await runtime.db.insert(emoji).values({ id: genId(), name, originalUrl: 'https://example.test/e.png' });
		await updateUserInDatabase(runtime.db, user.id, { name: `:${name}:`, emojis: [name] });
		const person = await renderPerson(
			deps,
			(await fetchUserByIdOrFailFromDatabase(runtime.db, user.id)) as MiLocalUser,
		);
		expect(person['tag']).toMatchObject([{ type: 'Emoji', name: `:${name}:` }]);

		for (let i = 0; i < 5; i++) await update({ mutedWords: [[`spam${i}`]] });
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(queue.batches).toEqual([]);
	});

	test('同時に保存しても、最後に確定した内容を届け損なわない', async () => {
		const { user, update, deliveredObjects } = await setup();
		await Promise.all(['a', 'b', 'a', 'b', 'a', 'b'].map((location) => update({ location })));
		const saved = (await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id)).location;
		await vi.waitFor(() => {
			expect(deliveredObjects().map((object) => object['vcard:Address'])).toContain(saved);
		});
	});

	test('キューが受け取りを拒否しても、設定は保存して応答する', async () => {
		const { user, update, queue, expectDeliveries } = await setup();
		queue.rejects = true;

		await expect(update({ location: 'Nagoya' })).resolves.toMatchObject({ location: 'Nagoya' });
		expect((await fetchUserProfileByUserIdOrFailFromDatabase(runtime.db, user.id)).location).toBe('Nagoya');

		// 拒否された配送が終わるのを待ってから、キューを元に戻す。
		await new Promise((resolve) => setTimeout(resolve, 200));
		queue.rejects = false;
		await update({ location: 'Kyoto' });
		await expectDeliveries(1);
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
