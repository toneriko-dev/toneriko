<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div ref="rootEl" :class="$style.root">
	<div
		ref="mainEl"
		:class="$style.main"
		@pointerdown.passive="onPointerdown"
		@pointermove.passive="onPointermove"
		@pointerup.passive="onPointerup"
		@pointercancel.passive="cancelPointerGesture"
		@touchstart.passive="onTouchstart"
		@touchmove="onTouchmove"
		@touchcancel.passive="cancelPointerGesture"
		@contextmenu="cancelPointerGesture"
		@wheel="onWheel"
		@click="onClick"
	>
		<div :class="[$style.transformer, { [$style.transition]: enableTransition && prefer.animation }]" :style="{ transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})` }" @transitionend.self="enableTransition = false" @transitioncancel.self="enableTransition = false">
			<div :class="[$style.contentWrapper, { [$style.hideForFallback]: hideForFallback }]">
				<button
					v-if="hide"
					type="button"
					data-gallery-click-action="hidden"
					:class="[$style.hidden, { [$style.sensitive]: content.file?.isSensitive && prefer.highlightSensitiveMedia }]"
					:style="hiddenStyle"
					@click.stop="onHiddenClick"
				>
					<span :class="$style.hiddenWrapper">
						<MkBlurhash v-if="content.type === 'image' && content.file?.blurhash != null" :class="$style.hiddenBlurhash" :blurhash="content.file.blurhash" v-bind="{ ...(content.height == null ? {} : { height: content.height }), ...(content.width == null ? {} : { width: content.width }) }"/>
						<img v-else-if="content.type === 'video' && content.thumbnailUrl != null" :src="content.thumbnailUrl" :class="$style.hiddenThumbnail" alt="">
						<span v-else :class="$style.hiddenPlaceholder"></span>
						<span :class="[$style.hiddenText, { [$style.withBlur]: content.type === 'video' && content.thumbnailUrl != null }]">
							<span :class="$style.hiddenTextWrapper">
								<b v-if="content.file?.isSensitive"><i class="ti ti-eye-exclamation"></i> {{ i18n.ts.sensitive }}</b>
								<b v-else><i class="ti" :class="content.type === 'image' ? 'ti-photo' : 'ti-movie'"></i> {{ content.type === 'image' ? i18n.ts.image : i18n.ts.video }}</b>
								<span>{{ i18n.ts.clickToShow }}</span>
							</span>
						</span>
					</span>
				</button>
				<template v-else>
					<img v-if="(!originalContentLoaded || !thumbnailContentLoaded) && content.thumbnailUrl != null" ref="thumbnailEl" :class="[$style.content, $style.thumbnail]" :src="content.thumbnailUrl" alt="" draggable="false" @load="onThumbnailLoaded" @error="onThumbnailSettled">
					<template v-if="activated">
						<img v-if="content.type === 'image'" v-show="!originalContentFailed" ref="originalImageEl" :class="[$style.content, { [$style.pixelatedZoom]: pixelatedZoom }]" :src="content.url" :alt="content.file?.comment ?? ''" draggable="false" @load="onOriginalLoaded" @error="onOriginalFailed">
						<video v-else ref="videoEl" data-gallery-click-action="video" :class="[$style.video, { [$style.videoSized]: videoAspectRatio != null }]" :src="content.url" :aria-label="content.file?.comment ?? content.filename ?? i18n.ts.video" draggable="false" :controls="prefer.useNativeUiForVideoAudioPlayer" playsinline @loadedmetadata="onVideoLoadedMetadata" @error="onOriginalFailed" @click.stop="onVideoClick"></video>
						<div v-if="content.type === 'video' && !prefer.useNativeUiForVideoAudioPlayer && !isVideoPlaying" :class="$style.playIconWrapper"><div :class="$style.playIcon"><i class="ti ti-player-play"></i></div></div>
					</template>
					<div v-if="activated && originalContentFailed" :class="$style.loadFailed" role="alert"><i class="ti ti-photo-off"></i>{{ i18n.ts.failedToLoadMedia }}</div>
					<div v-else-if="activated && (!originalContentLoaded || (content.type === 'video' && isVideoPlaying && !isVideoActuallyPlaying))" :class="$style.loading"><MkLoading/></div>
				</template>
			</div>
		</div>
	</div>

	<header :class="[$style.header, { [$style.infoShowing]: infoShowing && !isZooming }]">
		<div :class="$style.title" class="_acrylic">
			<button type="button" class="_button" :class="$style.titleButton" :aria-label="i18n.ts.menu" @click="openMenu"><i class="ti ti-dots"></i></button>
			<div :class="$style.titleText"><MkCondensedLine :minScale="0.5">{{ content.filename }}</MkCondensedLine></div>
			<button type="button" class="_button" :class="$style.titleButton" :aria-label="i18n.ts.close" @click="closeThis"><i class="ti ti-x"></i></button>
		</div>
	</header>
	<footer :class="[$style.footer, { [$style.infoShowing]: infoShowing && !isZooming }]">
		<div v-if="content.type === 'video' && !hide && !prefer.useNativeUiForVideoAudioPlayer" :class="$style.mediaControl"><MkVideoControl v-if="videoEl != null" ref="videoControl"/></div>
	</footer>
