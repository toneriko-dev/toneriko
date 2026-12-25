/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineAsyncComponent, ref } from 'vue';
import type * as Misskey from 'misskey-js';
import { apiUrl, host } from '@/shared/utility/config.js';
import type { MenuItem } from '@/types/menu.js';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';
import { popup, success, alert } from '@/os.js';
import { unisonReload, reloadChannel } from '@/utility/unison-reload.js';
import { disposePreferences, prefer } from '@/preferences.js';
import { store } from '@/store.js';
import { $i } from '@/i.js';
import type { AccountWithToken } from '@/i.js';
import { signout } from '@/signout.js';
import { updateUserQueries } from '@/query/streaming.js';
import { isAccountWithToken } from '@/features/auth/account-data.js';

const MkWaitingDialog = defineAsyncComponent(() => import('@/components/overlay/MkWaitingDialog.vue'));
const MkSigninDialog = defineAsyncComponent(() => import('@/features/auth/components/MkSigninDialog.vue'));
const MkSignupDialog = defineAsyncComponent(() => import('@/features/auth/components/MkSignupDialog.vue'));

export async function getAccounts(): Promise<
	{
		host: string;
		id: Misskey.entities.User['id'];
		username: Misskey.entities.User['username'];
		user?: Misskey.entities.MeDetailed | null;
		token: string | null;
	}[]
> {
	const tokens = store.accountTokens;
	const accountInfos = store.accountInfos;
	const accounts = prefer.accounts;
	return accounts.map(([host, user]) => {
		const accountInfo = accountInfos[host + '/' + user.id];
		return {
			host,
			id: user.id,
			username: user.username,
			...(accountInfo === undefined ? {} : { user: accountInfo }),
			token: tokens[host + '/' + user.id] ?? null,
		};
	});
}

async function addAccount(host: string, user: Misskey.entities.MeDetailed, token: AccountWithToken['token']) {
	const tokenSaved = store.set('accountTokens', { ...store.accountTokens, [host + '/' + user.id]: token });
	const infoSaved = store.set('accountInfos', { ...store.accountInfos, [host + '/' + user.id]: user });
	if (!prefer.accounts.some((x) => x[0] === host && x[1].id === user.id)) {
		prefer.commit('accounts', [...prefer.accounts, [host, { id: user.id, username: user.username }]]);
	}
	await Promise.all([tokenSaved, infoSaved]);
}

export async function removeAccount(host: string, id: AccountWithToken['id']) {
	const accountKey = host + '/' + id;
	const tokens = { ...store.accountTokens };
	delete tokens[accountKey];
	const tokenSaved = store.set('accountTokens', tokens);
	const accountInfos = { ...store.accountInfos };
	delete accountInfos[accountKey];
	const infoSaved = store.set('accountInfos', accountInfos);

	prefer.commit(
		'accounts',
		prefer.accounts.filter((x) => x[0] !== host || x[1].id !== id),
	);
	await Promise.all([tokenSaved, infoSaved]);
}

// 凍結・削除・トークン失効のように、アカウントがもう使えないと応答が明示した場合だけ使う。
// それ以外の 4xx (回数制限など) は一時的なことがあるので、保存済みの認証情報を消す理由にしない。
const isAccountDeleted = Symbol('isAccountDeleted');
const accountUnusableErrorIds = new Set([
	'a8c724b3-6e9c-4b46-b1a8-bc3ed6258370', // SUSPENDED
	'e5b3b9f0-2b8f-4b9f-9c1f-8c5c1b2e1b1a', // USER_IS_DELETED
	'b0a7f5f8-dc2f-4171-b91f-de88ad238e14', // AUTHENTICATION_FAILED
]);

type ApiErrorResponse = {
	error: {
		id: string;
		[key: string]: unknown;
	};
};

