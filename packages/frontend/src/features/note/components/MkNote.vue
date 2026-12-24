<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div
	v-if="!hardMuted && !hideByPlugin && muted === false"
	ref="rootEl"
	v-hotkey="keymap"
	:class="[$style.root, { [$style.showActionsOnlyHover]: prefer.showNoteActionsOnlyHover, [$style.skipRender]: prefer.skipNoteRender }]"
	tabindex="0"
>
	<MkNoteSub v-if="appearNote.replyId && !renoteCollapsed" :key="replyNote ? noteRenderKey(replyNote) : ''" :note="replyNote" :class="$style.replyTo"/>
	<div v-if="pinned" :class="$style.tip"><i class="ti ti-pin"></i> {{ i18n.ts.pinnedNote }}</div>
	<div v-if="isRenote" :class="$style.renote">
		<div v-if="note.channel" :class="$style.colorBar" :style="{ background: note.channel.color }"></div>
		<MkAvatar :class="$style.renoteAvatar" :user="note.user" link preview/>
		<i class="ti ti-repeat" style="margin-right: 4px;"></i>
		<I18n :src="i18n.ts.renotedBy" tag="span" :class="$style.renoteText">
			<template #user>
				<MkA v-user-preview="note.userId" :class="$style.renoteUserName" :to="userPage(note.user)">
					<MkUserName :user="note.user"/>
				</MkA>
			</template>
		</I18n>
		<div :class="$style.renoteInfo">
			<button ref="renoteTime" :class="$style.renoteTime" class="_button" @pointerenter="preloadNotePopupMenu" @focus="preloadNotePopupMenu" @mousedown.prevent="showRenoteMenu()" @click="$event.detail === 0 && showRenoteMenu()">
				<i class="ti ti-dots" :class="$style.renoteMenu"></i>
				<MkTime :time="note.createdAt"/>
			</button>
			<span v-if="note.visibility !== 'public'" style="margin-left: 0.5em;" :title="i18n.ts._visibility[note.visibility]">
				<i v-if="note.visibility === 'home'" class="ti ti-home"></i>
				<i v-else-if="note.visibility === 'followers'" class="ti ti-lock"></i>
				<i v-else-if="note.visibility === 'specified'" ref="specified" class="ti ti-mail"></i>
			</span>
			<span v-if="note.localOnly" style="margin-left: 0.5em;" :title="i18n.ts._visibility['disableFederation']"><i class="ti ti-rocket-off"></i></span>
			<span v-if="note.channel" style="margin-left: 0.5em;" :title="note.channel.name"><i class="ti ti-device-tv"></i></span>
		</div>
	</div>
	<div v-if="isRenote && note.renote == null" :class="$style.deleted">
		{{ i18n.ts.deletedNote }}
	</div>
	<div v-else-if="renoteCollapsed" :class="$style.collapsedRenoteTarget">
		<MkAvatar :class="$style.collapsedRenoteTargetAvatar" :user="appearNote.user" link preview/>
		<Mfm :text="getNoteSummary(appearNote)" :plain="true" :nowrap="true" :author="appearNote.user" :nyaize="'respect'" :class="$style.collapsedRenoteTargetText" @click="renoteCollapsed = false"/>
	</div>
	<article v-else :class="$style.article" @contextmenu.stop="onContextmenu">
		<div v-if="appearNote.channel" :class="$style.colorBar" :style="{ background: appearNote.channel.color }"></div>
		<MkAvatar :class="[$style.avatar, prefer.useStickyIcons ? $style.useSticky : null]" :user="appearNote.user" :link="!mock" :preview="!mock"/>
		<div :class="$style.main">
			<MkNoteHeader :note="appearNote" :mini="true"/>
			<MkInstanceTicker v-if="showTicker" :host="appearNote.user.host" :displayMode="prefer.instanceTickerDisplay" v-bind="appearNote.user.instance === undefined ? {} : { instance: appearNote.user.instance }"/>
			<div style="container-type: inline-size;">
				<p v-if="appearNote.cw != null" :class="$style.cw">
					<span v-if="appearNote.cw != ''" dir="auto" :class="$style.bidiText">
						<Mfm
							:text="appearNote.cw"
							:author="appearNote.user"
							:nyaize="'respect'"
							:enableEmojiMenu="true"
							:enableEmojiMenuReaction="true"
						/>
					</span>
					<MkCwButton v-model="showContent" :text="appearNote.text" v-bind="{ ...(appearNote.renote === undefined ? {} : { renote: appearNote.renote }), ...(appearNote.files === undefined ? {} : { files: appearNote.files }), ...(appearNote.poll === undefined ? {} : { poll: appearNote.poll }) }" :class="$style.cwButton"/>
				</p>
				<div v-show="appearNote.cw == null || showContent" :class="[{ [$style.contentCollapsed]: collapsed }]">
					<div :class="$style.text">
						<span v-if="appearNote.isHidden" style="opacity: 0.5">({{ i18n.ts.private }})</span>
						<MkA v-if="appearNote.replyId" :class="$style.replyIcon" :to="`/notes/${appearNote.replyId}`"><i class="ti ti-arrow-back-up"></i></MkA>
						<span v-if="appearNote.text" dir="auto" :class="$style.bidiText">
							<Mfm
								:parsedNodes="parsed"
								:text="appearNote.text"
								:author="appearNote.user"
								:nyaize="'respect'"
								v-bind="appearNote.emojis === undefined ? {} : { emojiUrls: appearNote.emojis }"
								:enableEmojiMenu="true"
								:enableEmojiMenuReaction="true"
								class="_selectable"
							/>
						</span>
						<div v-if="translating || translation" :class="$style.translation">
							<MkLoading v-if="translating" mini/>
							<div v-else-if="translation">
								<b>{{ i18n.tsx.translatedFrom({ x: translation.sourceLang }) }}: </b>
								<span dir="auto" :class="$style.bidiText"><Mfm :text="translation.text" :author="appearNote.user" :nyaize="'respect'" v-bind="appearNote.emojis === undefined ? {} : { emojiUrls: appearNote.emojis }" class="_selectable"/></span>
							</div>
						</div>
					</div>
					<div v-if="appearNote.files && appearNote.files.length > 0" :class="$style.files">
						<MkMediaList ref="galleryEl" :mediaList="appearNote.files"/>
					</div>
					<MkPoll
						v-if="appearNote.poll"
						:noteId="appearNote.id"
						:multiple="appearNote.poll.multiple"
						:expiresAt="appearNote.poll.expiresAt"
						:choices="$appearNote.pollChoices"
						:author="appearNote.user"
						v-bind="appearNote.emojis === undefined ? {} : { emojiUrls: appearNote.emojis }"
						:class="$style.poll"
					/>
					<div v-if="isEnabledUrlPreview">
						<MkUrlPreview v-for="url in urls" :key="url" :url="url" :compact="true" :detail="false" :autoExpandPlayer="(appearNote.cw == null || showContent) && !(isLong && collapsed)" :class="$style.urlPreview"/>
					</div>
					<div v-if="appearNote.renoteId" :class="$style.quote"><MkNoteSimple :key="quoteNote ? noteRenderKey(quoteNote) : ''" :note="quoteNote" :class="$style.quoteNote"/></div>
					<button v-if="isLong && collapsed" :class="$style.collapsed" class="_button" @click="collapsed = false">
						<span :class="$style.collapsedLabel">{{ i18n.ts.showMore }}</span>
					</button>
					<button v-else-if="isLong && !collapsed" :class="$style.showLess" class="_button" @click="collapsed = true">
						<span :class="$style.showLessLabel">{{ i18n.ts.showLess }}</span>
					</button>
				</div>
				<MkA v-if="appearNote.channel && !inChannel" :class="$style.channel" :to="`/channels/${appearNote.channel.id}`"><i class="ti ti-device-tv"></i> {{ appearNote.channel.name }}</MkA>
			</div>
			<MkReactionsViewer
				v-if="appearNote.reactionAcceptance !== 'likeOnly'"
				:class="$style.reactions"
				:reactions="$appearNote.reactions"
				:reactionEmojis="$appearNote.reactionEmojis"
				:myReaction="$appearNote.myReaction"
				:noteId="appearNote.id"
				:maxNumber="16"
				@mockUpdateMyReaction="emitUpdReaction"
			>
				<template #more>
					<MkA :to="`/notes/${appearNote.id}/reactions`" :class="[$style.reactionOmitted]">{{ i18n.ts.more }}</MkA>
				</template>
			</MkReactionsViewer>
			<!-- ポップアップを開くボタンはマウス・タッチ・支援技術の押下では mousedown で開き、フォーカスを移さない。キーボードの Enter・Space だけは mousedown を伴わない detail 0 の click として届く -->
			<footer :class="$style.footer">
				<button :aria-label="i18n.ts.reply" :class="$style.footerButton" class="_button" @click="reply()">
					<i class="ti ti-arrow-back-up"></i>
					<p v-if="appearNote.repliesCount > 0" :class="$style.footerButtonCount">{{ number(appearNote.repliesCount) }}</p>
				</button>
				<button
					v-if="canRenote"
					ref="renoteButton"
					:class="$style.footerButton"
					class="_button"
					:aria-label="i18n.ts.renote"
					@pointerenter="preloadNotePopupMenu"
					@focus="preloadNotePopupMenu"
					@mousedown.prevent="renote()"
					@click="$event.detail === 0 && renote()"
				>
					<i class="ti ti-repeat"></i>
					<p v-if="appearNote.renoteCount > 0" :class="$style.footerButtonCount">{{ number(appearNote.renoteCount) }}</p>
				</button>
				<button v-else :aria-label="i18n.ts.renote" :class="$style.footerButton" class="_button" disabled>
					<i class="ti ti-ban"></i>
				</button>
				<button ref="reactButton" :aria-label="i18n.ts.reaction" :class="$style.footerButton" class="_button" @click="toggleReact()">
					<i v-if="appearNote.reactionAcceptance === 'likeOnly' && $appearNote.myReaction != null" class="ti ti-heart-filled" style="color: var(--MI_THEME-love);"></i>
					<i v-else-if="$appearNote.myReaction != null" class="ti ti-minus" style="color: var(--MI_THEME-accent);"></i>
					<i v-else-if="appearNote.reactionAcceptance === 'likeOnly'" class="ti ti-heart"></i>
					<i v-else class="ti ti-plus"></i>
					<p v-if="(appearNote.reactionAcceptance === 'likeOnly' || prefer.showReactionsCount) && $appearNote.reactionCount > 0" :class="$style.footerButtonCount">{{ number($appearNote.reactionCount) }}</p>
				</button>
				<button v-if="prefer.showClipButtonInNoteFooter" ref="clipButton" :aria-label="i18n.ts.clip" :class="$style.footerButton" class="_button" @pointerenter="preloadNotePopupMenu" @focus="preloadNotePopupMenu" @mousedown.prevent="clip()" @click="$event.detail === 0 && clip()">
					<i class="ti ti-paperclip"></i>
				</button>
				<button ref="menuButton" :aria-label="i18n.ts.menu" :class="$style.footerButton" class="_button" @pointerenter="preloadNotePopupMenu" @focus="preloadNotePopupMenu" @mousedown.prevent="showMenu()" @click="$event.detail === 0 && showMenu()">
					<i class="ti ti-dots"></i>
				</button>
			</footer>
		</div>
	</article>
