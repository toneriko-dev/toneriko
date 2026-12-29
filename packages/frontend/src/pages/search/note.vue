<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps">
	<div class="_gaps _columnControl">
		<MkInput
			v-model="searchQuery"
			large
			autofocus
			type="search"
			@enter.prevent="search"
		>
			<template #prefix><i class="ti ti-search"></i></template>
		</MkInput>
		<MkFoldableSection expanded>
			<template #header>{{ i18n.ts.options }}</template>

			<div class="_gaps_m">
				<div :class="$style.dateGrid">
					<MkInput v-model="rangeStartAt" type="datetime-local">
						<template #label>{{ i18n.ts._search.postFrom }}</template>
					</MkInput>
					<MkInput v-model="rangeEndAt" type="datetime-local">
						<template #label>{{ i18n.ts._search.postTo }}</template>
					</MkInput>
				</div>

				<MkFoldableSection>
					<template #header>{{ i18n.ts._search.contentFilters }}</template>

					<div :class="$style.filterGrid">
						<MkSelect v-model="filesFilter" :items="booleanFilterDef">
							<template #label>{{ i18n.ts.file }}</template>
						</MkSelect>
						<MkSelect v-model="sensitiveFilesFilter" :items="booleanFilterDef" :disabled="filesFilter === 'exclude'">
							<template #label>{{ i18n.ts.sensitive }}</template>
						</MkSelect>
						<MkSelect v-model="repliesFilter" :items="booleanFilterDef">
							<template #label>{{ i18n.ts.replies }}</template>
						</MkSelect>
						<MkSelect v-model="quotesFilter" :items="booleanFilterDef">
							<template #label>{{ i18n.ts.quote }}</template>
						</MkSelect>
						<MkSelect v-model="cwFilter" :items="booleanFilterDef">
							<template #label>{{ i18n.ts._search.cw }}</template>
						</MkSelect>
						<MkSelect v-model="visibilityFilter" :items="visibilityFilterDef">
							<template #label>{{ i18n.ts.visibility }}</template>
						</MkSelect>
					</div>
				</MkFoldableSection>

				<MkRadios
					v-model="searchScope"
					:options="searchScopeDef"
				>
				</MkRadios>

				<div v-if="instance.federation !== 'none' && searchScope === 'server'" :class="$style.subOptionRoot">
					<MkInput
						v-model="hostInput"
						:placeholder="i18n.ts._search.serverHostPlaceholder"
						@enter.prevent="search"
					>
						<template #label>{{ i18n.ts._search.pleaseEnterServerHost }}</template>
						<template #prefix><i class="ti ti-server"></i></template>
					</MkInput>
				</div>

				<div v-if="searchScope === 'user'" :class="$style.subOptionRoot">
					<div :class="$style.userSelectLabel">{{ i18n.ts._search.pleaseSelectUser }}</div>
					<div class="_gaps">
						<div v-if="user == null" :class="$style.userSelectButtons">
							<div v-if="$i != null">
								<MkButton
									transparent
									:class="$style.userSelectButton"
									@click="selectSelf"
								>
									<div :class="$style.userSelectButtonInner">
										<span><i class="ti ti-plus"></i><i class="ti ti-user"></i></span>
										<span>{{ i18n.ts.selectSelf }}</span>
									</div>
								</MkButton>
							</div>
							<div :style="$i == null ? 'grid-column: span 2;' : undefined">
								<MkButton
									transparent
									:class="$style.userSelectButton"
									@click="selectUser"
								>
									<div :class="$style.userSelectButtonInner">
										<span><i class="ti ti-plus"></i></span>
										<span>{{ i18n.ts.selectUser }}</span>
									</div>
								</MkButton>
							</div>
						</div>
						<div v-else :class="$style.userSelectedButtons">
							<div style="overflow: hidden;">
								<MkUserCardMini
									:user="user"
									:withChart="false"
								/>
							</div>
							<div>
								<button
									class="_button"
									:class="$style.userSelectedRemoveButton"
									@click="removeUser"
								>
									<i class="ti ti-x"></i>
								</button>
							</div>
						</div>
					</div>
				</div>
			</div>
		</MkFoldableSection>
		<div>
			<MkButton
				large
				primary
				gradate
				rounded
				:disabled="searchParams == null"
				style="margin: 0 auto;"
				@click="search"
			>
				{{ i18n.ts.search }}
			</MkButton>
		</div>
	</div>

	<MkFoldableSection v-if="paginator">
		<template #header>{{ i18n.ts.searchResult }}</template>
		<MkNotesTimeline :key="`searchNotes:${key}`" :paginator="paginator"/>
	</MkFoldableSection>
</div>
</template>