function fetchAccount(token: string, id?: string, forceShowDialog?: boolean): Promise<Misskey.entities.MeDetailed> {
	return new Promise((done, fail) => {
		window
			.fetch(`${apiUrl}/i`, {
				method: 'POST',
				body: '{}',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json',
				},
			})
			.then(
				(res) =>
					new Promise<Misskey.entities.MeDetailed | ApiErrorResponse>((done2, fail2) => {
						if (res.status >= 500 && res.status < 600) {
							// 5xx は reject とし、認証エラーなど 4xx は API 応答として処理する。
							return fail2(res);
						}
						res.json().then(done2, fail2);
					}),
			)
			.then(async (res) => {
				if ('error' in res) {
					if (res.error.id === 'a8c724b3-6e9c-4b46-b1a8-bc3ed6258370') {
						// SUSPENDED
						if (forceShowDialog || ($i && (token === $i.token || id === $i.id))) {
							// 機能の部品へ静的に依存しないよう、凍結を知らせるときにだけ読み込む。
							const { showSuspendedDialog } = await import('@/features/user/show-suspended-dialog.js');
							await showSuspendedDialog();
						}
					} else if (res.error.id === 'e5b3b9f0-2b8f-4b9f-9c1f-8c5c1b2e1b1a') {
						// USER_IS_DELETED
						if (forceShowDialog || ($i && (token === $i.token || id === $i.id))) {
							await alert({
								type: 'error',
								title: i18n.ts.accountDeleted,
								text: i18n.ts.accountDeletedDescription,
							});
						}
					} else if (res.error.id === 'b0a7f5f8-dc2f-4171-b91f-de88ad238e14') {
						// AUTHENTICATION_FAILED
						// トークンが無効化されていたりアカウントが削除されたりしている
						if (forceShowDialog || ($i && (token === $i.token || id === $i.id))) {
							await alert({
								type: 'error',
								title: i18n.ts.tokenRevoked,
								text: i18n.ts.tokenRevokedDescription,
							});
						}
					} else {
						await alert({
							type: 'error',
							title: i18n.ts.failedToFetchAccountInformation,
							text: JSON.stringify(res.error),
						});
					}

					fail(accountUnusableErrorIds.has(res.error.id) ? isAccountDeleted : res.error);
				} else {
					done(res);
				}
			})
			.catch(fail);
	});
}

function isSelectedAccount(id: string, token: string): boolean {
	const selected = miLocalStorage.getItemAsJson('account', isAccountWithToken);
	return selected?.id === id && selected.token === token;
}

/** 未読を持つ項目。サーバーは `i` の応答でだけ実際の値を返す。 */
export const unreadKeys = [
	'hasUnreadAnnouncement',
	'unreadAnnouncements',
	'hasUnreadChatMessages',
	'hasUnreadNotification',
	'unreadNotificationsCount',
	'hasPendingReceivedFollowRequest',
] as const satisfies (keyof Misskey.entities.MeDetailed)[];

/** 手元で項目を書き換えた順番。応答を待つ間に既読や新着で変わった項目を、古い応答で戻さないために使う。 */
let revision = 0;
const revisions = new Map<string, number>();

/** 呼んだ後に、手元で項目を書き換えたかを返す関数を作る。 */
export function watchAccountChange(): (key: keyof Misskey.entities.MeDetailed) => boolean {
	const started = revision;
	return (key) => (revisions.get(key) ?? 0) > started;
}

function updateCurrentAccount(accountData: Misskey.entities.MeDetailed) {
	if (!$i || !isSelectedAccount($i.id, $i.token)) {
		return;
	}
	const token = $i.token;
	for (const key of Object.keys($i)) {
		delete $i[key as keyof typeof $i];
	}
	for (const [key, value] of Object.entries(accountData)) {
		($i[key as keyof typeof accountData] as any) = value;
	}
	store.set('accountInfos', { ...store.accountInfos, [host + '/' + $i.id]: $i });
	$i.token = token;
	miLocalStorage.setItem('account', JSON.stringify($i));
	updateUserQueries($i.id, $i);
}

