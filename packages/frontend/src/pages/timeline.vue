<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="src" :actions="headerActions" :tabs="$i ? headerTabs : headerTabsWhenNotLogin" :swipable="true" :displayMyAvatar="true" :canOmitTitle="true">
	<div class="_spacer _columnMain">
		<MkTip v-if="isBasicTimeline(src)" :k="`tl.${src}`" style="margin-bottom: var(--MI-margin);">
			{{ i18n.ts._timelineDescription[src] }}
		</MkTip>
		<MkPostForm v-if="prefer.showFixedPostForm" :class="$style.postForm" class="_panel" fixed style="margin-bottom: var(--MI-margin);"/>
		<MkStreamingNotesTimeline
			ref="tlComponent"
			:key="src + withRenotes + withReplies + onlyFiles + withSensitive + mediaView"
			:class="$style.tl"
			:src="(src.split(':')[0] as (BasicTimelineType | 'list'))"
			v-bind="src.split(':')[1] === undefined ? {} : { list: src.split(':')[1] }"
			:withRenotes="withRenotes"
			:withReplies="withReplies"
			:withSensitive="withSensitive"
			:onlyFiles="onlyFiles"
			:viewMode="mediaView ? 'media' : 'notes'"
			:sound="true"
		/>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, watch, provide, useTemplateRef, ref, onMounted, onActivated } from 'vue';
import type { Tab } from '@/components/global/MkPageHeader.tabs.vue';
import type { MenuItem } from '@/types/menu.js';
import type { BasicTimelineType } from '@/timelines.js';
import type { PageHeaderItem } from '@/types/page-header.js';
import MkStreamingNotesTimeline from '@/features/note/components/MkStreamingNotesTimeline.vue';
import MkPostForm from '@/features/post-composer/components/MkPostForm.vue';
import * as os from '@/os.js';
import { store } from '@/store.js';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';
import { definePage } from '@/page.js';
import { antennasCache, userListsCache, favoritedChannelsCache } from '@/query/account-caches.js';
import { deviceKind } from '@/utility/device-kind.js';
import { deepMerge } from '@/utility/merge.js';
import { miLocalStorage } from '@/local-storage.js';
import {
	availableBasicTimelines,
	hasWithReplies,
	isAvailableBasicTimeline,
	isBasicTimeline,
	basicTimelineIconClass,
} from '@/timelines.js';
import { prefer } from '@/preferences.js';

const tlComponent = useTemplateRef('tlComponent');

type TimelinePageSrc = BasicTimelineType | `list:${string}`;

const srcWhenNotSignin = ref<'local' | 'global'>(isAvailableBasicTimeline('local') ? 'local' : 'global');
const src = computed<TimelinePageSrc>({
	get: () => ($i ? store.tl.src : srcWhenNotSignin.value),
	set: (x) => saveSrc(x),
});
const withRenotes = computed<boolean>({
	get: () => store.tl.filter.withRenotes,
	set: (x) => saveTlFilter('withRenotes', x),
});

// ローカル・ソーシャルでは返信とファイルのフィルタを排他的に見せる。computed 同士の相互参照を避けて最後に選んだ側を保持する。
const localSocialTLFilterSwitchStore = ref<'withReplies' | 'onlyFiles' | false>(
	store.tl.filter.withReplies ? 'withReplies' : store.tl.filter.onlyFiles ? 'onlyFiles' : false,
);

const withReplies = computed<boolean>({
	get: () => {
		if (!$i) {
			return false;
		}
		if (['local', 'social'].includes(src.value) && localSocialTLFilterSwitchStore.value === 'onlyFiles') {
			return false;
		}
		return store.tl.filter.withReplies;
	},
	set: (x) => saveTlFilter('withReplies', x),
});
const onlyFiles = computed<boolean>({
	get: () => {
		if (['local', 'social'].includes(src.value) && localSocialTLFilterSwitchStore.value === 'withReplies') {
			return false;
		}
		return store.tl.filter.onlyFiles;
	},
	set: (x) => {
		saveTlFilter('onlyFiles', x);
		if (!x && mediaView.value) {
			saveTlFilter('mediaView', false);
		}
	},
});