</div>
<div v-else-if="!hardMuted && !hideByPlugin" :class="$style.muted">
	<I18n v-if="muted === 'sensitiveMute'" :src="i18n.ts.userSaysSomethingSensitive" tag="small">
		<template #name>
			<MkA v-user-preview="appearNote.userId" :to="userPage(appearNote.user)">
				<MkUserName :user="appearNote.user"/>
			</MkA>
		</template>
	</I18n>
	<I18n v-else-if="showSoftWordMutedWord !== true" :src="i18n.ts.userSaysSomething" tag="small">
		<template #name>
			<MkA v-user-preview="appearNote.userId" :to="userPage(appearNote.user)">
				<MkUserName :user="appearNote.user"/>
			</MkA>
		</template>
	</I18n>
	<I18n v-else :src="i18n.ts.userSaysSomethingAbout" tag="small">
		<template #name>
			<MkA v-user-preview="appearNote.userId" :to="userPage(appearNote.user)">
				<MkUserName :user="appearNote.user"/>
			</MkA>
		</template>
		<template #word>
			{{ Array.isArray(muted) ? muted.map(words => Array.isArray(words) ? words.join() : words).slice(0, 3).join(' ') : muted }}
		</template>
	</I18n>
	<button type="button" class="_button" :class="$style.showMuted" @click="muted = false">{{ i18n.ts.show }}</button>