export function updateCurrentAccountPartial(accountData: Partial<Misskey.entities.MeDetailed>) {
	if (!$i || !isSelectedAccount($i.id, $i.token)) {
		return;
	}
	revision++;
	for (const [key, value] of Object.entries(accountData)) {
		($i[key as keyof typeof accountData] as any) = value;
		revisions.set(key, revision);
	}

	store.set('accountInfos', { ...store.accountInfos, [host + '/' + $i.id]: $i });

	miLocalStorage.setItem('account', JSON.stringify($i));
	updateUserQueries($i.id, { id: $i.id, ...accountData });
}

export async function refreshCurrentAccount() {
	if (!$i) {
		return;
	}
	const me = { id: $i.id, token: $i.token };
	const isChanged = watchAccountChange();
	return fetchAccount(me.token, me.id)
		.then((account) => {
			if ($i?.id !== me.id || $i.token !== me.token) return;
			const changed = unreadKeys.filter(isChanged).map((key) => [key, $i![key]]);
			updateCurrentAccount({ ...account, ...Object.fromEntries(changed) });
		})
		.catch(async (reason) => {
			if (reason === isAccountDeleted && isSelectedAccount(me.id, me.token)) {
				const remainingToken = Object.entries(store.accountTokens).find(([key]) => key !== host + '/' + me.id)?.[1];
				await removeAccount(host, me.id);
				if (remainingToken != null) {
					await login(remainingToken);
				} else {
					await signout();
				}
			}
		});
}

export async function login(token: AccountWithToken['token'], redirect?: string) {
	const showing = ref(true);
	const { dispose } = popup(
		MkWaitingDialog,
		{
			success: false,
			showing,
		},
		{
			closed: () => dispose(),
		},
	);

	const me = await fetchAccount(token, undefined, true).catch((reason) => {
		showing.value = false;
		throw reason;
	});

	try {
		await addAccount(host, me, token);
		await Promise.all([store.$persistFlush(), prefer.$preferencesFlush()]);
		miLocalStorage.setItem(
			'account',
			JSON.stringify({
				...me,
				token,
			}),
		);
		// 選択の保存が失敗した場合は旧所有者を使い続ける。成功後は同じタスク内で所有者を停止してから待つ。
		const storeDisposed = store.$persistDispose();
		const preferencesDisposed = disposePreferences();
		await Promise.all([storeDisposed, preferencesDisposed]);
	} catch (reason) {
		showing.value = false;
		throw reason;
	}

	if (redirect) {
		reloadChannel.postMessage(null);
		window.location.href = redirect;
		return;
	}

	await unisonReload();
}

export async function switchAccount(host: string, id: string) {
	const token = store.accountTokens[host + '/' + id];
	if (token) {
		await login(token);
	} else {
		const { dispose } = popup(
			MkSigninDialog,
			{},
			{
				done: async (res: Misskey.entities.SigninFlowResponse & { finished: true }) => {
					await store.set('accountTokens', { ...store.accountTokens, [host + '/' + res.id]: res.i });
					await login(res.i);
				},
				closed: () => {
					dispose();
				},
			},
		);
	}
}

