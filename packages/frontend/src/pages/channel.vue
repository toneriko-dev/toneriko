<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="tab" :actions="headerActions" :tabs="headerTabs" :swipable="true">
	<div class="_spacer _columnMain">
		<div v-if="channel && tab === 'overview'" class="_gaps">
			<div class="_panel" :class="$style.bannerContainer">
				<div :class="$style.bannerActions">
					<XChannelFollowButton :channel="channel" :full="true"/>
					<MkButton v-if="favorited" v-tooltip="i18n.ts.unfavorite" :aria-label="i18n.ts.unfavorite" asLike rounded primary @click="unfavorite()"><i class="ti ti-star" aria-hidden="true"></i></MkButton>
					<MkButton v-else v-tooltip="i18n.ts.favorite" :aria-label="i18n.ts.favorite" asLike rounded @click="favorite()"><i class="ti ti-star" aria-hidden="true"></i></MkButton>
				</div>
				<div :style="{ backgroundImage: channel.bannerUrl ? `url(${channel.bannerUrl})` : undefined }" :class="[$style.banner, !channel.bannerUrl ? $style.bannerFallback : null]">
					<div :class="$style.bannerStatus">
						<div><i class="ti ti-users ti-fw" aria-hidden="true"></i><I18n :src="i18n.ts._channel.usersCount" tag="span" style="margin-left: var(--MI-space-xs);"><template #n><b>{{ channel.usersCount }}</b></template></I18n></div>
						<div><i class="ti ti-pencil ti-fw" aria-hidden="true"></i><I18n :src="i18n.ts._channel.notesCount" tag="span" style="margin-left: var(--MI-space-xs);"><template #n><b>{{ channel.notesCount }}</b></template></I18n></div>
						<div v-if="$i != null && $i.id === channel.userId" style="color: var(--MI_THEME-warn)"><i class="ti ti-user-star ti-fw" aria-hidden="true"></i><span style="margin-left: var(--MI-space-xs);">{{ i18n.ts.youAreAdmin }}</span></div>
					</div>
					<div v-if="channel.isSensitive" :class="$style.sensitiveIndicator">{{ i18n.ts.sensitive }}</div>
					<div :class="$style.bannerFade"></div>
				</div>
				<div v-if="channel.description" :class="$style.description">
					<Mfm :text="channel.description" :isNote="false"/>
				</div>
			</div>

			<MkFoldableSection v-if="channel.pinnedNotes && channel.pinnedNotes.length > 0">
				<template #header><i class="ti ti-pin ti-fw" aria-hidden="true" style="margin-right: 0.5em;"></i>{{ i18n.ts.pinnedNotes }}</template>
				<div class="_gaps">
					<MkNote v-for="note in channel.pinnedNotes" :key="note.id" class="_panel" :note="note"/>
				</div>
			</MkFoldableSection>
		</div>
		<div v-if="channel && tab === 'timeline'" class="_gaps">
			<MkInfo v-if="channel.isArchived" warn>{{ i18n.ts.thisChannelArchived }}</MkInfo>

			<!-- モバイル端末ではソフトウェアキーボードが投稿を隠すため、デスクトップでのみ自動フォーカスする。 -->
			<MkPostForm v-if="$i && prefer.showFixedPostFormInChannel" :channel="channel" class="post-form _panel" fixed :autofocus="deviceKind === 'desktop'"/>

			<MkStreamingNotesTimeline :key="channelId" src="channel" :channel="channelId"/>
		</div>
		<div v-else-if="tab === 'featured'">
			<MkNotesTimeline :paginator="featuredPaginator"/>
		</div>
		<div v-else-if="tab === 'search'">
			<div v-if="notesSearchAvailable" class="_gaps">
				<div class="_columnControl">
					<MkInput v-model="searchQuery" @enter="search()">
						<template #prefix><i class="ti ti-search"></i></template>
					</MkInput>
					<MkButton primary rounded style="margin-top: var(--MI-space-sm);" @click="search()">{{ i18n.ts.search }}</MkButton>
				</div>
				<MkNotesTimeline v-if="searchPaginator" :key="searchKey" :paginator="searchPaginator"/>
			</div>
			<div v-else>
				<MkInfo warn>{{ i18n.ts.notesSearchNotAvailable }}</MkInfo>
			</div>
		</div>
	</div>
	<template #footer>
		<div :class="$style.footer">
			<div class="_spacer _columnText _columnBar">
				<div class="_buttonsCenter">
					<MkButton inline rounded primary gradate @click="openPostForm()"><i class="ti ti-pencil"></i> {{ i18n.ts.postToTheChannel }}</MkButton>
				</div>
			</div>
		</div>
	</template>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, watch, ref, markRaw, shallowRef } from 'vue';
