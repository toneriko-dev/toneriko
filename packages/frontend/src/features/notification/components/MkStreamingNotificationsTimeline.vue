<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<component :is="prefer.enablePullToRefresh ? MkPullToRefresh : 'div'" :refresher="() => reload()">
	<MkLoading v-if="paginator.fetching.value"/>

	<MkError v-else-if="paginator.error.value" @retry="paginator.init()"/>

	<div v-else-if="paginator.items.value.length === 0" key="_empty_">
		<slot name="empty"><MkResult type="empty" :text="i18n.ts.noNotifications"/></slot>
	</div>

	<div v-else ref="rootEl">
		<component
			:is="prefer.animation ? TransitionGroup : 'div'" :class="[$style.notifications]"
			:enterActiveClass="$style.transition_x_enterActive"
			:leaveActiveClass="$style.transition_x_leaveActive"
			:enterFromClass="$style.transition_x_enterFrom"
			:leaveToClass="$style.transition_x_leaveTo"
			:moveClass="$style.transition_x_move"
			tag="div"
		>
			<div v-for="{ notification, separatorInfo } in notificationRows" :key="notification.id" :data-scroll-anchor="notification.id" :class="$style.item">
				<div v-if="separatorInfo != null" :class="$style.date">
					<span><i class="ti ti-chevron-up"></i> {{ separatorInfo.prevText }}</span>
					<span style="height: 1em; width: 1px; background: var(--MI_THEME-divider);"></span>
					<span>{{ separatorInfo.nextText }} <i class="ti ti-chevron-down"></i></span>
				</div>
				<div :class="$style.contentRow">
					<MkNote v-if="['reply', 'quote', 'mention'].includes(notification.type) && 'note' in notification" :class="$style.content" :note="notification.note" :withHardMute="true"/>
					<XNotification v-else :class="$style.content" :notification="notification" :withTime="true" :full="true"/>
					<button
						v-tooltip="i18n.ts._notification.hideThisNotification"
						class="_button"
						:class="$style.dismissButton"
						:aria-label="i18n.ts._notification.hideThisNotification"
						@click="dismissNotification(notification)"
					>
						<i class="ti ti-x"></i>
					</button>
				</div>
			</div>
		</component>
		<MkPaginatorFailure v-if="paginator.canFetchOlder.value && !paginator.fetchingOlder.value" :failure="paginator.olderFailure.value"/>
		<!-- v-appear は mounted でしか値を読まないので、失敗の有無で作り直して自動の読み込みを止める・戻す。 -->
		<button v-show="paginator.canFetchOlder.value" :key="paginator.olderFailure.value ? '_more_failed_' : '_more_'" v-appear="prefer.enableInfiniteScroll && !paginator.olderFailure.value ? paginator.fetchOlder : null" :disabled="paginator.fetchingOlder.value" class="_button" :class="$style.more" @click="paginator.fetchOlder">
			<div v-if="!paginator.fetchingOlder.value">{{ paginator.olderFailure.value ? i18n.ts.retry : i18n.ts.loadMore }}</div>
			<MkLoading v-else/>
		</button>
	</div>
</component>
</template>

