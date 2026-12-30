<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<!-- ウィジェットを、右の列か、左から出る引き出しに置く。同じ要素の見た目だけを切り替え、入力の途中の内容を失わない。 -->
<template>
<Transition
	:enterActiveClass="prefer.animation ? $style.transition_bg_active : ''"
	:leaveActiveClass="prefer.animation ? $style.transition_bg_active : ''"
	:enterFromClass="prefer.animation ? $style.transition_bg_hidden : ''"
	:leaveToClass="prefer.animation ? $style.transition_bg_hidden : ''"
>
	<div
		v-if="showing && !inColumn"
		:class="$style.bg"
		class="_modalBg"
		@click="showing = false"
		@touchstart.passive="showing = false"
	></div>
</Transition>

<Transition
	:enterActiveClass="prefer.animation ? $style.transition_drawer_active : ''"
	:leaveActiveClass="prefer.animation ? $style.transition_drawer_active : ''"
	:enterFromClass="prefer.animation ? $style.transition_drawer_hidden : ''"
	:leaveToClass="prefer.animation ? $style.transition_drawer_hidden : ''"
	@afterLeave="onHidden"
>
	<div v-show="showing || inColumn" :class="asColumn ? $style.column : $style.drawer">
		<button v-if="!asColumn" class="_button" :class="$style.closeButton" :aria-label="i18n.ts.close" @click="showing = false"><i class="ti ti-x" aria-hidden="true"></i></button>
		<XWidgets v-if="mounted" :class="$style.widgets"/>
	</div>
</Transition>
</template>

<script lang="ts" setup>
import { defineAsyncComponent, ref, watch } from 'vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';

const XWidgets = defineAsyncComponent(() => import('./widgets.vue'));

const props = defineProps<{
	/** 右の列に置く。置かないときは、showing の間だけ引き出しに出す。 */
	inColumn?: boolean;
}>();

const showing = defineModel<boolean>('showing', { default: false });

// 隠れる間も、最後に置いた場所の見た目を保つ。右の列は動かさずに隠し、引き出しは左へ動かして隠す。
const asColumn = ref(false);
const mounted = ref(false);
// 右の列は、幅や画面が変わるとひとりでに隠れる。一度でも右の列に出したら、書きかけの内容を失わないように中身を残す。
let keepMounted = false;

watch([() => props.inColumn, showing], ([inColumn, isShowing]) => {
	if (!inColumn && !isShowing) return;
	asColumn.value = inColumn;
	mounted.value = true;
	if (inColumn) {
		keepMounted = true;
		// 引き出しは閉じたことにする。残すと、右の列を使わない画面へ移ったときにひとりでに開く。
		showing.value = false;
	}
}, { immediate: true });

function onHidden() {
	// 引き出しだけで使う狭い画面では、隠れたウィジェットに通信を続けさせない。
	if (!keepMounted) mounted.value = false;
}
</script>

<style lang="scss" module>
.transition_bg_active {
	transition: opacity 300ms cubic-bezier(0.23, 1, 0.32, 1);
}

.transition_bg_hidden {
	opacity: 0;
}

/* 列に置いたときは動かさず、すぐに出して、すぐに消す。 */
.drawer.transition_drawer_active {
	transition: transform 300ms cubic-bezier(0.23, 1, 0.32, 1), opacity 300ms cubic-bezier(0.23, 1, 0.32, 1);
}

.drawer.transition_drawer_hidden {
	opacity: 0;
	transform: translateX(-240px);
}

.bg {
	z-index: 1001;
}

.drawer {
	position: fixed;
	top: 0;
	left: 0;
	z-index: 1001;
	width: 310px;
	height: 100dvh;
	padding: var(--MI-margin) var(--MI-margin) calc(var(--MI-margin) + env(safe-area-inset-bottom, 0px));
	box-sizing: border-box;
	overflow: auto;
	overscroll-behavior: contain;
	background: var(--MI_THEME-bg);
}

.column {
	flex: 1;
	min-width: 0;
	height: 100%;
	box-sizing: border-box;
	overflow: auto;
	padding: var(--MI-gap-one) 0 calc(var(--MI-gap-one) + env(safe-area-inset-bottom, 0px));
	background: var(--MI-surface-page);

	> .widgets {
		width: var(--MI-column-aside);
	}
}

.closeButton {
	padding: 8px;
	display: block;
	margin: 0 auto;
}

@media (min-width: 370px) {
	.closeButton {
		display: none;
	}
}
</style>