</div>
</template>

<script lang="ts">
import * as Misskey from 'misskey-js';

type Size = { width: number; height: number };
type Rect = Size & { left: number; top: number };

export type LightboxContent = {
	id: string;
	type: 'image' | 'video';
	url: string;
	thumbnailUrl?: string | null;
	width?: number | null;
	height?: number | null;
	filename?: string | null;
	file?: Misskey.entities.DriveFile;
	sourceElement?: HTMLElement | null;
	/** 開く前の一覧でぼかしを外していたか。外していたものは「常にぼかす」設定でも隠し直さない。 */
	revealed?: boolean;
};

export function calculateSourceTransform({
	fit,
	contentRenderingRect,
	sourceRect,
}: {
	fit: string;
	contentRenderingRect: Rect;
	sourceRect: Rect;
}): { x: number; y: number; scale: number } {
	const scale =
		fit === 'cover'
			? Math.max(sourceRect.width / contentRenderingRect.width, sourceRect.height / contentRenderingRect.height)
			: Math.min(sourceRect.width / contentRenderingRect.width, sourceRect.height / contentRenderingRect.height);
	const sourceContentWidth = contentRenderingRect.width * scale;
	const sourceContentHeight = contentRenderingRect.height * scale;
	return {
		x: sourceRect.left + (sourceRect.width - sourceContentWidth) / 2 - contentRenderingRect.left * scale,
		y: sourceRect.top + (sourceRect.height - sourceContentHeight) / 2 - contentRenderingRect.top * scale,
		scale,
	};
}

export function calculatePinchScale(scale: number, distanceDelta: number): number {
	return Math.max(Number.EPSILON, scale * Math.max(Number.EPSILON, 1 + distanceDelta / 200));
}

export function normalizeGestureTransform(transform: { x: number; y: number; scale: number }): {
	x: number;
	y: number;
	scale: number;
} {
	if (!Number.isFinite(transform.scale) || transform.scale <= 1) {
		return { x: 0, y: 0, scale: 1 };
	}
	return transform;
}

