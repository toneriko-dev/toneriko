<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer _columnText">
		<Transition :name="prefer.animation ? 'fade' : ''" mode="out-in">
			<div v-if="flash" :key="flash.id">
				<Transition :name="prefer.animation ? 'zoom' : ''" mode="out-in">
					<div v-if="started" :class="$style.started">
						<div class="main _panel">
							<MkAsUi v-if="root" :component="root" :components="components"/>
						</div>
						<div class="actions _panel">
							<div class="items">
								<MkButton v-tooltip="i18n.ts.reload" class="button" rounded @click="reset"><i class="ti ti-reload"></i></MkButton>
							</div>
							<div class="items">
								<MkButton v-if="flash.isLiked" v-tooltip="i18n.ts.unlike" asLike class="button" rounded primary @click="unlike()"><i class="ti ti-heart"></i><span v-if="flash?.likedCount && flash.likedCount > 0" style="margin-left: 6px;">{{ flash.likedCount }}</span></MkButton>
								<MkButton v-else v-tooltip="i18n.ts.like" asLike class="button" rounded @click="like()"><i class="ti ti-heart"></i><span v-if="flash?.likedCount && flash.likedCount > 0" style="margin-left: 6px;">{{ flash.likedCount }}</span></MkButton>
								<MkButton v-tooltip="i18n.ts.copyLink" class="button" rounded @click="copyLink"><i class="ti ti-link ti-fw"></i></MkButton>
								<MkButton v-tooltip="i18n.ts.share" class="button" rounded @click="share"><i class="ti ti-share ti-fw"></i></MkButton>
								<MkButton v-if="$i && $i.id !== flash.user.id" class="button" rounded @mousedown="showMenu"><i class="ti ti-dots ti-fw"></i></MkButton>
							</div>
						</div>
					</div>
					<div v-else :class="$style.ready">
						<div class="_panel main">
							<div class="title">{{ flash.title }}</div>
							<div class="summary"><Mfm :text="flash.summary"/></div>
							<MkButton class="start" gradate rounded large @click="start">Play</MkButton>
							<div class="info">
								<span v-tooltip="i18n.ts.numberOfLikes"><i class="ti ti-heart"></i> {{ flash.likedCount }}</span>
							</div>
						</div>
					</div>
				</Transition>
				<MkFolder :defaultOpen="false" :max-height="280" class="_margin">
					<template #icon><i class="ti ti-code"></i></template>
					<template #label>{{ i18n.ts._play.viewSource }}</template>

					<MkCode :code="flash.script" lang="is" class="_monospace"/>
				</MkFolder>
				<div :class="$style.footer">
					<Mfm :text="`By @${flash.user.username}`"/>
					<div class="date">
						<div v-if="flash.createdAt != flash.updatedAt"><i class="ti ti-clock"></i> {{ i18n.ts.updatedAt }}: <MkTime :time="flash.updatedAt" mode="detail"/></div>
						<div><i class="ti ti-clock"></i> {{ i18n.ts.createdAt }}: <MkTime :time="flash.createdAt" mode="detail"/></div>
					</div>
				</div>
				<MkA v-if="$i && $i.id === flash.userId" :to="`/play/${flash.id}/edit`" style="color: var(--MI_THEME-accent);">{{ i18n.ts._play.editThisPage }}</MkA>
				<MkAd :preferForms="['horizontal', 'horizontal-big']"/>
			</div>
			<MkError v-else-if="error" @retry="fetchFlash()"/>
			<MkLoading v-else/>
		</Transition>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, onDeactivated, onUnmounted, ref, watch, shallowRef, defineAsyncComponent } from 'vue';
import * as Misskey from 'misskey-js';
import { Interpreter, Parser, values } from 'toneriko-script';
import { url } from '@/shared/utility/config.js';
import type { Ref } from 'vue';
import type { AsUiComponent, AsUiRoot } from '@/toneriko-script/ui.js';
import MkButton from '@/components/form/MkButton.vue';
import * as os from '@/os.js';
import { getOthersContentMenuItems } from '@/features/abuse-report/get-others-content-menu.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { definePage } from '@/page.js';
import MkAsUi from '@/toneriko-script/components/MkAsUi.vue';
import { registerAsUiLib } from '@/toneriko-script/ui.js';
import { tonerikoScriptReadline, alertTonerikoScriptError, createTonerikoScriptEnv, execTonerikoScriptWithAlert } from '@/toneriko-script/api.js';
import MkFolder from '@/components/layout/MkFolder.vue';
import MkCode from '@/features/code/components/MkCode.vue';
import { prefer } from '@/preferences.js';
import { $i } from '@/i.js';
import { popupShareMenu } from '@/features/post-composer/share-menu.js';
import { copyToClipboard } from '@/utility/copy-to-clipboard.js';
import { pleaseLogin } from '@/features/auth/please-login.js';

const props = defineProps<{
	id: string;
}>();

const flash = ref<Misskey.entities.Flash | null>(null);
const error = ref<unknown>(null);

function fetchFlash() {
	flash.value = null;
	misskeyApi('flash/show', {
		flashId: props.id,
	})
		.then((_flash) => {
			flash.value = _flash;
		})
		.catch((err) => {
			error.value = err;
		});
}