</div>
<div v-else>
	<!--
		MkDateSeparatedList の TransitionGroup は子要素を 1 つ必要とするため、空要素を返す。
	-->
</div>
</template>

<script lang="ts" setup>
import { computed, inject, onMounted, ref, useTemplateRef, provide } from 'vue';
import * as mfm from 'mfm-js';
import * as Misskey from 'misskey-js';
import { isLink } from '@/shared/utility/is-link.js';
import { shouldCollapsed } from '@/shared/utility/collapsed.js';
import { host } from '@/shared/utility/config.js';
import type { Ref } from 'vue';
import type { MenuItem } from '@/types/menu.js';
import type { OpenOnRemoteOptions } from '@/features/auth/please-login.js';
import type { Keymap } from '@/utility/hotkey.js';
import MkNoteSub from '@/features/note/components/MkNoteSub.vue';
import MkNoteHeader from '@/features/note/components/MkNoteHeader.vue';
import MkNoteSimple from '@/features/note/components/MkNoteSimple.vue';
import MkReactionsViewer from '@/features/note/components/MkReactionsViewer.vue';
import MkMediaList from '@/features/media-viewer/components/MkMediaList.vue';
import MkCwButton from '@/features/note/components/MkCwButton.vue';
import MkPoll from '@/features/note/components/MkPoll.vue';
import MkUrlPreview from '@/features/link-preview/components/MkUrlPreview.vue';
import MkInstanceTicker from '@/features/instance/components/MkInstanceTicker.vue';
import { pleaseLogin } from '@/features/auth/please-login.js';
import { checkWordMute } from '@/features/note/check-word-mute.js';
import { notePage } from '@/filters/note.js';
import { userPage } from '@/filters/user.js';
import number from '@/filters/number.js';
import { post } from '@/features/post-composer/post.js';
import * as os from '@/os.js';
import * as sound from '@/features/sound/sound.js';
import { misskeyApi, misskeyApiGet } from '@/utility/misskey-api.js';
import { reactionPicker } from '@/features/emoji-picker/reaction-picker.js';
import { extractUrlFromMfm } from '@/utility/extract-url-from-mfm.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { noteEvents, noteRenderKey, useNoteCapture } from '@/features/note/useNoteCapture.js';
import { useNoteEdits } from '@/features/note/useNoteEdits.js';
import { deepClone } from '@/utility/clone.js';
import { useTooltip } from '@/composables/useTooltip.js';
import { getNoteSummary } from '@/features/note/get-note-summary.js';
import MkRippleEffect from '@/components/effects/MkRippleEffect.vue';
import { showMovedDialog } from '@/features/user/show-moved-dialog.js';
import { isEnabledUrlPreview } from '@/features/link-preview/url-preview.js';
import { focusPrev, focusNext } from '@/utility/focus.js';
import { getAppearNote } from '@/features/note/get-appear-note.js';
import { prefer } from '@/preferences.js';
import { applyNoteViewInterruptors, getPluginHandlers } from '@/plugin.js';
import { DI } from '@/di.js';
import { globalEvents } from '@/events.js';

async function loadNoteMenuModule(): Promise<typeof import('@/features/note/get-note-menu.js') | null> {
	try {
		return await import('@/features/note/get-note-menu.js');
	} catch (error) {
		console.error('Failed to load note menu module', error);
		void os.alert({
			type: 'error',
			title: i18n.ts.somethingHappened,
			text: 'CODE: ASYNC_MODULE_LOAD_FAIL',
		});
		return null;
	}
}

function preloadNotePopupMenu(): void {
	os.preloadPopupMenu();
	void import('@/features/note/get-note-menu.js').catch(() => {});
}

const props = withDefaults(
	defineProps<{
		note: Misskey.entities.Note;
		pinned?: boolean;
		mock?: boolean;
		withHardMute?: boolean;
	}>(),
	{
		mock: false,
	},
);

provide(DI.mock, props.mock);

