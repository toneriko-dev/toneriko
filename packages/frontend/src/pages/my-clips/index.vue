<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="tab" :actions="headerActions" :tabs="headerTabs" :swipable="true">
	<div class="_spacer _columnText _gaps">
		<MkTip k="clips">
			{{ i18n.ts._clip.tip }}
		</MkTip>
		<div v-if="tab === 'my'" class="_gaps">
			<MkButton primary rounded @click="create"><i class="ti ti-plus" aria-hidden="true"></i> {{ i18n.ts.add }}</MkButton>

			<MkPagination v-slot="{ items }" :paginator="paginator" class="_gaps" withControl>
				<MkClipPreview v-for="item in items" :key="item.id" :clip="item" :noUserInfo="true"/>
			</MkPagination>
		</div>
		<div v-else-if="tab === 'favorites'">
			<MkPagination v-slot="{ items }" :paginator="favoritesPaginator" class="_gaps" withControl>
				<MkClipPreview v-for="item in items" :key="item.id" :clip="item" :noUserInfo="true"/>
			</MkPagination>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { ref, computed, markRaw } from 'vue';
import MkPagination from '@/components/layout/MkPagination.vue';
import MkButton from '@/components/form/MkButton.vue';
import MkClipPreview from '@/features/clip/components/MkClipPreview.vue';
import * as os from '@/os.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import { clipsCache } from '@/query/account-caches.js';
import { Paginator } from '@/utility/paginator.js';

const tab = ref('my');

const paginator = markRaw(new Paginator('clips/list', {}));

const favoritesPaginator = markRaw(
	new Paginator('clips/my-favorites', {
		// ページネーションに対応していない
		noPaging: true,
	}),
);

async function create() {
	const { canceled, result } = await os.form(i18n.ts.createNewClip, {
		name: {
			type: 'string',
			label: i18n.ts.name,
		},
		description: {
			type: 'string',
			required: false,
			multiline: true,
			treatAsMfm: true,
			label: i18n.ts.description,
		},
		isPublic: {
			type: 'boolean',
			label: i18n.ts.public,
			default: false,
		},
	});

	if (canceled) {
		return;
	}

	os.apiWithDialog('clips/create', {
		name: result.name,
		isPublic: result.isPublic,
		...(result.description === undefined ? {} : { description: result.description }),
	});

	clipsCache.delete();

	paginator.reload();
}

const headerActions = computed(() => []);

const headerTabs = computed(() => [
	{
		key: 'my',
		title: i18n.ts.myClips,
		icon: 'ti ti-paperclip',
	},
	{
		key: 'favorites',
		title: i18n.ts.favorites,
		icon: 'ti ti-heart',
	},
]);

definePage(() => ({
	title: i18n.ts.clip,
	icon: 'ti ti-paperclip',
}));
</script>
