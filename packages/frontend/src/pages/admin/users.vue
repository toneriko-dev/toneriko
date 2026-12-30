<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer _columnText">
		<div class="_gaps">
			<div :class="$style.inputs">
				<MkButton style="margin-left: auto" @click="resetQuery">{{ i18n.ts.reset }}</MkButton>
			</div>
			<div :class="$style.inputs">
				<MkSelect v-model="sort" :items="sortDef" style="flex: 1;">
					<template #label>{{ i18n.ts.sort }}</template>
				</MkSelect>
				<MkSelect v-model="state" :items="stateDef" style="flex: 1;">
					<template #label>{{ i18n.ts.state }}</template>
				</MkSelect>
				<MkSelect v-model="origin" :items="originDef" style="flex: 1;">
					<template #label>{{ i18n.ts.instance }}</template>
				</MkSelect>
			</div>
			<div :class="$style.inputs">
				<MkInput v-model="searchUsername" style="flex: 1;" type="text" :spellcheck="false">
					<template #prefix>@</template>
					<template #label>{{ i18n.ts.username }}</template>
				</MkInput>
				<MkInput v-model="searchHost" style="flex: 1;" type="text" :spellcheck="false" :disabled="paginator.computedParams?.value?.origin === 'local'">
					<template #prefix>@</template>
					<template #label>{{ i18n.ts.host }}</template>
				</MkInput>
			</div>

			<MkPagination v-slot="{items}" :paginator="paginator">
				<div :class="$style.users">
					<MkA v-for="user in items" :key="user.id" v-tooltip.mfm="`Last posted: ${user.updatedAt ? dateString(user.updatedAt) : 'Unknown'}`" :class="$style.user" :to="`/admin/user/${user.id}`">
						<MkUserCardMini :user="user"/>
					</MkA>
				</div>
			</MkPagination>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, markRaw, ref, watchEffect } from 'vue';
import * as Misskey from 'misskey-js';
import { defaultMemoryStorage } from '@/utility/memory-storage.js';
import MkButton from '@/components/form/MkButton.vue';
import MkInput from '@/components/form/MkInput.vue';
import MkSelect from '@/components/form/MkSelect.vue';
import MkPagination from '@/components/layout/MkPagination.vue';
import * as os from '@/os.js';
import { lookupUser } from '@/features/admin-tool/admin-lookup.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import { useMkSelect } from '@/composables/useMkSelect.js';
import MkUserCardMini from '@/features/user/components/MkUserCardMini.vue';
import { dateString } from '@/filters/date.js';
import { Paginator } from '@/utility/paginator.js';
import { isJsonObject } from '@/local-storage.js';

type SearchQuery = {
	sort?: '-createdAt' | '+createdAt' | '-updatedAt' | '+updatedAt';
	state?: 'all' | 'available' | 'admin' | 'moderator' | 'suspended';
	origin?: 'combined' | 'local' | 'remote';
	username?: string;
	hostname?: string;
};

type SearchQueryCandidate = Record<string, unknown> & {
	sort?: unknown;
	state?: unknown;
	origin?: unknown;
	username?: unknown;
	hostname?: unknown;
};

function isSearchQuery(value: unknown): value is SearchQuery {
	if (!isJsonObject(value)) {
		return false;
	}
	const query = value as SearchQueryCandidate;
	if (
		query.sort !== undefined &&
		query.sort !== '-createdAt' &&
		query.sort !== '+createdAt' &&
		query.sort !== '-updatedAt' &&
		query.sort !== '+updatedAt'
	) {
		return false;
	}
	if (
		query.state !== undefined &&
		query.state !== 'all' &&
		query.state !== 'available' &&
		query.state !== 'admin' &&
		query.state !== 'moderator' &&
		query.state !== 'suspended'
	) {
		return false;
	}
	if (
		query.origin !== undefined &&
		query.origin !== 'combined' &&
		query.origin !== 'local' &&
		query.origin !== 'remote'
	) {
		return false;
	}
	if (query.username !== undefined && typeof query.username !== 'string') {
		return false;
	}
	if (query.hostname !== undefined && typeof query.hostname !== 'string') {
		return false;
	}
	return true;
}

