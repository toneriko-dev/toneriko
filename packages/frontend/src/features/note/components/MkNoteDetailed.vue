<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div
	v-if="!muted && !hideByPlugin && !isDeleted"
	ref="rootEl"
	v-hotkey="keymap"
	:class="$style.root"
	tabindex="0"
>
	<details v-if="appearNote.replyId" open :class="$style.parentNotes" @toggle="onParentNotesToggle">
		<summary :class="$style.parentNotesSummary">
			<i class="ti ti-corner-left-up" aria-hidden="true"></i>
			{{ parentNotesExpanded ? i18n.ts.hideParentNotes : i18n.ts.showParentNotes }}
		</summary>
		<div v-if="appearNote.reply && appearNote.reply.replyId">
			<div v-if="!conversationLoaded" style="padding: 16px">
				<MkButton style="margin: 0 auto;" primary rounded @click="loadConversation">{{ i18n.ts.loadConversation }}</MkButton>
			</div>
			<MkNoteSub v-for="note in conversation" :key="note.id" :class="$style.replyToMore" :note="note"/>
		</div>
		<MkNoteSub :key="replyNote ? noteRenderKey(replyNote) : ''" :note="replyNote" :class="$style.replyTo"/>
	</details>
	<div v-if="isRenote" :class="$style.renote">
		<MkAvatar :class="$style.renoteAvatar" :user="note.user" link preview/>
		<i class="ti ti-repeat" style="margin-right: 4px;"></i>
		<span :class="$style.renoteText">
			<I18n :src="i18n.ts.renotedBy" tag="span">
				<template #user>
					<MkA v-user-preview="note.userId" :class="$style.renoteName" :to="userPage(note.user)">
						<MkUserName :user="note.user"/>
					</MkA>
				</template>
			</I18n>
		</span>
		<div :class="$style.renoteInfo">
			<button ref="renoteTime" class="_button" :class="$style.renoteTime" @mousedown.prevent="showRenoteMenu()" @click="$event.detail === 0 && showRenoteMenu()">
				<i v-if="isMyRenote" class="ti ti-dots" style="margin-right: 4px;"></i>
				<MkTime :time="note.createdAt"/>
			</button>
			<span v-if="note.visibility !== 'public'" style="margin-left: 0.5em;" :title="i18n.ts._visibility[note.visibility]">
				<i v-if="note.visibility === 'home'" class="ti ti-home"></i>
				<i v-else-if="note.visibility === 'followers'" class="ti ti-lock"></i>
				<i v-else-if="note.visibility === 'specified'" ref="specified" class="ti ti-mail"></i>
			</span>
			<span v-if="note.localOnly" style="margin-left: 0.5em;" :title="i18n.ts._visibility['disableFederation']"><i class="ti ti-rocket-off"></i></span>
		</div>
	</div>
	<div v-if="isRenote && note.renote == null" :class="$style.deleted">
		{{ i18n.ts.deletedNote }}
	</div>
	<template v-else>
		<article :class="$style.note" @contextmenu.stop="onContextmenu">
			<header :class="$style.noteHeader">
				<MkAvatar :class="$style.noteHeaderAvatar" :user="appearNote.user" indicator link preview/>
				<div :class="$style.noteHeaderBody">
					<div>
						<MkA v-user-preview="appearNote.user.id" :class="$style.noteHeaderName" :to="userPage(appearNote.user)">
							<MkUserName :nowrap="false" :user="appearNote.user"/>
						</MkA>
						<span v-if="appearNote.user.isBot" :class="$style.isBot">bot</span>
						<div :class="$style.noteHeaderInfo">
							<span v-if="appearNote.visibility !== 'public'" style="margin-left: 0.5em;" :title="i18n.ts._visibility[appearNote.visibility]">
								<i v-if="appearNote.visibility === 'home'" class="ti ti-home"></i>
								<i v-else-if="appearNote.visibility === 'followers'" class="ti ti-lock"></i>
								<i v-else-if="appearNote.visibility === 'specified'" ref="specified" class="ti ti-mail"></i>
							</span>
							<span v-if="appearNote.localOnly" style="margin-left: 0.5em;" :title="i18n.ts._visibility['disableFederation']"><i class="ti ti-rocket-off"></i></span>
						</div>
					</div>
					<div :class="$style.noteHeaderUsernameAndBadgeRoles">
						<div :class="$style.noteHeaderUsername">
							<MkAcct :user="appearNote.user"/>
						</div>
						<div v-if="appearNote.user.badgeRoles" :class="$style.noteHeaderBadgeRoles">
							<img v-for="(role, i) in appearNote.user.badgeRoles" :key="i" v-tooltip="role.name" :class="$style.noteHeaderBadgeRole" :src="role.iconUrl!" :alt="role.name"/>
						</div>
					</div>
					<MkInstanceTicker v-if="showTicker" :host="appearNote.user.host" :displayMode="prefer.instanceTickerDisplay" v-bind="appearNote.user.instance === undefined ? {} : { instance: appearNote.user.instance }"/>
				</div>
			</header>
			<div :class="$style.noteContent">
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
					<MkCwButton v-model="showContent" :text="appearNote.text" v-bind="{ ...(appearNote.renote === undefined ? {} : { renote: appearNote.renote }), ...(appearNote.files === undefined ? {} : { files: appearNote.files }), ...(appearNote.poll === undefined ? {} : { poll: appearNote.poll }) }"/>
				</p>
				<div v-show="appearNote.cw == null || showContent">
					<span v-if="appearNote.isHidden" style="opacity: 0.5">({{ i18n.ts.private }})</span>
					<MkA v-if="appearNote.replyId" :class="$style.noteReplyTarget" :to="`/notes/${appearNote.replyId}`"><i class="ti ti-arrow-back-up"></i></MkA>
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
					<a v-if="appearNote.renote != null" :class="$style.rn">RN:</a>
					<div v-if="translating || translation" :class="$style.translation">
						<MkLoading v-if="translating" mini/>
						<div v-else-if="translation">
							<b>{{ i18n.tsx.translatedFrom({ x: translation.sourceLang }) }}: </b>
							<span dir="auto" :class="$style.bidiText"><Mfm :text="translation.text" :author="appearNote.user" :nyaize="'respect'" v-bind="appearNote.emojis === undefined ? {} : { emojiUrls: appearNote.emojis }" class="_selectable"/></span>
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
						<MkUrlPreview v-for="url in urls" :key="url" :url="url" :compact="true" :detail="true" :autoExpandPlayer="appearNote.cw == null || showContent" style="margin-top: 6px;"/>
					</div>
					<div v-if="appearNote.renoteId" :class="$style.quote"><MkNoteSimple :key="quoteNote ? noteRenderKey(quoteNote) : ''" :note="quoteNote" :class="$style.quoteNote"/></div>
				</div>
				<MkA v-if="appearNote.channel && !inChannel" :class="$style.channel" :to="`/channels/${appearNote.channel.id}`"><i class="ti ti-device-tv"></i> {{ appearNote.channel.name }}</MkA>
			</div>
			<!-- ポップアップを開くボタンはマウス・タッチ・支援技術の押下では mousedown で開き、フォーカスを移さない。キーボードの Enter・Space だけは mousedown を伴わない detail 0 の click として届く -->
			<footer>
				<div :class="$style.noteFooterInfo">
					<MkA :to="notePage(appearNote)">
						<MkTime :time="appearNote.createdAt" mode="detail" colored/>
					</MkA>
					<span v-if="appearNote.updatedAt" style="margin-left: 0.5em;" :title="`${i18n.ts.edited}: ${dateString(appearNote.updatedAt)}`">
						<i class="ti ti-pencil"></i> {{ i18n.ts.edited }}
					</span>
					<span style="margin-left: 0.5em;">
						<span style="border: 1px solid var(--MI_THEME-divider); margin-right: 0.5em;"></span>
						<i v-if="appearNote.visibility === 'public'" class="ti ti-world"></i>
						<i v-else-if="appearNote.visibility === 'home'" class="ti ti-home"></i>
						<i v-else-if="appearNote.visibility === 'followers'" class="ti ti-lock"></i>
						<i v-else-if="appearNote.visibility === 'specified'" ref="specified" class="ti ti-mail"></i>
						<span style="margin-left: 0.3em;">{{ i18n.ts._visibility[appearNote.visibility] }}</span>
					</span>
				</div>
				<MkReactionsViewer
					v-if="appearNote.reactionAcceptance !== 'likeOnly'"
					style="margin-top: 6px;"
					:reactions="$appearNote.reactions"
					:reactionEmojis="$appearNote.reactionEmojis"
					:myReaction="$appearNote.myReaction"
					:noteId="appearNote.id"
				/>
				<button class="_button" :class="$style.noteFooterButton" @click="reply()">
					<i class="ti ti-arrow-back-up"></i>
					<p v-if="appearNote.repliesCount > 0" :class="$style.noteFooterButtonCount">{{ number(appearNote.repliesCount) }}</p>
				</button>
				<button
					v-if="canRenote"
					ref="renoteButton"
					class="_button"
					:class="$style.noteFooterButton"
					@mousedown.prevent="renote()"
					@click="$event.detail === 0 && renote()"
				>
					<i class="ti ti-repeat"></i>
					<p v-if="appearNote.renoteCount > 0" :class="$style.noteFooterButtonCount">{{ number(appearNote.renoteCount) }}</p>
				</button>
				<button v-else class="_button" :class="$style.noteFooterButton" disabled>
					<i class="ti ti-ban"></i>
				</button>
				<button ref="reactButton" :class="$style.noteFooterButton" class="_button" @click="toggleReact()">
					<i v-if="appearNote.reactionAcceptance === 'likeOnly' && $appearNote.myReaction != null" class="ti ti-heart-filled" style="color: var(--MI_THEME-love);"></i>
					<i v-else-if="$appearNote.myReaction != null" class="ti ti-minus" style="color: var(--MI_THEME-accent);"></i>
					<i v-else-if="appearNote.reactionAcceptance === 'likeOnly'" class="ti ti-heart"></i>
					<i v-else class="ti ti-plus"></i>
					<p v-if="(appearNote.reactionAcceptance === 'likeOnly' || prefer.showReactionsCount) && $appearNote.reactionCount > 0" :class="$style.noteFooterButtonCount">{{ number($appearNote.reactionCount) }}</p>
				</button>
				<button v-if="prefer.showClipButtonInNoteFooter" ref="clipButton" class="_button" :class="$style.noteFooterButton" @mousedown.prevent="clip()" @click="$event.detail === 0 && clip()">
					<i class="ti ti-paperclip"></i>
				</button>
				<button ref="menuButton" class="_button" :class="$style.noteFooterButton" @mousedown.prevent="showMenu()" @click="$event.detail === 0 && showMenu()">
					<i class="ti ti-dots"></i>
				</button>
			</footer>
		</article>
		<div :class="$style.tabs">
			<button class="_button" :class="[$style.tab, { [$style.tabActive]: tab === 'replies' }]" @click="tab = 'replies'"><i class="ti ti-arrow-back-up"></i> {{ i18n.ts.replies }}</button>
			<button class="_button" :class="[$style.tab, { [$style.tabActive]: tab === 'renotes' }]" @click="tab = 'renotes'"><i class="ti ti-repeat"></i> {{ i18n.ts.renotes }}</button>
			<button class="_button" :class="[$style.tab, { [$style.tabActive]: tab === 'reactions' }]" @click="tab = 'reactions'"><i class="ti ti-icons"></i> {{ i18n.ts.reactions }}</button>
		</div>
		<div>
			<div v-if="tab === 'replies'">
				<div v-if="!repliesLoaded" style="padding: 16px">
					<MkButton style="margin: 0 auto;" primary rounded @click="loadReplies">{{ i18n.ts.loadReplies }}</MkButton>
				</div>
				<MkNoteSub v-for="note in replies" :key="note.id" :note="note" :class="$style.reply" :detail="true"/>
			</div>
			<div v-else-if="tab === 'renotes'" :class="$style.tab_renotes">
				<MkPagination :paginator="renotesPaginator" :forceDisableInfiniteScroll="true">
					<template #default="{ items }">
						<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 12px;">
							<MkA v-for="item in items" :key="item.id" :to="userPage(item.user)">
								<MkUserCardMini :user="item.user" :withChart="false"/>
							</MkA>
						</div>
					</template>
				</MkPagination>
			</div>
			<div v-else-if="tab === 'reactions'" :class="$style.tab_reactions">
				<div :class="$style.reactionTabs">
					<button v-for="reaction in Object.keys($appearNote.reactions)" :key="reaction" :class="[$style.reactionTab, { [$style.reactionTabActive]: reactionTabType === reaction }]" class="_button" @click="reactionTabType = reaction">
						<MkReactionIcon :reaction="reaction"/>
						<span style="margin-left: 4px;">{{ $appearNote.reactions[reaction] }}</span>
					</button>
				</div>
				<MkPagination v-if="reactionTabType" :key="reactionTabType" :paginator="reactionsPaginator" :forceDisableInfiniteScroll="true">
					<template #default="{ items }">
						<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 12px;">
							<MkA v-for="item in items" :key="item.id" :to="userPage(item.user)">
								<MkUserCardMini :user="item.user" :withChart="false"/>
							</MkA>
						</div>
					</template>
				</MkPagination>
			</div>
		</div>
	</template>
