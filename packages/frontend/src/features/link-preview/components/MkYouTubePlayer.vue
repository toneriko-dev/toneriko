<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkWindow :initialWidth="640" :initialHeight="402" :canResize="true" :closeButton="true" @closed="emit('closed')">
	<template #header>
		<i class="icon ti ti-brand-youtube" style="margin-right: 0.5em;"></i>
		<span>{{ title ?? 'YouTube' }}</span>
	</template>

	<div class="poamfof">
		<MkLoading v-if="fetching || !iframeLoaded"/>
		<div v-if="!fetching && player?.url != null" class="player">
			<iframe
				:src="transformPlayerUrl(player.url, prefer.autoplayUrlPreviewPlayer)"
				:title="title ?? player.url"
				:allow="playerAllowAttribute(player.allow, prefer.autoplayUrlPreviewPlayer)"
				referrerpolicy="strict-origin-when-cross-origin"
				allowfullscreen
				:style="{ border: 0, opacity: iframeLoaded ? 1 : 0, transition: 'opacity 0.3s' }"
				@load="onFrameLoad"
			></iframe>
		</div>
		<MkError v-else @retry="ytFetch()"/>
	</div>
</MkWindow>
</template>

<script lang="ts" setup>
import { ref } from 'vue';
import { versatileLang } from '@/shared/utility/intl-const.js';
import MkWindow from '@/components/overlay/MkWindow.vue';
import { playerAllowAttribute, transformPlayerUrl } from '@/features/link-preview/url-preview.js';
import { prefer } from '@/preferences.js';
import type { UrlPreviewSummary } from 'misskey-js/entities.js';

const props = defineProps<{
	urlOrSummalyResult: string | UrlPreviewSummary;
}>();

const emit = defineEmits<{
	(ev: 'closed'): void;
}>();

const fetching = ref(true);
const iframeLoaded = ref(false);
const title = ref<string | null>(null);
const player = ref<UrlPreviewSummary['player'] | null>(null);

async function ytFetch() {
	title.value = null;
	player.value = null;
	fetching.value = true;
	iframeLoaded.value = false;

	let info: UrlPreviewSummary;

	if (typeof props.urlOrSummalyResult === 'string') {
		const requestUrl = new URL(props.urlOrSummalyResult, window.location.href);
		if (requestUrl.protocol !== 'http:' && requestUrl.protocol !== 'https:') {
			fetching.value = false;
			return;
		}

		const res = await window.fetch(`/url?url=${encodeURIComponent(requestUrl.href)}&lang=${versatileLang}`);
		info = await res.json() as UrlPreviewSummary;
	} else {
		info = props.urlOrSummalyResult;
	}

	if (info.url == null || info.player?.url == null) {
		fetching.value = false;
		return;
	}

	if (!info.player.url.startsWith('https://') && !info.player.url.startsWith('http://')) {
		// http(s) 以外のプレイヤー URL は埋め込まない
		fetching.value = false;
		return;
	}

	title.value = info.title;
	player.value = info.player;
	fetching.value = false;
}

const onFrameLoad = (): void => {
	iframeLoaded.value = true;
};

void ytFetch();
</script>

<style lang="scss">
.poamfof {
	position: relative;
	overflow: hidden;
	height: 100%;

	.player {
		position: absolute;
		inset: 0;

		iframe {
			width: 100%;
			height: 100%;
		}
	}
}
</style>