const storedQuery = defaultMemoryStorage.getItem('admin-users-query', isSearchQuery) ?? {};

const { model: sort, def: sortDef } = useMkSelect({
	items: [
		{ label: `${i18n.ts.registeredDate} (${i18n.ts.ascendingOrder})`, value: '-createdAt' },
		{ label: `${i18n.ts.registeredDate} (${i18n.ts.descendingOrder})`, value: '+createdAt' },
		{ label: `${i18n.ts.lastUsed} (${i18n.ts.ascendingOrder})`, value: '-updatedAt' },
		{ label: `${i18n.ts.lastUsed} (${i18n.ts.descendingOrder})`, value: '+updatedAt' },
	],
	initialValue: storedQuery.sort ?? '+createdAt',
});
const { model: state, def: stateDef } = useMkSelect({
	items: [
		{ label: i18n.ts.all, value: 'all' },
		{ label: i18n.ts.normal, value: 'available' },
		{ label: i18n.ts.administrator, value: 'admin' },
		{ label: i18n.ts.moderator, value: 'moderator' },
		{ label: i18n.ts.suspend, value: 'suspended' },
	],
	initialValue: storedQuery.state ?? 'all',
});
const { model: origin, def: originDef } = useMkSelect({
	items: [
		{ label: i18n.ts.all, value: 'combined' },
		{ label: i18n.ts.local, value: 'local' },
		{ label: i18n.ts.remote, value: 'remote' },
	],
	initialValue: storedQuery.origin ?? 'local',
});
const searchUsername = ref(storedQuery.username ?? '');
const searchHost = ref(storedQuery.hostname ?? '');
const paginator = markRaw(
	new Paginator('admin/show-users', {
		limit: 10,
		computedParams: computed(() => ({
			sort: sort.value,
			state: state.value,
			origin: origin.value,
			username: searchUsername.value,
			hostname: searchHost.value,
		})),
		offsetMode: true,
	}),
);

function searchUser() {
	os.selectUser({ includeSelf: true }).then((user) => {
		show(user);
	});
}

async function addUser() {
	const { canceled: canceled1, result: username } = await os.inputText({
		title: i18n.ts.username,
	});
	if (canceled1 || username == null) {
		return;
	}

	const { canceled: canceled2, result: password } = await os.inputText({
		title: i18n.ts.password,
		type: 'password',
	});
	if (canceled2 || password == null) {
		return;
	}

	os.apiWithDialog('admin/accounts/create', {
		username,
		password,
	}).then((res) => {
		paginator.reload();
	});
}

function show(user: Misskey.entities.UserDetailed) {
	os.pageWindow(`/admin/user/${user.id}`);
}

function resetQuery() {
	sort.value = '+createdAt';
	state.value = 'all';
	origin.value = 'local';
	searchUsername.value = '';
	searchHost.value = '';
}

const headerActions = computed(() => [
	{
		icon: 'ti ti-search',
		text: i18n.ts.search,
		handler: searchUser,
	},
	{
		asFullButton: true,
		icon: 'ti ti-plus',
		text: i18n.ts.addUser,
		handler: addUser,
	},
	{
		asFullButton: true,
		// 検索と見分けられるよう、照会は別のアイコンにする
		icon: 'ti ti-user-search',
		text: i18n.ts.lookup,
		handler: lookupUser,
	},
]);

const headerTabs = computed(() => []);

watchEffect(() => {
	defaultMemoryStorage.setItem('admin-users-query', {
		sort: sort.value,
		state: state.value,
		origin: origin.value,
		username: searchUsername.value,
		hostname: searchHost.value,
	});
});

definePage(() => ({
	title: i18n.ts.users,
	icon: 'ti ti-users',
}));
</script>

<style lang="scss" module>
.inputs {
	display: flex;
	gap: 8px;
	flex-wrap: wrap;
}

.users {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(270px, 1fr));
	gap: 12px;

	> .user:hover {
		text-decoration: none;
	}
}
</style>
