/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { watch, version as vueVersion } from 'vue';
import { compareVersions } from 'compare-versions';
import { version, lang, apiUrl, isSafeMode } from '@/shared/utility/config.js';
import { defaultLightTheme, defaultDarkTheme } from '@/shared/themes/default.js';
import { parseThemeJsonOrNull } from '@/shared/utility/theme.js';
import { storeBootloaderErrors } from '@/shared/utility/store-boot-errors.js';
import type { App } from 'vue';
import widgets from '@/widgets/index.js';
import directives from '@/directives/index.js';
import components from '@/components/index.js';
import { themeManager } from '@/theme.js';
import { isDeviceDarkmode } from '@/utility/is-device-darkmode.js';
import { i18n } from '@/i18n.js';
import { refreshCurrentAccount, login } from '@/accounts.js';
import { store } from '@/store.js';
import { fetchInstance, instance } from '@/instance.js';
import { updateDeviceKind } from '@/utility/device-kind.js';
import { reloadChannel } from '@/utility/unison-reload.js';
import { getUrlWithoutLoginId } from '@/features/auth/login-id.js';
import { getAccountFromId } from '@/features/user/get-account-from-id.js';
import { analytics, initAnalytics } from '@/analytics.js';
import { miLocalStorage } from '@/local-storage.js';
import { fetchCustomEmojis } from '@/features/custom-emoji/custom-emojis.js';
import { prefer } from '@/preferences.js';
import { $i } from '@/i.js';
import { launchPlugins } from '@/plugin.js';

/**
 * beforeEmojis は端末ストアの復元後、絵文字一覧の取得前に呼ぶ。
 * 画面の骨組みをここで読み込み始めると、絵文字の取得と並行できる。
 */