<script lang="ts" setup>
import { computed, markRaw, ref, shallowRef, toRef } from 'vue';
import { host as localHost } from '@/shared/utility/config.js';
import type * as Misskey from 'misskey-js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { apLookup, openSearchShortcut } from '@/features/search/lookup.js';
import { useRouter } from '@/composables/useRouter.js';
import MkButton from '@/components/form/MkButton.vue';
import MkFoldableSection from '@/components/layout/MkFoldableSection.vue';
import MkInput from '@/components/form/MkInput.vue';
import MkNotesTimeline from '@/features/note/components/MkNotesTimeline.vue';
import MkRadios from '@/components/form/MkRadios.vue';
import MkSelect from '@/components/form/MkSelect.vue';
import MkUserCardMini from '@/features/user/components/MkUserCardMini.vue';
import { Paginator } from '@/utility/paginator.js';
import type { MkRadiosOption } from '@/components/form/MkRadios.vue';
import type { MkSelectItem } from '@/components/form/MkSelect.vue';
import { useMkSelect } from '@/composables/useMkSelect.js';

const props = withDefaults(
	defineProps<{
		query?: string;
		userId?: string;
		username?: string;
		host?: string | null;
	}>(),
	{
		query: '',
		host: '',
	},
);

const router = useRouter();

const key = ref(0);
const paginator = shallowRef<Paginator<'notes/search'> | null>(null);

const searchQuery = ref(toRef(props, 'query').value);
const hostInput = ref(toRef(props, 'host').value);
const rangeStartAt = ref<string | null>(null);
const rangeEndAt = ref<string | null>(null);

type BooleanFilter = 'all' | 'include' | 'exclude';

const booleanFilterDef = computed<MkSelectItem<BooleanFilter>[]>(() => [
	{ label: i18n.ts.all, value: 'all' },
	{ label: i18n.ts._search.include, value: 'include' },
	{ label: i18n.ts._search.exclude, value: 'exclude' },
]);
const { model: filesFilter } = useMkSelect({ items: booleanFilterDef, initialValue: 'all' });
const { model: sensitiveFilesFilter } = useMkSelect({ items: booleanFilterDef, initialValue: 'all' });
const { model: repliesFilter } = useMkSelect({ items: booleanFilterDef, initialValue: 'all' });
const { model: quotesFilter } = useMkSelect({ items: booleanFilterDef, initialValue: 'all' });
const { model: cwFilter } = useMkSelect({ items: booleanFilterDef, initialValue: 'all' });

type VisibilityFilter = (typeof Misskey.noteVisibilities)[number] | null;

const visibilityFilterDef = computed<MkSelectItem<VisibilityFilter>[]>(() => [
	{ label: i18n.ts.all, value: null },
	{ label: i18n.ts._visibility.public, value: 'public' },
	{ label: i18n.ts._visibility.home, value: 'home' },
	{ label: i18n.ts._visibility.followers, value: 'followers' },
	{ label: i18n.ts._visibility.specified, value: 'specified' },
]);
const { model: visibilityFilter } = useMkSelect({ items: visibilityFilterDef, initialValue: null });

const user = shallowRef<Misskey.entities.UserDetailed | null>(null);

//#region set user
let fetchedUser: Misskey.entities.UserDetailed | null = null;

if (props.userId) {
	fetchedUser = await misskeyApi('users/show', {
		userId: props.userId,
	}).catch(() => null);
}

if (props.username && fetchedUser == null) {
	fetchedUser = await misskeyApi('users/show', {
		username: props.username,
		...(props.host ? { host: props.host } : {}),
	}).catch(() => null);
}

if (fetchedUser != null) {
	user.value = fetchedUser;
}

// 指定されたユーザーを取得できなかったときに全体の検索へ切り替えると、そのユーザーの投稿を探したつもりで
// 全員の投稿を探すことになる。範囲はユーザーのまま (未選択) にして、見つからなかったことを伝える。
const requestedUserMissing = (props.userId != null || props.username != null) && fetchedUser == null;
if (requestedUserMissing) {
	os.alert({ type: 'error', text: i18n.ts.noSuchUser });
}
//#endregion

const searchScope = ref<'all' | 'local' | 'server' | 'user'>(
	(() => {
		if (user.value != null || requestedUserMissing) {
			return 'user';
		}
		if (hostInput.value) {
			return 'server';
		}
		return 'all';
	})(),
);

const searchScopeDef = computed<MkRadiosOption[]>(() => {
	const options: MkRadiosOption[] = [];

	if (instance.federation !== 'none') {
		options.push({ value: 'all', label: i18n.ts._search.searchScopeAll });
	}

	options.push({
		value: 'local',
		label: instance.federation === 'none' ? i18n.ts._search.searchScopeAll : i18n.ts._search.searchScopeLocal,
	});

	if (instance.federation !== 'none') {
		options.push({ value: 'server', label: i18n.ts._search.searchScopeServer });
	}

	options.push({ value: 'user', label: i18n.ts._search.searchScopeUser });

	return options;
});