/** `object-fit: contain` の要素の中で、中身が実際に描かれる範囲。中身の大きさが分からなければ要素の範囲を返す。 */
export function calculateContainedRect(box: Rect, natural: Size): Rect {
	if (natural.width <= 0 || natural.height <= 0) {
		return box;
	}
	const scale = Math.min(box.width / natural.width, box.height / natural.height);
	const width = natural.width * scale;
	const height = natural.height * scale;
	return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

/** 等倍から指でつまんで縮めたとき、離すと閉じる倍率の上限 */
const PINCH_SCALE_TO_CLOSE = 0.75;
/** 縦・横どちらのスワイプかを確定させるのに必要な、開始点からの移動量 (px) */
const AXIS_SWIPE_HYSTERESIS = 10;
/** フリックでスワイプが成立する速度 (px/ms) */
const MIN_VELOCITY_TO_SWIPE = 0.5;
/** 縦スワイプで閉じるのに必要な移動量の、ビューポート高の 1/3 に対する比 */
const MIN_RATIO_TO_CLOSE = 0.4;
/** 横スワイプで前後のコンテンツに移動するのに必要な移動量 (px) */
const HORIZONTAL_SWIPE_DISTANCE_THRESHOLD = 150;
/** 速度を平均する時間窓 (ms) */
const VELOCITY_WINDOW = 100;

export type PointerSample = { time: number; x: number; y: number };

/**
 * 1回目の pointermove だけで軸を決めると、縦に払ったつもりでも最初のわずかな横ぶれで横スワイプに
 * 固定され、そのジェスチャーでは二度と閉じられなくなる。開始点からの累積量で毎回評価し直し、
 * 意図が読み取れる程度に動いてから確定させる。完全に同値の場合はどちらにもロックしない。
 */
export function resolveSwipeAxis(totalX: number, totalY: number): 'vertical' | 'horizontal' | null {
	if (Math.abs(totalX) === Math.abs(totalY)) {
		return null;
	}
	const isVertical = Math.abs(totalY) > Math.abs(totalX);
	const dominantDelta = isVertical ? totalY : totalX;
	if (Math.abs(dominantDelta) < AXIS_SWIPE_HYSTERESIS) {
		return null;
	}
	return isVertical ? 'vertical' : 'horizontal';
}

/**
 * 単発の pointermove の増分から速度を求めると、表示のリフレッシュレートを超える頻度で pointermove を
 * 発火する環境では値が大きくばらつくため、直近 VELOCITY_WINDOW ms の平均を取る。
 * 指を止めたまま離した場合、pointermove が発火しなくなる環境 (iOS・マウス) では直前のフリックの速度が
 * 残り続けてしまうので、最後のサンプルが古ければ速度なしとして扱う。
 */
export function averagePointerVelocity(samples: PointerSample[], now: number): { x: number; y: number } {
	const latest = samples.at(-1);
	const oldest = samples.at(0);
	if (latest == null || oldest == null || latest === oldest) {
		return { x: 0, y: 0 };
	}
	if (now - latest.time > VELOCITY_WINDOW) {
		return { x: 0, y: 0 };
	}
	const duration = latest.time - oldest.time;
	if (duration <= 0) {
		return { x: 0, y: 0 };
	}
	return { x: (latest.x - oldest.x) / duration, y: (latest.y - oldest.y) / duration };
}

/** 十分な距離まで動かされた、またはその向きへ強く弾かれたなら閉じる */
export function shouldCloseByVerticalSwipe(totalY: number, velocityY: number, viewportHeight: number): boolean {
	if (Math.abs(totalY) > (viewportHeight / 3) * MIN_RATIO_TO_CLOSE) {
		return true;
	}
	return Math.sign(totalY) === Math.sign(velocityY) && Math.abs(velocityY) > MIN_VELOCITY_TO_SWIPE;
}

/** 左へなら次、右へなら前のコンテンツ。どちらの条件も満たさないなら元の位置へ戻す */
export function resolveHorizontalSwipeIntent(totalX: number, velocityX: number): 'next' | 'prev' | null {
	if (totalX < -HORIZONTAL_SWIPE_DISTANCE_THRESHOLD || (totalX < 0 && velocityX < -MIN_VELOCITY_TO_SWIPE)) {
		return 'next';
	}
	if (totalX > HORIZONTAL_SWIPE_DISTANCE_THRESHOLD || (totalX > 0 && velocityX > MIN_VELOCITY_TO_SWIPE)) {
		return 'prev';
	}
	return null;
}
</script>

<script lang="ts" setup>
import { computed, markRaw, nextTick, onBeforeUnmount, provide, ref, toRef, useTemplateRef, watch } from 'vue';
import MkBlurhash from '@/features/media-viewer/components/MkBlurhash.vue';
import MkVideoControl from '@/features/media-viewer/components/MkVideoControl.vue';
import XFileInfo from '@/features/media-viewer/components/MkLightbox.item.fileinfo.vue';
import type { MenuItem } from '@/types/menu.js';
import { DI } from '@/di.js';
import * as os from '@/os.js';
import { prefer } from '@/preferences.js';
import { i18n } from '@/i18n.js';
import { canRevealFile, shouldHideFileByDefault } from '@/features/media-viewer/sensitive-file.js';
import { DOUBLE_TAP_INTERVAL, makeDoubleTapDetector } from '@/features/media-viewer/double-tap.js';
import { deviceKind } from '@/utility/device-kind.js';
import { isTouchUsing } from '@/utility/touch.js';
import { getFileMenu } from '@/features/media-viewer/get-file-menu.js';

const props = defineProps<{ content: LightboxContent; activated: boolean }>();
const emit = defineEmits<{
	(ev: 'close'): void;
	(ev: 'horizontalSwipe', offset: number): void;
	(ev: 'next'): void;
	(ev: 'prev'): void;
	(ev: 'cancelHorizontalSwipe'): void;
}>();

// 前後のコンテンツへ移動しても設定が続くように、状態は親 (MkLightbox) 側に置く
const pixelatedZoom = defineModel<boolean>('pixelatedZoom', { required: true });

const rootEl = useTemplateRef('rootEl');
const mainEl = useTemplateRef('mainEl');
const videoEl = useTemplateRef('videoEl');
const thumbnailEl = useTemplateRef('thumbnailEl');
const originalImageEl = useTemplateRef('originalImageEl');
const videoControl = useTemplateRef('videoControl');
provide(DI.mkLightboxItemVideoEl, videoEl);
provide(DI.mkLightboxItemActive, toRef(props, 'activated'));

const originalContentLoaded = ref(false);
const originalContentFailed = ref(false);
const thumbnailContentLoaded = ref(false);
const enableTransition = ref(false);
const infoShowing = ref(false);
const hide = ref(true);
const isVideoPlaying = computed(() => videoControl.value?.isPlaying ?? false);
const isVideoActuallyPlaying = computed(() => videoControl.value?.isActuallyPlaying ?? false);
// ファイル名の帯の高さ。ボタンを --MI-control-md (44px) にしているのでそれに合わせ、画像はこの下から置く
const headerSize = 44;
const footerSize = props.content.type === 'video' && !prefer.useNativeUiForVideoAudioPlayer ? 80 : 0;
const padding =
	deviceKind === 'smartphone'
		? { top: headerSize + 10, right: 0, bottom: footerSize + 10, left: 0 }
		: { top: Math.max(30, headerSize + 10), right: 30, bottom: Math.max(30, footerSize + 10), left: 30 };

function calcContentRenderingSize(content: LightboxContent) {
	if (content.width == null || content.height == null || content.width <= 0 || content.height <= 0) {
		return null;
	}
	const ratio = Math.min(
		(window.innerWidth - padding.left - padding.right) / content.width,
		(window.innerHeight - padding.top - padding.bottom) / content.height,
	);
	return { width: content.width * ratio, height: content.height * ratio };
}

// 縦横比が決まっていないと video 要素は表示領域いっぱいの箱になり、実際には何も描かれていない
// 余白部分のクリックまで video が食ってしまう (= 背景クリックで閉じられない)。先に確定させておく
const videoAspectRatio = ref<number | null>(
	props.content.width != null && props.content.height != null && props.content.width > 0 && props.content.height > 0
		? props.content.width / props.content.height
		: null,
);

function onVideoLoadedMetadata() {
	onOriginalLoaded();

	// ドライブ上のメタデータが無い場合に限り、動画自体の初期サイズから縦横比を確定させる
	if (videoAspectRatio.value != null) {
		return;
	}
	if (videoEl.value == null || videoEl.value.videoWidth === 0 || videoEl.value.videoHeight === 0) {
		return;
	}
	videoAspectRatio.value = videoEl.value.videoWidth / videoEl.value.videoHeight;
}

const contentRenderingSize = calcContentRenderingSize(props.content);
const hiddenStyle = computed(() =>
	contentRenderingSize == null
		? { width: '100%', height: '100%' }
		: { width: `${contentRenderingSize.width}px`, height: `${contentRenderingSize.height}px` },
);
const transform = ref({ x: 0, y: 0, scale: 1 });
const isZooming = ref(false);
let canOpenAnimation = false;

function getContentRenderingRect(): Rect | null {
	if (contentRenderingSize == null) {
		return null;
	}
	return {
		left: (window.innerWidth - contentRenderingSize.width + padding.left - padding.right) / 2,
		top: (window.innerHeight - contentRenderingSize.height + padding.top - padding.bottom) / 2,
		...contentRenderingSize,
	};
}

function getSourceTransform() {
	const sourceElement = props.content.sourceElement;
	const contentRect = getContentRenderingRect();
	if (sourceElement == null || contentRect == null) {
		return null;
	}
	const sourceRect = sourceElement.getBoundingClientRect();
	if (sourceRect.width <= 0 || sourceRect.height <= 0) {
		return null;
	}
	return calculateSourceTransform({
		fit: sourceElement.dataset['objectFit'] ?? window.getComputedStyle(sourceElement).objectFit,
		contentRenderingRect: contentRect,
		sourceRect,
	});
}

if (props.activated && prefer.animation) {
	const source = getSourceTransform();
	if (source != null) {
		transform.value = source;
		canOpenAnimation = true;
	}
}
const hideForFallback = ref(prefer.animation && !canOpenAnimation);

function clampTransform(next: { x: number; y: number; scale: number }) {
	const normalized = normalizeGestureTransform(next);
	if (mainEl.value == null || normalized.scale === 1) {
		return normalized;
	}
	const rect = mainEl.value.getBoundingClientRect();
	const margin = 24;
	return {
		x: Math.min(margin, Math.max(rect.width - rect.width * normalized.scale - margin, normalized.x)),
		y: Math.min(margin, Math.max(rect.height - rect.height * normalized.scale - margin, normalized.y)),
		scale: normalized.scale,
	};
}

/** 画面上の (x, y) を動かさずに、今の表示を factor 倍した位置と倍率 */
function scaleAround(main: HTMLElement, x: number, y: number, factor: number) {
	const rect = main.getBoundingClientRect();
	const offsetX = x - rect.left;
	const offsetY = y - rect.top;
	const nextScale = Math.max(Number.EPSILON, transform.value.scale * Math.max(Number.EPSILON, factor));
	const effectiveFactor = nextScale / transform.value.scale;
	return {
		x: offsetX - (offsetX - transform.value.x) * effectiveFactor,
		y: offsetY - (offsetY - transform.value.y) * effectiveFactor,
		scale: nextScale,
	};
}

function zoomInTo(x: number, y: number, factor = 1.1, withAnimation = false, clamp = true) {
	if (mainEl.value == null) {
		return;
	}
	const next = scaleAround(mainEl.value, x, y, factor);
	if (next.scale <= 1) {
		resetToNeutral();
		return;
	}
	isZooming.value = true;
	if (withAnimation) {
		enableTransition.value = true;
	}
	transform.value = clamp ? clampTransform(next) : next;
}

function resetToNeutral() {
	isZooming.value = false;
	if (transform.value.x === 0 && transform.value.y === 0 && transform.value.scale === 1) {
		return;
	}
	enableTransition.value = true;
	transform.value = { x: 0, y: 0, scale: 1 };
}

let closing = false;

function closeThis() {
	if (closing) {
		return;
	}
	closing = true;
	clearPendingTap();
	emit('close');
	// 動きを減らす設定ではビューワーがすぐに消える。元の位置へ動かすと、その途中が一瞬見えてしまう。
	if (!prefer.animation) {
		return;
	}
	infoShowing.value = false;
	const source = getSourceTransform();
	if (source != null) {
		enableTransition.value = true;
		transform.value = source;
	} else {
		hideForFallback.value = true;
	}
}

function onWheel(event: WheelEvent) {
	event.preventDefault();
	const factor = event.deltaY > 0 ? 1 / 1.1 : 1.1;
	if (transform.value.scale * factor < 1) {
		resetToNeutral();
	} else {
		zoomInTo(event.clientX, event.clientY, factor);
	}
}

let isClick = false;
let clickAction: 'hidden' | 'video' | null = null;
let pointerId: number | null = null;
let start = { x: 0, y: 0 };
let last = { x: 0, y: 0 };
/** 軸が確定した時点のポインタ位置。ここを基準に描画することで、確定した時点で表示位置が急に変わるのを防ぐ */
let swipeOrigin = { x: 0, y: 0 };
let horizontal = false;
let vertical = false;
let horizontalDelta = 0;
const pointers = new Map<number, PointerEvent>();
let pinchDistance = 0;
/** 2 本以上の指で触れた操作か。指を 1 本ずつ離す間の動きを、スワイプやタップとして扱わない。 */
let multiTouched = false;
/** 等倍から始めたピンチだけで閉じる。拡大を戻すために縮めたときは、等倍で止める。 */
let canCloseByPinch = false;
let tapStartedAt = 0;
let pendingTapTimer: number | null = null;
let doubleTapped = false;

let velocitySamples: PointerSample[] = [];

function pushVelocitySample(time: number, x: number, y: number) {
	velocitySamples.push({ time, x, y });
	while (velocitySamples.length > 2 && time - velocitySamples[0]!.time > VELOCITY_WINDOW) {
		velocitySamples.shift();
	}
}

function resolveClickAction(target: EventTarget | null) {
	if (!(target instanceof Element)) {
		return null;
	}
	const action = target.closest('[data-gallery-click-action]')?.getAttribute('data-gallery-click-action');
	return action === 'hidden' || action === 'video' ? action : null;
}

// ブラウザの動画 UI で全画面にしている間の操作は、動画のものとして扱う。
function isFullscreen() {
	return window.document.fullscreenElement != null;
}

function clearPendingTap() {
	if (pendingTapTimer != null) {
		window.clearTimeout(pendingTapTimer);
		pendingTapTimer = null;
	}
}

onBeforeUnmount(clearPendingTap);

function getDisplayedContentRect(): Rect | null {
	for (const image of [originalImageEl.value, thumbnailEl.value]) {
		if (image == null || image.naturalWidth === 0) {
			continue;
		}
		const box = image.getBoundingClientRect();
		// 読み込みに失敗した画像は display: none になっている
		if (box.width > 0 && box.height > 0) {
			return calculateContainedRect(box, { width: image.naturalWidth, height: image.naturalHeight });
		}
	}
	return getContentRenderingRect();
}

function isOnContent(x: number, y: number) {
	const rect = getDisplayedContentRect();
	return (
		rect != null && x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height
	);
}

function onTap() {
	if (!isZooming.value && isOnContent(start.x, start.y)) {
		return;
	}
	// ダブルタップの 1 回目かもしれないので、2 回目を受け付ける時間が過ぎてから動かす
	clearPendingTap();
	pendingTapTimer = window.setTimeout(
		() => {
			pendingTapTimer = null;
			isZooming.value ? resetToNeutral() : closeThis();
		},
		Math.max(0, DOUBLE_TAP_INTERVAL - (performance.now() - tapStartedAt)),
	);
}

function onPointerdown(ev: PointerEvent) {
	clearPendingTap();
	if (closing || isFullscreen()) {
		isClick = false;
		return;
	}
	pointers.set(ev.pointerId, ev);
	mainEl.value?.setPointerCapture(ev.pointerId);
	isClick = true;
	clickAction = resolveClickAction(ev.target);
	if (pointerId == null) {
		pointerId = ev.pointerId;
		multiTouched = false;
		tapStartedAt = performance.now();
		start = last = swipeOrigin = { x: ev.clientX, y: ev.clientY };
		velocitySamples = [];
		// pointerdown 自体を最初のサンプルとして積む。これが無いと pointermove が1回しか発生しない
		// ような素早いフリックでサンプルが1つしか溜まらず、速度が常に 0 と評価されてしまう
		pushVelocitySample(ev.timeStamp, ev.clientX, ev.clientY);
	} else if (!multiTouched) {
		multiTouched = true;
		canCloseByPinch = !isZooming.value;
		if (horizontal) {
			emit('cancelHorizontalSwipe');
		}
		horizontal = false;
		vertical = false;
	}
	if (multiTouched) {
		isClick = false;
	}
}

function onPointermove(ev: PointerEvent) {
	if (closing || !pointers.has(ev.pointerId)) {
		return;
	}
	pointers.set(ev.pointerId, ev);
	if (pointers.size > 1) {
		const [a, b] = Array.from(pointers.values());
		if (a == null || b == null) {
			return;
		}
		const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
		if (pinchDistance > 0) {
			const nextScale = calculatePinchScale(transform.value.scale, distance - pinchDistance);
			const factor = nextScale / transform.value.scale;
			const centerX = (a.clientX + b.clientX) / 2;
			const centerY = (a.clientY + b.clientY) / 2;
			if (nextScale > 1) {
				enableTransition.value = false;
				zoomInTo(centerX, centerY, factor, false, false);
			} else if (canCloseByPinch && mainEl.value != null) {
				isZooming.value = false;
				enableTransition.value = false;
				transform.value = scaleAround(mainEl.value, centerX, centerY, factor);
			} else {
				resetToNeutral();
			}
		}
		pinchDistance = distance;
		return;
	}
	if (pointerId !== ev.pointerId) {
		return;
	}
	const dx = ev.clientX - last.x;
	const dy = ev.clientY - last.y;
	if (Math.abs(ev.clientX - start.x) > 5 || Math.abs(ev.clientY - start.y) > 5) {
		isClick = false;
	}
	if (isZooming.value) {
		transform.value = clampTransform({
			x: transform.value.x + dx,
			y: transform.value.y + dy,
			scale: transform.value.scale,
		});
	} else if (multiTouched) {
		return;
	} else if (vertical) {
		transform.value.y += dy;
	} else if (horizontal) {
		horizontalDelta = ev.clientX - swipeOrigin.x;
		emit('horizontalSwipe', horizontalDelta);
	} else {
		const axis = resolveSwipeAxis(ev.clientX - start.x, ev.clientY - start.y);
		if (axis != null) {
			// 確定した地点を描画の基準に置き直すことで、ヒステリシス分だけ表示位置が急に変わるのを防ぐ
			swipeOrigin = { x: ev.clientX, y: ev.clientY };
			if (axis === 'vertical') {
				vertical = true;
			} else {
				horizontal = true;
			}
		}
	}
	pushVelocitySample(ev.timeStamp, ev.clientX, ev.clientY);
	last = { x: ev.clientX, y: ev.clientY };
}

function onPointerup(ev: PointerEvent) {
	pointers.delete(ev.pointerId);
	if (mainEl.value?.hasPointerCapture(ev.pointerId)) {
		mainEl.value.releasePointerCapture(ev.pointerId);
	}
	pinchDistance = 0;
	if (closing) {
		return;
	}
	if (multiTouched && pointers.size === 1 && !isZooming.value) {
		if (canCloseByPinch && transform.value.scale <= PINCH_SCALE_TO_CLOSE) {
			closeThis();
			return;
		}
		resetToNeutral();
	}
	if (pointers.size > 0) {
		const [nextPointer] = pointers.values();
		if (nextPointer == null) {
			return;
		}
		pointerId = nextPointer.pointerId;
		start = last = swipeOrigin = { x: nextPointer.clientX, y: nextPointer.clientY };
		velocitySamples = [];
	} else if (pointerId === ev.pointerId) {
		pointerId = null;
		// 離した時点で取り直す。指を止めたまま離した場合はここで速度が 0 になり、
		// 直前のフリックの速度が残っていてスワイプが誤成立するのを防げる
		const velocity = averagePointerVelocity(velocitySamples, ev.timeStamp);
		// 判定にはジェスチャー開始点からの総移動量を使う。描画用の delta は軸が確定した地点が基準で、
		// 確定までのヒステリシス分と確定した pointermove 自体の移動量を含まないため、
		// pointermove が1回しか発生しないような素早いフリックが握り潰されてしまう
		const totalX = ev.clientX - start.x;
		const totalY = ev.clientY - start.y;
		if (vertical) {
			if (shouldCloseByVerticalSwipe(totalY, velocity.y, window.innerHeight)) {
				closeThis();
			} else {
				resetToNeutral();
			}
		} else if (horizontal) {
			const intent = resolveHorizontalSwipeIntent(totalX, velocity.x);
			if (intent === 'next') {
				emit('next');
			} else if (intent === 'prev') {
				emit('prev');
			} else {
				emit('cancelHorizontalSwipe');
			}
		}
	}
	horizontal = false;
	vertical = false;
	horizontalDelta = 0;
	if (isZooming.value) {
		const normalized = clampTransform(transform.value);
		if (normalized.scale === 1) {
			resetToNeutral();
		} else {
			transform.value = normalized;
		}
	}
}

const doubleTapDetector = makeDoubleTapDetector((ev) => {
	ev.preventDefault();
	ev.stopPropagation();
	doubleTapped = true;
	if (isZooming.value) {
		resetToNeutral();
	} else {
		const touch = ev.touches.item(0);
		if (touch != null) {
			zoomInTo(touch.clientX, touch.clientY, 2, true);
		}
	}
});

function onTouchstart(ev: TouchEvent) {
	doubleTapped = false;
	if (closing || isFullscreen()) {
		return;
	}
	doubleTapDetector.onTouchstart(ev);
}

function onTouchmove(ev: TouchEvent) {
	doubleTapDetector.onTouchmove(ev);

	// touch-action: none だけでは慣性スクロールが発生した扱いになるブラウザがあり、
	// その後の1タップが「慣性スクロールを止めるタップ」として握り潰される。ジェスチャ中は明示的に止める
	if (vertical || horizontal || isZooming.value || pointers.size > 1) {
		ev.preventDefault();
	}
}

function cancelPointerGesture() {
	if (closing) {
		return;
	}
	clearPendingTap();
	const wasVertical = vertical;
	const wasHorizontal = horizontal;
	pointers.clear();
	pointerId = null;
	isClick = false;
	clickAction = null;
	pinchDistance = 0;
	horizontal = false;
	vertical = false;
	horizontalDelta = 0;
	velocitySamples = [];
	doubleTapDetector.reset();
	if (wasVertical || transform.value.scale <= 1) {
		resetToNeutral();
	}
	if (wasHorizontal) {
		emit('cancelHorizontalSwipe');
	}
}

let sourceAnimationStarted = false;
function animateFromSource() {
	if (sourceAnimationStarted || !props.activated || props.content.sourceElement == null || rootEl.value == null) {
		return;
	}
	sourceAnimationStarted = true;
	enableTransition.value = true;
	transform.value = { x: 0, y: 0, scale: 1 };
	void nextTick().then(() => {
		if (props.content.sourceElement != null) {
			props.content.sourceElement.style.visibility = 'hidden';
		}
	});
}

function onThumbnailLoaded() {
	thumbnailContentLoaded.value = true;
	animateFromSource();
}

function onThumbnailSettled() {
	thumbnailContentLoaded.value = true;
}

function onOriginalLoaded() {
	originalContentLoaded.value = true;
	animateFromSource();
}

// 元ファイルが取れない (削除済み・到達不能な URL) と load は来ないので、error で読み込み中の表示を終える。
// サムネイルは表示し続け、その上に失敗を重ねる。
function onOriginalFailed() {
	originalContentFailed.value = true;
	animateFromSource();
}

watch(
	[rootEl, hide],
	([root, hidden]) => {
		if (root != null && hidden) {
			animateFromSource();
		}
	},
	{ immediate: true },
);
watch(
	() => props.content,
	(content) => {
		if (content.file == null) {
			hide.value = false;
		} else {
			hide.value = content.revealed !== true && shouldHideFileByDefault(content.file, true);
		}
	},
	{ deep: true, immediate: true },
);
watch(
	rootEl,
	(root) => {
		if (root != null) {
			infoShowing.value = true;
			hideForFallback.value = false;
		}
	},
	{ immediate: true },
);

function onClick(ev: MouseEvent) {
	if (!isClick) {
		return;
	}
	const action = clickAction ?? resolveClickAction(ev.target);
	clickAction = null;
	if (action === 'hidden') {
		void onHiddenClick();
	} else if (action === 'video') {
		onVideoClick();
	} else if (!isTouchUsing) {
		isZooming.value ? resetToNeutral() : closeThis();
	} else if (!doubleTapped) {
		onTap();
	}
}

async function onHiddenClick() {
	if (!hide.value || (props.content.file != null && !(await canRevealFile(props.content.file)))) {
		return;
	}
	hide.value = false;
	if (props.content.type === 'video') {
		await nextTick();
		if (props.activated) {
			void videoEl.value?.play().catch(() => {});
		}
	}
}

function onVideoClick() {
	if (prefer.useNativeUiForVideoAudioPlayer || videoEl.value == null) {
		return;
	}
	if (videoEl.value.paused) {
		void videoEl.value.play().catch(() => {});
	} else {
		videoEl.value.pause();
	}
}

function openMenu(ev: PointerEvent) {
	const menu: MenuItem[] = [
		{ type: 'component', component: markRaw(XFileInfo), props: { content: props.content } },
		{ type: 'divider' },
		// 画素を保ったまま拡大する指定は画像にしか適用されない。
		...(props.content.type === 'image'
			? [
					{
						type: 'switch',
						text: i18n.ts.pixelatedZoom,
						icon: 'ti ti-grain',
						ref: pixelatedZoom,
					} satisfies MenuItem,
				]
			: []),
		{
			text: i18n.ts.hide,
			icon: 'ti ti-eye-off',
			action: () => {
				hide.value = true;
			},
		},
	];
	if (props.content.file != null) {
		// 権限やdevModeによっては空になるので、空のままdividerだけ足さない
		const fileMenu = getFileMenu(props.content.file);
		if (fileMenu.length > 0) {
			menu.push({ type: 'divider' }, ...fileMenu);
		}
	}
	os.popupMenu(menu, (ev.currentTarget ?? ev.target ?? undefined) as HTMLElement | undefined);
}

async function onActive() {
	await nextTick();
	if (props.activated && videoEl.value != null) {
		void videoEl.value.play().catch(() => {});
	}
}

function onDeactive() {
	clearPendingTap();
	if (isZooming.value) {
		resetToNeutral();
	}
	videoEl.value?.pause();
}

defineExpose({ onActive, onDeactive, closeThis });
</script>

<style lang="scss" module>
.root, .main { position: absolute; width: 100%; height: 100%; }
.root { container-type: size; }
.main { touch-action: none; }
.transformer { width: 100%; height: 100%; box-sizing: border-box; padding: v-bind("padding.top + 'px'") v-bind("padding.right + 'px'") v-bind("padding.bottom + 'px'") v-bind("padding.left + 'px'"); transform-origin: left top; }
.transition { transition: transform 200ms ease; }
// container-type は .videoSized が使う 100cqw / 100cqh の基準 (= padding を除いた実際の表示領域)
.contentWrapper { position: relative; width: 100%; height: 100%; container-type: size; transition: scale 200ms ease, opacity 200ms ease; }
.hideForFallback { scale: .7; opacity: 0; }
.content { display: block; user-select: none; position: absolute; inset: 0; margin: auto; width: 100%; height: 100%; object-fit: contain; }
.pixelatedZoom { image-rendering: pixelated; }
.video { display: block; user-select: none; position: absolute; top: 50%; left: 50%; translate: -50% -50%; width: 100%; height: 100%; object-fit: contain; }
.videoSized { width: min(100cqw, calc(100cqh * v-bind("videoAspectRatio ?? 16 / 9"))); height: auto; aspect-ratio: v-bind("videoAspectRatio ?? 16 / 9"); background-color: #000; }
// ブラウザの全画面表示は transform だけを打ち消すので、中央へ寄せる translate が残ると動画が画面からずれる
.video:fullscreen { translate: none; }
.thumbnail { pointer-events: none; }
.loading { position: absolute; inset: 0; z-index: 2; display: grid; place-items: center; pointer-events: none; }
.loadFailed { position: absolute; inset: 0; z-index: 2; display: flex; flex-direction: column; gap: 8px; align-items: center; justify-content: center; pointer-events: none; color: #fff; text-shadow: 0 0 6px #000a; > i { font-size: 2em; } }
.hidden { position: absolute; inset: 0; margin: auto; display: grid; place-items: center; overflow: clip; padding: 0; border: 0; color: inherit; background: transparent; }
.sensitive::after { content: ""; position: absolute; inset: 0; box-shadow: inset 0 0 0 4px var(--MI_THEME-warn); pointer-events: none; }
.hiddenWrapper { position: relative; display: block; width: 100%; max-height: 100%; min-height: 0; }
.hiddenBlurhash, .hiddenThumbnail { display: block; width: 100%; height: 100%; object-fit: contain; filter: brightness(.7); }
.hiddenPlaceholder { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
.hiddenText { position: absolute; inset: 0; z-index: 1; display: flex; justify-content: center; align-items: center; text-align: center; cursor: pointer; color: #fff; }
.withBlur { backdrop-filter: blur(12px); }
.hiddenTextWrapper { display: grid; gap: 4px; }
.playIconWrapper { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; }
.playIcon { display: grid; place-items: center; width: 50px; height: 50px; border-radius: 100%; font-size: 120%; background: var(--MI_THEME-accent); color: var(--MI_THEME-fgOnAccent); transition: scale 100ms ease; }
// アイコン自体はクリックを受け取らないので、hover は下の video 要素を経由して拾う
.video:hover ~ .playIconWrapper .playIcon { scale: 1.2; }
.header, .footer { position: absolute; left: 0; right: 0; opacity: 0; transition: opacity 200ms ease, translate 200ms ease; }
// ファイル名の帯の左右も画像の外側として扱う
.header { pointer-events: none; top: 0; height: v-bind("headerSize + 'px'"); translate: 0 -100%; }
.footer { bottom: 0; height: v-bind("footerSize + 'px'"); translate: 0 100%; }
.infoShowing { opacity: 1; translate: 0; }
.title { pointer-events: auto; display: flex; align-items: center; width: max-content; max-width: calc(100% - 20px); margin: auto; box-sizing: border-box; border-radius: 0 0 12px 12px; font-size: 95%; }
.titleButton { flex-shrink: 0; width: var(--MI-control-md); height: var(--MI-control-md); font-size: 1.15em; }
.titleText { flex-grow: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; padding: 8px 4px; }
.mediaControl { width: 100%; height: 100%; max-width: min(1000px, calc(100% - 16px)); box-sizing: border-box; padding: 12px 20px; margin: auto; background: var(--MI_THEME-panel); border-radius: 12px 12px 0 0; }
@container (max-width: 500px) { .mediaControl { padding: 8px 12px; } }
</style>
