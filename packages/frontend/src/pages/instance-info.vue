<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader v-model:tab="tab" :actions="headerActions" :tabs="headerTabs" :swipable="true">
	<div v-if="instance" class="_spacer _columnText">
		<div v-if="tab === 'overview'" class="_gaps_m">
			<div :class="$style.faviconAndName">
				<img v-if="faviconUrl" :src="faviconUrl" alt="" :class="$style.icon"/>
				<span :class="$style.name">{{ instance.name || `(${i18n.ts.unknown})` }}</span>
			</div>
			<div style="display: flex; flex-direction: column; gap: 1em;">
				<MkKeyValue :copy="host" oneline>
					<template #key>Host</template>
					<template #value><span class="_monospace"><MkLink :url="`https://${host}`">{{ host }}</MkLink></span></template>
				</MkKeyValue>
				<MkKeyValue oneline>
					<template #key>{{ i18n.ts.software }}</template>
					<template #value><span class="_monospace">{{ instance.softwareName || `(${i18n.ts.unknown})` }} / {{ instance.softwareVersion || `(${i18n.ts.unknown})` }}</span></template>
				</MkKeyValue>
				<MkKeyValue oneline>
					<template #key>{{ i18n.ts.administrator }}</template>
					<template #value>{{ instance.maintainerName || `(${i18n.ts.unknown})` }} ({{ instance.maintainerEmail || `(${i18n.ts.unknown})` }})</template>
				</MkKeyValue>
			</div>
			<MkKeyValue>
				<template #key>{{ i18n.ts.description }}</template>
				<template #value>{{ instance.description }}</template>
			</MkKeyValue>

			<FormSection v-if="iAmModerator">
				<template #label>Moderation</template>
				<div class="_gaps_s">
					<MkKeyValue>
						<template #key>
							{{ i18n.ts._delivery.status }}
						</template>
						<template #value>
							{{ i18n.ts._delivery._type[suspensionState] }}
						</template>
					</MkKeyValue>
					<MkButton v-if="suspensionState === 'none'" :disabled="!instance" danger @click="stopDelivery">{{ i18n.ts._delivery.stop }}</MkButton>
					<MkButton v-if="suspensionState !== 'none'" :disabled="!instance || suspensionState == 'softwareSuspended'" @click="resumeDelivery">{{ i18n.ts._delivery.resume }}</MkButton>
					<MkSwitch v-model="isBlocked" :disabled="!meta || !instance" @update:modelValue="toggleBlock">{{ i18n.ts.blockThisInstance }}</MkSwitch>
					<MkSwitch v-model="isSilenced" :disabled="!meta || !instance" @update:modelValue="toggleSilenced">{{ i18n.ts.silenceThisInstance }}</MkSwitch>
					<MkSwitch v-model="isMediaSilenced" :disabled="!meta || !instance" @update:modelValue="toggleMediaSilenced">{{ i18n.ts.mediaSilenceThisInstance }}</MkSwitch>
					<MkButton @click="refreshMetadata"><i class="ti ti-refresh"></i> Refresh metadata</MkButton>
					<MkTextarea v-model="moderationNote" manualSave>
						<template #label>{{ i18n.ts.moderationNote }}</template>
						<template #caption>{{ i18n.ts.moderationNoteDescription }}</template>
					</MkTextarea>
				</div>
			</FormSection>

			<FormSection>
				<MkKeyValue oneline style="margin: 1em 0;">
					<template #key>{{ i18n.ts.registeredAt }}</template>
					<template #value><MkTime mode="detail" :time="instance.firstRetrievedAt"/></template>
				</MkKeyValue>
				<MkKeyValue oneline style="margin: 1em 0;">
					<template #key>{{ i18n.ts.updatedAt }}</template>
					<template #value><MkTime mode="detail" :time="instance.infoUpdatedAt"/></template>
				</MkKeyValue>
				<MkKeyValue oneline style="margin: 1em 0;">
					<template #key>{{ i18n.ts.latestRequestReceivedAt }}</template>
					<template #value><MkTime v-if="instance.latestRequestReceivedAt" :time="instance.latestRequestReceivedAt"/><span v-else>N/A</span></template>
				</MkKeyValue>
			</FormSection>

			<FormSection>
				<MkKeyValue oneline style="margin: 1em 0;">
					<template #key>Following (Pub)</template>
					<template #value>{{ number(instance.followingCount) }}</template>
				</MkKeyValue>
				<MkKeyValue oneline style="margin: 1em 0;">
					<template #key>Followers (Sub)</template>
					<template #value>{{ number(instance.followersCount) }}</template>
				</MkKeyValue>
			</FormSection>

			<FormSection>
				<template #label>Well-known resources</template>
				<FormLink :to="`https://${host}/.well-known/host-meta`" external style="margin-bottom: 8px;">host-meta</FormLink>
				<FormLink :to="`https://${host}/.well-known/host-meta.json`" external style="margin-bottom: 8px;">host-meta.json</FormLink>
				<FormLink :to="`https://${host}/.well-known/nodeinfo`" external style="margin-bottom: 8px;">nodeinfo</FormLink>
				<FormLink :to="`https://${host}/robots.txt`" external style="margin-bottom: 8px;">robots.txt</FormLink>
				<FormLink :to="`https://${host}/manifest.json`" external style="margin-bottom: 8px;">manifest.json</FormLink>
			</FormSection>
		</div>
		<div v-else-if="tab === 'chart'" class="_gaps_m">
			<div>
				<div :class="$style.selects">
					<MkSelect v-model="chartSrc" :items="chartSrcDef" style="margin: 0 10px 0 0; flex: 1;">
					</MkSelect>
				</div>
				<div>
					<div :class="$style.label">{{ i18n.tsx.recentNHours({ n: 90 }) }}</div>
					<MkChart :src="chartSrc" span="hour" :limit="90" :args="{ host: host }" :detailed="true"></MkChart>
					<div :class="$style.label">{{ i18n.tsx.recentNDays({ n: 90 }) }}</div>
					<MkChart :src="chartSrc" span="day" :limit="90" :args="{ host: host }" :detailed="true"></MkChart>
				</div>
			</div>
		</div>
		<div v-else-if="tab === 'users'" class="_gaps_m">
			<MkPagination v-slot="{ items }" :paginator="usersPaginator">
				<div :class="$style.users">
					<MkA v-for="user in items" :key="user.id" v-tooltip.mfm="`Last posted: ${user.updatedAt ? dateString(user.updatedAt) : 'unknown'}`" :to="`/admin/user/${user.id}`">
						<MkUserCardMini :user="user"/>
					</MkA>
				</div>
			</MkPagination>
		</div>
		<div v-else-if="tab === 'raw'" class="_gaps_m">
			<MkObjectView tall :value="instance">
			</MkObjectView>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { ref, computed, watch, markRaw } from 'vue';