const emit = defineEmits<{
	(ev: 'reaction', emoji: string): void;
	(ev: 'removeReaction', emoji: string): void;
}>();

const inTimeline = inject<boolean>('inTimeline', false);
const tl_withSensitive = inject<Ref<boolean>>('tl_withSensitive', ref(true));
const inChannel = inject(DI.inChannel, null);
const tooltipRouteActive = inject(DI.routeActive, ref(true));
const currentClip = inject<Ref<Misskey.entities.Clip> | null>('currentClip', null);
const currentAntenna = inject<Ref<Misskey.entities.Antenna | null> | null>('currentAntenna', null);

let note = deepClone(props.note);

const hideByPlugin = ref(false);
if (getPluginHandlers('note_view_interruptor').length > 0) {
	const result = applyNoteViewInterruptors(deepClone(note));
	if (result == null) {
		hideByPlugin.value = true;
	} else {
		note = result;
	}
}

const isRenote = Misskey.note.isPureRenote(note);
const appearNote = getAppearNote(note) ?? note;
const { $note: $appearNote, subscribe: subscribeManuallyToNoteCapture } = useNoteCapture({
	note: appearNote,
	parentNote: note,
	mock: props.mock,
});

const { reply: replyNote, quote: quoteNote } = useNoteEdits(props.note, note, { subscribe: !props.mock });

const rootEl = useTemplateRef('rootEl');
const menuButton = useTemplateRef('menuButton');
const renoteButton = useTemplateRef('renoteButton');
const renoteTime = useTemplateRef('renoteTime');
const reactButton = useTemplateRef('reactButton');
const clipButton = useTemplateRef('clipButton');
const galleryEl = useTemplateRef('galleryEl');
const isMyRenote = $i && $i.id === note.userId;
const showContent = ref(false);
const parsed = computed(() => (appearNote.text ? mfm.parse(appearNote.text) : null));
const urls = computed(() =>
	parsed.value
		? extractUrlFromMfm(parsed.value).filter((url) => appearNote.renote?.url !== url && appearNote.renote?.uri !== url)
		: null,
);
const isLong = shouldCollapsed(appearNote, urls.value ?? []);
const collapsed = ref(appearNote.cw == null && isLong);
const muted = ref(checkMute(appearNote, $i?.mutedWords));
const hardMuted = ref(props.withHardMute && checkMute(appearNote, $i?.hardMutedWords, true));
const showSoftWordMutedWord = computed(() => prefer.showSoftWordMutedWord);
const translation = ref<Misskey.entities.NotesTranslateResponse | null>(null);
const translating = ref(false);
const showTicker =
	prefer.instanceTicker === 'always' || (prefer.instanceTicker === 'remote' && appearNote.user.instance);
const canRenote = computed(
	() =>
		['public', 'home'].includes(appearNote.visibility) ||
		(appearNote.visibility === 'followers' && appearNote.userId === $i?.id),
);
const renoteCollapsed = ref(
	prefer.collapseRenotes &&
		isRenote &&
		(($i && ($i.id === note.userId || $i.id === appearNote.userId)) || // 自分のリノートまたは反応済みのリノートを折りたたむため、OR 条件を維持する。
			$appearNote.myReaction != null),
);

const pleaseLoginContext = computed<OpenOnRemoteOptions>(() => ({
	type: 'lookup',
	url: `https://${host}/notes/${appearNote.id}`,
}));

/** checkOnly はセンシティブ設定を判定せず、ノート・返信先・リノート先のワードミュート結果だけを返す。 */
function checkMute(
	noteToCheck: Misskey.entities.Note,
	mutedWords: (string | string[])[] | undefined | null,
	checkOnly: true,
): boolean;
function checkMute(
	noteToCheck: Misskey.entities.Note,
	mutedWords: (string | string[])[] | undefined | null,
	checkOnly?: false,
): (string | string[])[] | false | 'sensitiveMute';

function checkMute(
	noteToCheck: Misskey.entities.Note,
	mutedWords: (string | string[])[] | undefined | null,
	checkOnly = false,
): (string | string[])[] | boolean | 'sensitiveMute' {
	if (mutedWords != null) {
		const result = checkWordMute(noteToCheck, $i, mutedWords);
		if (Array.isArray(result)) {
			return checkOnly ? result.length > 0 : result;
		}

		const replyResult = noteToCheck.reply && checkWordMute(noteToCheck.reply, $i, mutedWords);
		if (Array.isArray(replyResult)) {
			return checkOnly ? replyResult.length > 0 : replyResult;
		}

		const renoteResult = noteToCheck.renote && checkWordMute(noteToCheck.renote, $i, mutedWords);
		if (Array.isArray(renoteResult)) {
			return checkOnly ? renoteResult.length > 0 : renoteResult;
		}
	}

	if (checkOnly) {
		return false;
	}

	if (inTimeline && tl_withSensitive.value === false && noteToCheck.files?.some((v) => v.isSensitive)) {
		return 'sensitiveMute';
	}

	return false;
}

