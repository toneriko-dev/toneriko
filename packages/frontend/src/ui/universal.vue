<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="[$style.root, { '_forceShrinkSpacer': deviceKind === 'smartphone', [$style.withNav]: !layout.mobile, [$style.compactNav]: navCollapsed, [$style.tight]: layout.compactNav, [$style.withAside]: layout.aside }]">
	<XTitlebar v-if="prefer.showTitlebar" style="flex-shrink: 0;"/>

	<div :class="$style.nonTitlebarArea">
		<XSidebar v-if="!layout.mobile" :class="$style.sidebar" :forceIconOnly="layout.compactNav" :showWidgetButton="!showWidgetsSide" @widgetButtonClick="widgetsShowing = true"/>

		<div :class="[$style.contents, { [$style.column]: showWidgetsSide }]" @contextmenu.stop="onContextmenu">
			<div>
				<XReloadSuggestion v-if="shouldSuggestReload"/>
				<XPreferenceRestore v-if="shouldSuggestRestoreBackup"/>
				<XThemePreviewing v-if="isThemePreviewMode"/>
				<XAnnouncements v-if="$i"/>
				<XStatusBars :class="$style.statusbars"/>
			</div>
			<StackingRouterView v-if="prefer['experimental.stackingRouterView']" :class="$style.content"/>
			<RouterView v-else :class="$style.content"/>
			<XMobileFooterMenu v-if="layout.mobile" ref="navFooter" v-model:drawerMenuShowing="drawerMenuShowing" v-model:widgetsShowing="widgetsShowing"/>
		</div>

		<div v-if="showWidgetsSide" :class="$style.widgets">
			<XWidgets :class="$style.widgetsInner"/>
		</div>
	</div>

	<XCommon v-model:drawerMenuShowing="drawerMenuShowing" v-model:widgetsShowing="widgetsShowing">
		<template #drawerMenu>
			<XSidebar style="height: 100%;" :asDrawer="true" :showWidgetButton="false"/>
		</template>
	</XCommon>
</div>
</template>

<script lang="ts" setup>
import { defineAsyncComponent, provide, onMounted, onUnmounted, computed, ref } from 'vue';
import { instanceName } from '@/shared/utility/config.js';
import { isLink } from '@/shared/utility/is-link.js';
import XCommon from './common/common.vue';
import type { PageMetadata } from '@/page.js';
import XMobileFooterMenu from '@/ui/common/mobile-footer-menu.vue';
import XPreferenceRestore from '@/ui/common/PreferenceRestore.vue';
import XReloadSuggestion from '@/ui/common/ReloadSuggestion.vue';
import XThemePreviewing from '@/ui/common/ThemePreviewing.vue';
import XTitlebar from '@/ui/common/titlebar.vue';
import XSidebar from '@/ui/common/navbar.vue';
import { isPreviewMode as isThemePreviewMode } from '@/theme.js';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';
import { provideMetadataReceiver, provideReactiveMetadata } from '@/page.js';
import { deviceKind } from '@/utility/device-kind.js';
import { miLocalStorage } from '@/local-storage.js';
import { mainRouter } from '@/router.js';
import { prefer } from '@/preferences.js';
import { store } from '@/store.js';
import { getRem, getShellLayout } from '@/utility/shell-layout.js';
import { shouldSuggestRestoreBackup } from '@/preferences/utility.js';
import { DI } from '@/di.js';
import { shouldSuggestReload } from '@/ui/common/reload-suggest.js';

const XWidgets = defineAsyncComponent(() => import('./common/widgets.vue'));
const XStatusBars = defineAsyncComponent(() => import('@/ui/common/statusbars.vue'));
const XAnnouncements = defineAsyncComponent(() => import('@/ui/common/announcements.vue'));

const isRoot = computed(() => mainRouter.currentRoute.value.name === 'index');

const windowWidth = ref(window.innerWidth);
function onResize() {
	windowWidth.value = window.innerWidth;
}
window.addEventListener('resize', onResize);

const layout = computed(() =>
	getShellLayout({
		width: windowWidth.value,
		rem: getRem(),
		navCollapsed: store.menuDisplay === 'sideIcon',
		// スマートフォンでは幅にかかわらず、中央の列だけの形を使う。
		smartphone: deviceKind === 'smartphone',
	}),
);
const navCollapsed = computed(() => layout.value.compactNav || store.menuDisplay === 'sideIcon');

