<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<XColumn :menu="menu" :column="column" :isStacked="isStacked" :refresher="() => paginator.reload()">
	<template #header>
		<i class="ti ti-paperclip"></i><span style="margin-left: 8px;">{{ column.name || column.timelineNameCache || i18n.ts._deck._columns.clip }}</span>
	</template>

	<MkNotesTimeline v-if="column.clipId" :paginator="paginator"/>
</XColumn>
</template>

<script lang="ts" setup>
import type { Column } from '@/preferences/def.js';
import { computed, markRaw, onMounted, provide, ref, watch } from 'vue';
import type * as Misskey from 'misskey-js';
import XColumn from './column.vue';
import type { MenuItem } from '@/types/menu.js';
import { updateColumn } from '@/deck.js';
import MkNotesTimeline from '@/features/note/components/MkNotesTimeline.vue';
import * as os from '@/os.js';
import { clipsCache } from '@/query/account-caches.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { Paginator } from '@/utility/paginator.js';
import { i18n } from '@/i18n.js';
import { $i } from '@/i.js';

const props = defineProps<{
	column: Column;
	isStacked: boolean;
}>();

// クリップが変わると MkNotesTimeline が読み直す。読み込み中の前のクリップの分は、そのとき取り消される。
const paginator = markRaw(new Paginator('clips/notes', {
	limit: 10,
	computedParams: computed(() => (props.column.clipId == null ? null : { clipId: props.column.clipId })),
}));

// ノートのメニューが、自分のクリップから外す操作を出すのに使う。
const clip = ref<Misskey.entities.Clip | null>(null);
provide('currentClip', clip);

watch(
	() => props.column.clipId,
	async (clipId) => {
		clip.value = null;
		if (clipId == null) {
			return;
		}
		// 消されたか非公開になったクリップの失敗は、一覧の側に出る。
		const shown = await misskeyApi('clips/show', { clipId }).catch(() => null);
		// 応答を待つ間に別のクリップへ変わっていれば、前のクリップの名前で上書きしない。
		if (shown == null || props.column.clipId !== clipId) {
			return;
		}
		clip.value = shown;
		if (props.column.timelineNameCache !== shown.name) {
			updateColumn(props.column.id, { timelineNameCache: shown.name });
		}
	},
	{ immediate: true },
);

onMounted(() => {
	if (props.column.clipId == null) {
		setClip();
	}
});

async function setClip() {
	const [myClips, favorites] = await Promise.all([
		misskeyApi('clips/list', { limit: 100 }),
		misskeyApi('clips/my-favorites'),
	]);
	const favoriteClips = favorites.filter((x) => x.userId !== $i?.id);
	const toItems = (clips: Misskey.entities.Clip[]) => clips.map((x) => ({ value: x.id, label: x.name }));
	const { canceled, result: clipIdOrOperation } = await os.select({
		title: i18n.ts.selectClip,
		items: [
			{ value: '_CREATE_', label: i18n.ts.createNew },
			myClips.length > 0 ? { type: 'group' as const, label: i18n.ts.myClips, items: toItems(myClips) } : undefined,
			favoriteClips.length > 0 ? { type: 'group' as const, label: i18n.ts.favorites, items: toItems(favoriteClips) } : undefined,
		],
		default: [...myClips, ...favoriteClips].find((x) => x.id === props.column.clipId)?.id ?? null,
	});
	if (canceled || clipIdOrOperation == null) {
		return;
	}

	let selected: Misskey.entities.Clip | undefined;
	if (clipIdOrOperation === '_CREATE_') {
		const { canceled: nameCanceled, result: name } = await os.inputText({ title: i18n.ts.createNewClip, placeholder: i18n.ts.name });
		if (nameCanceled || name == null || name === '') {
			return;
		}
		selected = await os.apiWithDialog('clips/create', { name, isPublic: false });
		clipsCache.delete();
	} else {
		selected = [...myClips, ...favoriteClips].find((x) => x.id === clipIdOrOperation);
	}
	if (selected != null) {
		updateColumn(props.column.id, { clipId: selected.id, timelineNameCache: selected.name });
	}
}

const menu: MenuItem[] = [
	{
		icon: 'ti ti-pencil',
		text: i18n.ts.selectClip,
		action: setClip,
	},
];
</script>