function share(ev: PointerEvent) {
	if (!flash.value) {
		return;
	}

	const flashUrl = `${url}/play/${flash.value.id}`;
	popupShareMenu(ev, {
		noteText: `${flash.value.title}\n${flashUrl}`,
		shareData: {
			title: flash.value.title,
			text: flash.value.summary,
			url: flashUrl,
		},
	});
}

function copyLink() {
	if (!flash.value) {
		return;
	}

	copyToClipboard(`${url}/play/${flash.value.id}`);
}

async function like() {
	if (!flash.value) {
		return;
	}

	const isLoggedIn = await pleaseLogin();
	if (!isLoggedIn) {
		return;
	}

	os.apiWithDialog('flash/like', {
		flashId: flash.value.id,
	}).then(() => {
		flash.value!.isLiked = true;
		flash.value!.likedCount++;
	});
}

async function unlike() {
	if (!flash.value) {
		return;
	}

	const isLoggedIn = await pleaseLogin();
	if (!isLoggedIn) {
		return;
	}

	const confirm = await os.confirm({
		type: 'warning',
		text: i18n.ts.unlikeConfirm,
	});
	if (confirm.canceled) {
		return;
	}
	os.apiWithDialog('flash/unlike', {
		flashId: flash.value.id,
	}).then(() => {
		flash.value!.isLiked = false;
		flash.value!.likedCount--;
	});
}

watch(() => props.id, fetchFlash, { immediate: true });

const started = ref(false);
const tonerikoScript = shallowRef<Interpreter | null>(null);
const root = ref<AsUiRoot>();
const components = ref<Ref<AsUiComponent>[]>([]);

function start() {
	started.value = true;
	run();
}

async function run() {
	if (tonerikoScript.value) {
		tonerikoScript.value.abort();
	}
	if (!flash.value) {
		return;
	}

	const parser = new Parser();

	components.value = [];

	const interpreter = new Interpreter(
		{
			...createTonerikoScriptEnv({
				storageKey: 'flash:' + flash.value.id,
			}),
			...registerAsUiLib(components.value, (_root) => {
				root.value = _root.value;
			}),
			THIS_ID: values.STR(flash.value.id),
			THIS_URL: values.STR(`${url}/play/${flash.value.id}`),
		},
		{
			in: tonerikoScriptReadline,
			err: alertTonerikoScriptError,
			out: () => {
				// Play では標準出力を表示しない。
			},
			log: () => {
				// Play では実行ログを表示しない。
			},
		},
	);

	tonerikoScript.value = interpreter;

	await execTonerikoScriptWithAlert(interpreter, parser, flash.value.script);
}

function showMenu(ev: PointerEvent) {
	if (!flash.value) {
		return;
	}

	const flashId = flash.value.id;
	const menu = getOthersContentMenuItems({
		owner: flash.value.user,
		reportComment: `Play: ${url}/play/${flashId}\n-----\n`,
		onDelete: () => os.apiWithDialog('flash/delete', { flashId }),
	});

	os.popupMenu(menu, ev.currentTarget ?? ev.target);
}

function reset() {
	if (tonerikoScript.value) {
		tonerikoScript.value.abort();
	}
	started.value = false;
}

onDeactivated(() => {
	reset();
});

onUnmounted(() => {
	reset();
});

const headerActions = computed(() => []);

const headerTabs = computed(() => []);

definePage(() => ({
	title: flash.value ? flash.value.title : 'Play',
	...(flash.value
		? {
				avatar: flash.value.user,
				path: `/play/${flash.value.id}`,
				share: {
					title: flash.value.title,
					text: flash.value.summary,
				},
			}
		: {}),
}));
</script>

<style lang="scss" module>
.ready {
	&:global {
		> .main {
			padding: 32px;

			> .title {
				font-size: 1.4em;
				font-weight: bold;
				margin-bottom: 1rem;
				text-align: center;
			}

			> .summary {
				font-size: 1.1em;
				text-align: center;
			}

			> .start {
				margin: 1em auto 1em auto;
			}

			> .info {
				text-align: center;
			}
		}
	}
}

.footer {
	margin-top: 16px;

	&:global {
		> .date {
			margin: 8px 0;
			opacity: 0.6;
		}
	}
}

.started {
	&:global {
		> .main {
			padding: 32px;
		}

		> .actions {
			margin-top: 16px;

			> .items {
				display: flex;
				flex-wrap: wrap;
				justify-content: center;
				gap: 12px;
				padding: 16px;
				border-bottom: 1px solid var(--MI_THEME-divider);

				&:last-child {
					border-bottom: none;
				}
			}
		}
	}
}
</style>

<style lang="scss" scoped>
.fade-enter-active,
.fade-leave-active {
	transition: opacity 0.125s ease;
}
.fade-enter-from,
.fade-leave-to {
	opacity: 0;
}

.zoom-enter-active,
.zoom-leave-active {
	transition: opacity 0.3s cubic-bezier(0,0,.35,1), transform 0.3s cubic-bezier(0,0,.35,1);
}
.zoom-enter-from {
	opacity: 0;
	transform: scale(0.7);
}
.zoom-leave-to {
	opacity: 0;
	transform: scale(1.3);
}
</style>