import * as Misskey from 'misskey-js';
import { url } from '@/shared/utility/config.js';
import { useInterval } from '@/composables/useInterval.js';
import type { PageHeaderItem } from '@/types/page-header.js';
import MkPostForm from '@/features/post-composer/components/MkPostForm.vue';
import MkStreamingNotesTimeline from '@/features/note/components/MkStreamingNotesTimeline.vue';
import XChannelFollowButton from '@/features/channel/components/MkChannelFollowButton.vue';
import { post } from '@/features/post-composer/post.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { $i, iAmModerator } from '@/i.js';
import { i18n } from '@/i18n.js';
import { selectExpiry } from '@/utility/select-expiry.js';
import { definePage } from '@/page.js';
import { deviceKind } from '@/utility/device-kind.js';
import MkNotesTimeline from '@/features/note/components/MkNotesTimeline.vue';
import { favoritedChannelsCache } from '@/query/account-caches.js';
import MkButton from '@/components/form/MkButton.vue';
import MkInput from '@/components/form/MkInput.vue';
import { prefer } from '@/preferences.js';
import MkNote from '@/features/note/components/MkNote.vue';
import MkInfo from '@/components/display/MkInfo.vue';
import MkFoldableSection from '@/components/layout/MkFoldableSection.vue';
import { isSupportShare } from '@/utility/navigator.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { notesSearchAvailable } from '@/utility/check-permissions.js';
import { miLocalStorage } from '@/local-storage.js';
import { useRouter } from '@/composables/useRouter.js';
import { Paginator } from '@/utility/paginator.js';

const router = useRouter();

const props = defineProps<{
	channelId: string;
}>();

const tab = ref('overview');

const channel = ref<Misskey.entities.Channel | null>(null);
const favorited = ref(false);
const searchQuery = ref('');
const searchPaginator = shallowRef();
const searchKey = ref('');
const featuredPaginator = markRaw(
	new Paginator('notes/featured', {
		limit: 10,
		computedParams: computed(() => ({
			channelId: props.channelId,
		})),
	}),
);

useInterval(
	() => {
		if (channel.value == null) {
			return;
		}
		miLocalStorage.setItemAsJson(`channelLastReadedAt:${channel.value.id}`, Date.now());
	},
	3000,
	{
		immediate: true,
		afterMounted: true,
	},
);

watch(
	() => props.channelId,
	async () => {
		const _channel = await misskeyApi('channels/show', {
			channelId: props.channelId,
		});

		favorited.value = _channel.isFavorited ?? false;
		if (favorited.value || _channel.isFollowing) {
			tab.value = 'timeline';
		}

		if ((favorited.value || _channel.isFollowing) && _channel.lastNotedAt) {
			const lastReadedAt =
				miLocalStorage.getItemAsJson(
					`channelLastReadedAt:${_channel.id}`,
					(value): value is number => typeof value === 'number' && Number.isFinite(value),
				) ?? 0;
			const lastNotedAt = Date.parse(_channel.lastNotedAt);

			if (lastNotedAt > lastReadedAt) {
				miLocalStorage.setItemAsJson(`channelLastReadedAt:${_channel.id}`, lastNotedAt);
			}
		}

		channel.value = _channel;
	},
	{ immediate: true },
);

function edit() {
	router.push('/channels/:channelId/edit', {
		params: {
			channelId: props.channelId,
		},
	});
}

function openPostForm() {
	post({
		channel: channel.value,
	});
}

function favorite() {
	if (!channel.value) {
		return;
	}

	os.apiWithDialog('channels/favorite', {
		channelId: channel.value.id,
	}).then(() => {
		favorited.value = true;
		favoritedChannelsCache.delete();
	});
}

async function unfavorite() {
	if (!channel.value) {
		return;
	}

	const confirm = await os.confirm({
		type: 'warning',
		text: i18n.ts.unfavoriteConfirm,
	});
	if (confirm.canceled) {
		return;
	}
	os.apiWithDialog('channels/unfavorite', {
		channelId: channel.value.id,
	}).then(() => {
		favorited.value = false;
		favoritedChannelsCache.delete();
	});
}

async function mute() {
	if (!channel.value) {
		return;
	}
	const _channel = channel.value;

	const expiry = await selectExpiry(i18n.ts.mutePeriod, ['tenMinutes', 'oneHour', 'oneDay', 'oneWeek']);
	if (expiry.canceled) {
		return;
	}

	os.apiWithDialog('channels/mute/create', {
		channelId: _channel.id,
		expiresAt: expiry.expiresAt,
	}).then(() => {
		_channel.isMuting = true;
	});
}