</div>
<div v-else-if="muted" class="_panel" :class="$style.muted">
	<I18n :src="i18n.ts.userSaysSomething" tag="small">
		<template #name>
			<MkA v-user-preview="appearNote.userId" :to="userPage(appearNote.user)">
				<MkUserName :user="appearNote.user"/>
			</MkA>
		</template>
	</I18n>
	<button type="button" class="_button" :class="$style.showMuted" @click="muted = false">{{ i18n.ts.show }}</button>
</div>
</template>

<script lang="ts" setup>
import { computed, inject, markRaw, provide, ref, useTemplateRef } from 'vue';
import * as mfm from 'mfm-js';
import * as Misskey from 'misskey-js';
import { isLink } from '@/shared/utility/is-link.js';
import { host } from '@/shared/utility/config.js';
import type { OpenOnRemoteOptions } from '@/features/auth/please-login.js';
import type { Keymap } from '@/utility/hotkey.js';
import type { MenuItem } from '@/types/menu.js';
import MkNoteSub from '@/features/note/components/MkNoteSub.vue';
import MkNoteSimple from '@/features/note/components/MkNoteSimple.vue';
import MkReactionsViewer from '@/features/note/components/MkReactionsViewer.vue';
import MkReactionsViewerDetails from '@/features/note/components/MkReactionsViewer.Details.vue';
import MkMediaList from '@/features/media-viewer/components/MkMediaList.vue';
import MkCwButton from '@/features/note/components/MkCwButton.vue';
import MkPoll from '@/features/note/components/MkPoll.vue';
import MkUsersTooltip from '@/features/user/components/MkUsersTooltip.vue';
import MkUrlPreview from '@/features/link-preview/components/MkUrlPreview.vue';
import MkInstanceTicker from '@/features/instance/components/MkInstanceTicker.vue';
import { pleaseLogin } from '@/features/auth/please-login.js';
import { checkWordMute } from '@/features/note/check-word-mute.js';
import { userPage } from '@/filters/user.js';
import { notePage } from '@/filters/note.js';
import number from '@/filters/number.js';
import { post } from '@/features/post-composer/post.js';
import * as os from '@/os.js';
import { misskeyApi, misskeyApiGet } from '@/utility/misskey-api.js';
import * as sound from '@/features/sound/sound.js';
import { reactionPicker } from '@/features/emoji-picker/reaction-picker.js';
import { extractUrlFromMfm } from '@/utility/extract-url-from-mfm.js';
import { $i } from '@/i.js';
import { i18n } from '@/i18n.js';
import { dateString } from '@/filters/date.js';
import { getNoteClipMenu, getNoteMenu, getRenoteMenu } from '@/features/note/get-note-menu.js';
import { noteEvents, noteRenderKey, useNoteCapture } from '@/features/note/useNoteCapture.js';
import { useNoteEdits } from '@/features/note/useNoteEdits.js';
import { deepClone } from '@/utility/clone.js';
import { useTooltip } from '@/composables/useTooltip.js';
import MkRippleEffect from '@/components/effects/MkRippleEffect.vue';
import { showMovedDialog } from '@/features/user/show-moved-dialog.js';
import MkUserCardMini from '@/features/user/components/MkUserCardMini.vue';
import MkPagination from '@/components/layout/MkPagination.vue';
import MkReactionIcon from '@/features/note/components/MkReactionIcon.vue';
import MkButton from '@/components/form/MkButton.vue';
import { isEnabledUrlPreview } from '@/features/link-preview/url-preview.js';
import { getAppearNote } from '@/features/note/get-appear-note.js';
import { prefer } from '@/preferences.js';
import { applyNoteViewInterruptors, getPluginHandlers } from '@/plugin.js';
import { DI } from '@/di.js';
import { globalEvents, useGlobalEvent } from '@/events.js';
import { Paginator } from '@/utility/paginator.js';