export async function common(app: App<Element>, prepareVue: () => Promise<void>, beforeEmojis?: () => void) {
	console.info(`Toneriko v${version}`);

	if (_DEV_) {
		console.warn('Development mode!!!');

		console.info(`vue ${vueVersion}`);

		window.addEventListener('error', (event) => {
			// ResizeObserver の通知が次のフレームへ持ち越されたことを知らせるだけで、処理は失われない (仕様上の通知)。
			if (event.message.startsWith('ResizeObserver loop')) return;
			console.error(event);
		});

		window.addEventListener('unhandledrejection', (event) => {
			console.error(event);
		});
	}

	let isClientUpdated = false;

	//#region クライアントが更新されたかチェック
	const lastVersion = miLocalStorage.getItem('lastVersion');
	if (lastVersion !== version) {
		miLocalStorage.setItem('lastVersion', version);

		try {
			// version 形式が不正な場合は比較できないため、更新状態を変更しない。
			if (lastVersion != null && compareVersions(version, lastVersion) === 1) {
				isClientUpdated = true;
			}
		} catch {
			/* empty */
		}
	}
	//#endregion

	//#region 言語の検出と翻訳の取得
	storeBootloaderErrors({ ...i18n.ts._bootErrors, reload: i18n.ts.reload });

	if (import.meta.hot) {
		import.meta.hot.on('locale-update', async (updatedLang: string) => {
			console.info(`Locale updated: ${updatedLang}`);
			if (updatedLang === lang) {
				await new Promise((resolve) => {
					window.setTimeout(resolve, 500);
				});
				// 再読み込み前にキャッシュ済みの翻訳を置き換える。`no-store` ではブラウザキャッシュに古い応答が残る。
				await window
					.fetch(`/assets/locales/${lang}.${version}.json`, { cache: 'reload' })
					.then(async (res) => res.status === 200 && (await res.text()));
				window.location.reload();
			}
		});
	}
	//#endregion

	// タッチデバイスでCSSの:hoverを機能させる
	window.document.addEventListener('touchend', () => {}, { passive: true });

	if (window.location.hash === '#pswp') {
		window.history.replaceState(null, '', window.location.href.replace('#pswp', ''));
	}

	reloadChannel.addEventListener('message', (ev: MessageEvent<string | null>) => {
		if (ev.data !== null) {
			window.location.href = ev.data;
		} else {
			window.location.reload();
		}
	});

	//#region lang 属性の設定
	const html = window.document.documentElement;
	html.setAttribute('lang', lang);
	//#endregion

	await store.$persistReady;

	const fetchInstanceMetaPromise = fetchInstance();

	fetchInstanceMetaPromise.then(() => {
		miLocalStorage.setItem('v', instance.version);
	});

	//#region loginId
	const params = new URLSearchParams(window.location.search);
	const loginId = params.get('loginId');

	if (loginId) {
		const target = getUrlWithoutLoginId(window.location.href);

		if (!$i || $i.id !== loginId) {
			const account = await getAccountFromId(loginId);
			if (account) {
				await login(account.token, target);
			}
		}

		window.history.replaceState({ misskey: 'loginId' }, '', target);
	}
	//#endregion

	//#region ダークモードの同期
	if (prefer.syncDeviceDarkMode) {
		store.set('darkMode', isDeviceDarkmode());
	}

	window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (mql) => {
		if (prefer.syncDeviceDarkMode) {
			store.set('darkMode', mql.matches);
		}
	});
	//#endregion

	if (!isSafeMode) {
		if (prefer.lightTheme == null) {
			const instanceLightTheme = parseThemeJsonOrNull(instance.defaultLightTheme);
			if (instanceLightTheme != null) {
				prefer.commit('lightTheme', instanceLightTheme);
			}
		}
		if (prefer.darkTheme == null) {
			const instanceDarkTheme = parseThemeJsonOrNull(instance.defaultDarkTheme);
			if (instanceDarkTheme != null) {
				prefer.commit('darkTheme', instanceDarkTheme);
			}
		}
	}

	// 端末のダークモードと保存済みのサーバーテーマを反映してから監視を開始する。
	// see: https://github.com/misskey-dev/misskey/issues/16562
	watch(
		() => store.darkMode,
		(darkMode) => {
			const theme = (() => {
				if (darkMode) {
					return isSafeMode ? defaultDarkTheme : (prefer.darkTheme ?? defaultDarkTheme);
				}
				return isSafeMode ? defaultLightTheme : (prefer.lightTheme ?? defaultLightTheme);
			})();

			themeManager.updateTheme(theme);
		},
		{ immediate: true },
	);

	window.document.documentElement.dataset['colorScheme'] = store.darkMode ? 'dark' : 'light';

	if (!isSafeMode) {
		watch(
			() => prefer.darkTheme,
			(theme) => {
				if (store.darkMode) {
					themeManager.updateTheme(theme ?? defaultDarkTheme);
				}
			},
		);

		watch(
			() => prefer.lightTheme,
			(theme) => {
				if (!store.darkMode) {
					themeManager.updateTheme(theme ?? defaultLightTheme);
				}
			},
		);
	}

	watch(
		() => prefer.overridedDeviceKind,
		(kind) => {
			updateDeviceKind(kind);
		},
		{ immediate: true },
	);

	watch(
		() => prefer.useBlurEffectForModal,
		(v) => {
			window.document.documentElement.style.setProperty('--MI-modalBgFilter', v ? 'blur(4px)' : 'none');
		},
		{ immediate: true },
	);

	watch(
		() => prefer.useBlurEffect,
		(v) => {
			if (v) {
				window.document.documentElement.style.removeProperty('--MI-blur');
			} else {
				window.document.documentElement.style.setProperty('--MI-blur', 'none');
			}
		},
		{ immediate: true },
	);

	// visibilitychange リスナーは再取得のたびに追加しない。
	if (prefer.keepScreenOn && 'wakeLock' in navigator) {
		let wakeLock: WakeLockSentinel | null = null;
		let requestingWakeLock = false;
		let waitingForActivation = false;

		const requestWakeLock = async (): Promise<void> => {
			if (wakeLock != null || requestingWakeLock || window.document.visibilityState !== 'visible') {
				return;
			}
			requestingWakeLock = true;
			try {
				wakeLock = await navigator.wakeLock.request('screen');
				wakeLock.addEventListener(
					'release',
					() => {
						wakeLock = null;
					},
					{ once: true },
				);
			} catch {
				if (waitingForActivation) {
					return;
				}
				waitingForActivation = true;
				// WebKit系ではユーザー操作後でないと要求できない場合がある。
				window.document.addEventListener(
					'click',
					() => {
						waitingForActivation = false;
						void requestWakeLock();
					},
					{ once: true },
				);
			} finally {
				requestingWakeLock = false;
			}
		};

		window.document.addEventListener('visibilitychange', () => {
			if (window.document.visibilityState === 'visible') {
				void requestWakeLock();
			}
		});
		void requestWakeLock();
	}

	if (prefer.makeEveryTextElementsSelectable) {
		window.document.documentElement.classList.add('forceSelectableAll');
	}

	//#region ユーザー情報の取得
	let accountRefreshed: Promise<void> = Promise.resolve();
	if ($i?.token) {
		if (_DEV_) {
			console.log('account cache found. refreshing...');
		}

		accountRefreshed = refreshCurrentAccount();
	}
	//#endregion

	beforeEmojis?.();

	try {
		await fetchCustomEmojis();
	} catch {
		/* empty */
	}

	fetchInstanceMetaPromise.then(async () => {
		await initAnalytics(instance);

		if ($i) {
			analytics.identify($i.id);
		}

		analytics.page({
			path: window.location.pathname,
		});
	});

	await prepareVue();

	if (_DEV_) {
		app.config.performance = true;
	}

	widgets(app);
	directives(app);
	components(app);

	// https://github.com/misskey-dev/misskey/pull/8575#issuecomment-1114239210
	// 複数回初期化されても mount 先を一つにする。
	const rootEl = ((): HTMLElement => {
		const MISSKEY_MOUNT_DIV_ID = 'misskey_app';

		const currentRoot = window.document.getElementById(MISSKEY_MOUNT_DIV_ID);

		if (currentRoot) {
			console.warn('multiple import detected');
			return currentRoot;
		}

		const root = window.document.createElement('div');
		root.id = MISSKEY_MOUNT_DIV_ID;
		window.document.body.appendChild(root);
		return root;
	})();

	if (instance.telemetryForFrontend) {
		try {
			const { initializeFrontendTelemetry } = await import('@/boot/telemetry.js');
			initializeFrontendTelemetry(instance.telemetryForFrontend, app, version, apiUrl);
		} catch (error) {
			console.error('Failed to initialize frontend OpenTelemetry; continuing without telemetry.', error);
		}
	}

	try {
		await launchPlugins();
	} catch (error) {
		console.error('Failed to launch plugins:', error);
	}

	app.mount(rootEl);

	window.onerror = null;
	window.onunhandledrejection = null;

	removeSplash();

	//#region Self-XSS 対策メッセージ
	if (!_DEV_) {
		console.log(
			`%c${i18n.ts._selfXssPrevention.warning}`,
			'color: #f00; background-color: #ff0; font-size: 36px; padding: 4px;',
		);
		console.log(
			`%c${i18n.ts._selfXssPrevention.title}`,
			'color: #f00; font-weight: 900; font-family: "Hiragino Sans W9", "Hiragino Kaku Gothic ProN", sans-serif; font-size: 24px;',
		);
		console.log(`%c${i18n.ts._selfXssPrevention.description1}`, 'font-size: 16px; font-weight: 700;');
		console.log(
			`%c${i18n.ts._selfXssPrevention.description2}`,
			'font-size: 16px;',
			'font-size: 20px; font-weight: 700; color: #f00;',
		);
		console.log(
			i18n.tsx._selfXssPrevention.description3({ link: 'https://misskey-hub.net/docs/for-users/resources/self-xss/' }),
		);
	}
	//#endregion

	return {
		isClientUpdated,
		/** 自分の情報を取り直すと解決する。失敗したときも、手元の情報のまま解決する。 */
		accountRefreshed,
		lastVersion,
		app,
	};
}

function removeSplash() {
	const splash = window.document.getElementById('splash');
	if (splash) {
		splash.style.opacity = '0';
		splash.style.pointerEvents = 'none';

		// transitionend が発火しない場合にもスプラッシュを除去する。
		window.setTimeout(() => {
			splash.remove();
		}, 1000);
	}
}