import * as Misskey from 'misskey-js';
import type { ChartSrc } from '@/features/chart/components/MkChart.vue';
import MkChart from '@/features/chart/components/MkChart.vue';
import MkObjectView from '@/components/display/MkObjectView.vue';
import FormLink from '@/components/form/link.vue';
import MkLink from '@/features/link-preview/components/MkLink.vue';
import MkButton from '@/components/form/MkButton.vue';
import FormSection from '@/components/form/section.vue';
import MkKeyValue from '@/components/display/MkKeyValue.vue';
import MkSelect from '@/components/form/MkSelect.vue';
import MkSwitch from '@/components/form/MkSwitch.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import number from '@/filters/number.js';
import { iAmModerator, iAmAdmin } from '@/i.js';
import { definePage } from '@/page.js';
import { i18n } from '@/i18n.js';
import MkUserCardMini from '@/features/user/components/MkUserCardMini.vue';
import MkPagination from '@/components/layout/MkPagination.vue';
import { getProxiedImageUrlNullable } from '@/utility/media-proxy.js';
import { dateString } from '@/filters/date.js';
import { useMkSelect } from '@/composables/useMkSelect.js';
import MkTextarea from '@/components/form/MkTextarea.vue';
import { Paginator } from '@/utility/paginator.js';