<script lang="ts" setup>
import { onUnmounted, onMounted, computed, useTemplateRef, TransitionGroup, markRaw, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { notificationTypes } from 'misskey-js';
import { useInterval } from '@/composables/useInterval.js';
import { useDocumentVisibility } from '@/shared/utility/use-document-visibility.js';
import { getScrollContainer, scrollToTop } from '@/shared/utility/scroll.js';
import XNotification from '@/features/notification/components/MkNotification.vue';
import MkNote from '@/features/note/components/MkNote.vue';
import { useStream } from '@/stream.js';
import { i18n } from '@/i18n.js';
import MkPullToRefresh from '@/components/layout/MkPullToRefresh.vue';
import MkPaginatorFailure from '@/components/layout/MkPaginatorFailure.vue';
import { prefer } from '@/preferences.js';
import { store } from '@/store.js';
import { isSeparatorNeeded, getSeparatorInfo } from '@/features/note/timeline-date-separate.js';
import { Paginator } from '@/utility/paginator.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import * as os from '@/os.js';
import { updateCurrentAccountPartial, watchAccountChange } from '@/accounts.js';

const props = defineProps<{
	excludeTypes?: (typeof notificationTypes)[number][] | null;
}>();

const rootEl = useTemplateRef('rootEl');

const paginator = prefer.useGroupedNotifications
	? markRaw(
			new Paginator('i/notifications-grouped', {
				limit: 20,
				computedParams: computed(() => ({
					...(props.excludeTypes == null ? {} : { excludeTypes: props.excludeTypes }),
				})),
			}),
		)
	: markRaw(
			new Paginator('i/notifications', {
				limit: 20,
				computedParams: computed(() => ({
					...(props.excludeTypes == null ? {} : { excludeTypes: props.excludeTypes }),
				})),
			}),
		);

const notificationRows = computed(() => {
	const notifications = paginator.items.value;
	return notifications.map((notification, index) => {
		const previousNotification = notifications[index - 1];
		return {
			notification,
			separatorInfo:
				previousNotification && isSeparatorNeeded(previousNotification.createdAt, notification.createdAt)
					? getSeparatorInfo(previousNotification.createdAt, notification.createdAt)
					: null,
		};
	});
});

const MIN_POLLING_INTERVAL = 1000 * 10;
const POLLING_INTERVAL =
	prefer.pollingInterval === 1
		? MIN_POLLING_INTERVAL * 1.5 * 1.5
		: prefer.pollingInterval === 2
			? MIN_POLLING_INTERVAL * 1.5
			: MIN_POLLING_INTERVAL;

if (!store.realtimeMode) {
	useInterval(
		() => paginator.fetchNewer({ toQueue: false }),
		POLLING_INTERVAL,
		{
			immediate: false,
			afterMounted: true,
		},
	);
}

function isTop() {
	if (scrollContainer == null) {
		return true;
	}
	if (rootEl.value == null) {
		return true;
	}
	const scrollTop = scrollContainer.scrollTop;
	const tlTop = rootEl.value.offsetTop - scrollContainer.offsetTop;
	return scrollTop <= tlTop;
}

function releaseQueue() {
	paginator.releaseQueue();
	scrollToTop(rootEl.value!);
}

let scrollContainer: HTMLElement | null = null;

function onScrollContainerScroll() {
	if (isTop()) {
		paginator.releaseQueue();
	}
}

watch(
	rootEl,
	(el) => {
		if (el && scrollContainer == null) {
			scrollContainer = getScrollContainer(el);
			if (scrollContainer == null) {
				return;
			}
			// 先頭へ戻った時点で新着キューを解放するため、スクロール中も位置を判定する。
			scrollContainer.addEventListener('scroll', onScrollContainerScroll, { passive: true });
		}
	},
	{ immediate: true },
);

const visibility = useDocumentVisibility();
let isPausingUpdate = false;

watch(visibility, () => {
	if (visibility.value === 'hidden') {
		isPausingUpdate = true;
	} else {
		isPausingUpdate = false;
		if (isTop()) {
			releaseQueue();
		}
	}
});

function onNotification(notification: Misskey.entities.Notification) {
	const isMuted = props.excludeTypes
		? props.excludeTypes.includes(notification.type as (typeof notificationTypes)[number])
		: false;
	if (isMuted || window.document.visibilityState === 'visible') {
		if (store.realtimeMode) {
			useStream().send('readNotification');
		}
	}

	if (!isMuted) {
		if (isTop() && !isPausingUpdate) {
			paginator.prepend(notification);
		} else {
			paginator.enqueue(notification);
		}
	}
}

function reload() {
	return paginator.reload();
}

async function dismissNotification(notification: Misskey.entities.Notification) {
	try {
		await misskeyApi('notifications/delete', {
			notificationId: notification.id,
			grouped: prefer.useGroupedNotifications,
		});
		paginator.items.value = paginator.items.value.filter((item) => item.id !== notification.id);
	} catch {
		await os.alert({
			type: 'error',
			text: i18n.ts.somethingHappened,
		});
	}
}

let connection: Misskey.IChannelConnection<Misskey.Channels['main']> | null = null;

/** サーバーは、一覧を返すときに通知をすべて既読にする。 */
async function loadAndMarkAsRead() {
	const isChanged = watchAccountChange();
	await paginator.init();
	// 読み込む間に既読や新着の知らせが届いていれば、そちらが新しい。途中で閉じると一覧は空のまま終わり、既読になったかは分からない。
	if (paginator.items.value.length > 0 && !isChanged('unreadNotificationsCount')) {
		updateCurrentAccountPartial({ hasUnreadNotification: false, unreadNotificationsCount: 0 });
	}
}

onMounted(() => {
	void loadAndMarkAsRead();

	if (paginator.computedParams) {
		watch(
			paginator.computedParams,
			() => {
				paginator.reload();
			},
			{ immediate: false, deep: true },
		);
	}

	if (store.realtimeMode) {
		connection = useStream().useChannel('main');
		connection.on('notification', onNotification);
		connection.on('notificationFlushed', reload);
	}
});

onUnmounted(() => {
	paginator.dispose();
	if (connection) {
		connection.dispose();
	}
	if (scrollContainer != null) {
		scrollContainer.removeEventListener('scroll', onScrollContainerScroll);
	}
});

defineExpose({
	reload,
});
</script>

<style lang="scss" module>
.transition_x_move {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1);
}

.transition_x_enterActive {
	transition: transform 0.7s cubic-bezier(0.23, 1, 0.32, 1), opacity 0.7s cubic-bezier(0.23, 1, 0.32, 1);

	&.content,
	.content {
		/* Skip Note Rendering有効時、TransitionGroupで通知を追加するときに一瞬がくっとなる問題を抑制する */
		content-visibility: visible !important;
	}
}

.transition_x_leaveActive {
	transition: height 0.2s cubic-bezier(0,.5,.5,1), opacity 0.2s cubic-bezier(0,.5,.5,1);
}

.transition_x_enterFrom {
	opacity: 0;
	transform: translateY(max(-64px, -100%));
}

@supports (interpolate-size: allow-keywords) {
	.transition_x_enterFrom {
		interpolate-size: allow-keywords; // heightのtransitionを動作させるために必要
		height: 0;
	}
}

.transition_x_leaveTo {
	opacity: 0;
}

.notifications {
	container-type: inline-size;
	background: var(--MI_THEME-panel);
}

.item {
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.contentRow {
	display: flex;
	align-items: flex-start;
}

.content {
	flex: 1;
	min-width: 0;
}

.dismissButton {
	display: grid;
	flex: 0 0 40px;
	width: 40px;
	height: 40px;
	margin: 12px 8px 0 0;
	place-items: center;
	border-radius: 999px;
	color: var(--MI_THEME-fg);
	opacity: 0.55;

	&:hover,
	&:focus-visible {
		color: var(--MI_THEME-fg);
		background: var(--MI_THEME-buttonHoverBg);
		opacity: 1;
	}
}

.date {
	display: flex;
	font-size: 85%;
	align-items: center;
	justify-content: center;
	gap: 1em;
	padding: 8px 8px;
	margin: 0 auto;
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.more {
	display: block;
	width: 100%;
	box-sizing: border-box;
	padding: 16px;
	background: var(--MI_THEME-panel);
	border-top: solid 0.5px var(--MI_THEME-divider);
}
</style>
