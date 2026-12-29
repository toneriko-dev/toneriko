<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :tabs="headerTabs" :actions="headerActions">
	<div ref="el" class="vvcocwet" :class="{ wide: !narrow }">
		<!-- 一覧は右に置くが、選んでから中身へ進む順になるよう、中身より先に書く -->
		<nav v-if="showNav && !narrow" class="nav" :aria-label="i18n.ts.settings">
			<MkSuperMenu :def="menuDef" :searchIndex="searchIndex"></MkSuperMenu>
		</nav>
		<div class="_spacer _columnText body">
			<div v-if="showSuggestionBanners && showNav" class="_gaps_s banners">
				<MkInfo v-if="emailNotConfigured" warn class="info">{{ i18n.ts.emailNotConfiguredWarning }} <MkA to="/settings/email" class="_link">{{ i18n.ts.configure }}</MkA></MkInfo>
				<MkInfo v-if="storagePersistenceSupported && !storagePersisted && store.showStoragePersistenceSuggestion" class="info">
					<div>{{ i18n.ts._settings.settingsPersistence_description1 }}</div>
					<div>{{ i18n.ts._settings.settingsPersistence_description2 }}</div>
					<div><button class="_textButton" @click="enableStoragePersistence">{{ i18n.ts.enable }}</button> | <button class="_textButton" @click="skipStoragePersistence">{{ i18n.ts.skip }}</button></div>
				</MkInfo>
				<MkInfo v-else-if="!store.enablePreferencesAutoCloudBackup && store.showPreferencesAutoCloudBackupSuggestion" class="info">
					<div>{{ i18n.ts._preferencesBackup.autoPreferencesBackupIsNotEnabledForThisDevice }}</div>
					<div><button class="_textButton" @click="enableAutoBackup">{{ i18n.ts.enable }}</button> | <button class="_textButton" @click="skipAutoBackup">{{ i18n.ts.skip }}</button></div>
				</MkInfo>
			</div>
			<nav v-if="showNav && narrow" class="nav" :aria-label="i18n.ts.settings">
				<MkSuperMenu :def="menuDef" :grid="compact" :searchIndex="searchIndex"></MkSuperMenu>
			</nav>
			<div v-if="!(narrow && currentPage?.route.name == null)" class="main">
				<MkA v-if="narrow" to="/settings" class="backLink"><i class="ti ti-arrow-left" aria-hidden="true"></i> {{ i18n.ts.settings }}</MkA>
				<div style="container-type: inline-size;">
					<NestedRouterView/>
				</div>
			</div>
		</div>
	</div>
</PageWithHeader>
</template>