const props = defineProps<{
	host: string;
}>();

const tab = ref('overview');

const { model: chartSrc, def: chartSrcDef } = useMkSelect({
	items: [
		{ label: i18n.ts._instanceCharts.requests, value: 'instance-requests' },
		{ label: i18n.ts._instanceCharts.users, value: 'instance-users' },
		{ label: i18n.ts._instanceCharts.usersTotal, value: 'instance-users-total' },
		{ label: i18n.ts._instanceCharts.notes, value: 'instance-notes' },
		{ label: i18n.ts._instanceCharts.notesTotal, value: 'instance-notes-total' },
		{ label: i18n.ts._instanceCharts.ff, value: 'instance-ff' },
		{ label: i18n.ts._instanceCharts.ffTotal, value: 'instance-ff-total' },
		{ label: i18n.ts._instanceCharts.cacheSize, value: 'instance-drive-usage' },
		{ label: i18n.ts._instanceCharts.cacheSizeTotal, value: 'instance-drive-usage-total' },
		{ label: i18n.ts._instanceCharts.files, value: 'instance-drive-files' },
		{ label: i18n.ts._instanceCharts.filesTotal, value: 'instance-drive-files-total' },
	],
	initialValue: 'instance-requests',
});
const meta = ref<Misskey.entities.AdminMetaResponse | null>(null);
const instance = ref<Misskey.entities.FederationInstance | null>(null);
const suspensionState = ref<
	'none' | 'manuallySuspended' | 'goneSuspended' | 'autoSuspendedForNotResponding' | 'softwareSuspended'
>('none');
const isBlocked = ref(false);
const isSilenced = ref(false);
const isMediaSilenced = ref(false);
const faviconUrl = ref<string | null>(null);
const moderationNote = ref('');

const usersPaginator = iAmModerator
	? markRaw(
			new Paginator('admin/show-users', {
				limit: 10,
				params: {
					sort: '+updatedAt',
					state: 'all',
					hostname: props.host,
				},
				offsetMode: true,
			}),
		)
	: markRaw(
			new Paginator('users', {
				limit: 10,
				params: {
					sort: '+updatedAt',
					state: 'all',
					hostname: props.host,
				},
				offsetMode: true,
			}),
		);

if (iAmModerator) {
	watch(moderationNote, async () => {
		// 読み込みで値を入れたときにも呼ばれるので、読み込んだ値と同じなら送らない。
		if (instance.value == null || moderationNote.value === (instance.value.moderationNote ?? '')) {
			return;
		}
		const inst = instance.value;
		const note = moderationNote.value;
		await misskeyApi('admin/federation/update-instance', {
			host: inst.host,
			moderationNote: note,
		}).then(() => {
			inst.moderationNote = note;
		}, showError);
	});
}

async function _fetch_(): Promise<void> {
	if (iAmAdmin) {
		meta.value = await misskeyApi('admin/meta');
	}
	instance.value = await misskeyApi('federation/show-instance', {
		host: props.host,
	});
	suspensionState.value = instance.value?.suspensionState ?? 'none';
	isBlocked.value = instance.value?.isBlocked ?? false;
	isSilenced.value = instance.value?.isSilenced ?? false;
	isMediaSilenced.value = instance.value?.isMediaSilenced ?? false;
	faviconUrl.value =
		getProxiedImageUrlNullable(instance.value?.faviconUrl, 'preview') ??
		getProxiedImageUrlNullable(instance.value?.iconUrl, 'preview');
	moderationNote.value = instance.value?.moderationNote ?? '';
}

function showError(err: unknown) {
	void os.alertApiError(err);
}