const keymap = {
	r: () => {
		if (renoteCollapsed.value) {
			return;
		}
		reply();
	},
	'e|a|plus': () => {
		if (renoteCollapsed.value) {
			return;
		}
		react();
	},
	q: () => {
		if (renoteCollapsed.value) {
			return;
		}
		renote();
	},
	m: () => {
		if (renoteCollapsed.value) {
			return;
		}
		showMenu();
	},
	c: () => {
		if (renoteCollapsed.value) {
			return;
		}
		if (!prefer.showClipButtonInNoteFooter) {
			return;
		}
		clip();
	},
	o: () => {
		if (renoteCollapsed.value) {
			return;
		}
		galleryEl.value?.openGallery();
	},
	'v|enter': () => {
		if (renoteCollapsed.value) {
			renoteCollapsed.value = false;
		} else if (appearNote.cw != null) {
			showContent.value = !showContent.value;
		} else if (isLong) {
			collapsed.value = !collapsed.value;
		}
	},
	esc: {
		allowRepeat: true,
		callback: () => blur(),
	},
	'up|k|shift+tab': {
		allowRepeat: true,
		callback: () => focusBefore(),
	},
	'down|j|tab': {
		allowRepeat: true,
		callback: () => focusAfter(),
	},
} as const satisfies Keymap;

