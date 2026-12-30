<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<component :is="prefer.enablePullToRefresh && pullToRefresh ? MkPullToRefresh : 'div'" :refresher="() => paginator.reload()" @contextmenu.prevent.stop="onContextmenu">
	<div>
		<MkPaginationControl v-if="props.withControl" class="_columnControl" :paginator="paginator" style="margin-bottom: 10px"/>

		<!-- :css="prefer.animation" にしたいけどバグる(おそらくvueのバグ) https://github.com/misskey-dev/misskey/issues/16078 -->
		<Transition
			:enterActiveClass="prefer.animation ? $style.transition_fade_enterActive : ''"
			:leaveActiveClass="prefer.animation ? $style.transition_fade_leaveActive : ''"
			:enterFromClass="prefer.animation ? $style.transition_fade_enterFrom : ''"
			:leaveToClass="prefer.animation ? $style.transition_fade_leaveTo : ''"
			v-bind="transitionProps"
		>
			<MkLoading v-if="paginator.fetching.value"/>

			<MkError v-else-if="paginator.error.value" :text="paginatorErrorText(paginator.errorCode.value)" @retry="paginator.init()"/>

			<div v-else-if="paginator.items.value.length === 0" key="_empty_">
				<slot name="empty"><MkResult type="empty"/></slot>
			</div>

			<div v-else key="_root_" class="_gaps">
				<div v-if="direction === 'up' || direction === 'both'" v-show="upButtonVisible">
					<MkPaginatorFailure v-if="!upButtonLoading" :failure="upFailure"/>
					<MkButton v-if="!upButtonLoading" v-appear="shouldEnableInfiniteScroll && !upFailure ? upButtonClick : null" :class="$style.more" primary rounded @click="upButtonClick">
						{{ upFailure ? i18n.ts.retry : i18n.ts.loadMore }}
					</MkButton>
					<MkLoading v-else/>
				</div>
				<slot :items="getValue(paginator.items)" :fetching="paginator.fetching.value || paginator.fetchingOlder.value"></slot>
				<div v-if="direction === 'down' || direction === 'both'" v-show="downButtonVisible">
					<MkPaginatorFailure v-if="!downButtonLoading" :failure="downFailure"/>
					<MkButton v-if="!downButtonLoading" v-appear="shouldEnableInfiniteScroll && !downFailure ? downButtonClick : null" data-cy-pagination-down :class="$style.more" primary rounded @click="downButtonClick">
						{{ downFailure ? i18n.ts.retry : i18n.ts.loadMore }}
					</MkButton>
					<MkLoading v-else/>
				</div>
			</div>
		</Transition>
	</div>
</component>
</template>

<script lang="ts">
export type MkPaginationOptions = {
	autoLoad?: boolean;
	/**
	 * ページネーションを進める方向
	 * - up: 上方向
	 * - down: 下方向 (default)
	 * - both: 双方向
	 *
	 * この方向はページネーションの進行方向であり、アイテムの並び順ではない。
	 */
	direction?: 'up' | 'down' | 'both';
	pullToRefresh?: boolean;
	withControl?: boolean;
	forceDisableInfiniteScroll?: boolean;
};
</script>

<script lang="ts" setup generic="T extends IPaginator">
import { isLink } from '@/shared/utility/is-link.js';
import { onMounted, onBeforeUnmount, computed, watch, unref } from 'vue';
import type { UnwrapRef } from 'vue';
import { paginatorErrorText } from '@/utility/paginator.js';
import type { IPaginator } from '@/utility/paginator.js';
import MkPaginatorFailure from '@/components/layout/MkPaginatorFailure.vue';
import MkButton from '@/components/form/MkButton.vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import MkPullToRefresh from '@/components/layout/MkPullToRefresh.vue';
import MkPaginationControl from '@/components/layout/MkPaginationControl.vue';
import * as os from '@/os.js';

const props = withDefaults(
	defineProps<
		MkPaginationOptions & {
			paginator: T;
		}
	>(),
	{
		autoLoad: true,
		direction: 'down',
		pullToRefresh: true,
		withControl: false,
		forceDisableInfiniteScroll: false,
	},
);

const transitionProps = computed(() => (prefer.animation ? { mode: 'out-in' as const } : {}));

const shouldEnableInfiniteScroll = computed(() => {
	return prefer.enableInfiniteScroll && !props.forceDisableInfiniteScroll;
});

function onContextmenu(ev: PointerEvent) {
	if (ev.target && isLink(ev.target as HTMLElement)) {
		return;
	}
	if (window.getSelection()?.toString() !== '') {
		return;
	}

	os.contextMenu(
		[
			{
				icon: 'ti ti-refresh',
				text: i18n.ts.reload,
				action: () => {
					props.paginator.reload();
				},
			},
		],
		ev,
	);
}

function getValue(v: IPaginator['items']) {
	return unref(v) as UnwrapRef<T['items']>;
}

if (props.autoLoad) {
	onMounted(() => {
		props.paginator.init();
	});
}

if (props.paginator.computedParams) {
	watch(
		props.paginator.computedParams,
		() => {
			props.paginator.reload();
		},
		{ immediate: false, deep: true },
	);
}

onBeforeUnmount(() => {
	props.paginator.dispose();
});

const upButtonVisible = computed(() => {
	return props.paginator.order.value === 'oldest'
		? props.paginator.canFetchOlder.value
		: props.paginator.canFetchNewer.value;
});
const upButtonLoading = computed(() => {
	return props.paginator.order.value === 'oldest'
		? props.paginator.fetchingOlder.value
		: props.paginator.fetchingNewer.value;
});

// 続きの取得の失敗は、ボタンの向きに対応する側のものを出す (並び順が古い順だと上下が入れ替わる)。
const upFailure = computed(() =>
	props.paginator.order.value === 'oldest' ? props.paginator.olderFailure.value : props.paginator.newerFailure.value,
);
const downFailure = computed(() =>
	props.paginator.order.value === 'oldest' ? props.paginator.newerFailure.value : props.paginator.olderFailure.value,
);

function upButtonClick() {
	if (props.paginator.order.value === 'oldest') {
		props.paginator.fetchOlder();
	} else {
		props.paginator.fetchNewer();
	}
}

const downButtonVisible = computed(() => {
	return props.paginator.order.value === 'oldest'
		? props.paginator.canFetchNewer.value
		: props.paginator.canFetchOlder.value;
});
const downButtonLoading = computed(() => {
	return props.paginator.order.value === 'oldest'
		? props.paginator.fetchingNewer.value
		: props.paginator.fetchingOlder.value;
});

function downButtonClick() {
	if (props.paginator.order.value === 'oldest') {
		props.paginator.fetchNewer();
	} else {
		props.paginator.fetchOlder();
	}
}

defineSlots<{
	empty: () => void;
	default: (props: { items: UnwrapRef<T['items']>; fetching: boolean }) => void;
}>();
</script>

<style lang="scss" module>
.transition_fade_enterActive,
.transition_fade_leaveActive {
	transition: opacity 0.125s ease;
}
.transition_fade_enterFrom,
.transition_fade_leaveTo {
	opacity: 0;
}

.more {
	margin-left: auto;
	margin-right: auto;
}
</style>
