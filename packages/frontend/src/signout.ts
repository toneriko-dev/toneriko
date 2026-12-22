/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { encodePushSubscriptionKey } from '@/features/notification/encode-push-subscription-key.js';
import { apiUrl } from '@/shared/utility/config.js';
import { cloudBackup } from '@/preferences/utility.js';
import { store } from '@/store.js';
import { waiting } from '@/os.js';
import { unisonReload } from '@/utility/unison-reload.js';
import { clear } from '@/utility/idb-proxy.js';
import { $i } from '@/i.js';
import { queryClient } from '@/query/client.js';
import { disposePreferences } from '@/preferences.js';

export async function signout() {
	if (!$i) {
		return;
	}

	waiting();
	await Promise.all([store.$persistDispose(), disposePreferences()]);

	if (store.enablePreferencesAutoCloudBackup) {
		// バックアップは送れれば送るだけで、失敗 (トークン失効・通信の失敗・名前の無いプロファイル) でも
		// サインアウトは続ける。ここで止まると待機表示のまま画面が操作できず、再読込でも同じ失敗を繰り返す。
		await cloudBackup().catch(() => {});
	}

	localStorage.clear();
	queryClient.clear();

	const idbAbortController = new AbortController();
	const timeout = window.setTimeout(() => idbAbortController.abort(), 5000);

	const idbPromises = ['MisskeyClient'].map((name) => {
		const deletion = Promise.withResolvers<void>();
		const request = indexedDB.deleteDatabase(name);
		request.onsuccess = () => deletion.resolve();
		request.onerror = () => deletion.reject(request.error);
		request.onblocked = () => {
			if (idbAbortController.signal.aborted) deletion.reject(new Error('Operation aborted'));
		};
		return deletion.promise;
	});

	const timedOut = Promise.withResolvers<never>();
	const rejectTimeout = () => timedOut.reject(new Error('Operation timed out'));
	idbAbortController.signal.addEventListener('abort', rejectTimeout);
	try {
		await Promise.race([
			Promise.all([
				...idbPromises,
				// idb keyval-storeはidb-keyvalライブラリによる別管理
				clear(),
			]),
			timedOut.promise,
		]);
	} catch {
		// IndexedDB の削除失敗でもサインアウト処理を継続する。
	} finally {
		window.clearTimeout(timeout);
		idbAbortController.signal.removeEventListener('abort', rejectTimeout);
	}

	//#region Service Worker の登録解除
	try {
		if (navigator.serviceWorker.controller) {
			const registration = await navigator.serviceWorker.ready;
			const push = await registration.pushManager.getSubscription();
			if (push) {
				// Service Worker ごと解除するので、この購読に結び付いた全アカウントの登録を解除する。
				await window.fetch(`${apiUrl}/sw/unregister`, {
					method: 'POST',
					body: JSON.stringify({
						endpoint: push.endpoint,
						auth: encodePushSubscriptionKey(push.getKey('auth')),
						publickey: encodePushSubscriptionKey(push.getKey('p256dh')),
					}),
					headers: {
						'Content-Type': 'application/json',
					},
				});
			}
		}

		await navigator.serviceWorker.getRegistrations().then((registrations) => {
			return Promise.all(registrations.map((registration) => registration.unregister()));
		});
	} catch {
		// 登録解除の失敗ではサインアウトを止めない。
	}
	//#endregion

	await unisonReload('/');
}