type SearchParams = {
	readonly query: string;
	readonly host?: string;
	readonly userId?: string;
	readonly rangeStartAt?: number | null;
	readonly rangeEndAt?: number | null;
	readonly withFiles?: boolean | null;
	readonly withSensitiveFiles?: boolean | null;
	readonly withReplies?: boolean | null;
	readonly withQuotes?: boolean | null;
	readonly withCw?: boolean | null;
	readonly visibility?: (typeof Misskey.noteVisibilities)[number] | null;
};

const fixHostIfLocal = (target: string | null | undefined) => {
	if (!target || target === localHost) {
		return '.';
	}
	return target;
};

const searchRange = () => {
	return {
		rangeStartAt: rangeStartAt.value ? new Date(rangeStartAt.value).getTime() : null,
		rangeEndAt: rangeEndAt.value ? new Date(rangeEndAt.value).getTime() : null,
	};
};

const toBooleanFilter = (value: BooleanFilter): boolean | null => (value === 'all' ? null : value === 'include');

const contentFilters = () => ({
	withFiles: toBooleanFilter(filesFilter.value),
	withSensitiveFiles: filesFilter.value === 'exclude' ? null : toBooleanFilter(sensitiveFilesFilter.value),
	withReplies: toBooleanFilter(repliesFilter.value),
	withQuotes: toBooleanFilter(quotesFilter.value),
	withCw: toBooleanFilter(cwFilter.value),
	visibility: visibilityFilter.value,
});

const searchParams = computed<SearchParams | null>(() => {
	const trimmedQuery = searchQuery.value.trim();
	if (!trimmedQuery) {
		return null;
	}

	if (searchScope.value === 'user') {
		if (user.value == null) {
			return null;
		}
		return {
			query: trimmedQuery,
			host: fixHostIfLocal(user.value.host),
			userId: user.value.id,
			...searchRange(),
			...contentFilters(),
		};
	}

	if (instance.federation !== 'none' && searchScope.value === 'server') {
		let trimmedHost = hostInput.value?.trim();
		if (!trimmedHost) {
			return null;
		}
		if (trimmedHost.startsWith('https://') || trimmedHost.startsWith('http://')) {
			try {
				trimmedHost = new URL(trimmedHost).host;
			} catch {
				/* URL として解釈できない場合は入力値をそのまま扱う。 */
			}
		}
		return {
			query: trimmedQuery,
			host: fixHostIfLocal(trimmedHost),
			...searchRange(),
			...contentFilters(),
		};
	}

	if (instance.federation === 'none' || searchScope.value === 'local') {
		return {
			query: trimmedQuery,
			host: '.',
			...searchRange(),
			...contentFilters(),
		};
	}

	return {
		query: trimmedQuery,
		...searchRange(),
		...contentFilters(),
	};
});

function selectUser() {
	os.selectUser({
		includeSelf: true,
	}).then((_user) => {
		user.value = _user;
	});
}

function selectSelf() {
	user.value = $i;
}

function removeUser() {
	user.value = null;
}

async function search() {
	if (searchParams.value == null) {
		return;
	}

	const opened = await openSearchShortcut(router, searchParams.value.query, {
		fetchApObject: apLookup,
		openTag: (tag) => {
			router.push('/tags/:tag', {
				params: {
					tag,
				},
			});
		},
	});
	if (opened) {
		return;
	}

	paginator.value = markRaw(
		new Paginator('notes/search', {
			limit: 10,
			params: {
				...searchParams.value,
			},
		}),
	);

	key.value++;
}
</script>
<style lang="scss" module>
.subOptionRoot {
	background: var(--MI_THEME-panel);
	border-radius: var(--MI-radius);
	padding: var(--MI-margin);
}

.dateGrid,
.filterGrid {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: var(--MI-margin);
}

@container (max-width: 500px) {
	.dateGrid,
	.filterGrid {
		grid-template-columns: minmax(0, 1fr);
	}
}

.userSelectLabel {
	font-size: 0.85em;
	padding: 0 0 8px;
	user-select: none;
}

.userSelectButtons {
	display: grid;
	grid-template-columns: auto 1fr;
	gap: 16px;
}

.userSelectButton {
	width: 100%;
	height: 100%;
	padding: 12px;
	border: 2px dashed color(from var(--MI_THEME-fg) srgb r g b / 0.5);
}

.userSelectButtonInner {
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: space-between;
	min-height: 38px;
}

.userSelectedButtons {
	display: grid;
	grid-template-columns: 1fr auto;
	align-items: center;
}

.userSelectedRemoveButton {
	width: 32px;
	height: 32px;
	color: #ff2a2a;
}
</style>