const pageMetadata = ref<null | PageMetadata>(null);
// 右の列を自分で使う画面と、広い表の画面では、ウィジェットをメニューのボタンから開く。
const showWidgetsSide = computed(() => layout.value.aside && !pageMetadata.value?.needWideArea);
const widgetsShowing = ref(false);

provide(DI.router, mainRouter);
provideMetadataReceiver((metadataGetter) => {
	const info = metadataGetter();
	pageMetadata.value = info;
	if (pageMetadata.value) {
		if (isRoot.value && pageMetadata.value.title === instanceName) {
			window.document.title = pageMetadata.value.title;
		} else {
			window.document.title = `${pageMetadata.value.title} | ${instanceName}`;
		}
	}
});
provideReactiveMetadata(pageMetadata);

const drawerMenuShowing = ref(false);

function onRouteChange() {
	drawerMenuShowing.value = false;
}
mainRouter.on('change', onRouteChange);

onUnmounted(() => {
	window.removeEventListener('resize', onResize);
	mainRouter.off('change', onRouteChange);
});

if (window.innerWidth > 1024) {
	const tempUi = miLocalStorage.getItem('ui_temp');
	if (tempUi) {
		miLocalStorage.setItem('ui', tempUi);
		miLocalStorage.removeItem('ui_temp');
		window.location.reload();
	}
}

function onContextmenu(ev: PointerEvent) {
	if (isLink(ev.target as HTMLElement)) {
		return;
	}
	if (
		['INPUT', 'TEXTAREA', 'IMG', 'VIDEO', 'CANVAS'].includes((ev.target as HTMLElement).tagName) ||
		(ev.target as HTMLElement).attributes.getNamedItem('contenteditable') != null
	) {
		return;
	}
	if (window.getSelection()?.toString() !== '') {
		return;
	}
	const path = mainRouter.getCurrentFullPath();
	os.contextMenu(
		[
			{
				type: 'label',
				text: path,
			},
			{
				icon: 'ti ti-window-maximize',
				text: i18n.ts.openInWindow,
				action: () => {
					os.pageWindow(path);
				},
			},
		],
		ev,
	);
}
</script>

<style lang="scss" module>
.root {
	/* 並べる列の幅の合計。これを画面の中央に置き、左の列より外は左の列と同じ地にする。 */
	--shell-nav: 0px;
	--shell-gap: var(--MI-gap-column);
	--shell-aside: 0px;
	--shell-width: calc(var(--shell-nav) + var(--MI-column-main) + 2 * var(--shell-gap) + var(--shell-aside));

	height: 100dvh;
	overflow: clip;
	contain: strict;
	display: flex;
	flex-direction: column;
	background: var(--MI-surface-nav);

	&.withNav {
		--shell-nav: var(--MI-column-nav);

		/* 中央の列の左端。右の列の有無やスクロールバーでは動かない。重なる窓には渡さない。 */
		.contents {
			--MI-column-start: var(--shell-gap);
			--MI-column-start-outer: calc(var(--shell-gap) - var(--MI-gap-one));
			--MI-header-start: calc(var(--shell-gap) + var(--MI-column-main) - var(--MI-column-text));
			--MI-header-end: calc(var(--shell-gap) + var(--MI-column-main));
		}
	}

	&.withNav.compactNav {
		--shell-nav: var(--MI-column-nav-icon);
	}

	/* 幅が足りずに左の列をアイコンだけにしたときは、列の間も詰める。 */
	&.tight {
		--shell-gap: 1.75rem;
	}

	&.withAside {
		--shell-aside: var(--MI-column-aside);
	}
}

.nonTitlebarArea {
	display: flex;
	flex: 1;
	min-height: 0;
}

.sidebar {
	position: relative;
	z-index: 2;
	margin-left: max(0px, calc((100vw - var(--shell-width)) / 2));
}

.contents {
	display: flex;
	flex-direction: column;
	flex: 1;
	height: 100%;
	min-width: 0;
	background: var(--MI-surface-page);

	&.column {
		flex: 0 0 auto;
		width: calc(var(--MI-column-main) + 2 * var(--shell-gap));
	}
}

.content {
	flex: 1;
	min-height: 0;
}

.statusbars {
	position: sticky;
	top: 0;
	left: 0;
}

.widgets {
	flex: 1;
	min-width: 0;
	height: 100%;
	box-sizing: border-box;
	overflow: auto;
	padding: var(--MI-gap-one) 0 calc(var(--MI-gap-one) + env(safe-area-inset-bottom, 0px));
	background: var(--MI-surface-page);
}

.widgetsInner {
	width: var(--MI-column-aside);
}
</style>
