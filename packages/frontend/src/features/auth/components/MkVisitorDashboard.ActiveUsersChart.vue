<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<!-- 読み込みの前後で周りの内容が動かないよう、グラフの高さを先に確保する。 -->
	<MkLazy :style="{ minHeight: `${CHART_HEIGHT}px` }">
		<MkDataChart :series="series" :ariaLabel="i18n.ts._charts.activeUsers" :loading="fetching" :height="CHART_HEIGHT" :detailed="false"/>
	</MkLazy>
</div>
</template>

<script lang="ts" setup>
import { defineAsyncComponent, onMounted, ref } from 'vue';
import type { DataChartSeries } from '@/features/chart/components/MkDataChart.vue';
import MkLoading from '@/components/global/MkLoading.vue';
import { i18n } from '@/i18n.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { toChartSeries } from '@/features/chart/chart-helpers.js';
import { chartText } from '@/features/chart/chart-i18n.js';

// 描画ライブラリが大きいので、グラフの位置が画面に入ってから読む。数値は先に取っておく。
const MkDataChart = defineAsyncComponent({
	loader: () => import('@/features/chart/components/MkDataChart.vue'),
	loadingComponent: MkLoading,
	// 親の Suspense に任せると、読み込み中の表示が出ない。
	suspensible: false,
});

const CHART_HEIGHT = 240;
const fetching = ref(true);
const series = ref<DataChartSeries[]>([]);

onMounted(async () => {
	const raw = await misskeyApi('charts/active-users', { limit: 30, span: 'day' });
	series.value = [{ name: chartText('read'), type: 'bar', data: toChartSeries(new Date(), raw.read) }];
	fetching.value = false;
});
</script>

<style lang="scss" module>
.root { padding: 20px; }
</style>
