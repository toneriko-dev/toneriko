<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div v-if="$i" :class="$style.root">
	<MkA
		v-for="announcement in $i.unreadAnnouncements.filter(x => x.display === 'banner' && isAnnouncementActive(x, now))"
		:key="announcement.id"
		:class="$style.item"
		:to="`/announcements/${announcement.id}`"
	>
		<span :class="$style.icon" aria-hidden="true">
			<i v-if="announcement.icon === 'info'" class="ti ti-info-circle"></i>
			<i v-else-if="announcement.icon === 'warning'" class="ti ti-alert-triangle"></i>
			<i v-else-if="announcement.icon === 'error'" class="ti ti-circle-x"></i>
			<i v-else-if="announcement.icon === 'success'" class="ti ti-check"></i>
		</span>
		<span :class="$style.title">{{ announcement.title }}</span>
		<span :class="$style.body">{{ announcement.text }}</span>
	</MkA>
</div>
</template>

<script lang="ts" setup>
import { isAnnouncementActive } from '@/features/announcement/auto-archive.js';
import { useLowresTime } from '@/composables/useLowresTime.js';
import { $i } from '@/i.js';

const now = useLowresTime();
</script>

<style lang="scss" module>
.root {
	font-size: 15px;
	background: var(--MI_THEME-panel);
}

.item {
	--height: 24px;
	font-size: 0.85em;

	display: flex;
	width: 100%;
	line-height: var(--height);
	height: var(--height);
	overflow: clip;
	contain: strict;
	background: var(--MI_THEME-accent);
	color: var(--MI_THEME-fgOnAccent);

	@container (max-width: 1000px) {
		display: block;
		text-align: center;

		> .body {
			display: none;
		}
	}
}

.icon {
	margin-left: var(--MI-space-md);
}

.title {
	padding: 0 var(--MI-space-md);
	font-weight: bold;

	&:empty {
		display: none;
	}
}

.body {
	min-width: 0;
	flex: 1;
	overflow: clip;
	white-space: nowrap;
	text-overflow: ellipsis;
	padding-right: var(--MI-space-md);
}
</style>