const props = withDefaults(
	defineProps<{
		note: Misskey.entities.Note;
		initialTab?: string;
	}>(),
	{
		initialTab: 'replies',
	},
);

const inChannel = inject(DI.inChannel, null);
const tooltipRouteActive = inject(DI.routeActive, ref(true));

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
});

const { reply: replyNote, quote: quoteNote } = useNoteEdits(props.note, note, { subscribe: true });

const rootEl = useTemplateRef('rootEl');
const menuButton = useTemplateRef('menuButton');
const renoteButton = useTemplateRef('renoteButton');
const renoteTime = useTemplateRef('renoteTime');
const reactButton = useTemplateRef('reactButton');
const clipButton = useTemplateRef('clipButton');
const galleryEl = useTemplateRef('galleryEl');
const isMyRenote = $i && $i.id === note.userId;
const showContent = ref(false);
const isDeleted = ref(false);
const muted = ref($i ? checkWordMute(appearNote, $i, $i.mutedWords) : false);
const translation = ref<Misskey.entities.NotesTranslateResponse | null>(null);
const translating = ref(false);
const parsed = appearNote.text ? mfm.parse(appearNote.text) : null;
const urls = parsed
	? extractUrlFromMfm(parsed).filter((url) => appearNote.renote?.url !== url && appearNote.renote?.uri !== url)
	: null;