export async function getAccountMenu(opts: {
	includeCurrentAccount?: boolean;
	withExtraOperation: boolean;
	active?: Misskey.entities.User['id'];
	onChoose?: (account: Misskey.entities.MeDetailed) => void;
}) {
	if ($i == null) {
		throw new Error('No current account');
	}
	const me = $i;

	const callback = opts.onChoose;

	function createItem(
		host: string,
		id: Misskey.entities.User['id'],
		username: Misskey.entities.User['username'],
		account: Misskey.entities.MeDetailed | null | undefined,
		token: string | null,
	): MenuItem {
		if (account) {
			return {
				type: 'user' as const,
				user: account,
				active: opts.active != null ? opts.active === id : false,
				action: async () => {
					if (callback) {
						callback(account);
					} else {
						switchAccount(host, id);
					}
				},
			};
		} else if (token != null) {
			return {
				type: 'button' as const,
				text: username,
				active: opts.active != null ? opts.active === id : false,
				action: async () => {
					if (callback) {
						fetchAccount(token, id).then((account) => {
							callback(account);
						});
					} else {
						switchAccount(host, id);
					}
				},
			};
		}
		// プロファイルにトークンや詳細情報がない場合は、ここでサインインを要求する。
		return {
			type: 'button' as const,
			text: username,
			active: opts.active != null ? opts.active === id : false,
			action: async () => {
				const { dispose } = popup(
					MkSigninDialog,
					{
						initialUsername: username,
					},
					{
						done: async (res: Misskey.entities.SigninFlowResponse & { finished: true }) => {
							await store.set('accountTokens', { ...store.accountTokens, [host + '/' + res.id]: res.i });

							if (callback) {
								fetchAccount(res.i, id).then((account) => {
									callback(account);
								});
							} else {
								switchAccount(host, id);
							}
						},
						closed: () => {
							dispose();
						},
					},
				);
			},
		};
	}

	const menuItems: MenuItem[] = [];

	const accountItems = (await getAccounts().then((accounts) => accounts.filter((x) => x.id !== me.id))).map((a) =>
		createItem(a.host, a.id, a.username, a.user, a.token),
	);

	if (opts.withExtraOperation) {
		menuItems.push(
			{
				type: 'link',
				text: i18n.ts.profile,
				to: `/@${$i.username}`,
				avatar: $i,
			},
			{
				type: 'divider',
			},
		);

		if (opts.includeCurrentAccount) {
			menuItems.push(createItem(host, $i.id, $i.username, $i, $i.token));
		}

		menuItems.push(...accountItems);

		menuItems.push(
			{
				type: 'parent',
				icon: 'ti ti-plus',
				text: i18n.ts.addAccount,
				children: [
					{
						text: i18n.ts.existingAccount,
						action: () => {
							getAccountWithSigninDialog().then((res) => {
								if (res != null) {
									success();
								}
							});
						},
					},
					{
						text: i18n.ts.createAccount,
						action: () => {
							getAccountWithSignupDialog().then((res) => {
								if (res != null) {
									switchAccount(host, res.id);
								}
							});
						},
					},
				],
			},
			{
				type: 'link',
				icon: 'ti ti-users',
				text: i18n.ts.manageAccounts,
				to: '/settings/accounts',
			},
		);
	} else {
		if (opts.includeCurrentAccount) {
			menuItems.push(createItem(host, $i.id, $i.username, $i, $i.token));
		}

		menuItems.push(...accountItems);
	}

	return menuItems;
}

export function getAccountWithSigninDialog(): Promise<{ id: string; token: string } | null> {
	return new Promise((resolve) => {
		const { dispose } = popup(
			MkSigninDialog,
			{},
			{
				done: async (res: Misskey.entities.SigninFlowResponse & { finished: true }) => {
					const user = await fetchAccount(res.i, res.id, true);
					await addAccount(host, user, res.i);
					resolve({ id: res.id, token: res.i });
				},
				cancelled: () => {
					resolve(null);
				},
				closed: () => {
					dispose();
				},
			},
		);
	});
}

export function getAccountWithSignupDialog(): Promise<{ id: string; token: string } | null> {
	return new Promise((resolve) => {
		const { dispose } = popup(
			MkSignupDialog,
			{},
			{
				done: async (res: Misskey.entities.SignupResponse) => {
					const { token, ...user } = res;
					await addAccount(host, user, token);
					resolve({ id: res.id, token });
				},
				cancelled: () => {
					resolve(null);
				},
				closed: () => {
					dispose();
				},
			},
		);
	});
}
