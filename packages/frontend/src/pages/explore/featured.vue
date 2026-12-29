<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_spacer _columnMain">
	<MkTab
		v-model="tab"
		:tabs="[
			{ key: 'notes', label: i18n.ts.notes },
			{ key: 'polls', label: i18n.ts.poll },
		]"
		class="_columnControl"
		:class="$style.tab"
	/>
	<MkNotesTimeline v-if="tab === 'notes'" :paginator="paginatorForNotes"/>
	<MkNotesTimeline v-else-if="tab === 'polls'" :paginator="paginatorForPolls"/>
</div>
</template>

<script lang="ts" setup>
import { markRaw, ref } from 'vue';
import MkNotesTimeline from '@/features/note/components/MkNotesTimeline.vue';
import MkTab from '@/components/layout/MkTab.vue';
import { i18n } from '@/i18n.js';
import { Paginator } from '@/utility/paginator.js';

const paginatorForNotes = markRaw(new Paginator('notes/featured', {
	limit: 10,
}));

const paginatorForPolls = markRaw(new Paginator('notes/polls/recommendation', {
	limit: 10,
	offsetMode: true,
	params: {
		excludeChannels: true,
	},
}));

const tab = ref<'notes' | 'polls'>('notes');
</script>

<style lang="scss" module>
.tab {
	margin-bottom: var(--MI-margin);
}
</style>
