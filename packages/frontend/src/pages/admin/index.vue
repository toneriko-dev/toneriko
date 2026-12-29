<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div ref="el" class="hiyeyicy" :class="{ wide: !narrow }">
	<!-- 一覧は右に置くが、選んでから中身へ進む順になるよう、中身より先に書く -->
	<nav v-if="showNav" class="nav" :aria-label="i18n.ts.controlPanel">
		<div :class="{ '_spacer _columnText': narrow }">
			<div class="lxpfedzu _gaps">
				<div class="banner">
					<img :src="instance.iconUrl || '/client-assets/toneriko-icon.svg'" alt="" class="icon"/>
				</div>

				<div class="_gaps_s">
					<MkInfo v-if="thereIsUnresolvedAbuseReport" warn>{{ i18n.ts.thereIsUnresolvedAbuseReportWarning }} <MkA to="/admin/abuses" class="_link _hitArea">{{ i18n.ts.check }}</MkA></MkInfo>
					<MkInfo v-if="noMaintainerInformation" warn>{{ i18n.ts.noMaintainerInformationWarning }} <MkA to="/admin/settings" class="_link _hitArea">{{ i18n.ts.configure }}</MkA></MkInfo>
					<MkInfo v-if="noInquiryUrl" warn>{{ i18n.ts.noInquiryUrlWarning }} <MkA to="/admin/settings" class="_link _hitArea">{{ i18n.ts.configure }}</MkA></MkInfo>
					<MkInfo v-if="noBotProtection" warn>{{ i18n.ts.noBotProtectionWarning }} <MkA to="/admin/security" class="_link _hitArea">{{ i18n.ts.configure }}</MkA></MkInfo>
					<MkInfo v-if="noEmailServer" warn>{{ i18n.ts.noEmailServerWarning }} <MkA to="/admin/email-settings" class="_link _hitArea">{{ i18n.ts.configure }}</MkA></MkInfo>
				</div>

				<MkSuperMenu :def="menuDef" :searchIndex="searchIndex" :grid="compact"></MkSuperMenu>
			</div>
		</div>
	</nav>
	<div v-if="!narrow || childSelected" class="main">
		<MkA v-if="!showNav" to="/admin" class="backLink"><i class="ti ti-arrow-left" aria-hidden="true"></i> {{ i18n.ts.controlPanel }}</MkA>
		<div class="content _pageContainer">
			<NestedRouterView/>
		</div>
	</div>
</div>
</template>

<script lang="ts" setup>
import { onActivated, onMounted, onUnmounted, provide, watch, ref, computed } from 'vue';
import type { SuperMenuDef } from '@/features/search/components/MkSuperMenu.vue';
import type { PageMetadata } from '@/page.js';
import { i18n } from '@/i18n.js';
import MkSuperMenu from '@/features/search/components/MkSuperMenu.vue';
import MkInfo from '@/components/display/MkInfo.vue';
import { instance } from '@/instance.js';
import { lookup } from '@/features/search/lookup.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { lookupUser, lookupUserByEmail, lookupFile } from '@/features/admin-tool/admin-lookup.js';
import { definePage, provideMetadataReceiver, provideReactiveMetadata } from '@/page.js';
import { useRouter } from '@/composables/useRouter.js';
import { genSearchIndexes } from '@/features/search/inapp-search.js';
import { canPlaceSideList, getRem } from '@/utility/shell-layout.js';

const searchIndex = await import('search-index:admin').then(({ searchIndexes }) => genSearchIndexes(searchIndexes));

const isEmpty = (x: string | null) => x == null || x === '';

const router = useRouter();

const indexInfo = {
	title: i18n.ts.controlPanel,
	icon: 'ti ti-settings',
	hideHeader: true,
	// 右の列は管理の一覧が使う
	needWideArea: true,
};

provide('shouldOmitHeaderTitle', false);

const INFO = ref<PageMetadata>(indexInfo);
const childInfo = ref<null | PageMetadata>(null);
// 一覧を右に並べられず、一覧と中身を別の画面に分ける幅か
const narrow = ref(false);
const view = ref(null);
const el = ref<HTMLDivElement | null>(null);
const pageProps = ref({});
const noMaintainerInformation = computed(() => isEmpty(instance.maintainerName) || isEmpty(instance.maintainerEmail));
const noBotProtection = computed(
	() =>
		!instance.disableRegistration &&
		!instance.enableHcaptcha &&
		!instance.enableRecaptcha &&
		!instance.enableTurnstile &&
		!instance.enableCap,
);
const noEmailServer = computed(() => !instance.enableEmail);
const noInquiryUrl = computed(() => isEmpty(instance.inquiryUrl));
const thereIsUnresolvedAbuseReport = ref(false);
const currentPage = computed(() => router.currentRef.value.child);
const childSelected = computed(() => currentPage.value?.route.name != null);

