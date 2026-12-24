<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer" style="--MI_SPACER-w: 800px;">
		<div :class="$style.tl">
			<MkStreamingNotesTimeline
				ref="tlEl" :key="antennaId"
				src="antenna"
				:antenna="antennaId"
				:sound="true"
			/>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, watch, ref, useTemplateRef, provide } from 'vue';
import * as Misskey from 'misskey-js';
import MkStreamingNotesTimeline from '@/features/note/components/MkStreamingNotesTimeline.vue';
import { misskeyApi } from '@/utility/misskey-api.js';
import { definePage } from '@/page.js';
import { i18n } from '@/i18n.js';
import { useRouter } from '@/composables/useRouter.js';
import type { PageHeaderItem } from '@/types/page-header.js';
import { antennasCache } from '@/query/account-caches.js';
import { openTimelineSwitchMenu } from '@/utility/timeline-switch-menu.js';

const router = useRouter();

const props = defineProps<{
	antennaId: string;
}>();

const antenna = ref<Misskey.entities.Antenna | null>(null);
const tlEl = useTemplateRef('tlEl');

provide('currentAntenna', antenna);

function settings() {
	router.push('/my/antennas/:antennaId', {
		params: {
			antennaId: props.antennaId,
		},
	});
}

watch(() => props.antennaId, async () => {
	antenna.value = await misskeyApi('antennas/show', {
		antennaId: props.antennaId,
	});
}, { immediate: true });

function openSwitchMenu(ev: PointerEvent) {
	void openTimelineSwitchMenu(ev, {
		fetchEntries: () => antennasCache.fetch(),
		currentId: props.antennaId,
		onSelect: (antennaId) => router.push('/timeline/antenna/:antennaId', { params: { antennaId } }),
		manage: { text: i18n.ts.manageAntennas, action: () => router.push('/my/antennas') },
	});
}

const headerActions = computed(() => {
	const actions: PageHeaderItem[] = [{
		icon: 'ti ti-switch-horizontal',
		text: i18n.ts.switch,
		handler: openSwitchMenu,
	}];
	if (antenna.value) {
		actions.push({
			icon: 'ti ti-settings',
			text: i18n.ts.settings,
			handler: settings,
		});
	}
	return actions;
});

const headerTabs = computed(() => []);

definePage(() => ({
	title: antenna.value ? antenna.value.name : i18n.ts.antennas,
	icon: 'ti ti-antenna',
}));
</script>

<style lang="scss" module>
.tl {
	background: var(--MI_THEME-bg);
	border-radius: var(--MI-radius);
	overflow: clip;
}
</style>