const mediaView = computed<boolean>({
	get: () => store.tl.filter.mediaView,
	set: (x) => {
		saveTlFilter('mediaView', x);
		if (x && !onlyFiles.value) {
			onlyFiles.value = true;
		}
	},
});

watch([withReplies, onlyFiles], ([withRepliesTo, onlyFilesTo]) => {
	if (withRepliesTo) {
		localSocialTLFilterSwitchStore.value = 'withReplies';
	} else if (onlyFilesTo) {
		localSocialTLFilterSwitchStore.value = 'onlyFiles';
	} else {
		localSocialTLFilterSwitchStore.value = false;
	}
});

const withSensitive = computed<boolean>({
	get: () => store.tl.filter.withSensitive,
	set: (x) => saveTlFilter('withSensitive', x),
});

const showFixedPostForm = prefer.model('showFixedPostForm');

async function chooseList(ev: PointerEvent): Promise<void> {
	const lists = await userListsCache.fetch();
	const items: (MenuItem | undefined)[] = [
		...lists.map((list) => ({
			type: 'link' as const,
			text: list.name,
			to: `/timeline/list/${list.id}`,
		})),
		lists.length === 0 ? undefined : { type: 'divider' },
		{
			type: 'link' as const,
			icon: 'ti ti-plus',
			text: i18n.ts.createNew,
			to: '/my/lists',
		},
	];
	os.popupMenu(
		items.filter((i) => i != null),
		ev.currentTarget ?? ev.target,
	);
}

async function chooseAntenna(ev: PointerEvent): Promise<void> {
	const antennas = await antennasCache.fetch();
	const items: (MenuItem | undefined)[] = [
		...antennas.map((antenna) => ({
			type: 'link' as const,
			text: antenna.name,
			indicate: antenna.hasUnreadNote,
			to: `/timeline/antenna/${antenna.id}`,
		})),
		antennas.length === 0 ? undefined : { type: 'divider' },
		{
			type: 'link' as const,
			icon: 'ti ti-plus',
			text: i18n.ts.createNew,
			to: '/my/antennas',
		},
	];
	os.popupMenu(
		items.filter((i) => i != null),
		ev.currentTarget ?? ev.target,
	);
}

async function chooseChannel(ev: PointerEvent): Promise<void> {
	const channels = await favoritedChannelsCache.fetch();
	const items: (MenuItem | undefined)[] = [
		...channels.map((channel) => {
			const lastReadedAt =
				miLocalStorage.getItemAsJson(
					`channelLastReadedAt:${channel.id}`,
					(value): value is number => typeof value === 'number' && Number.isFinite(value),
				) ?? null;
			const hasUnreadNote =
				lastReadedAt && channel.lastNotedAt
					? Date.parse(channel.lastNotedAt) > lastReadedAt
					: !!(!lastReadedAt && channel.lastNotedAt);

			return {
				type: 'link' as const,
				text: channel.name,
				indicate: hasUnreadNote,
				to: `/channels/${channel.id}`,
			};
		}),
		channels.length === 0 ? undefined : { type: 'divider' },
		{
			type: 'link',
			icon: 'ti ti-plus',
			text: i18n.ts.createNew,
			to: '/channels/new',
		},
	];
	os.popupMenu(
		items.filter((i) => i != null),
		ev.currentTarget ?? ev.target,
	);
}

function saveSrc(newSrc: TimelinePageSrc): void {
	const out = deepMerge({ src: newSrc }, store.tl);

	if (newSrc.startsWith('userList:')) {
		const id = newSrc.substring('userList:'.length);
		out.userList = prefer.pinnedUserLists.find((l) => l.id === id) ?? null;
	}

	store.set('tl', out);
	if (['local', 'global'].includes(newSrc)) {
		srcWhenNotSignin.value = newSrc as 'local' | 'global';
	}
}

function saveTlFilter(key: keyof typeof store.tl.filter, newValue: boolean) {
	if (key !== 'withReplies' || $i) {
		const out = deepMerge({ filter: { [key]: newValue } }, store.tl);
		store.set('tl', out);
	}
}

function switchTlIfNeeded() {
	if (isBasicTimeline(src.value) && !isAvailableBasicTimeline(src.value)) {
		const availableTimeline = availableBasicTimelines()[0];
		if (availableTimeline != null) {
			src.value = availableTimeline;
		}
	}
}

