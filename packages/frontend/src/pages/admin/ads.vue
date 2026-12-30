<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer _columnText">
		<MkSelect v-model="filterType" :items="filterTypeDef" :class="$style.input" @update:modelValue="filterItems">
			<template #label>{{ i18n.ts.state }}</template>
		</MkSelect>

		<div class="_gaps">
			<div v-for="ad in ads" class="_panel _gaps_m" :class="$style.ad">
				<MkAd v-if="ad.url" :key="ad.id" :specify="ad"/>

				<MkInput v-model="ad.url" type="url">
					<template #label>URL</template>
				</MkInput>

				<MkInput v-model="ad.imageUrl" type="url">
					<template #label>{{ i18n.ts.imageUrl }}</template>
				</MkInput>

				<MkRadios
					v-model="ad.place"
					:options="[
						{ value: 'square' },
						{ value: 'horizontal' },
						{ value: 'horizontal-big' },
					]"
				>
					<template #label>{{ i18n.ts._controlPanel.adForm }}</template>
				</MkRadios>

				<FormSplit>
					<MkInput v-model="ad.ratio" type="number">
						<template #label>{{ i18n.ts.ratio }}</template>
					</MkInput>
					<MkInput v-model="ad.startsAt" type="datetime-local">
						<template #label>{{ i18n.ts.startingperiod }}</template>
					</MkInput>
					<MkInput v-model="ad.expiresAt" type="datetime-local">
						<template #label>{{ i18n.ts.expiration }}</template>
					</MkInput>
				</FormSplit>

				<MkSwitch v-model="ad.isSensitive">
					<template #label>{{ i18n.ts.sensitive }}</template>
				</MkSwitch>

				<MkFolder>
					<template #label>{{ i18n.ts.advancedSettings }}</template>
					<span>
						{{ i18n.ts._ad.timezoneinfo }}
						<div v-for="(day, index) in daysOfWeek" :key="index">
							<input
								:id="`ad${ad.id}-${index}`" type="checkbox" :checked="(ad.dayOfWeek & (1 << index)) !== 0"
								@change="toggleDayOfWeek(ad, index)"
							>
							<label :for="`ad${ad.id}-${index}`">{{ day }}</label>
						</div>
					</span>
				</MkFolder>

				<MkTextarea v-model="ad.memo">
					<template #label>{{ i18n.ts.memo }}</template>
				</MkTextarea>

				<div class="_buttons">
					<MkButton inline primary style="margin-right: 12px;" :disabled="savingAds.has(ad)" @click="save(ad)">
						<i
							class="ti ti-device-floppy"
						></i> {{ i18n.ts.save }}
					</MkButton>
					<MkButton inline danger @click="remove(ad)">
						<i class="ti ti-trash"></i> {{ i18n.ts.remove }}
					</MkButton>
				</div>
			</div>

			<MkButton @click="more()">
				<i class="ti ti-reload"></i>{{ i18n.ts.more }}
			</MkButton>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { ref, computed, shallowReactive } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/form/MkButton.vue';
import MkInput from '@/components/form/MkInput.vue';
import MkTextarea from '@/components/form/MkTextarea.vue';
import MkRadios from '@/components/form/MkRadios.vue';
import MkFolder from '@/components/layout/MkFolder.vue';
import MkSelect from '@/components/form/MkSelect.vue';
import FormSplit from '@/components/form/split.vue';
import MkSwitch from '@/components/form/MkSwitch.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import { useMkSelect } from '@/composables/useMkSelect.js';
import { toDatetimeLocalValue } from '@/utility/datetime-local.js';

type Ad = Misskey.entities.Ad & {
	place: 'square' | 'horizontal' | 'horizontal-big';
};

const ads = ref<Ad[]>([]);

// 入力欄 (datetime-local) には手元の時刻で入れ、保存時は `new Date(value)` で手元の時刻として読む。
function toEditableAd(ad: Misskey.entities.Ad): Ad {
	return {
		...(ad as Ad),
		expiresAt: toDatetimeLocalValue(ad.expiresAt),
		startsAt: toDatetimeLocalValue(ad.startsAt),
	};
}

