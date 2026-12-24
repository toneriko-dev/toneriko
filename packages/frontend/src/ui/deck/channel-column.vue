<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<XColumn :menu="menu" :column="column" :isStacked="isStacked" :refresher="async () => { await timeline?.reloadTimeline() }">
	<template #header>
		<i class="ti ti-device-tv"></i><span style="margin-left: 8px;">{{ column.name || column.timelineNameCache || i18n.ts._deck._columns.channel }}</span>
	</template>

	<template v-if="column.channelId">
		<MkInfo v-if="fixedPostForm === 'archived'" warn>{{ i18n.ts.thisChannelArchived }}</MkInfo>
		<!-- 列が並ぶデッキでは、開いた列のフォームが入力中の場所からフォーカスを奪わないように、自動フォーカスしない。 -->
		<MkPostForm v-else-if="fixedPostForm === 'show' && channel != null" :key="channel.id" :class="$style.postForm" :channel="channel" fixed :autofocus="false"/>
		<div v-else-if="fixedPostForm === 'off'" style="padding: 8px; text-align: center;">
			<MkButton primary gradate rounded inline small @click="post"><i class="ti ti-pencil"></i></MkButton>
		</div>
		<MkStreamingNotesTimeline ref="timeline" src="channel" :channel="column.channelId"/>
	</template>
</XColumn>
</template>

<script lang="ts" setup>
import type { Column, SoundStore } from '@/preferences/def.js';
import { computed, onMounted, ref, shallowRef, watch, useTemplateRef } from 'vue';
import * as Misskey from 'misskey-js';
import XColumn from './column.vue';
import type { MenuItem } from '@/types/menu.js';
import { updateColumn } from '@/deck.js';
import MkStreamingNotesTimeline from '@/features/note/components/MkStreamingNotesTimeline.vue';
import MkButton from '@/components/form/MkButton.vue';
import MkInfo from '@/components/display/MkInfo.vue';
import MkPostForm from '@/features/post-composer/components/MkPostForm.vue';
import { post as openPostForm } from '@/features/post-composer/post.js';
import * as os from '@/os.js';
import { favoritedChannelsCache } from '@/query/account-caches.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import { soundSettingsButton } from '@/ui/deck/tl-note-notification.js';

const props = defineProps<{
	column: Column;
	isStacked: boolean;
}>();

const timeline = useTemplateRef('timeline');
const channel = shallowRef<Misskey.entities.Channel>();
const soundSetting = ref<SoundStore>(props.column.soundSetting ?? { type: null, volume: 1 });

const channelLoadFailed = ref(false);

/** off のときは、押すと投稿画面を開くボタンを出す。チャンネルを読み込めなかったときも、投稿の手段を残す。 */
const fixedPostForm = computed((): 'off' | 'loading' | 'show' | 'archived' => {
	if (!prefer.showFixedPostFormInChannel || channelLoadFailed.value) {
		return 'off';
	}
	if (channel.value == null || channel.value.id !== props.column.channelId) {
		return 'loading';
	}
	return channel.value.isArchived ? 'archived' : 'show';
});

watch(
	[() => props.column.channelId, () => prefer.showFixedPostFormInChannel],
	async ([channelId, showForm], _old, onCleanup) => {
		channelLoadFailed.value = false;
		if (channelId == null || !showForm || channel.value?.id === channelId) {
			return;
		}
		let stale = false;
		onCleanup(() => {
			stale = true;
		});
		try {
			const loaded = await misskeyApi('channels/show', { channelId });
			if (!stale) {
				channel.value = loaded;
			}
		} catch (err) {
			if (!stale) {
				console.error(err);
				channelLoadFailed.value = true;
			}
		}
	},
	{ immediate: true },
);

onMounted(() => {
	if (props.column.channelId == null) {
		setChannel();
	} else if (!props.column.name && props.column.channelId) {
		misskeyApi('channels/show', { channelId: props.column.channelId }).then((value) =>
			updateColumn(props.column.id, { timelineNameCache: value.name }),
		);
	}
});

watch(soundSetting, (v) => {
	updateColumn(props.column.id, { soundSetting: v });
});

async function setChannel() {
	const channels = await favoritedChannelsCache.fetch();
	const { canceled, result: chosenChannelId } = await os.select({
		title: i18n.ts.selectChannel,
		items: channels.map((x) => ({
			value: x.id,
			label: x.name,
		})),
		default: channels.find((x) => x.id === props.column.channelId)?.id ?? null,
	});
	if (canceled || chosenChannelId == null) {
		return;
	}
	const chosenChannel = channels.find((x) => x.id === chosenChannelId)!;
	updateColumn(props.column.id, {
		channelId: chosenChannel.id,
		timelineNameCache: chosenChannel.name,
	});
}

async function post() {
	if (props.column.channelId == null) {
		return;
	}
	if (!channel.value || channel.value.id !== props.column.channelId) {
		channel.value = await misskeyApi('channels/show', {
			channelId: props.column.channelId,
		});
	}
	const targetChannel = channel.value;
	if (targetChannel == null) {
		return;
	}

	openPostForm({
		channel: targetChannel,
	});
}

const menu: MenuItem[] = [
	{
		icon: 'ti ti-pencil',
		text: i18n.ts.selectChannel,
		action: setChannel,
	},
	{
		icon: 'ti ti-bell',
		text: i18n.ts._deck.newNoteNotificationSettings,
		action: () => soundSettingsButton(soundSetting),
	},
];
</script>

<style lang="scss" module>
.postForm {
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}
</style>
