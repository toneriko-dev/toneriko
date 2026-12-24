<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer" style="--MI_SPACER-w: 900px;">
		<div class="_gaps">
			<MkInfo>{{ i18n.ts._announcement.shouldNotBeUsedToPresentPermanentInfo }}</MkInfo>
			<MkInfo v-if="announcementsStatus === 'active' && announcements.length > 5" warn>{{ i18n.ts._announcement.tooManyActiveAnnouncementDescription }}</MkInfo>

			<MkSelect v-model="announcementsStatus" :items="announcementsStatusDef">
				<template #label>{{ i18n.ts.filter }}</template>
			</MkSelect>

			<MkLoading v-if="loading"/>
			<MkError v-else-if="fetchError" @retry="refresh()"/>

			<MkResult v-else-if="announcements.length === 0" type="empty"/>

			<template v-else>
				<MkFolder v-for="(announcement, index) in announcements" :key="announcement.id ?? announcement._id ?? index" :defaultOpen="announcement.id == null">
					<template #label>{{ announcement.title }}</template>
					<template #icon>
						<i v-if="announcement.icon === 'info'" class="ti ti-info-circle"></i>
						<i v-else-if="announcement.icon === 'warning'" class="ti ti-alert-triangle" style="color: var(--MI_THEME-warn);"></i>
						<i v-else-if="announcement.icon === 'error'" class="ti ti-circle-x" style="color: var(--MI_THEME-error);"></i>
						<i v-else-if="announcement.icon === 'success'" class="ti ti-check" style="color: var(--MI_THEME-success);"></i>
					</template>
					<template #caption>{{ announcement.text }}</template>
					<template #footer>
						<div class="_buttons">
							<MkButton rounded primary @click="save(announcement)"><i class="ti ti-device-floppy"></i> {{ i18n.ts.save }}</MkButton>
							<MkButton v-if="announcement.id != null && announcement.isActive" rounded @click="archive(announcement)"><i class="ti ti-check"></i> {{ i18n.ts._announcement.end }} ({{ i18n.ts.archive }})</MkButton>
							<MkButton v-if="announcement.id != null && !announcement.isActive" rounded @click="unarchive(announcement)"><i class="ti ti-restore"></i> {{ i18n.ts.unarchive }}</MkButton>
							<MkButton v-if="announcement.id != null" rounded danger @click="del(announcement)"><i class="ti ti-trash"></i> {{ i18n.ts.delete }}</MkButton>
						</div>
					</template>

					<div class="_gaps">
						<MkInput v-model="announcement.title">
							<template #label>{{ i18n.ts.title }}</template>
						</MkInput>
						<MkTextarea v-model="announcement.text" mfmAutocomplete :mfmPreview="true">
							<template #label>{{ i18n.ts.text }}</template>
						</MkTextarea>
						<MkInput v-model="announcement.imageUrl" type="url">
							<template #label>{{ i18n.ts.imageUrl }}</template>
						</MkInput>
						<MkRadios
							v-model="announcement.icon"
							:options="[
								{ value: 'info', icon: 'ti ti-info-circle' },
								{ value: 'warning', icon: 'ti ti-alert-triangle', iconStyle: 'color: var(--MI_THEME-warn);' },
								{ value: 'error', icon: 'ti ti-circle-x', iconStyle: 'color: var(--MI_THEME-error);' },
								{ value: 'success', icon: 'ti ti-check', iconStyle: 'color: var(--MI_THEME-success);' },
							]"
						>
							<template #label>{{ i18n.ts.icon }}</template>
						</MkRadios>
						<MkRadios
							v-model="announcement.display"
							:options="[
								{ value: 'normal', label: i18n.ts.normal },
								{ value: 'banner', label: i18n.ts.banner },
								{ value: 'dialog', label: i18n.ts.dialog },
							]"
						>
							<template #label>{{ i18n.ts.display }}</template>
						</MkRadios>
						<MkInfo v-if="announcement.display === 'dialog'" warn>{{ i18n.ts._announcement.dialogAnnouncementUxWarn }}</MkInfo>
						<MkSwitch v-model="announcement.forExistingUsers" :helpText="i18n.ts._announcement.forExistingUsersDescription">
							{{ i18n.ts._announcement.forExistingUsers }}
						</MkSwitch>
						<MkSwitch v-model="announcement.silence" :helpText="i18n.ts._announcement.silenceDescription">
							{{ i18n.ts._announcement.silence }}
						</MkSwitch>
						<MkSwitch v-model="announcement.needConfirmationToRead" :helpText="i18n.ts._announcement.needConfirmationToReadDescription">
							{{ i18n.ts._announcement.needConfirmationToRead }}
						</MkSwitch>
						<MkInput v-model="announcement.autoArchiveAtInput" type="datetime-local">
							<template #label>{{ i18n.ts._announcement.autoArchiveAt }}</template>
							<template #caption>{{ i18n.ts._announcement.autoArchiveAtDescription }}</template>
						</MkInput>
						<p v-if="announcement.reads">{{ i18n.tsx.nUsersRead({ n: announcement.reads }) }}</p>
					</div>
				</MkFolder>
				<MkLoading v-if="loadingMore"/>
				<MkButton v-if="hasMore && lastPersistedId != null" data-cy-announcements-more :disabled="loadingMore" @click="more()">
					<i class="ti ti-reload"></i>{{ i18n.ts.more }}
				</MkButton>
			</template>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { ref, computed, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/form/MkButton.vue';
import MkInput from '@/components/form/MkInput.vue';
import MkSelect from '@/components/form/MkSelect.vue';
import MkSwitch from '@/components/form/MkSwitch.vue';
import MkRadios from '@/components/form/MkRadios.vue';
import MkInfo from '@/components/display/MkInfo.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import MkFolder from '@/components/layout/MkFolder.vue';
import MkTextarea from '@/components/form/MkTextarea.vue';
import { genId } from '@/utility/id.js';
import {
	autoArchiveAtErrors,
	fromAutoArchiveAtInput,
	toAutoArchiveAtInput,
} from '@/features/announcement/auto-archive.js';
import { useMkSelect } from '@/composables/useMkSelect.js';

const { model: announcementsStatus, def: announcementsStatusDef } = useMkSelect({
	items: [
		{ label: i18n.ts.active, value: 'active' },
		{ label: i18n.ts.archived, value: 'archived' },
	],
	initialValue: 'active',
});

const loading = ref(true);
const fetchError = ref(false);
const loadingMore = ref(false);
const pageSize = 10;
const hasMore = ref(false);
let listGeneration = 0;

const announcements = ref<
	(Omit<
		Misskey.entities.AdminAnnouncementsListResponse[number],
		'id' | 'createdAt' | 'updatedAt' | 'reads' | 'isActive' | 'autoArchiveAt'
	> & {
		id: string | null;
		_id?: string;
		autoArchiveAt?: string | null;
		autoArchiveAtInput: string;
		isActive?: Misskey.entities.AdminAnnouncementsListResponse[number]['isActive'];
		reads?: Misskey.entities.AdminAnnouncementsListResponse[number]['reads'];
	})[]
>([]);
const lastPersistedId = computed(() => announcements.value.findLast((announcement) => announcement.id != null)?.id ?? null);

watch(announcementsStatus, (status) => refresh(status), { immediate: true });

function add() {
	announcements.value.unshift({
		_id: genId(),
		id: null,
		title: 'New announcement',
		text: '',
		imageUrl: null,
		icon: 'info',
		display: 'normal',
		forExistingUsers: false,
		silence: false,
		needConfirmationToRead: false,
		userId: null,
		autoArchiveAtInput: '',
	});
}

function toEditable(announcement: Misskey.entities.AdminAnnouncementsListResponse[number]) {
	return { ...announcement, autoArchiveAtInput: toAutoArchiveAtInput(announcement.autoArchiveAt) };
}

function toRequest(announcement: (typeof announcements)['value'][number]) {
	const { _id, autoArchiveAtInput, autoArchiveAt, ...data } = announcement;
	return { ...data, autoArchiveAt: fromAutoArchiveAtInput(autoArchiveAtInput, autoArchiveAt) };
}

async function del(announcement: (typeof announcements)['value'][number]) {
	if (announcement.id == null) {
		return;
	}
	const { canceled } = await os.confirm({
		type: 'warning',
		text: i18n.tsx.deleteAreYouSure({ x: announcement.title }),
	});
	if (canceled) {
		return;
	}
	announcements.value = announcements.value.filter((x) => x !== announcement);
	misskeyApi('admin/announcements/delete', {
		id: announcement.id,
	});
}

async function archive(announcement: (typeof announcements)['value'][number]) {
	if (announcement.id == null) {
		return;
	}
	await os.apiWithDialog(
		'admin/announcements/update',
		{
			...toRequest(announcement),
			id: announcement.id,
			isActive: false,
		},
		undefined,
		autoArchiveAtErrors,
	);
	refresh();
}

async function unarchive(announcement: (typeof announcements)['value'][number]) {
	if (announcement.id == null) {
		return;
	}
	const data = toRequest(announcement);
	await os.apiWithDialog(
		'admin/announcements/update',
		{
			...data,
			id: announcement.id,
			isActive: true,
			// 過ぎた終了日時を残すと、戻しても終わったままになる。
			autoArchiveAt: data.autoArchiveAt != null && data.autoArchiveAt <= Date.now() ? null : data.autoArchiveAt,
		},
		undefined,
		autoArchiveAtErrors,
	);
	refresh();
}

async function save(announcement: (typeof announcements)['value'][number]) {
	const data = toRequest(announcement);
	if (announcement.id == null) {
		await os.apiWithDialog('admin/announcements/create', data, undefined, autoArchiveAtErrors);
		refresh();
	} else {
		await os.apiWithDialog(
			'admin/announcements/update',
			{
				...data,
				id: announcement.id,
			},
			undefined,
			autoArchiveAtErrors,
		);
		announcement.autoArchiveAt = data.autoArchiveAt == null ? null : new Date(data.autoArchiveAt).toISOString();
	}
}

async function more() {
	const untilId = lastPersistedId.value;
	if (untilId == null || loadingMore.value || !hasMore.value) return;
	const status = announcementsStatus.value;
	const generation = listGeneration;
	loadingMore.value = true;
	try {
		const announcementResponse = await misskeyApi('admin/announcements/list', {
			status,
			limit: pageSize,
			untilId,
		});
		if (generation !== listGeneration || status !== announcementsStatus.value) return;
		announcements.value = announcements.value.concat(announcementResponse.map(toEditable));
		hasMore.value = announcementResponse.length === pageSize;
	} finally {
		if (generation === listGeneration) loadingMore.value = false;
	}
}

function refresh(status = announcementsStatus.value) {
	const generation = ++listGeneration;
	loading.value = true;
	fetchError.value = false;
	loadingMore.value = false;
	misskeyApi('admin/announcements/list', {
		status,
		limit: pageSize,
	}).then(
		(announcementResponse) => {
			if (generation !== listGeneration || status !== announcementsStatus.value) return;
			announcements.value = announcementResponse.map(toEditable);
			hasMore.value = announcementResponse.length === pageSize;
			loading.value = false;
		},
		() => {
			// 失敗を放置すると読み込み表示のまま戻れない。古いフィルタの失敗は今の表示に反映しない。
			if (generation !== listGeneration || status !== announcementsStatus.value) return;
			fetchError.value = true;
			loading.value = false;
		},
	);
}

const headerActions = computed(() => [
	{
		asFullButton: true,
		icon: 'ti ti-plus',
		text: i18n.ts.add,
		handler: add,
		disabled: announcementsStatus.value === 'archived',
	},
]);

const headerTabs = computed(() => []);

definePage(() => ({
	title: i18n.ts.announcements,
	icon: 'ti ti-speakerphone',
}));
</script>