type HostListKey = 'blockedHosts' | 'silencedHosts' | 'mediaSilencedHosts';

/**
 * ブロック・サイレンスのスイッチの反映。失敗したらスイッチを戻して理由を出す (戻さないと、保存されていない状態が
 * 画面に残る)。成功したら手元の meta も更新する (続けて切り替えたときに古い一覧から送らないため)。
 */
async function updateHostList(key: HostListKey, enabled: boolean, revert: () => void): Promise<void> {
	if (!iAmAdmin || meta.value == null || instance.value == null) {
		return;
	}
	const { host } = instance.value;
	const current = meta.value[key] ?? [];
	const next = enabled ? current.filter((x) => x !== host).concat([host]) : current.filter((x) => x !== host);
	try {
		await misskeyApi('admin/update-meta', { [key]: next });
		meta.value = { ...meta.value, [key]: next };
	} catch (err) {
		revert();
		showError(err);
	}
}

async function toggleBlock(): Promise<void> {
	const enabled = isBlocked.value;
	await updateHostList('blockedHosts', enabled, () => {
		isBlocked.value = !enabled;
	});
}

async function toggleSilenced(): Promise<void> {
	const enabled = isSilenced.value;
	await updateHostList('silencedHosts', enabled, () => {
		isSilenced.value = !enabled;
	});
}

async function toggleMediaSilenced(): Promise<void> {
	const enabled = isMediaSilenced.value;
	await updateHostList('mediaSilencedHosts', enabled, () => {
		isMediaSilenced.value = !enabled;
	});
}

async function setDeliverySuspended(suspended: boolean): Promise<void> {
	if (!iAmModerator || instance.value == null) {
		return;
	}
	const previous = suspensionState.value;
	suspensionState.value = suspended ? 'manuallySuspended' : 'none';
	try {
		await misskeyApi('admin/federation/update-instance', {
			host: instance.value.host,
			isSuspended: suspended,
		});
	} catch (err) {
		// 保存されていない停止・再開を画面に残さない。
		suspensionState.value = previous;
		showError(err);
	}
}

async function stopDelivery(): Promise<void> {
	await setDeliverySuspended(true);
}

async function resumeDelivery(): Promise<void> {
	await setDeliverySuspended(false);
}

function refreshMetadata(): void {
	if (!iAmModerator) {
		return;
	}
	if (!instance.value) {
		throw new Error('No instance?');
	}
	misskeyApi('admin/federation/refresh-remote-instance-metadata', {
		host: instance.value.host,
	});
	os.alert({
		text: 'Refresh requested',
	});
}

_fetch_();

const headerActions = computed(() => [
	{
		text: `https://${props.host}`,
		icon: 'ti ti-external-link',
		handler: () => {
			window.open(`https://${props.host}`, '_blank', 'noopener');
		},
	},
]);

const headerTabs = computed(() => [
	{
		key: 'overview',
		title: i18n.ts.overview,
		icon: 'ti ti-info-circle',
	},
	...(iAmModerator
		? [
				{
					key: 'chart',
					title: i18n.ts.charts,
					icon: 'ti ti-chart-line',
				},
				{
					key: 'users',
					title: i18n.ts.users,
					icon: 'ti ti-users',
				},
			]
		: []),
	{
		key: 'raw',
		title: 'Raw',
		icon: 'ti ti-code',
	},
]);

definePage(() => ({
	title: props.host,
	icon: 'ti ti-server',
}));
</script>

<style lang="scss" module>
.faviconAndName {
	display: flex;
	align-items: center;
}
.icon {
	display: block;
	margin: 0 16px 0 0;
	height: 64px;
	border-radius: 8px;
}
.name {
	word-break: break-all;
}
.selects {
	display: flex;
	margin: 0 0 16px 0;
}
.label {
	margin-bottom: 12px;
	font-weight: bold;
}
.users {
	display: grid;
	grid-template-columns: repeat(auto-fill,minmax(270px,1fr));
	gap: 12px;
}
</style>