<script setup lang="ts">
import { computed, onActivated, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue';
import type { PageMetadata } from '@/page.js';
import type { SuperMenuDef } from '@/features/search/components/MkSuperMenu.vue';
import { i18n } from '@/i18n.js';
import MkInfo from '@/components/display/MkInfo.vue';
import MkSuperMenu from '@/features/search/components/MkSuperMenu.vue';
import { $i } from '@/i.js';
import { clearCache } from '@/features/cache-management/clear-cache.js';
import { instance } from '@/instance.js';
import { definePage, provideMetadataReceiver, provideReactiveMetadata } from '@/page.js';
import * as os from '@/os.js';
import { useRouter } from '@/composables/useRouter.js';
import { enableAutoBackup, getPreferencesProfileMenu } from '@/preferences/utility.js';
import { store } from '@/store.js';
import { signout } from '@/signout.js';
import { genSearchIndexes } from '@/features/search/inapp-search.js';
import {
	enableStoragePersistence,
	getStoragePersistenceStatusRef,
	storagePersistenceSupported,
	skipStoragePersistence,
} from '@/utility/storage.js';
import { canPlaceSideList, getRem } from '@/utility/shell-layout.js';

const searchIndex = await import('search-index:settings').then(({ searchIndexes }) => genSearchIndexes(searchIndexes));

const storagePersisted = await getStoragePersistenceStatusRef();

const indexInfo = {
	title: i18n.ts.settings,
	icon: 'ti ti-settings',
	hideHeader: true,
	// 右の列は設定の一覧が使う
	needWideArea: true,
};
const INFO = ref<PageMetadata>(indexInfo);
const el = useTemplateRef('el');
const childInfo = ref<null | PageMetadata>(null);

const router = useRouter();

const COMPACT_THRESHOLD = 500;

// 一覧を右に並べられず、一覧と中身を別の画面に分ける幅か
const narrow = ref(false);
// 一覧を縦の行ではなく、アイコンの格子で並べる幅か
const compact = ref(false);

const currentPage = computed(() => router.currentRef.value.child);
const showNav = computed(() => !narrow.value || currentPage.value?.route.name == null);

function updateWidth(width: number) {
	narrow.value = !canPlaceSideList(width, getRem());
	compact.value = width < COMPACT_THRESHOLD;
}

const ro = new ResizeObserver((entries, observer) => {
	const borderBox = entries[0]?.borderBoxSize[0];
	if (borderBox == null) {
		return;
	}
	updateWidth(borderBox.inlineSize);
});

function skipAutoBackup() {
	store.set('showPreferencesAutoCloudBackupSuggestion', false);
}

const menuDef = computed<SuperMenuDef[]>(() => [
	{
		items: [
			{
				icon: 'ti ti-user',
				text: i18n.ts.profile,
				to: '/settings/profile',
				active: currentPage.value?.route.name === 'profile',
			},
			{
				icon: 'ti ti-lock-open',
				text: i18n.ts.privacy,
				to: '/settings/privacy',
				active: currentPage.value?.route.name === 'privacy',
			},
			{
				icon: 'ti ti-bell',
				text: i18n.ts.notifications,
				to: '/settings/notifications',
				active: currentPage.value?.route.name === 'notifications',
			},
			{
				icon: 'ti ti-mail',
				text: i18n.ts.email,
				to: '/settings/email',
				active: currentPage.value?.route.name === 'email',
			},
			{
				icon: 'ti ti-lock',
				text: i18n.ts.security,
				to: '/settings/security',
				active: currentPage.value?.route.name === 'security',
			},
		],
	},
	{
		items: [
			{
				icon: 'ti ti-adjustments',
				text: i18n.ts.preferences,
				to: '/settings/preferences',
				active: currentPage.value?.route.name === 'preferences',
			},
			{
				icon: 'ti ti-palette',
				text: i18n.ts.theme,
				to: '/settings/theme',
				active: currentPage.value?.route.name === 'theme',
			},
			{
				icon: 'ti ti-mood-happy',
				text: i18n.ts.emojiPalette,
				to: '/settings/emoji-palette',
				active: currentPage.value?.route.name === 'emoji-palette',
			},
			{
				icon: 'ti ti-music',
				text: i18n.ts.sounds,
				to: '/settings/sounds',
				active: currentPage.value?.route.name === 'sounds',
			},
			{
				icon: 'ti ti-plug',
				text: i18n.ts.plugins,
				to: '/settings/plugin',
				active: currentPage.value?.route.name === 'plugin',
			},
		],
	},
	{
		items: [
			{
				icon: 'ti ti-cloud',
				text: i18n.ts.drive,
				to: '/settings/drive',
				active: currentPage.value?.route.name === 'drive',
			},
			{
				icon: 'ti ti-ban',
				text: i18n.ts.muteAndBlock,
				to: '/settings/mute-block',
				active: currentPage.value?.route.name === 'mute-block',
			},
			{
				icon: 'ti ti-link',
				text: i18n.ts._settings.serviceConnection,
				to: '/settings/connect',
				active: currentPage.value?.route.name === 'connect',
			},
			{
				icon: 'ti ti-package',
				text: i18n.ts._settings.accountData,
				to: '/settings/account-data',
				active: currentPage.value?.route.name === 'account-data',
			},
			{
				icon: 'ti ti-dots',
				text: i18n.ts.other,
				to: '/settings/other',
				active: currentPage.value?.route.name === 'other',
			},
		],
	},
	{
		items: [
			{
				type: 'button',
				icon: 'ti ti-settings-2',
				text: i18n.ts.preferencesProfile,
				action: async (ev) => {
					os.popupMenu(getPreferencesProfileMenu(), ev.currentTarget ?? ev.target);
				},
			},
			{
				type: 'button',
				icon: 'ti ti-trash',
				text: i18n.ts.clearCache,
				action: async () => {
					await clearCache();
				},
			},
			{
				type: 'button',
				icon: 'ti ti-power',
				text: i18n.ts.logout,
				action: async () => {
					const { canceled } = await os.confirm({
						type: 'warning',
						title: i18n.ts.logoutConfirm,
						text: i18n.ts.logoutWillClearClientData,
					});
					if (canceled) {
						return;
					}
					signout();
				},
				danger: true,
			},
		],
	},
]);

onMounted(() => {
	if (el.value == null) {
		return;
	}

	ro.observe(el.value);

	updateWidth(el.value.offsetWidth);

	if (!narrow.value && currentPage.value?.route.name == null) {
		router.replace('/settings/profile');
	}
});

onActivated(() => {
	if (el.value == null) {
		return;
	}

	updateWidth(el.value.offsetWidth);

	if (!narrow.value && currentPage.value?.route.name == null) {
		router.replace('/settings/profile');
	}
});

onUnmounted(() => {
	ro.disconnect();
});

watch(router.currentRef, (to) => {
	if (to.route.name === 'settings' && to.child?.route.name == null && !narrow.value) {
		router.replace('/settings/profile');
	}
});

const emailNotConfigured = computed(() => $i && instance.enableEmail && ($i.email == null || !$i.emailVerified));

const showSuggestionBanners = computed(
	() =>
		emailNotConfigured.value ||
		(storagePersistenceSupported && !storagePersisted.value && store.showStoragePersistenceSuggestion) ||
		(!store.enablePreferencesAutoCloudBackup && store.showPreferencesAutoCloudBackupSuggestion),
);

provideMetadataReceiver((metadataGetter) => {
	const info = metadataGetter();
	if (info == null) {
		childInfo.value = null;
	} else {
		childInfo.value = info;
	}
});
provideReactiveMetadata(INFO);

const headerActions = computed(() => []);

const headerTabs = computed(() => []);

definePage(() => INFO.value);
</script>

<style lang="scss" scoped>
.vvcocwet {
	.banners {
		margin-bottom: var(--MI-gap-title);
	}

	.backLink {
		display: inline-flex;
		align-items: center;
		gap: var(--MI-gap-half);
		min-height: var(--MI-height-touch);
		font-size: var(--MI-size-small);
	}

	&.wide {
		display: flex;
		align-items: flex-start;

		> .body {
			order: 1;
			flex: 0 0 auto;
			margin-inline-end: 0;
		}

		> .nav {
			order: 2;
			position: sticky;
			top: var(--MI-stickyTop, 0px);
			flex: 0 1 var(--MI-column-aside);
			min-width: 0;
			max-height: calc(100cqh - var(--MI-stickyTop, 0px));
			box-sizing: border-box;
			margin-inline: var(--MI-gap-column) auto;
			padding: var(--MI-gap-title) 0;
			overflow: auto;
			overscroll-behavior: contain;
		}
	}
}
</style>