const daysOfWeek: string[] = [
	i18n.ts._weekday.sunday,
	i18n.ts._weekday.monday,
	i18n.ts._weekday.tuesday,
	i18n.ts._weekday.wednesday,
	i18n.ts._weekday.thursday,
	i18n.ts._weekday.friday,
	i18n.ts._weekday.saturday,
];
const { model: filterType, def: filterTypeDef } = useMkSelect({
	items: [
		{ label: i18n.ts.all, value: 'all' },
		{ label: i18n.ts.publishing, value: 'publishing' },
		{ label: i18n.ts.expired, value: 'expired' },
	],
	initialValue: 'all',
});
let publishing: boolean | null = null;

const filterItems = (v: typeof filterType.value) => {
	if (v === 'publishing') {
		publishing = true;
	} else if (v === 'expired') {
		publishing = false;
	} else {
		publishing = null;
	}

	refresh();
};

function toggleDayOfWeek(ad: Misskey.entities.Ad, index: number) {
	ad.dayOfWeek ^= 1 << index;
}

function add() {
	ads.value.unshift({
		id: '',
		memo: '',
		place: 'square',
		priority: 'middle',
		ratio: 1,
		url: '',
		imageUrl: '',
		expiresAt: toDatetimeLocalValue(Date.now()),
		startsAt: toDatetimeLocalValue(Date.now()),
		dayOfWeek: 0,
		isSensitive: false,
	});
}

function remove(ad: Misskey.entities.Ad) {
	os.confirm({
		type: 'warning',
		text: i18n.tsx.removeAreYouSure({ x: ad.url }),
	}).then(({ canceled }) => {
		if (canceled) {
			return;
		}
		ads.value = ads.value.filter((x) => x !== ad);
		if (ad.id === '') {
			return;
		}
		os.apiWithDialog('admin/ad/delete', {
			id: ad.id,
		}).then(() => {
			refresh();
		});
	});
}

// 保存中の広告。新しい広告は保存が終わるまで id が空なので、続けて押すと作成が重なる。
const savingAds = shallowReactive(new Set<Misskey.entities.Ad>());

function save(ad: Misskey.entities.Ad) {
	if (savingAds.has(ad)) {
		return;
	}
	savingAds.add(ad);
	if (ad.id === '') {
		misskeyApi('admin/ad/create', {
			...ad,
			expiresAt: new Date(ad.expiresAt).getTime(),
			startsAt: new Date(ad.startsAt).getTime(),
		})
			.then((created) => {
				os.alert({
					type: 'success',
					text: i18n.ts.saved,
				});
				// 一覧を読み直すと、まだ保存していない他の広告や編集中の内容が消えるので、この広告に ID を入れるだけにする。
				ad.id = created.id;
			})
			.catch((err) => {
				void os.alertApiError(err);
			})
			.finally(() => {
				savingAds.delete(ad);
			});
	} else {
		misskeyApi('admin/ad/update', {
			...ad,
			expiresAt: new Date(ad.expiresAt).getTime(),
			startsAt: new Date(ad.startsAt).getTime(),
		})
			.then(() => {
				os.alert({
					type: 'success',
					text: i18n.ts.saved,
				});
			})
			.catch((err) => {
				void os.alertApiError(err);
			})
			.finally(() => {
				savingAds.delete(ad);
			});
	}
}

// 一覧の取得の世代。絞り込みを切り替えた後に前の絞り込みの応答が届いても、今の一覧に混ぜない。
let listGeneration = 0;
let fetchingMore = false;

function more() {
	if (fetchingMore) {
		return;
	}
	fetchingMore = true;
	const generation = listGeneration;
	misskeyApi('admin/ad/list', {
		untilId: ads.value.reduce((acc, ad) => (ad.id !== '' ? ad : acc)).id,
		publishing,
	}).then((adsResponse) => {
		if (adsResponse == null || generation !== listGeneration) {
			return;
		}
		ads.value = ads.value.concat(
			adsResponse.map(toEditableAd),
		);
	}).finally(() => {
		fetchingMore = false;
	});
}

function refresh() {
	const generation = ++listGeneration;
	misskeyApi('admin/ad/list', { publishing }).then((adsResponse) => {
		if (adsResponse == null || generation !== listGeneration) {
			return;
		}
		ads.value = adsResponse.map(toEditableAd);
	});
}

refresh();

const headerActions = computed(() => [
	{
		asFullButton: true,
		icon: 'ti ti-plus',
		text: i18n.ts.add,
		handler: add,
	},
]);

const headerTabs = computed(() => []);

definePage(() => ({
	title: i18n.ts.ads,
	icon: 'ti ti-ad',
}));
</script>

<style lang="scss" module>
.ad {
	padding: 32px;
}
.input {
	margin-bottom: 32px;
}
</style>