provide(DI.mfmEmojiReactCallback, (reaction) => {
	sound.playMisskeySfx('reaction');
	misskeyApi('notes/reactions/create', {
		noteId: appearNote.id,
		reaction,
	}).then(() => {
		noteEvents.emit(`reacted:${appearNote.id}`, {
			userId: $i!.id,
			reaction,
		});
	}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/create' }));
});

if (!props.mock) {
	useTooltip(renoteButton, async (showing) => {
		const anchorElement = renoteButton.value;
		const [renotes, MkUsersTooltip] = await Promise.all([
			misskeyApi('notes/renotes', {
				noteId: appearNote.id,
				limit: 11,
			}),
			import('@/features/user/components/MkUsersTooltip.vue').then((x) => x.default),
		]);
		if (!showing.value || !tooltipRouteActive.value || anchorElement == null || !anchorElement.isConnected || renoteButton.value !== anchorElement) {
			return;
		}

		const users = renotes.map((x) => x.user);

		if (users.length < 1) {
			return;
		}

		const { dispose } = os.popup(
			MkUsersTooltip,
			{
				showing,
				users,
				count: appearNote.renoteCount,
				anchorElement,
			},
			{
				closed: () => dispose(),
			},
		);
	});

	if (appearNote.reactionAcceptance === 'likeOnly') {
		useTooltip(reactButton, async (showing) => {
			const anchorElement = reactButton.value;
			const [reactions, MkReactionsViewerDetails] = await Promise.all([
				misskeyApiGet('notes/reactions', {
					noteId: appearNote.id,
					limit: 10,
					_cacheKey_: $appearNote.reactionCount,
				}),
				import('@/features/note/components/MkReactionsViewer.Details.vue').then((x) => x.default),
			]);
			if (!showing.value || !tooltipRouteActive.value || anchorElement == null || !anchorElement.isConnected || reactButton.value !== anchorElement) {
				return;
			}

			const users = reactions.map((x) => x.user);

			if (users.length < 1) {
				return;
			}

			const { dispose } = os.popup(
				MkReactionsViewerDetails,
				{
					showing,
					reaction: '❤️',
					users,
					count: $appearNote.reactionCount,
					anchorElement,
				},
				{
					closed: () => dispose(),
				},
			);
		});
	}
}

async function renote() {
	if (props.mock) {
		return;
	}

	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	showMovedDialog();

	os.preloadPopupMenu();
	const noteMenuModule = await loadNoteMenuModule();
	if (noteMenuModule == null) {
		return;
	}

	const { menu } = noteMenuModule.getRenoteMenu({ note, renoteButton, mock: props.mock });
	os.popupMenu(menu, renoteButton.value);

	subscribeManuallyToNoteCapture();
}

async function reply() {
	if (props.mock) {
		return;
	}

	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	post({
		reply: appearNote,
		...(appearNote.channel === undefined ? {} : { channel: appearNote.channel }),
	}).then(() => {
		focus();
	});
}

async function react() {
	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	showMovedDialog();
	if (appearNote.reactionAcceptance === 'likeOnly') {
		sound.playMisskeySfx('reaction');

		if (props.mock) {
			return;
		}

		misskeyApi('notes/reactions/create', {
			noteId: appearNote.id,
			reaction: '❤️',
		}).then(() => {
			noteEvents.emit(`reacted:${appearNote.id}`, {
				userId: $i!.id,
				reaction: '❤️',
			});
		}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/create' }));
		const el = reactButton.value;
		if (el && prefer.animation) {
			const rect = el.getBoundingClientRect();
			const x = rect.left + el.offsetWidth / 2;
			const y = rect.top + el.offsetHeight / 2;
			const { dispose } = os.popup(
				MkRippleEffect,
				{ x, y },
				{
					end: () => dispose(),
				},
			);
		}
	} else {
		blur();
		reactionPicker.show(
			reactButton.value ?? null,
			note,
			async (reaction) => {
				if (prefer.confirmOnReact) {
					const confirm = await os.confirm({
						type: 'question',
						text: i18n.tsx.reactAreYouSure({ emoji: reaction.replace('@.', '') }),
					});

					if (confirm.canceled) {
						return;
					}
				}

				sound.playMisskeySfx('reaction');

				if (props.mock) {
					emit('reaction', reaction);
					$appearNote.reactions[reaction] = 1;
					$appearNote.reactionCount++;
					$appearNote.myReaction = reaction;
					return;
				}

				misskeyApi('notes/reactions/create', {
					noteId: appearNote.id,
					reaction,
				}).then(() => {
					noteEvents.emit(`reacted:${appearNote.id}`, {
						userId: $i!.id,
						reaction,
					});
				}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/create' }));

			},
			() => {
				focus();
			},
		);
	}
}

function undoReact(): void {
	const oldReaction = $appearNote.myReaction;
	if (!oldReaction) {
		return;
	}

	if (props.mock) {
		emit('removeReaction', oldReaction);
		return;
	}

	misskeyApi('notes/reactions/delete', {
		noteId: appearNote.id,
	}).then(() => {
		noteEvents.emit(`unreacted:${appearNote.id}`, {
			userId: $i!.id,
			reaction: oldReaction,
		});
	}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/delete' }));
}

function toggleReact() {
	if ($appearNote.myReaction == null) {
		react();
	} else {
		undoReact();
	}
}

async function onContextmenu(ev: PointerEvent): Promise<void> {
	if (props.mock) {
		return;
	}

	if (ev.target && isLink(ev.target as HTMLElement)) {
		return;
	}
	if (window.getSelection()?.toString() !== '') {
		return;
	}

	if (prefer.useReactionPickerForContextMenu) {
		ev.preventDefault();
		react();
	} else {
		if (prefer.contextMenu === 'native' || (prefer.contextMenu === 'appWithShift' && !ev.shiftKey)) {
			return;
		}

		ev.preventDefault();
		os.preloadContextMenu();
		const noteMenuModule = await loadNoteMenuModule();
		if (noteMenuModule == null) {
			return;
		}

		const currentClipValue = currentClip?.value;
		const currentAntennaValue = currentAntenna?.value;
		const { menu, cleanup } = noteMenuModule.getNoteMenu({
			note,
			translating,
			translation,
			...(currentClipValue == null ? {} : { currentClip: currentClipValue }),
			...(currentAntennaValue == null ? {} : { currentAntenna: currentAntennaValue }),
		});
		os.contextMenu(menu, ev).then(focus).finally(cleanup);
	}
}

async function showMenu(): Promise<void> {
	if (props.mock) {
		return;
	}

	os.preloadPopupMenu();
	const noteMenuModule = await loadNoteMenuModule();
	if (noteMenuModule == null) {
		return;
	}

	const currentClipValue = currentClip?.value;
	const currentAntennaValue = currentAntenna?.value;
	const { menu, cleanup } = noteMenuModule.getNoteMenu({
		note,
		translating,
		translation,
		...(currentClipValue == null ? {} : { currentClip: currentClipValue }),
		...(currentAntennaValue == null ? {} : { currentAntenna: currentAntennaValue }),
	});
	os.popupMenu(menu, menuButton.value).then(focus).finally(cleanup);
}

async function clip(): Promise<void> {
	if (props.mock) {
		return;
	}

	os.preloadPopupMenu();
	const noteMenuModule = await loadNoteMenuModule();
	if (noteMenuModule == null) {
		return;
	}

	const currentClipValue = currentClip?.value;
	os.popupMenu(
		await noteMenuModule.getNoteClipMenu({
			note,
			...(currentClipValue === undefined ? {} : { currentClip: currentClipValue }),
		}),
		clipButton.value,
	).then(focus);
}

async function showRenoteMenu() {
	if (props.mock) {
		return;
	}
	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	os.preloadPopupMenu();
	const noteMenuModule = await loadNoteMenuModule();
	if (noteMenuModule == null) {
		return;
	}
	const { getAbuseNoteMenu, getCopyNoteLinkMenu } = noteMenuModule;

	function getUnrenote(): MenuItem {
		return {
			text: i18n.ts.unrenote,
			icon: 'ti ti-trash',
			danger: true,
			action: () => {
				misskeyApi('notes/delete', {
					noteId: note.id,
				}).then(() => {
					globalEvents.emit('noteDeleted', note.id);
				}, (err) => os.alertApiError(err, { endpoint: 'notes/delete' }));
			},
		};
	}

	const renoteDetailsMenu: MenuItem[] = [
		{
			type: 'link',
			text: i18n.ts.renoteDetails,
			icon: 'ti ti-info-circle',
			to: notePage(note),
		},
	];

	if (props.note.channelId != null && (inChannel == null || props.note.channelId !== inChannel.value)) {
		renoteDetailsMenu.push({
			type: 'link',
			text: i18n.ts.viewRenotedChannel,
			icon: 'ti ti-device-tv',
			to: `/channels/${props.note.channelId}`,
		});
	}

	if (isMyRenote) {
		os.popupMenu(
			[...renoteDetailsMenu, getCopyNoteLinkMenu(note, i18n.ts.copyLinkRenote), { type: 'divider' }, getUnrenote()],
			renoteTime.value,
		);
	} else {
		os.popupMenu(
			[
				...renoteDetailsMenu,
				getCopyNoteLinkMenu(note, i18n.ts.copyLinkRenote),
				{ type: 'divider' },
				getAbuseNoteMenu(note, i18n.ts.reportAbuseRenote),
				...($i?.isModerator || $i?.isAdmin ? [getUnrenote()] : []),
			],
			renoteTime.value,
		);
	}
}

function focus() {
	rootEl.value?.focus();
}

function blur() {
	rootEl.value?.blur();
}

function focusBefore() {
	focusPrev(rootEl.value);
}

function focusAfter() {
	focusNext(rootEl.value);
}

function readPromo() {
	misskeyApi('promo/read', {
		noteId: appearNote.id,
	});
}

function emitUpdReaction(emoji: string, delta: number) {
	if (delta < 0) {
		emit('removeReaction', emoji);
	} else if (delta > 0) {
		emit('reaction', emoji);
	}
}
</script>

<style lang="scss" module>
.bidiText {
	unicode-bidi: plaintext;
}

.root {
	position: relative;
	font-size: 1em;
	overflow: clip;
	contain: content;

	&:focus-visible {
		outline: none;

		&::after {
			content: "";
			pointer-events: none;
			display: block;
			position: absolute;
			z-index: 10;
			top: 0;
			left: 0;
			right: 0;
			bottom: 0;
			margin: auto;
			width: calc(100% - 8px);
			height: calc(100% - 8px);
			border: solid 2px var(--MI_THEME-focus);
			border-radius: var(--MI-radius-md);
			box-sizing: border-box;
		}
	}

	.footer {
		position: relative;
		z-index: 1;
	}

	&:hover > .article > .main > .footer > .footerButton {
		color: var(--MI_THEME-fg);
	}

	&.showActionsOnlyHover {
		.footer {
			visibility: hidden;
			position: absolute;
			top: var(--MI-step-4);
			right: var(--MI-step-4);
			padding: 0 var(--MI-step-2);
			margin-bottom: 0;
			background: var(--MI_THEME-popup);
			border-radius: var(--MI-radius-md);
			box-shadow: var(--MI-shadow-md);
		}

		.footerButton {
			font-size: 90%;

			&:not(:last-child) {
				margin-right: 0;
			}
		}
	}

	&.showActionsOnlyHover:hover,
	&.showActionsOnlyHover:focus,
	&.showActionsOnlyHover:focus-within {
		.footer {
			visibility: visible;
		}
	}
}

.skipRender {
	content-visibility: auto;
	contain-intrinsic-size: 0 150px;
}

.tip {
	display: flex;
	align-items: center;
	padding: var(--MI-step-4) var(--MI-step-5) 0;
	line-height: var(--MI-step-5);
	font-size: var(--MI-text-meta);
	white-space: pre;
	color: var(--MI_THEME-warn);
}

.tip + .article {
	padding-top: var(--MI-step-3);
}

// 返信元は文字色だけを下げる。要素ごと透かすとハッシュタグやリンクの色が 4.5 を下回る
.replyTo {
	color: var(--MI-text-muted);
	padding-bottom: 0;
}

.renote {
	position: relative;
	display: flex;
	align-items: center;
	padding: var(--MI-step-4) var(--MI-step-5) 0;
	line-height: var(--MI-step-5);
	font-size: var(--MI-text-meta);
	white-space: pre;
	color: var(--MI_THEME-renote);

	& + .article {
		padding-top: var(--MI-step-3);
	}

	> .colorBar {
		height: calc(100% - 6px);
	}
}

.renoteAvatar {
	flex-shrink: 0;
	display: inline-block;
	width: var(--MI-step-5);
	height: var(--MI-step-5);
	margin: 0 var(--MI-step-3) 0 0;
}

.renoteText {
	overflow: hidden;
	flex-shrink: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.renoteUserName {
	font-weight: bold;
}

.renoteInfo {
	margin-left: auto;
}

.renoteTime {
	flex-shrink: 0;
	color: inherit;
	padding: 6px 0 6px 8px;
	margin: -6px 0 -6px -8px;
}

.renoteMenu {
	margin-right: 4px;
}

.collapsedRenoteTarget {
	display: flex;
	align-items: center;
	line-height: var(--MI-step-5);
	white-space: pre;
	padding: var(--MI-step-3) var(--MI-step-5) var(--MI-step-4);
}

.collapsedRenoteTargetAvatar {
	flex-shrink: 0;
	display: inline-block;
	width: var(--MI-step-5);
	height: var(--MI-step-5);
	margin: 0 var(--MI-step-3) 0 0;
}

.collapsedRenoteTargetText {
	overflow: hidden;
	flex-shrink: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--MI-text-meta);
	opacity: 0.7;
	cursor: pointer;

	&:hover {
		text-decoration: underline;
	}
}

.article {
	position: relative;
	display: flex;
	// 下端は操作ボタン自身の内側の余白 (step-3) と合わせて、見た目の余白が上と同じ step-5 になる。
	padding: var(--MI-step-5) var(--MI-step-5) var(--MI-step-4);
}

.colorBar {
	position: absolute;
	top: var(--MI-step-3);
	left: var(--MI-step-3);
	width: var(--MI-step-2);
	height: calc(100% - 2 * var(--MI-step-3));
	border-radius: 999px;
	pointer-events: none;
}

.avatar {
	--avatarSize: calc(2em * var(--MI-leading));

	flex-shrink: 0;
	display: block !important;
	margin: 0 var(--MI-step-4) 0 0;
	// 名前の行と本文 1 行目の 2 行分に揃える。
	width: var(--avatarSize);
	height: var(--avatarSize);

	&.useSticky {
		position: sticky;
		top: calc(var(--MI-step-5) + var(--MI-stickyTop, 0px));
		left: 0;
	}
}

.main {
	flex: 1;
	min-width: 0;
	line-height: var(--MI-leading);
}

.cw {
	cursor: default;
	display: block;
	margin: 0;
	padding: 0;
	overflow-wrap: break-word;
}

.cwButton {
	margin-top: var(--MI-step-3);
}

.showLess {
	width: 100%;
	margin-top: var(--MI-step-4);
	position: sticky;
	bottom: calc(var(--MI-stickyBottom, 0px) + var(--MI-step-4));
}

.showLessLabel {
	display: inline-block;
	background: var(--MI_THEME-popup);
	padding: 6px 10px;
	font-size: 0.8em;
	border-radius: 999px;
	box-shadow: var(--MI-shadow-sm);
}

.contentCollapsed {
	position: relative;
	max-height: var(--MI-collapsed-height);
	overflow: clip;
}

.collapsed {
	display: block;
	position: absolute;
	bottom: 0;
	left: 0;
	z-index: 2;
	width: 100%;
	height: 64px;
	background: linear-gradient(0deg, var(--MI_THEME-panel), color(from var(--MI_THEME-panel) srgb r g b / 0));

	&:hover > .collapsedLabel {
		background: var(--MI_THEME-panelHighlight);
	}
}

.collapsedLabel {
	display: inline-block;
	background: var(--MI_THEME-panel);
	padding: 6px 10px;
	font-size: 0.8em;
	border-radius: 999px;
	box-shadow: var(--MI-shadow-sm);
}

.text {
	overflow-wrap: break-word;
}

// アイコンは 1 文字分 (約 18px) なので、余白で押せる範囲を 24px 以上に広げ、負のマージンで行の配置は変えない
.replyIcon {
	display: inline-block;
	padding: 4px;
	margin: -4px calc(0.5em - 4px) -4px -4px;
	color: var(--MI_THEME-accent);
}

.translation {
	border: solid 0.5px var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
	padding: var(--MI-step-4);
	margin-top: var(--MI-step-3);
}

.urlPreview {
	margin-top: var(--MI-step-3);
}

.files {
	margin-top: var(--MI-step-3);
}

.poll {
	margin-top: var(--MI-step-3);
}

.quote {
	padding: var(--MI-step-3) 0 0;
}

.quoteNote {
	padding: var(--MI-step-4);
	border: solid 1px var(--MI-border-muted);
	border-radius: var(--MI-radius-lg);
	overflow: clip;
}

.channel {
	opacity: 0.7;
	font-size: var(--MI-text-meta);
}

.reactions {
	margin-top: var(--MI-step-3);
}

.footer {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: var(--MI-step-2);
	// 左は操作ボタンの内側の余白ぶん戻し、アイコンを本文の左端に揃える。
	margin: var(--MI-step-3) 0 0 calc(-1 * var(--MI-step-3));
}

.footerButton {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	min-width: var(--MI-step-6);
	min-height: var(--MI-step-6);
	margin: 0;
	padding: 0 var(--MI-step-3);
	border-radius: var(--MI-radius-md);
	color: color-mix(in srgb, var(--MI_THEME-panel), var(--MI_THEME-fg) 70%); // opacityなど不透明度で表現するとレンダリングパフォーマンスに影響するので通常の色の混合で代用

	&:hover {
		color: var(--MI_THEME-fgHighlighted);
		background: var(--MI_THEME-buttonHoverBg);
	}
}

.footerButtonCount {
	display: inline;
	margin: 0 0 0 var(--MI-step-2);
	font-size: var(--MI-text-meta);
	// ボタンの色 (文字色 70%) はアイコン向けで、数字には薄すぎる
	color: var(--MI-text-muted);
}

// 狭い幅では余白を物差しの 1 段下 (step-5 → step-4、step-4 → step-3) にする。
@container (max-width: 500px) {
	.renote,
	.tip {
		padding: var(--MI-step-3) var(--MI-step-4) 0;
	}

	.collapsedRenoteTarget {
		padding: var(--MI-step-2) var(--MI-step-4) var(--MI-step-3);
	}

	.article {
		padding: var(--MI-step-4) var(--MI-step-4) var(--MI-step-3);
	}

	.avatar {
		margin: 0 var(--MI-step-3) 0 0;

		&.useSticky {
			top: calc(var(--MI-step-4) + var(--MI-stickyTop, 0px));
		}
	}

	// 指で押す幅では操作ボタンを 44px にする。広がった内側の余白ぶん下端と左端を戻し、
	// アイコンを本文の左端に揃える (44px のボタンの内側の余白は step-4 に近い)。
	.footer {
		margin-bottom: calc(-1 * var(--MI-step-3));
		margin-left: calc(-1 * var(--MI-step-4));
	}

	.root:not(.showActionsOnlyHover) {
		.footerButton {
			min-width: var(--MI-control-md);
			min-height: var(--MI-control-md);
		}
	}
}

@container (max-width: 350px) {
	.colorBar {
		top: var(--MI-step-2);
		left: var(--MI-step-2);
		width: var(--MI-step-1);
		height: calc(100% - 2 * var(--MI-step-2));
	}
}

@container (max-width: 300px) {
	// 極狭カラム (通知ウィジェット/デッキ等) では @container 500px で拡大した 44px の
	// アクションボタンが1行に収まらず2段へ折り返す。この幅はほぼマウス操作のデスクトップ文脈
	// なので、控えめな寸法と詰めた gap に戻して返信/リノート/リアクション/メニューを1行へ収める
	.root:not(.showActionsOnlyHover) {
		.footer {
			gap: var(--MI-step-1);
			margin-left: calc(-1 * var(--MI-step-3));
		}

		.footerButton {
			min-width: var(--MI-step-6);
			min-height: var(--MI-step-6);
		}
	}
}

.muted {
	padding: 8px;
	text-align: center;
	opacity: 0.7;
}

.showMuted {
	margin-left: 8px;
	text-decoration: underline;
	cursor: pointer;

	&:focus-visible {
		outline: 2px solid var(--MI_THEME-focus);
		outline-offset: 2px;
	}
}

.reactionOmitted {
	display: inline-block;
	margin-left: 8px;
	opacity: .8;
	font-size: 95%;
}

.deleted {
	text-align: center;
	padding: 32px;
	margin: 6px 24px 28px;
	--color: light-dark(rgba(0, 0, 0, 0.05), rgba(0, 0, 0, 0.15));
	background-size: auto auto;
	background-image: repeating-linear-gradient(135deg, transparent, transparent 10px, var(--color) 4px, var(--color) 14px);
	border-radius: 8px;
}
</style>