const showTicker =
	prefer.instanceTicker === 'always' || (prefer.instanceTicker === 'remote' && appearNote.user.instance);
const conversation = ref<Misskey.entities.Note[]>([]);
const replies = ref<Misskey.entities.Note[]>([]);
const canRenote = computed(() => ['public', 'home'].includes(appearNote.visibility) || appearNote.userId === $i?.id);

useGlobalEvent('noteDeleted', (noteId) => {
	if (noteId === note.id || noteId === appearNote.id) {
		isDeleted.value = true;
	}
});

const pleaseLoginContext = computed<OpenOnRemoteOptions>(() => ({
	type: 'lookup',
	url: `https://${host}/notes/${appearNote.id}`,
}));

const keymap = {
	r: () => reply(),
	'e|a|plus': () => react(),
	q: () => renote(),
	m: () => showMenu(),
	c: () => {
		if (!prefer.showClipButtonInNoteFooter) {
			return;
		}
		clip();
	},
	o: () => {
		galleryEl.value?.openGallery();
	},
	'v|enter': () => {
		if (appearNote.cw != null) {
			showContent.value = !showContent.value;
		}
	},
	esc: {
		allowRepeat: true,
		callback: () => blur(),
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

const tab = ref(props.initialTab);
const reactionTabType = ref<string | null>(null);

const renotesPaginator = markRaw(
	new Paginator('notes/renotes', {
		limit: 10,
		params: {
			noteId: appearNote.id,
		},
	}),
);

const reactionsPaginator = markRaw(
	new Paginator('notes/reactions', {
		limit: 10,
		computedParams: computed(() => ({
			noteId: appearNote.id,
			type: reactionTabType.value,
		})),
	}),
);

useTooltip(renoteButton, async (showing) => {
	const anchorElement = renoteButton.value;
	if (anchorElement == null) {
		return;
	}

	const renotes = await misskeyApi('notes/renotes', {
		noteId: appearNote.id,
		limit: 11,
	});
	if (!showing.value || !tooltipRouteActive.value || !anchorElement.isConnected || renoteButton.value !== anchorElement) {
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
		const reactions = await misskeyApiGet('notes/reactions', {
			noteId: appearNote.id,
			limit: 10,
			_cacheKey_: $appearNote.reactionCount,
		});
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

async function renote() {
	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	showMovedDialog();

	const { menu } = getRenoteMenu({ note, renoteButton });
	os.popupMenu(menu, renoteButton.value);

	// リノート後は反応が来る可能性があるので手動で購読する
	subscribeManuallyToNoteCapture();
}

async function reply() {
	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	showMovedDialog();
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

function undoReact(targetNote: Misskey.entities.Note): void {
	const oldReaction = targetNote.myReaction;
	if (!oldReaction) {
		return;
	}
	misskeyApi('notes/reactions/delete', {
		noteId: targetNote.id,
	}).then(() => {
		noteEvents.emit(`unreacted:${appearNote.id}`, {
			userId: $i!.id,
			reaction: oldReaction,
		});
	}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/delete' }));
}

function toggleReact() {
	if (appearNote.myReaction == null) {
		react();
	} else {
		undoReact(appearNote);
	}
}

function onContextmenu(ev: PointerEvent): void {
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
		const { menu, cleanup } = getNoteMenu({ note, translating, translation });
		os.contextMenu(menu, ev).then(focus).finally(cleanup);
	}
}

function showMenu(): void {
	const { menu, cleanup } = getNoteMenu({ note, translating, translation });
	os.popupMenu(menu, menuButton.value).then(focus).finally(cleanup);
}

async function clip(): Promise<void> {
	os.popupMenu(await getNoteClipMenu({ note }), clipButton.value).then(focus);
}

async function showRenoteMenu() {
	if (!isMyRenote) {
		return;
	}

	const isLoggedIn = await pleaseLogin({ openOnRemote: pleaseLoginContext.value });
	if (!isLoggedIn) {
		return;
	}

	const menu: MenuItem[] = [];

	if (isMyRenote) {
		menu.push({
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
		});
	}

	if (props.note.channelId != null && (inChannel == null || props.note.channelId !== inChannel.value)) {
		menu.push({
			type: 'link',
			text: i18n.ts.viewRenotedChannel,
			icon: 'ti ti-device-tv',
			to: `/channels/${props.note.channelId}`,
		});
	}

	os.popupMenu(menu, renoteTime.value);
}

function focus() {
	rootEl.value?.focus();
}

function blur() {
	rootEl.value?.blur();
}

const repliesLoaded = ref(false);

function loadReplies() {
	repliesLoaded.value = true;
	misskeyApi('notes/children', {
		noteId: appearNote.id,
		limit: 30,
	}).then((res) => {
		replies.value = res;
	});
}

const conversationLoaded = ref(false);
const parentNotesExpanded = ref(true);

function onParentNotesToggle(event: Event) {
	parentNotesExpanded.value = (event.currentTarget as HTMLDetailsElement).open;
}

function loadConversation() {
	conversationLoaded.value = true;
	if (appearNote.replyId == null) {
		return;
	}
	misskeyApi('notes/conversation', {
		noteId: appearNote.replyId,
	}).then((res) => {
		conversation.value = res.reverse();
	});
}
</script>

<style lang="scss" module>
.bidiText {
	unicode-bidi: plaintext;
}

.root {
	position: relative;
	transition: box-shadow 0.1s ease;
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
			border: dashed 2px var(--MI_THEME-focus);
			border-radius: var(--MI-radius);
			box-sizing: border-box;
		}
	}
}

// 返信元は文字色だけを下げる。要素ごと透かすとハッシュタグやリンクの色が 4.5 を下回る
.replyTo {
	color: var(--MI-text-muted);
	padding-bottom: 0;
}

.replyToMore {
	color: var(--MI-text-muted);
}

.parentNotes {
	border-bottom: solid 1px var(--MI_THEME-divider);
}

.parentNotesSummary {
	width: fit-content;
	margin: 8px 16px 0;
	padding: 4px 8px;
	border-radius: 999px;
	color: var(--MI-text-muted);
	font-size: 0.85em;
	cursor: pointer;

	&:hover,
	&:focus-visible {
		color: var(--MI_THEME-accent);
		background: var(--MI_THEME-accentedBg);
	}
}

.renote {
	display: flex;
	align-items: center;
	padding: 16px 32px 8px 32px;
	line-height: 28px;
	white-space: pre;
	color: var(--MI_THEME-renote);
}

.renoteAvatar {
	flex-shrink: 0;
	display: inline-block;
	width: 28px;
	height: 28px;
	margin: 0 8px 0 0;
	border-radius: 6px;
}

.renoteText {
	overflow: hidden;
	flex-shrink: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.renoteName {
	font-weight: bold;
}

.renoteInfo {
	margin-left: auto;
	font-size: 0.9em;
}

.renoteTime {
	flex-shrink: 0;
	color: inherit;
}

.renote + .note {
	padding-top: 8px;
}

.note {
	padding: 32px;
	font-size: 1.2em;
}

.noteHeader {
	display: flex;
	position: relative;
	margin-bottom: 16px;
	align-items: center;
}

.noteHeaderAvatar {
	display: block;
	flex-shrink: 0;
	width: 58px;
	height: 58px;
}

.noteHeaderBody {
	flex: 1;
	display: flex;
	flex-direction: column;
	justify-content: center;
	padding-left: 16px;
	font-size: 0.95em;
}

.noteHeaderName {
	font-weight: bold;
	line-height: 1.3;
}

.isBot {
	display: inline-block;
	margin: 0 0.5em;
	padding: 4px 6px;
	font-size: 80%;
	line-height: 1;
	border: solid 0.5px var(--MI_THEME-divider);
	border-radius: 4px;
}

.noteHeaderInfo {
	float: right;
}

.noteHeaderUsernameAndBadgeRoles {
	display: flex;
}

.noteHeaderUsername {
	margin-bottom: 2px;
	margin-right: 0.5em;
	line-height: 1.3;
	word-wrap: anywhere;
}

.noteHeaderBadgeRoles {
	margin: 0 .5em 0 0;
}

.noteHeaderBadgeRole {
	height: 1.3em;
	vertical-align: -20%;

	& + .noteHeaderBadgeRole {
		margin-left: 0.2em;
	}
}

.noteContent {
	container-type: inline-size;
	overflow-wrap: break-word;
}

.cw {
	cursor: default;
	display: block;
	margin: 0;
	padding: 0;
	overflow-wrap: break-word;
}

// アイコンは 1 文字分 (約 18px) なので、余白で押せる範囲を 24px 以上に広げ、負のマージンで行の配置は変えない
.noteReplyTarget {
	display: inline-block;
	padding: 4px;
	margin: -4px calc(0.5em - 4px) -4px -4px;
	color: var(--MI_THEME-accent);
}

.rn {
	margin-left: 4px;
	font-style: oblique;
	color: var(--MI_THEME-renote);
}

.translation {
	border: solid 0.5px var(--MI_THEME-divider);
	border-radius: var(--MI-radius);
	padding: 12px;
	margin-top: 8px;
}

.files,
.poll {
	margin-top: var(--MI-step-3);
}

.quote {
	padding: 8px 0;
}

.quoteNote {
	padding: 16px;
	border: solid 1px var(--MI-border-muted);
	border-radius: var(--MI-radius-md);
	overflow: clip;
}

.channel {
	color: var(--MI-text-muted);
	font-size: 80%;
}

.noteFooterInfo {
	margin: 16px 0;
	color: var(--MI-text-muted);
	font-size: 0.9em;
}

.noteFooterButton {
	margin: 0;
	padding: 8px;
	color: color-mix(in srgb, var(--MI_THEME-panel), var(--MI_THEME-fg) 70%);

	&:not(:last-child) {
		margin-right: 28px;
	}

	&:hover {
		color: var(--MI_THEME-fgHighlighted);
	}
}

.noteFooterButtonCount {
	display: inline;
	margin: 0 0 0 8px;
	// ボタンの色 (文字色 70%) はアイコン向けで、数字には薄すぎる
	color: var(--MI-text-muted);

	&.reacted {
		color: var(--MI_THEME-accent);
	}
}

.reply:not(:first-child) {
	border-top: solid 0.5px var(--MI_THEME-divider);
}

.tabs {
	border-top: solid 0.5px var(--MI_THEME-divider);
	border-bottom: solid 0.5px var(--MI_THEME-divider);
	display: flex;
}

.tab {
	flex: 1;
	padding: 12px 8px;
	border-top: solid 2px transparent;
	border-bottom: solid 2px transparent;
}

.tabActive {
	border-bottom: solid 2px var(--MI_THEME-accent);
}

.tab_renotes {
	padding: 16px;
}

.tab_reactions {
	padding: 16px;
}

.reactionTabs {
	display: flex;
	gap: 8px;
	flex-wrap: wrap;
	margin-bottom: 8px;
}

.reactionTab {
	padding: 4px 6px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 6px;
}

.reactionTabActive {
	border-color: var(--MI_THEME-accent);
}

@container (max-width: 500px) {
	.root {
		font-size: 0.9em;
	}
}

@container (max-width: 450px) {
	.renote {
		padding: 8px 16px 0 16px;
	}

	.note {
		padding: 16px;
	}

	.noteHeaderAvatar {
		width: 50px;
		height: 50px;
	}
}

@container (max-width: 350px) {
	.noteFooterButton {
		&:not(:last-child) {
			margin-right: 18px;
		}
	}
}

@container (max-width: 300px) {
	.root {
		font-size: 0.825em;
	}

	.noteHeaderAvatar {
		width: 50px;
		height: 50px;
	}

	.noteFooterButton {
		&:not(:last-child) {
			margin-right: 12px;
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

.deleted {
	text-align: center;
	padding: 32px;
	margin: 6px 32px 32px;
	--color: light-dark(rgba(0, 0, 0, 0.05), rgba(0, 0, 0, 0.15));
	background-size: auto auto;
	background-image: repeating-linear-gradient(135deg, transparent, transparent 10px, var(--color) 4px, var(--color) 14px);
	border-radius: 8px;
}
</style>