async function unmute() {
	if (!channel.value) {
		return;
	}
	const _channel = channel.value;

	os.apiWithDialog('channels/mute/delete', {
		channelId: _channel.id,
	}).then(() => {
		_channel.isMuting = false;
	});
}

async function search() {
	if (!channel.value) {
		return;
	}

	const query = searchQuery.value.toString().trim();

	if (query == null) {
		return;
	}

	searchPaginator.value = markRaw(
		new Paginator('notes/search', {
			limit: 10,
			params: {
				query,
				channelId: channel.value.id,
			},
		}),
	);

	searchKey.value = query;
}

const headerActions = computed(() => {
	if (channel.value) {
		const headerItems: PageHeaderItem[] = [];

		headerItems.push({
			icon: 'ti ti-link',
			text: i18n.ts.copyUrl,
			handler: async (): Promise<void> => {
				if (!channel.value) {
					console.warn('failed to copy channel URL. channel.value is null.');
					return;
				}
				copyToClipboard(`${url}/channels/${channel.value.id}`);
			},
		});

		if (isSupportShare()) {
			headerItems.push({
				icon: 'ti ti-share',
				text: i18n.ts.share,
				handler: async (): Promise<void> => {
					if (!channel.value) {
						console.warn('failed to share channel. channel.value is null.');
						return;
					}

					navigator.share({
						title: channel.value.name,
						...(channel.value.description == null ? {} : { text: channel.value.description }),
						url: `${url}/channels/${channel.value.id}`,
					});
				},
			});
		}

		if (!channel.value.isMuting) {
			headerItems.push({
				icon: 'ti ti-volume',
				text: i18n.ts.mute,
				handler: async (): Promise<void> => {
					await mute();
				},
			});
		} else {
			headerItems.push({
				icon: 'ti ti-volume-off',
				text: i18n.ts.unmute,
				handler: async (): Promise<void> => {
					await unmute();
				},
			});
		}

		if (($i && $i.id === channel.value.userId) || iAmModerator) {
			headerItems.push({
				icon: 'ti ti-settings',
				text: i18n.ts.edit,
				handler: edit,
			});
		}

		return headerItems.length > 0 ? headerItems : null;
	}
	return null;
});

const headerTabs = computed(() => [
	{
		key: 'overview',
		title: i18n.ts.overview,
		icon: 'ti ti-info-circle',
	},
	{
		key: 'timeline',
		title: i18n.ts.timeline,
		icon: 'ti ti-home',
	},
	{
		key: 'featured',
		title: i18n.ts.featured,
		icon: 'ti ti-bolt',
	},
	{
		key: 'search',
		title: i18n.ts.search,
		icon: 'ti ti-search',
	},
]);

definePage(() => ({
	title: channel.value ? channel.value.name : i18n.ts.channel,
	icon: 'ti ti-device-tv',
}));
</script>

<style lang="scss" module>
.footer {
	-webkit-backdrop-filter: var(--MI-blur, blur(15px));
	backdrop-filter: var(--MI-blur, blur(15px));
	background: color(from var(--MI_THEME-bg) srgb r g b / 0.5);
	border-top: solid 0.5px var(--MI_THEME-divider);
}

.bannerContainer {
	position: relative;
}

.bannerActions {
	position: absolute;
	z-index: 1;
	top: var(--MI-space-lg);
	right: var(--MI-space-lg);
	display: flex;
	gap: var(--MI-space-sm);
}

.banner {
	position: relative;
	height: 200px;
	background-position: center;
	background-size: cover;
}

.bannerFallback {
	background: var(--MI-surface-subtle);
}

.bannerFade {
	position: absolute;
	bottom: 0;
	left: 0;
	width: 100%;
	height: 64px;
	background: linear-gradient(0deg, var(--MI_THEME-panel), color(from var(--MI_THEME-panel) srgb r g b / 0));
}

.bannerStatus {
	position: absolute;
	z-index: 1;
	bottom: var(--MI-space-lg);
	right: var(--MI-space-lg);
	padding: var(--MI-space-sm) var(--MI-space-md);
	font-size: 80%;
	background: rgba(0, 0, 0, 0.7);
	border-radius: var(--MI-radius-md);
	color: #fff;
}

.description {
	padding: var(--MI-space-lg);
}

.sensitiveIndicator {
	position: absolute;
	z-index: 1;
	bottom: var(--MI-space-lg);
	left: var(--MI-space-lg);
	background: rgba(0, 0, 0, 0.7);
	color: var(--MI_THEME-warn);
	border-radius: var(--MI-radius-md);
	font-weight: bold;
	font-size: 1em;
	padding: var(--MI-space-xs) var(--MI-space-sm);
}
</style>