misskeyApi('admin/abuse-user-reports', {
	state: 'unresolved',
	limit: 1,
}).then((reports) => {
	if (reports.length > 0) {
		thereIsUnresolvedAbuseReport.value = true;
	}
});

// 一覧を縦の行ではなく、アイコンの格子で並べる幅か
const compact = ref(false);
const COMPACT_THRESHOLD = 500;
// 中身を選んでいなければ、必ず一覧を出す。広い表の画面では一覧を出さず、右の列まで中身に使う
const showNav = computed(() => !childSelected.value || (!narrow.value && childInfo.value?.needWideArea !== true));

function updateWidth(width: number) {
	narrow.value = !canPlaceSideList(width, getRem());
	compact.value = width < COMPACT_THRESHOLD;
	onListOnly();
}

/** 一覧だけを開いている間は、前の中身の情報を捨て、中身を並べられる幅なら初めの項目を開く。 */
function onListOnly() {
	if (router.currentRef.value.route.path !== '/admin' || childSelected.value) {
		return;
	}
	childInfo.value = null;
	if (!narrow.value) {
		router.replace('/admin/overview');
	}
}

const ro = new ResizeObserver((entries, observer) => {
	const borderBox = entries[0]?.borderBoxSize[0];
	if (borderBox == null) {
		return;
	}
	updateWidth(borderBox.inlineSize);
});

const menuDef = computed<SuperMenuDef[]>(() => [
	{
		title: i18n.ts.quickAction,
		items: [
			{
				type: 'button',
				icon: 'ti ti-world-search',
				text: i18n.ts.lookup,
				action: adminLookup,
			},
			...(instance.disableRegistration
				? [
						{
							type: 'button' as const,
							icon: 'ti ti-user-plus',
							text: i18n.ts.createInviteCode,
							action: invite,
						},
					]
				: []),
		],
	},
	{
		title: i18n.ts.administration,
		items: [
			{
				icon: 'ti ti-dashboard',
				text: i18n.ts.dashboard,
				to: '/admin/overview',
				active: currentPage.value?.route.name === 'overview',
			},
			{
				icon: 'ti ti-users',
				text: i18n.ts.users,
				to: '/admin/users',
				active: currentPage.value?.route.name === 'users',
			},
			{
				icon: 'ti ti-user-plus',
				text: i18n.ts.invite,
				to: '/admin/invites',
				active: currentPage.value?.route.name === 'invites',
			},
			{
				icon: 'ti ti-badges',
				text: i18n.ts.roles,
				to: '/admin/roles',
				active: currentPage.value?.route.name === 'roles',
			},
			{
				icon: 'ti ti-icons',
				text: i18n.ts.customEmojis,
				to: '/admin/emojis',
				active: currentPage.value?.route.name === 'emojis',
			},
			{
				icon: 'ti ti-sparkles',
				text: i18n.ts.avatarDecorations,
				to: '/admin/avatar-decorations',
				active: currentPage.value?.route.name === 'avatarDecorations',
			},
			{
				icon: 'ti ti-whirl',
				text: i18n.ts.federation,
				to: '/admin/federation',
				active: currentPage.value?.route.name === 'federation',
			},
			{
				icon: 'ti ti-clock-play',
				text: i18n.ts.federationJobs,
				to: '/admin/federation-job-queue',
				active: currentPage.value?.route.name === 'federationJobQueue',
			},
			{
				icon: 'ti ti-clock-play',
				text: i18n.ts.jobQueue,
				to: '/admin/job-queue',
				active: currentPage.value?.route.name === 'jobQueue',
			},
			{
				icon: 'ti ti-cloud',
				text: i18n.ts.files,
				to: '/admin/files',
				active: currentPage.value?.route.name === 'files',
			},
			{
				icon: 'ti ti-speakerphone',
				text: i18n.ts.announcements,
				to: '/admin/announcements',
				active: currentPage.value?.route.name === 'announcements',
			},
			{
				icon: 'ti ti-ad',
				text: i18n.ts.ads,
				to: '/admin/ads',
				active: currentPage.value?.route.name === 'ads',
			},
			{
				icon: 'ti ti-exclamation-circle',
				text: i18n.ts.abuseReports,
				to: '/admin/abuses',
				active: currentPage.value?.route.name === 'abuses',
			},
			{
				icon: 'ti ti-list-search',
				text: i18n.ts.moderationLogs,
				to: '/admin/modlog',
				active: currentPage.value?.route.name === 'modlog',
			},
		],
	},
	{
		title: i18n.ts.settings,
		items: [
			{
				icon: 'ti ti-settings',
				text: i18n.ts.general,
				to: '/admin/settings',
				active: currentPage.value?.route.name === 'settings',
			},
			{
				icon: 'ti ti-paint',
				text: i18n.ts.branding,
				to: '/admin/branding',
				active: currentPage.value?.route.name === 'branding',
			},
			{
				icon: 'ti ti-shield',
				text: i18n.ts.moderation,
				to: '/admin/moderation',
				active: currentPage.value?.route.name === 'moderation',
			},
			{
				icon: 'ti ti-mail',
				text: i18n.ts.emailServer,
				to: '/admin/email-settings',
				active: currentPage.value?.route.name === 'email-settings',
			},
			{
				icon: 'ti ti-cloud',
				text: i18n.ts.objectStorage,
				to: '/admin/object-storage',
				active: currentPage.value?.route.name === 'object-storage',
			},
			{
				icon: 'ti ti-lock',
				text: i18n.ts.security,
				to: '/admin/security',
				active: currentPage.value?.route.name === 'security',
			},
			{
				icon: 'ti ti-planet',
				text: i18n.ts.relays,
				to: '/admin/relays',
				active: currentPage.value?.route.name === 'relays',
			},
			{
				icon: 'ti ti-link',
				text: i18n.ts.externalServices,
				to: '/admin/external-services',
				active: currentPage.value?.route.name === 'external-services',
			},
			{
				icon: 'ti ti-webhook',
				text: 'Webhook',
				to: '/admin/system-webhook',
				active: currentPage.value?.route.name === 'system-webhook',
			},
			{
				icon: 'ti ti-bolt',
				text: i18n.ts.performance,
				to: '/admin/performance',
				active: currentPage.value?.route.name === 'performance',
			},
		],
	},
	{
		title: i18n.ts.info,
		items: [
			{
				icon: 'ti ti-database',
				text: i18n.ts.database,
				to: '/admin/database',
				active: currentPage.value?.route.name === 'database',
			},
		],
	},
]);