onMounted(() => {
	switchTlIfNeeded();
});
onActivated(() => {
	switchTlIfNeeded();
});

const headerActions = computed<PageHeaderItem[]>(() => {
	const items: PageHeaderItem[] = [
		{
			icon: 'ti ti-dots',
			text: i18n.ts.options,
			handler: (ev) => {
				const menuItems: MenuItem[] = [];

				menuItems.push({
					type: 'switch',
					icon: 'ti ti-repeat',
					text: i18n.ts.showRenotes,
					ref: withRenotes,
				});

				if (isBasicTimeline(src.value) && hasWithReplies(src.value)) {
					menuItems.push({
						type: 'switch',
						icon: 'ti ti-messages',
						text: i18n.ts.showRepliesToOthersInTimeline,
						ref: withReplies,
						disabled: onlyFiles,
					});
				}

				menuItems.push(
					{
						type: 'switch',
						icon: 'ti ti-eye-exclamation',
						text: i18n.ts.withSensitive,
						ref: withSensitive,
					},
					{
						type: 'switch',
						icon: 'ti ti-photo',
						text: i18n.ts.fileAttachedOnly,
						ref: onlyFiles,
						disabled: isBasicTimeline(src.value) && hasWithReplies(src.value) ? withReplies : false,
					},
					{
						type: 'switch',
						icon: 'ti ti-layout-grid',
						text: i18n.ts.mediaTimeline,
						ref: mediaView,
					},
					{
						type: 'divider',
					},
					{
						type: 'switch',
						text: i18n.ts.showFixedPostForm,
						ref: showFixedPostForm,
					},
				);

				os.popupMenu(menuItems, ev.currentTarget ?? ev.target);
			},
		},
	];

	if (deviceKind === 'desktop') {
		items.unshift({
			icon: 'ti ti-refresh',
			text: i18n.ts.reload,
			handler: () => {
				tlComponent.value?.reloadTimeline();
			},
		});
	}

	return items;
});

const headerTabs = computed(
	() =>
		[
			...prefer.pinnedUserLists.map((l) => ({
				key: 'list:' + l.id,
				title: l.name,
				icon: 'ti ti-star',
				iconOnly: true,
			})),
			...availableBasicTimelines().map((tl) => ({
				key: tl,
				title: i18n.ts._timelines[tl],
				icon: basicTimelineIconClass(tl),
				iconOnlyWhenNarrow: true,
			})),
			{
				icon: 'ti ti-list',
				title: i18n.ts.lists,
				iconOnly: true,
				onClick: chooseList,
			},
			{
				icon: 'ti ti-antenna',
				title: i18n.ts.antennas,
				iconOnly: true,
				onClick: chooseAntenna,
			},
			{
				icon: 'ti ti-device-tv',
				title: i18n.ts.channel,
				iconOnly: true,
				onClick: chooseChannel,
			},
		] as Tab[],
);

const headerTabsWhenNotLogin = computed(
	() =>
		[
			...availableBasicTimelines().map((tl) => ({
				key: tl,
				title: i18n.ts._timelines[tl],
				icon: basicTimelineIconClass(tl),
				iconOnlyWhenNarrow: true,
			})),
		] as Tab[],
);

definePage(() => ({
	title: i18n.ts.timeline,
	icon: isBasicTimeline(src.value) ? basicTimelineIconClass(src.value) : 'ti ti-home',
}));
</script>

<style lang="scss" module>
.new {
	position: sticky;
	top: calc(var(--MI-stickyTop, 0px) + 16px);
	z-index: 1000;
	width: 100%;
	margin: calc(-0.675em - 8px) 0;

	&:first-child {
		margin-top: calc(-0.675em - 8px - var(--MI-margin));
	}
}

.newButton {
	display: block;
	margin: var(--MI-margin) auto 0 auto;
	padding: 8px 16px;
	border-radius: 32px;
}

.postForm {
	border-radius: var(--MI-radius);
}

.tl {
	background: var(--MI_THEME-bg);
	border-radius: var(--MI-radius);
	overflow: clip;
}
</style>