onMounted(() => {
	if (el.value != null) {
		ro.observe(el.value);
		updateWidth(el.value.offsetWidth);
	}
});

onActivated(() => {
	if (el.value != null) {
		updateWidth(el.value.offsetWidth);
	}
});

onUnmounted(() => {
	ro.disconnect();
});

watch(router.currentRef, onListOnly);

provideMetadataReceiver((metadataGetter) => {
	const info = metadataGetter();
	if (info == null) {
		childInfo.value = null;
	} else {
		childInfo.value = info;
	}
});
provideReactiveMetadata(INFO);

function invite() {
	misskeyApi('admin/invite/create')
		.then((x) => {
			const invite = x[0];
			if (invite == null) {
				return;
			}
			os.alert({
				type: 'info',
				text: invite.code,
			});
		})
		.catch((err: unknown) => {
			void os.alertApiError(err, { endpoint: 'admin/invite/create' });
		});
}

function adminLookup(ev: PointerEvent) {
	os.popupMenu(
		[
			{
				text: i18n.ts.user,
				icon: 'ti ti-user',
				action: () => {
					lookupUser();
				},
			},
			{
				text: `${i18n.ts.user} (${i18n.ts.email})`,
				icon: 'ti ti-user',
				action: () => {
					lookupUserByEmail();
				},
			},
			{
				text: i18n.ts.file,
				icon: 'ti ti-cloud',
				action: () => {
					lookupFile();
				},
			},
			{
				text: i18n.ts.lookup,
				icon: 'ti ti-world-search',
				action: () => {
					lookup();
				},
			},
		],
		ev.currentTarget ?? ev.target,
	);
}

const headerActions = computed(() => []);

const headerTabs = computed(() => []);

definePage(() => INFO.value);
</script>

<style lang="scss" scoped>
.hiyeyicy {
	height: 100%;

	> .main {
		display: flex;
		flex-direction: column;
		height: 100%;

		> .content {
			flex: 1;
			min-height: 0;
		}
	}

	.backLink {
		display: inline-flex;
		align-items: center;
		gap: var(--MI-gap-half);
		min-height: var(--MI-height-touch);
		padding-left: var(--MI-header-start, var(--MI-gap-one));
		font-size: var(--MI-size-small);
	}

	&.wide {
		display: flex;

		> .main {
			order: 1;
			flex: 1;
			min-width: 0;
		}

		> .nav {
			order: 2;
			flex: 0 1 var(--MI-column-aside);
			min-width: 0;
			height: 100cqh;
			box-sizing: border-box;
			padding: var(--MI-gap-title) 0;
			overflow: auto;
			overscroll-behavior: contain;
		}

		/* 一覧を中央の列のすぐ右に置く。広い画面で余った幅は一覧の右に残す。 */
		> .nav + .main {
			flex: 0 1 calc(var(--MI-column-main) + var(--MI-column-start, var(--MI-gap-column)) + var(--MI-gap-column));
		}
	}

	> .nav {
		.lxpfedzu {
			> .banner {
				margin: 0 var(--MI-gap-one);

				> .icon {
					display: block;
					margin: auto;
					height: 42px;
					border-radius: var(--MI-corner);
				}
			}
		}
	}
}
</style>
