<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div
	:class="[$style.root]"
	@dragover.stop="onDragover"
	@dragenter="onDragenter"
	@dragleave="onDragleave"
	@drop.stop="onDrop"
>
	<header :class="$style.header">
		<div :class="$style.headerLeft">
			<button v-if="!fixed" :class="$style.cancel" class="_button" @click="cancel"><i class="ti ti-x"></i></button>
			<button ref="accountMenuEl" v-click-anime v-tooltip="i18n.ts.account" class="_button" data-cy-post-form-account @click="openAccountMenu">
				<img :class="$style.avatar" :src="(postAccount ?? $i).avatarUrl" style="border-radius: 100%;" alt=""/>
			</button>
		</div>
		<div :class="$style.headerRight">
			<template v-if="!(targetChannel != null && fixed)">
				<button v-if="targetChannel == null" ref="visibilityButton" v-tooltip="i18n.ts.visibility" :class="['_button', $style.headerRightItem, $style.visibility]" @click="setVisibility">
					<span v-if="visibility === 'public'"><i class="ti ti-world"></i></span>
					<span v-if="visibility === 'home'"><i class="ti ti-home"></i></span>
					<span v-if="visibility === 'followers'"><i class="ti ti-lock"></i></span>
					<span v-if="visibility === 'specified'"><i class="ti ti-mail"></i></span>
					<span :class="$style.headerRightButtonText">{{ i18n.ts._visibility[visibility] }}</span>
				</button>
				<button v-else class="_button" :class="[$style.headerRightItem, $style.visibility]" disabled>
					<span><i class="ti ti-device-tv"></i></span>
					<span :class="$style.headerRightButtonText">{{ targetChannel.name }}</span>
				</button>
			</template>
			<button v-if="visibility !== 'specified'" v-tooltip="i18n.ts._visibility.disableFederation" class="_button" :class="[$style.headerRightItem, { [$style.danger]: localOnly }]" :disabled="targetChannel != null" @click="toggleLocalOnly">
				<span v-if="!localOnly"><i class="ti ti-rocket"></i></span>
				<span v-else><i class="ti ti-rocket-off"></i></span>
			</button>
			<button ref="otherSettingsButton" v-tooltip="i18n.ts.other" class="_button" :class="$style.headerRightItem" @click="showOtherSettings"><i class="ti ti-dots"></i></button>
			<button ref="submitButtonEl" v-click-anime class="_button" :class="$style.submit" :disabled="!canPost" data-cy-open-post-form-submit @click="post">
				<div :class="$style.submitInner">
					<template v-if="posted"></template>
					<template v-else-if="posting"><MkEllipsis/></template>
					<template v-else>{{ submitText }}</template>
					<i style="margin-left: 6px;" :class="submitIcon"></i>
				</div>
			</button>
		</div>
	</header>
	<MkNoteSimple v-if="replyTargetNote" :class="$style.targetNote" :note="replyTargetNote"/>
	<MkNoteSimple v-if="renoteTargetNote" :class="$style.targetNote" :note="renoteTargetNote"/>
	<div v-if="quoteId" :class="$style.withQuote"><i class="ti ti-quote"></i> {{ i18n.ts.quoteAttached }}<button @click="quoteId = null; renoteTargetNote = null;"><i class="ti ti-x"></i></button></div>
	<div v-if="visibility === 'specified'" :class="$style.toSpecified">
		<span style="margin-right: 8px;">{{ i18n.ts.recipient }}</span>
		<div :class="$style.visibleUsers">
			<span v-for="u in visibleUsers" :key="u.id" :class="$style.visibleUser">
				<MkAcct :user="u"/>
				<button class="_button" style="padding: 4px 8px;" @click="removeVisibleUser(u.id)"><i class="ti ti-x"></i></button>
			</span>
			<button class="_buttonPrimary" style="padding: 4px; border-radius: 8px;" @click="addVisibleUser"><i class="ti ti-plus ti-fw"></i></button>
		</div>
	</div>
	<MkInfo v-if="!store.tips.postForm" :class="$style.showHowToUse" closable @close="closeTip('postForm')">
		<button class="_textButton" @click="showTour">{{ i18n.ts._postForm.showHowToUse }}</button>
	</MkInfo>
	<MkInfo v-if="showServerRulesNotice" warn :class="$style.serverRulesNotice" closable @close="closeTip('postFormServerRules')">
		{{ i18n.ts._postForm.pleaseCheckServerRules }} - <button class="_textButton" @click="showServerRules">{{ i18n.ts.serverRules }}</button>
	</MkInfo>
	<MkInfo v-if="scheduledAt != null" :class="$style.scheduledAt">
		<I18n :src="i18n.ts.scheduleToPostOnX" tag="span">
			<template #x>
				<MkTime :time="scheduledAt" :mode="'detail'" style="font-weight: bold;"/>
			</template>
		</I18n> - <button class="_textButton" @click="cancelSchedule()">{{ i18n.ts.cancel }}</button>
	</MkInfo>
	<MkInfo v-if="hasNotSpecifiedMentions" warn :class="$style.hasNotSpecifiedMentions">{{ i18n.ts.notSpecifiedMentionWarning }} - <button class="_textButton" @click="addMissingMention()">{{ i18n.ts.add }}</button></MkInfo>
	<div v-show="useCw" :class="$style.cwOuter">
		<input ref="cwInputEl" v-model="cw" :class="$style.cw" :placeholder="i18n.ts.annotation" :aria-label="i18n.ts.annotation" @keydown="onKeydown" @keyup="onKeyup" @compositionend="onCompositionEnd">
		<div v-if="maxCwTextLength - cwTextLength < 20" :class="['_acrylic', $style.cwTextCount, { [$style.cwTextOver]: cwTextLength > maxCwTextLength }]">{{ maxCwTextLength - cwTextLength }}</div>
	</div>
	<div :class="[$style.textOuter, { [$style.withCw]: useCw }]">
		<div v-if="targetChannel" :class="$style.colorBar" :style="{ background: targetChannel.color }"></div>
		<textarea ref="textareaEl" v-model="text" :class="[$style.text]" :disabled="posting || posted" :readonly="textAreaReadOnly" :placeholder="placeholder" data-cy-post-form-text @keydown="onKeydown" @keyup="onKeyup" @paste="onPaste" @compositionupdate="onCompositionUpdate" @compositionend="onCompositionEnd"></textarea>
		<div v-if="maxTextLength - textLength < 100" :class="['_acrylic', $style.textCount, { [$style.textOver]: textLength > maxTextLength }]">{{ maxTextLength - textLength }}</div>
	</div>
	<input v-show="withHashtags" ref="hashtagsInputEl" v-model="hashtags" :class="$style.hashtags" :placeholder="i18n.ts.hashtags" list="hashtags">
	<XPostFormAttaches v-if="files.length > 0" v-model="files" @detach="detachFile" @changeSensitive="updateFileSensitive" @changeName="updateFileName"/>
	<div v-if="uploader.items.value.length > 0" style="padding: 12px;">
		<MkTip k="postFormUploader">
			{{ i18n.ts._postForm.uploaderTip }}
		</MkTip>
		<MkUploaderItems :items="uploader.items.value" @showMenu="(item, ev) => showPerUploadItemMenu(item, ev)" @showMenuViaContextmenu="(item, ev) => showPerUploadItemMenuViaContextmenu(item, ev)"/>
	</div>
	<MkPollEditor v-if="poll" :key="pollEditorRevision" v-model="poll" @destroyed="poll = null"/>
	<MkNotePreview v-if="showPreview" :class="$style.preview" :text="text" :files="files" v-bind="poll == null ? {} : { poll }" :useCw="useCw" :cw="cw" :user="postAccount ?? $i"/>
	<div v-if="showingOptions" style="padding: 8px 16px;">
	</div>
	<footer ref="footerEl" :class="$style.footer">
		<div :class="$style.footerLeft">
			<button v-tooltip="i18n.ts.attachFile + ' (' + i18n.ts.upload + ')'" class="_button" :class="$style.footerButton" @click="chooseFileFromPc"><i class="ti ti-photo-plus"></i></button>
			<button v-tooltip="i18n.ts.attachFile + ' (' + i18n.ts.fromDrive + ')'" class="_button" :class="$style.footerButton" @click="chooseFileFromDrive"><i class="ti ti-cloud-download"></i></button>
			<button v-tooltip="i18n.ts.poll" class="_button" :class="[$style.footerButton, { [$style.footerButtonActive]: poll }]" @click="togglePoll"><i class="ti ti-chart-arrows"></i></button>
			<button v-tooltip="i18n.ts.useCw" class="_button" :class="[$style.footerButton, { [$style.footerButtonActive]: useCw }]" @click="useCw = !useCw"><i class="ti ti-eye-off"></i></button>
			<button v-tooltip="i18n.ts.hashtags" class="_button" :class="[$style.footerButton, { [$style.footerButtonActive]: withHashtags }]" @click="withHashtags = !withHashtags"><i class="ti ti-hash"></i></button>
			<button v-tooltip="i18n.ts.mention" class="_button" :class="$style.footerButton" @click="insertMention"><i class="ti ti-at"></i></button>
			<button v-if="showAddMfmFunction" v-tooltip="i18n.ts.addMfmFunction" :class="['_button', $style.footerButton]" @click="insertMfmFunction"><i class="ti ti-palette"></i></button>
			<button v-if="postFormActions.length > 0" v-tooltip="i18n.ts.plugins" class="_button" :class="$style.footerButton" @click="showActions"><i class="ti ti-plug"></i></button>
		</div>
		<div :class="$style.footerRight">
			<button v-tooltip="i18n.ts.emoji" :class="['_button', $style.footerButton]" @click="insertEmoji"><i class="ti ti-mood-happy"></i></button>
		</div>
	</footer>
	<datalist id="hashtags">
		<option v-for="hashtag in recentHashtags" :key="hashtag" :value="hashtag"></option>
	</datalist>
</div>
</template>

<script lang="ts" setup>
import {
	watch,
	nextTick,
	onMounted,
	defineAsyncComponent,
	provide,
	shallowRef,
	ref,
	computed,
	toRef,
	useTemplateRef,
	onUnmounted,
	onBeforeUnmount,
} from 'vue';
import * as mfm from 'mfm-js';
import * as Misskey from 'misskey-js';
import { host } from '@/shared/utility/config.js';
import type { ShallowRef } from 'vue';
import type { PostFormProps } from '@/types/post-form.js';
import type { MenuItem } from '@/types/menu.js';
import type { PollEditorModelValue } from '@/features/post-composer/components/MkPollEditor.vue';
import type { UploaderItem } from '@/features/drive/useUploader.js';
import XTextCounter from '@/features/post-composer/components/MkPostForm.TextCounter.vue';
import MkNoteSimple from '@/features/note/components/MkNoteSimple.vue';
import { erase, unique } from '@/utility/array.js';
import { Autocomplete } from '@/features/autocomplete/autocomplete.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { chooseDriveFile } from '@/features/drive/drive.js';
import { store } from '@/store.js';
import MkInfo from '@/components/display/MkInfo.vue';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import { ensureSignin } from '@/i.js';
import { getAccounts, getAccountMenu } from '@/accounts.js';
import { deepClone } from '@/utility/clone.js';
import MkRippleEffect from '@/components/effects/MkRippleEffect.vue';
import { isStringArray, miLocalStorage } from '@/local-storage.js';
import { deleteLocalDraft, readLocalDraft, writeLocalDraft } from '@/features/post-composer/local-drafts.js';
import {
	buildNotesCreateRequest,
	extractHashtags,
	hasLocalDraftContent,
	mayBeAnnoyingPublicPost,
	parseLocalDraft,
	replyMentionText,
	serializeLocalDraft,
	visibilityForReply,
} from '@/features/post-composer/post-form-logic.js';
import type { PostFormFields } from '@/features/post-composer/post-form-logic.js';
import { usePostFormFileInput } from '@/features/post-composer/use-post-form-file-input.js';
import type { LocalDraftScope } from '@/features/post-composer/local-drafts.js';
import { emojiPicker } from '@/features/emoji-picker/emoji-picker.js';
import { mfmFunctionPicker } from '@/features/post-composer/mfm-function-picker.js';
import { prefer } from '@/preferences.js';
import { getPluginHandlers } from '@/plugin.js';
import { DI } from '@/di.js';
import { globalEvents } from '@/events.js';
import { useUploader } from '@/features/drive/useUploader.js';
import { startTour } from '@/features/onboarding/tour.js';
import { closeTip } from '@/tips.js';
import MkServerRulesDialog from '@/components/overlay/MkServerRulesDialog.vue';

const MkUploaderItems = defineAsyncComponent(() => import('@/features/drive/components/MkUploaderItems.vue'));
const MkNotePreview = defineAsyncComponent(() => import('@/features/post-composer/components/MkNotePreview.vue'));
const XPostFormAttaches = defineAsyncComponent(
	() => import('@/features/post-composer/components/MkPostFormAttaches.vue'),
);
const MkPollEditor = defineAsyncComponent(() => import('@/features/post-composer/components/MkPollEditor.vue'));

const $i = ensureSignin();

const {
	initialVisibleUsers = [],
	initialLocalOnly = undefined,
	autofocus = true,
	mock = false,
	...props
} = defineProps<
	PostFormProps & {
		fixed?: boolean;
		autofocus?: boolean;
		freezeAfterPosted?: boolean;
		mock?: boolean;
	}
>();

provide(DI.mock, mock);

const emit = defineEmits<{
	(ev: 'posted'): void;
	(ev: 'cancel'): void;
	(ev: 'esc'): void;

	// 見本表示では API の代わりにイベントで添付ファイルの変更を反映する。
	(ev: 'fileChangeSensitive', fileId: string, to: boolean): void;
}>();

const textareaEl = useTemplateRef('textareaEl');
const cwInputEl = useTemplateRef('cwInputEl');
const hashtagsInputEl = useTemplateRef('hashtagsInputEl');
const visibilityButton = useTemplateRef('visibilityButton');
const otherSettingsButton = useTemplateRef('otherSettingsButton');
const accountMenuEl = useTemplateRef('accountMenuEl');
const footerEl = useTemplateRef('footerEl');
const submitButtonEl = useTemplateRef('submitButtonEl');

const posting = ref(false);
const posted = ref(false);
const text = ref(props.initialText ?? '');
const files = ref(props.initialFiles ?? []);
const poll = ref<PollEditorModelValue | null>(null);
const pollEditorRevision = ref(0);
const useCw = ref<boolean>(!!props.initialCw);
const showPreview = ref(store.showPreview);
watch(showPreview, () => store.set('showPreview', showPreview.value));
const showAddMfmFunction = ref(prefer.enableQuickAddMfmFunction);
watch(showAddMfmFunction, () => prefer.commit('enableQuickAddMfmFunction', showAddMfmFunction.value));
const cw = ref<string | null>(props.initialCw ?? null);
const localOnly = ref(
	initialLocalOnly ?? (prefer.rememberNoteVisibility ? store.localOnly : prefer.defaultNoteLocalOnly),
);
const visibility = ref(
	props.initialVisibility ?? (prefer.rememberNoteVisibility ? store.visibility : prefer.defaultNoteVisibility),
);
const visibleUsers = ref<Misskey.entities.UserDetailed[]>([]);
const visibleUserIds = ref<string[]>([]);
const removedVisibleUserIds = new Set<string>();
let visibleUsersReplaceGeneration = 0;
let disposed = false;
initialVisibleUsers.forEach((u) => pushVisibleUser(u));
const reactionAcceptance = ref(store.reactionAcceptance);
const scheduledAt = ref<number | null>(null);
const quoteId = ref<string | null>(null);
const hasNotSpecifiedMentions = ref(false);

/**
 * ルールに触れやすいのは CW を付けるときとファイルを添付するときなので、その 2 つに限って出す。
 * 常時出すと投稿のたびに読み飛ばされるだけになる。
 */
const showServerRulesNotice = computed(
	() => instance.serverRules.length > 0 && !store.tips.postFormServerRules && (useCw.value || files.value.length > 0),
);

function showServerRules() {
	const { dispose } = os.popup(MkServerRulesDialog, {}, { closed: () => dispose() });
}
const recentHashtags = ref(miLocalStorage.getItemAsJson('hashtags', isStringArray) ?? []);
const imeText = ref('');
const showingOptions = ref(false);
const textAreaReadOnly = ref(false);
const justEndedComposition = ref(false);
const renoteTargetNote: ShallowRef<PostFormProps['renote'] | null> = shallowRef(props.renote);
const replyTargetNote: ShallowRef<PostFormProps['reply'] | null> = shallowRef(props.reply);
const targetChannel = shallowRef(props.channel);

const serverDraftId = ref<string | null>(null);
const postFormActions = getPluginHandlers('post_form_action');

let textAutocomplete: Autocomplete | null = null;
let cwAutocomplete: Autocomplete | null = null;
let hashtagAutocomplete: Autocomplete | null = null;

const uploader = useUploader({
	multiple: true,
});

onUnmounted(() => {
	uploader.dispose();
});

uploader.events.on('itemUploaded', (ctx) => {
	files.value.push(ctx.item.uploaded!);
	uploader.removeItem(ctx.item);
});

const { draghover, onPaste, onDragover, onDragenter, onDragleave, onDrop } = usePostFormFileInput({
	mock,
	textareaEl,
	uploader,
	files,
	quoteId,
	hasRenoteTarget: () => renoteTargetNote.value != null,
	insertTextAtCursor,
});

/** 端末下書き・サーバー下書き・投稿が読む、現在の入力内容。 */
function currentFields(): PostFormFields {
	return {
		text: text.value,
		useCw: useCw.value,
		cw: cw.value,
		visibility: visibility.value,
		localOnly: localOnly.value,
		files: files.value,
		poll: poll.value,
		visibleUserIds: [...visibleUserIds.value],
		quoteId: quoteId.value,
		reactionAcceptance: reactionAcceptance.value,
		scheduledAt: scheduledAt.value,
	};
}

// 送信先として選ぶ postAccount ではなく、フォームを開いたログイン主体が端末下書きを所有する。
const localDraftAccountId = $i.id;
const localDraftScope = computed((): LocalDraftScope => ({
	accountId: localDraftAccountId,
	channelId: targetChannel.value?.id,
	renoteId: renoteTargetNote.value?.id,
	replyId: replyTargetNote.value?.id,
}));

const placeholder = computed((): string => {
	if (renoteTargetNote.value) {
		return i18n.ts._postForm.quotePlaceholder;
	} else if (replyTargetNote.value) {
		return i18n.ts._postForm.replyPlaceholder;
	} else if (targetChannel.value) {
		return i18n.ts._postForm.channelPlaceholder;
	}
	const xs = [
		i18n.ts._postForm._placeholders.a,
		i18n.ts._postForm._placeholders.b,
		i18n.ts._postForm._placeholders.c,
		i18n.ts._postForm._placeholders.d,
		i18n.ts._postForm._placeholders.e,
		i18n.ts._postForm._placeholders.f,
	];
	return xs[Math.floor(Math.random() * xs.length)] ?? i18n.ts._postForm._placeholders.a;
});

const submitText = computed((): string => {
	return scheduledAt.value != null
		? i18n.ts.schedule
		: renoteTargetNote.value
			? i18n.ts.quote
			: replyTargetNote.value
				? i18n.ts.reply
				: i18n.ts.note;
});

const submitIcon = computed((): string => {
	return posted.value
		? 'ti ti-check'
		: scheduledAt.value != null
			? 'ti ti-calendar-time'
			: replyTargetNote.value
				? 'ti ti-arrow-back-up'
				: renoteTargetNote.value
					? 'ti ti-quote'
					: 'ti ti-send';
});

const textLength = computed((): number => {
	return (text.value + imeText.value).length;
});

const maxTextLength = computed((): number => {
	return instance ? instance.maxNoteTextLength : 1000;
});

const cwTextLength = computed((): number => {
	return cw.value?.length ?? 0;
});

const maxCwTextLength = 100;

const canPost = computed((): boolean => {
	return (
		!mock &&
		!posting.value &&
		!posted.value &&
		!uploader.uploading.value &&
		(uploader.items.value.length === 0 || uploader.readyForUpload.value) &&
		(textLength.value >= 1 ||
			files.value.length >= 1 ||
			uploader.items.value.length >= 1 ||
			poll.value != null ||
			renoteTargetNote.value != null ||
			quoteId.value != null) &&
		textLength.value <= maxTextLength.value &&
		(useCw.value ? cw.value != null && cw.value.trim() !== '' && cwTextLength.value <= maxCwTextLength : true) &&
		files.value.length <= 16 &&
		(!poll.value || poll.value.choices.length >= 2)
	);
});

// 本文・ファイル・投票の無い純粋なリノートは下書きに保存できない
const canSaveAsServerDraft = computed((): boolean => {
	return canPost.value && (textLength.value > 0 || files.value.length > 0 || poll.value != null);
});

const withHashtags = toRef(store, 'postFormWithHashtags');
const hashtags = toRef(store, 'postFormHashtags');

watch(
	text,
	() => {
		checkMissingMention();
	},
	{ immediate: true },
);

watch(
	visibility,
	() => {
		checkMissingMention();
	},
	{ immediate: true },
);

watch(
	visibleUsers,
	() => {
		checkMissingMention();
	},
	{
		deep: true,
	},
);

if (props.mention) {
	text.value = props.mention.host ? `@${props.mention.username}@${props.mention.host}` : `@${props.mention.username}`;
	text.value += ' ';
}

if (replyTargetNote.value) {
	text.value = replyMentionText(replyTargetNote.value, $i, host, text.value);
}

if ($i.isSilenced && visibility.value === 'public') {
	visibility.value = 'home';
}

if (targetChannel.value) {
	visibility.value = 'public';
	localOnly.value = true; // チャンネル投稿は現時点で連合しないため、ローカル限定にする。
}

if (replyTargetNote.value && ['home', 'followers', 'specified'].includes(replyTargetNote.value.visibility)) {
	visibility.value = visibilityForReply(replyTargetNote.value.visibility, visibility.value);

	if (visibility.value === 'specified') {
		const userIds = (replyTargetNote.value.visibleUserIds ?? []).filter((uid) => uid !== $i.id);
		if (replyTargetNote.value.userId !== $i.id && !userIds.includes(replyTargetNote.value.userId)) {
			userIds.push(replyTargetNote.value.userId);
		}
		replaceVisibleUsers([...visibleUserIds.value, ...userIds]);
	}
}

if (props.specified) {
	visibility.value = 'specified';
	pushVisibleUser(props.specified);
}

if (prefer.keepCw && replyTargetNote.value && replyTargetNote.value.cw) {
	useCw.value = true;
	cw.value = replyTargetNote.value.cw;
}

if (props.initialNote) {
	const init = props.initialNote;
	text.value = init.text ?? '';
	useCw.value = init.cw != null;
	cw.value = init.cw ?? null;
	visibility.value = init.visibility;
	localOnly.value = init.localOnly ?? false;
	files.value = init.files ?? [];
	poll.value = init.poll ? {
		choices: init.poll.choices.map((x) => x.text),
		multiple: init.poll.multiple,
		expiresAt: init.poll.expiresAt ? new Date(init.poll.expiresAt).getTime() : null,
		expiredAfter: null,
	} : null;
	replaceVisibleUsers(init.visibleUserIds ?? []);
	quoteId.value = renoteTargetNote.value?.id ?? null;
	reactionAcceptance.value = init.reactionAcceptance;
}

let formRevision = 0;
let draftDirty = false;
function draftWatchSources() {
	return [
		text.value, useCw.value, cw.value, poll.value, files.value, visibility.value,
		localOnly.value, visibleUserIds.value, quoteId.value, reactionAcceptance.value,
		scheduledAt.value, localDraftScope.value, hashtags.value, withHashtags.value,
	];
}

// 復元確認中の編集も検出し、閉じる直前の未 flush の入力を同期保存できるようにする。
const stopDraftRevision = watch(draftWatchSources, () => {
	formRevision++;
	draftDirty = true;
}, { deep: true, flush: 'sync' });
const stopDraftSave = watch(draftWatchSources, saveDraft, { deep: true });

function checkMissingMention() {
	if (visibility.value === 'specified') {
		const ast = mfm.parse(text.value);

		for (const x of mfm.extractMentions(ast)) {
			// ローカルユーザーは宛先では host === null だが、本文では `@user@example.com` と
			// 自ホスト付きで書かれうる。同一視しないと宛先に居るのに未指定扱いになる
			if (
				!visibleUsers.value.some(
					(u) => u.username === x.username && (u.host === x.host || (x.host === host && u.host == null)),
				)
			) {
				hasNotSpecifiedMentions.value = true;
				return;
			}
		}
	}
	hasNotSpecifiedMentions.value = false;
}

function addMissingMention() {
	const generation = visibleUsersReplaceGeneration;
	const ast = mfm.parse(text.value);

	for (const x of mfm.extractMentions(ast)) {
		if (!visibleUsers.value.some((u) => u.username === x.username && u.host === x.host)) {
			misskeyApi('users/show', { username: x.username, host: x.host }).then((user) => {
				if (!disposed && generation === visibleUsersReplaceGeneration && !removedVisibleUserIds.has(user.id)) {
					pushVisibleUser(user);
				}
			});
		}
	}
}

function togglePoll() {
	if (poll.value) {
		poll.value = null;
	} else {
		poll.value = {
			choices: ['', ''],
			multiple: false,
			expiresAt: null,
			expiredAfter: null,
		};
	}
}

function addTag(tag: string) {
	if (textareaEl.value == null) {
		return;
	}
	insertTextAtCursor(textareaEl.value, ` #${tag} `);
}

function focus() {
	if (textareaEl.value) {
		textareaEl.value.focus();
		textareaEl.value.setSelectionRange(textareaEl.value.value.length, textareaEl.value.value.length);
	}
}

function chooseFileFromPc(ev: PointerEvent) {
	if (mock) {
		return;
	}

	os.chooseFileFromPc({ multiple: true }).then((files) => {
		if (files.length === 0) {
			return;
		}
		uploader.addFiles(files);
	});
}

function chooseFileFromDrive(ev: PointerEvent) {
	if (mock) {
		return;
	}

	chooseDriveFile({ multiple: true }).then((driveFiles) => {
		files.value.push(...driveFiles);
	});
}

function detachFile(id: Misskey.entities.DriveFile['id']) {
	files.value = files.value.filter((x) => x.id !== id);
}

function updateFileSensitive(file: Misskey.entities.DriveFile, isSensitive: boolean) {
	if (mock) {
		emit('fileChangeSensitive', file.id, isSensitive);
	}
	const target = files.value.find((x) => x.id === file.id);
	if (target == null) {
		return;
	}
	target.isSensitive = isSensitive;
}

function updateFileName(file: Misskey.entities.DriveFile, name: Misskey.entities.DriveFile['name']) {
	const target = files.value.find((x) => x.id === file.id);
	if (target == null) {
		return;
	}
	target.name = name;
}

function setVisibility() {
	if (targetChannel.value) {
		visibility.value = 'public';
		localOnly.value = true; // チャンネル投稿は現時点で連合しないため、ローカル限定にする。
		return;
	}

	const { dispose } = os.popup(
		defineAsyncComponent(() => import('@/features/post-composer/components/MkVisibilityPicker.vue')),
		{
			currentVisibility: visibility.value,
			isSilenced: $i.isSilenced,
			anchorElement: visibilityButton.value,
			...(replyTargetNote.value
				? { isReplyVisibilitySpecified: replyTargetNote.value.visibility === 'specified' }
				: {}),
		},
		{
			changeVisibility: (v) => {
				visibility.value = v;
				if (prefer.rememberNoteVisibility) {
					store.set('visibility', visibility.value);
				}
			},
			closed: () => dispose(),
		},
	);
}

async function toggleLocalOnly() {
	if (targetChannel.value) {
		visibility.value = 'public';
		localOnly.value = true; // チャンネル投稿は現時点で連合しないため、ローカル限定にする。
		return;
	}

	const neverShowInfo = miLocalStorage.getItem('neverShowLocalOnlyInfo');

	if (!localOnly.value && neverShowInfo !== 'true') {
		const confirm = await os.actions({
			type: 'question',
			title: i18n.ts.disableFederationConfirm,
			text: i18n.ts.disableFederationConfirmWarn,
			actions: [
				{
					value: 'yes' as const,
					text: i18n.ts.disableFederationOk,
					primary: true,
				},
				{
					value: 'neverShow' as const,
					text: `${i18n.ts.disableFederationOk} (${i18n.ts.neverShow})`,
					danger: true,
				},
				{
					value: 'no' as const,
					text: i18n.ts.cancel,
				},
			],
		});
		if (confirm.canceled) {
			return;
		}
		if (confirm.result === 'no') {
			return;
		}

		if (confirm.result === 'neverShow') {
			miLocalStorage.setItem('neverShowLocalOnlyInfo', 'true');
		}
	}

	localOnly.value = !localOnly.value;
	if (prefer.rememberNoteVisibility) {
		store.set('localOnly', localOnly.value);
	}
}

async function toggleReactionAcceptance() {
	const select = await os.select({
		title: i18n.ts.reactionAcceptance,
		items: [
			{ value: null, label: i18n.ts.all },
			{ value: 'likeOnlyForRemote' as const, label: i18n.ts.likeOnlyForRemote },
			{ value: 'nonSensitiveOnly' as const, label: i18n.ts.nonSensitiveOnly },
			{
				value: 'nonSensitiveOnlyForLocalLikeOnlyForRemote' as const,
				label: i18n.ts.nonSensitiveOnlyForLocalLikeOnlyForRemote,
			},
			{ value: 'likeOnly' as const, label: i18n.ts.likeOnly },
		],
		default: reactionAcceptance.value,
	});
	if (select.canceled) {
		return;
	}
	reactionAcceptance.value = select.result;
}

//#region その他の設定メニューpopup
function showOtherSettings() {
	let reactionAcceptanceIcon = 'ti ti-icons';
	let reactionAcceptanceCaption = '';

	switch (reactionAcceptance.value) {
		case 'likeOnly':
			reactionAcceptanceIcon = 'ti ti-heart _love';
			reactionAcceptanceCaption = i18n.ts.likeOnly;
			break;

		case 'likeOnlyForRemote':
			reactionAcceptanceIcon = 'ti ti-heart-plus';
			reactionAcceptanceCaption = i18n.ts.likeOnlyForRemote;
			break;

		case 'nonSensitiveOnly':
			reactionAcceptanceCaption = i18n.ts.nonSensitiveOnly;
			break;

		case 'nonSensitiveOnlyForLocalLikeOnlyForRemote':
			reactionAcceptanceCaption = i18n.ts.nonSensitiveOnlyForLocalLikeOnlyForRemote;
			break;

		default:
			reactionAcceptanceCaption = i18n.ts.all;
			break;
	}

	const menuItems = [
		{
			type: 'component',
			component: XTextCounter,
			props: {
				textLength,
			},
		},
		{ type: 'divider' },
		{
			icon: reactionAcceptanceIcon,
			text: i18n.ts.reactionAcceptance,
			caption: reactionAcceptanceCaption,
			action: () => {
				toggleReactionAcceptance();
			},
		},
		{ type: 'divider' },
		{
			type: 'button',
			text: i18n.ts._drafts.saveToDraft,
			icon: 'ti ti-cloud-upload',
			action: async () => {
				if (!canSaveAsServerDraft.value) {
					return os.alert({
						type: 'error',
						text: i18n.ts._drafts.cannotCreateDraft,
					});
				}
				saveServerDraft();
			},
		},
		...($i.policies.scheduledNoteLimit > 0
			? [
					{
						icon: 'ti ti-calendar-time',
						text: i18n.ts.schedulePost + '...',
						action: () => {
							schedule();
						},
					},
				]
			: []),
		{ type: 'divider' },
		{
			type: 'switch',
			icon: 'ti ti-eye',
			text: i18n.ts.preview,
			ref: showPreview,
		},
		{
			icon: 'ti ti-trash',
			text: i18n.ts.reset,
			danger: true,
			action: async () => {
				if (mock) {
					return;
				}
				const { canceled } = await os.confirm({
					type: 'question',
					text: i18n.ts.resetAreYouSure,
				});
				if (canceled) {
					return;
				}
				clear();
			},
		},
	] satisfies MenuItem[];

	os.popupMenu(menuItems, otherSettingsButton.value);
}
//#endregion

function pushVisibleUser(user: Misskey.entities.UserDetailed) {
	if (disposed) return;
	if (!visibleUserIds.value.includes(user.id)) visibleUserIds.value.push(user.id);
	if (!visibleUsers.value.some((u) => u.id === user.id)) {
		visibleUsers.value.push(user);
	}
}

// 復元した ID は応答前も保存・投稿に使う。前の復元や削除済みの宛先の応答は反映しない。
function replaceVisibleUsers(userIds: string[]) {
	if (disposed) return;
	const generation = ++visibleUsersReplaceGeneration;
	removedVisibleUserIds.clear();
	visibleUserIds.value = [...new Set(userIds)];
	visibleUsers.value = [];
	if (userIds.length === 0) return;
	misskeyApi('users/show', { userIds: visibleUserIds.value }).then((users) => {
		if (disposed || generation !== visibleUsersReplaceGeneration) return;
		users.filter((u) => visibleUserIds.value.includes(u.id)).forEach((u) => pushVisibleUser(u));
	});
}

function addVisibleUser() {
	const generation = visibleUsersReplaceGeneration;
	os.selectUser().then((user) => {
		if (disposed || generation !== visibleUsersReplaceGeneration) return;
		removedVisibleUserIds.delete(user.id);
		pushVisibleUser(user);

		if (!text.value.toLowerCase().includes(`@${user.username.toLowerCase()}`)) {
			text.value = `@${Misskey.acct.toString(user)} ${text.value}`;
		}
	});
}

function removeVisibleUser(id: string) {
	removedVisibleUserIds.add(id);
	visibleUserIds.value = visibleUserIds.value.filter((userId) => userId !== id);
	visibleUsers.value = visibleUsers.value.filter((u) => u.id !== id);
}

function clear() {
	text.value = '';
	cw.value = null;
	files.value = [];
	poll.value = null;
	quoteId.value = null;
	scheduledAt.value = null;
	uploader.reset();
}

function onKeydown(ev: KeyboardEvent) {
	if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && canPost.value) {
		post();
	}

	// Safari は compositionend の後に keydown が来るため justEndedComposition で、他のブラウザは ev.isComposing で変換確定の Escape を除く。
	if (ev.key === 'Escape' && !justEndedComposition.value && !ev.isComposing) {
		emit('esc');
	}
}

function onKeyup(ev: KeyboardEvent) {
	justEndedComposition.value = false;
}

function onCompositionUpdate(ev: CompositionEvent) {
	imeText.value = ev.data;
}

function onCompositionEnd(ev: CompositionEvent) {
	imeText.value = '';
	justEndedComposition.value = true;
}

function saveDraft() {
	if (disposed || !draftDirty || props.instant || mock) {
		return;
	}

	const fields = currentFields();
	writeLocalDraft(localDraftScope.value, serializeLocalDraft(fields, new Date()), hasLocalDraftContent(fields));
	draftDirty = false;
}

function deleteDraft() {
	if (disposed) return;
	draftDirty = false;
	deleteLocalDraft(localDraftScope.value);
}

async function saveServerDraft(
	options: {
		isActuallyScheduled?: boolean;
	} = {},
) {
	return await os.apiWithDialog(serverDraftId.value == null ? 'notes/drafts/create' : 'notes/drafts/update', {
		...(serverDraftId.value == null ? {} : { draftId: serverDraftId.value }),
		text: text.value,
		cw: useCw.value ? cw.value || null : null,
		visibility: visibility.value,
		localOnly: localOnly.value,
		hashtag: hashtags.value,
		fileIds: files.value.map((f) => f.id),
		poll: poll.value,
		visibleUserIds: [...visibleUserIds.value],
		renoteId: renoteTargetNote.value ? renoteTargetNote.value.id : quoteId.value ? quoteId.value : null,
		replyId: replyTargetNote.value ? replyTargetNote.value.id : null,
		channelId: targetChannel.value ? targetChannel.value.id : null,
		reactionAcceptance: reactionAcceptance.value,
		scheduledAt: scheduledAt.value,
		isActuallyScheduled: options.isActuallyScheduled ?? false,
	});
}

async function uploadFiles() {
	await uploader.upload();

	for (const uploadedItem of uploader.items.value.filter((x) => x.uploaded != null)) {
		files.value.push(uploadedItem.uploaded!);
		uploader.removeItem(uploadedItem);
	}
}

async function post(ev?: PointerEvent) {
	if (ev != null) {
		const el = (ev.currentTarget ?? ev.target) as HTMLElement | null;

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
	}

	if (scheduledAt.value != null) {
		if (uploader.items.value.some((x) => x.uploaded == null)) {
			await uploadFiles();

			if (uploader.items.value.some((x) => x.uploaded == null)) {
				return;
			}
		}

		await postAsScheduled();
		clear();
		return;
	}

	if (mock) {
		return;
	}

	if (mayBeAnnoyingPublicPost(currentFields())) {
		const { canceled, result } = await os.actions({
			type: 'warning',
			text: i18n.ts.thisPostMayBeAnnoying,
			actions: [
				{
					value: 'home',
					text: i18n.ts.thisPostMayBeAnnoyingHome,
					primary: true,
				},
				{
					value: 'cancel',
					text: i18n.ts.thisPostMayBeAnnoyingCancel,
				},
				{
					value: 'ignore',
					text: i18n.ts.thisPostMayBeAnnoyingIgnore,
				},
			],
		});

		if (canceled) {
			return;
		}
		if (result === 'cancel') {
			return;
		}
		if (result === 'home') {
			visibility.value = 'home';
		}
	}

	if (uploader.items.value.some((x) => x.uploaded == null)) {
		await uploadFiles();

		if (uploader.items.value.some((x) => x.uploaded == null)) {
			return;
		}
	}

	let postData = buildNotesCreateRequest(currentFields(), {
		replyId: replyTargetNote.value?.id ?? null,
		renoteId: renoteTargetNote.value?.id ?? null,
		channelId: targetChannel.value?.id ?? null,
		hashtags: withHashtags.value ? hashtags.value : null,
	});

	const notePostInterruptors = getPluginHandlers('note_post_interruptor');
	if (notePostInterruptors.length > 0) {
		for (const interruptor of notePostInterruptors) {
			try {
				postData = (await interruptor.handler(deepClone(postData))) as typeof postData;
			} catch (err) {
				console.error(err);
			}
		}
	}

	let token: string | undefined = undefined;

	if (postAccount.value) {
		const storedAccounts = await getAccounts();
		const storedAccount = storedAccounts.find((x) => x.id === postAccount.value?.id);
		if (storedAccount && storedAccount.token != null) {
			token = storedAccount.token;
		} else {
			await os.alert({
				type: 'error',
				text: 'cannot find the token of the selected account.',
			});
			return;
		}
	}

	posting.value = true;
	misskeyApi('notes/create', postData, token)
		.then((res) => {
			if (props.freezeAfterPosted) {
				posted.value = true;
			} else {
				clear();
			}

			globalEvents.emit('notePosted', res.createdNote);

			nextTick().then(() => {
				deleteDraft();
				emit('posted');
				if (postData.text && postData.text !== '') {
					const history = miLocalStorage.getItemAsJson('hashtags', isStringArray) ?? [];
					miLocalStorage.setItemAsJson('hashtags', unique(extractHashtags(postData.text).concat(history)));
				}
				posting.value = false;
				postAccount.value = null;

				if (serverDraftId.value != null) {
					misskeyApi('notes/drafts/delete', { draftId: serverDraftId.value });
				}
			});
		})
		.catch((err) => {
			posting.value = false;
			os.alert({
				type: 'error',
				text: err.message + '\n' + (err as any).id,
			});
		});
}

async function postAsScheduled() {
	if (mock) {
		return;
	}

	await saveServerDraft({
		isActuallyScheduled: true,
	});
}

function cancel() {
	emit('cancel');
}

function insertMention() {
	os.selectUser({ localOnly: localOnly.value, includeSelf: true }).then((user) => {
		insertTextAtCursor(textareaEl.value, '@' + Misskey.acct.toString(user) + ' ');
	});
}

function insertTextAtCursor(textarea: HTMLTextAreaElement | null, value: string) {
	if (textarea == null) {
		return;
	}
	const start = textarea.selectionStart ?? textarea.value.length;
	const end = textarea.selectionEnd ?? start;
	textarea.setRangeText(value, start, end, 'end');
	textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

async function insertEmoji(ev: PointerEvent) {
	textAreaReadOnly.value = true;
	const target = ev.currentTarget ?? ev.target;
	if (target == null) {
		return;
	}

	// emojiPickerはダイアログが閉じずにtextareaとやりとりするので、
	// focustrapをかけているとinsertTextAtCursorが動作しない
	// そのため、投稿フォームのテキストに直接注入する
	// See: https://github.com/misskey-dev/misskey/pull/14282
	//      https://github.com/misskey-dev/misskey/issues/14274

	let pos = textareaEl.value?.selectionStart ?? 0;
	let posEnd = textareaEl.value?.selectionEnd ?? text.value.length;
	emojiPicker.show(
		target as HTMLElement,
		(emoji) => {
			const textBefore = text.value.substring(0, pos);
			const textAfter = text.value.substring(posEnd);
			text.value = textBefore + emoji + textAfter;
			pos += emoji.length;
			posEnd += emoji.length;
		},
		() => {
			textAreaReadOnly.value = false;
			nextTick().then(() => {
				if (textareaEl.value) {
					textareaEl.value.focus();
					textareaEl.value.setSelectionRange(pos, posEnd);
				}
			});
		},
	);
}

async function insertMfmFunction(ev: PointerEvent) {
	if (textareaEl.value == null) {
		return;
	}
	let pos = textareaEl.value.selectionStart ?? 0;
	let posEnd = textareaEl.value.selectionEnd ?? text.value.length;
	mfmFunctionPicker(
		ev.currentTarget ?? ev.target,
		(tag) => {
			if (pos === posEnd) {
				text.value = `${text.value.substring(0, pos)}$[${tag} ]${text.value.substring(pos)}`;
				pos += tag.length + 3;
				posEnd = pos;
			} else {
				text.value = `${text.value.substring(0, pos)}$[${tag} ${text.value.substring(pos, posEnd)}]${text.value.substring(posEnd)}`;
				pos += tag.length + 3;
				posEnd = pos;
			}
		},
		() => {
			nextTick().then(() => {
				if (textareaEl.value) {
					textareaEl.value.focus();
					textareaEl.value.setSelectionRange(pos, posEnd);
				}
			});
		},
	);
}

function showActions(ev: PointerEvent) {
	os.popupMenu(
		postFormActions.map((action) => ({
			text: action.title,
			action: () => {
				action.handler(
					{
						text: text.value,
						cw: cw.value,
					},
					(key, value) => {
						if (typeof key !== 'string' || typeof value !== 'string') {
							return;
						}
						if (key === 'text') {
							text.value = value;
						}
						if (key === 'cw') {
							useCw.value = value !== null;
							cw.value = value;
						}
					},
				);
			},
		})),
		ev.currentTarget ?? ev.target,
	);
}

const postAccount = ref<Misskey.entities.UserDetailed | null>(null);

async function openAccountMenu(ev: PointerEvent) {
	if (mock) {
		return;
	}

	function showDraftsDialog(scheduled: boolean) {
		const { dispose } = os.popup(
			defineAsyncComponent(() => import('@/features/post-composer/components/MkNoteDraftsDialog.vue')),
			{
				scheduled,
			},
			{
				restore: async (draft: Misskey.entities.NoteDraft) => {
					if (disposed) return;
					text.value = draft.text ?? '';
					useCw.value = draft.cw != null;
					cw.value = draft.cw ?? null;
					visibility.value = draft.visibility;
					localOnly.value = draft.localOnly ?? false;
					files.value = draft.files ?? [];
					hashtags.value = draft.hashtag ?? '';
					if (draft.hashtag) {
						withHashtags.value = true;
					}
					pollEditorRevision.value++;
					poll.value = draft.poll ? {
						choices: draft.poll.choices,
						multiple: draft.poll.multiple,
						expiresAt: draft.poll.expiresAt ? new Date(draft.poll.expiresAt).getTime() : null,
						expiredAfter: null,
					} : null;
					quoteId.value = draft.renoteId ?? null;
					renoteTargetNote.value = draft.renote;
					replyTargetNote.value = draft.reply;
					reactionAcceptance.value = draft.reactionAcceptance;
					scheduledAt.value = draft.scheduledAt ?? null;
					targetChannel.value = (draft.channel as Misskey.entities.Channel | undefined) ?? undefined;

					replaceVisibleUsers(draft.visibleUserIds ?? []);

					serverDraftId.value = draft.id;
				},
				cancel: () => {},
				closed: () => {
					dispose();
				},
			},
		);
	}

	const items = await getAccountMenu({
		withExtraOperation: false,
		includeCurrentAccount: true,
		active: postAccount.value != null ? postAccount.value.id : $i.id,
		onChoose: (account) => {
			if (account.id === $i.id) {
				postAccount.value = null;
			} else {
				postAccount.value = account;
			}
		},
	});

	os.popupMenu(
		[
			{
				type: 'button',
				text: i18n.ts._drafts.listDrafts,
				icon: 'ti ti-cloud-download',
				action: () => {
					showDraftsDialog(false);
				},
			},
			{
				type: 'button',
				text: i18n.ts._drafts.listScheduledNotes,
				icon: 'ti ti-clock-down',
				action: () => {
					showDraftsDialog(true);
				},
			},
			{ type: 'divider' },
			...items,
		],
		(ev.currentTarget ?? ev.target ?? undefined) as HTMLElement | undefined,
	);
}

function showPerUploadItemMenu(item: UploaderItem, ev: PointerEvent) {
	const menu = uploader.getMenu(item);
	os.popupMenu(menu, ev.currentTarget ?? ev.target);
}

function showPerUploadItemMenuViaContextmenu(item: UploaderItem, ev: PointerEvent) {
	const menu = uploader.getMenu(item);
	os.contextMenu(menu, ev);
}

async function schedule() {
	const { canceled, result } = await os.inputDatetime({
		title: i18n.ts.schedulePost,
	});
	if (canceled) {
		return;
	}
	if (result.getTime() <= Date.now()) {
		return;
	}

	scheduledAt.value = result.getTime();
}

function cancelSchedule() {
	scheduledAt.value = null;
}

function showTour() {
	if (
		textareaEl.value == null ||
		footerEl.value == null ||
		accountMenuEl.value == null ||
		visibilityButton.value == null ||
		otherSettingsButton.value == null ||
		submitButtonEl.value == null
	) {
		return;
	}

	startTour([
		{
			element: textareaEl.value,
			title: i18n.ts._postForm._howToUse.content_title,
			description: i18n.ts._postForm._howToUse.content_description,
		},
		{
			element: footerEl.value,
			title: i18n.ts._postForm._howToUse.toolbar_title,
			description: i18n.ts._postForm._howToUse.toolbar_description,
		},
		{
			element: accountMenuEl.value,
			title: i18n.ts._postForm._howToUse.account_title,
			description: i18n.ts._postForm._howToUse.account_description,
		},
		{
			element: visibilityButton.value,
			title: i18n.ts._postForm._howToUse.visibility_title,
			description: i18n.ts._postForm._howToUse.visibility_description,
		},
		{
			element: otherSettingsButton.value,
			title: i18n.ts._postForm._howToUse.menu_title,
			description: i18n.ts._postForm._howToUse.menu_description,
		},
		{
			element: submitButtonEl.value,
			title: i18n.ts._postForm._howToUse.submit_title,
			description: i18n.ts._postForm._howToUse.submit_description,
		},
	]).then(() => {
		closeTip('postForm');
	});
}

async function restoreLocalDraft(revision: number): Promise<void> {
	if (
		disposed ||
		revision !== formRevision ||
		props.instant ||
		props.mention ||
		props.specified ||
		mock ||
		props.initialNote ||
		prefer.draftRestoreMode === 'never'
	) {
		return;
	}

	const data = parseLocalDraft(readLocalDraft(localDraftScope.value));
	if (data == null) {
		return;
	}

	if (prefer.draftRestoreMode === 'ask') {
		const { canceled } = await os.confirm({
			type: 'question',
			title: i18n.ts._drafts.restoreFromDraft,
			text: i18n.ts._drafts.restoreLocalDraftConfirm,
			okText: i18n.ts._drafts.restore,
		});
		if (canceled) {
			return;
		}
	}
	if (disposed || revision !== formRevision) return;

	if (data.text !== undefined) text.value = data.text;
	if (data.useCw !== undefined) useCw.value = data.useCw;
	if (data.cw !== undefined) cw.value = data.cw;
	if (data.visibility !== undefined) visibility.value = data.visibility;
	if (data.localOnly !== undefined) localOnly.value = data.localOnly;
	if (data.files !== undefined) files.value = data.files;
	if (data.poll !== undefined) {
		pollEditorRevision.value++;
		poll.value = data.poll;
	}
	replaceVisibleUsers(data.visibleUserIds ?? []);
	if (data.quoteId !== undefined) quoteId.value = data.quoteId;
	if (data.reactionAcceptance !== undefined) reactionAcceptance.value = data.reactionAcceptance;
	if (data.scheduledAt !== undefined) scheduledAt.value = data.scheduledAt;
}

onMounted(() => {
	if (autofocus) {
		focus();

		nextTick().then(() => {
			focus();
		});
	}

	if (textareaEl.value) {
		textAutocomplete = new Autocomplete(textareaEl.value, text);
	}
	if (cwInputEl.value) {
		cwAutocomplete = new Autocomplete(cwInputEl.value, cw);
	}
	if (hashtagsInputEl.value) {
		hashtagAutocomplete = new Autocomplete(hashtagsInputEl.value, hashtags);
	}

	const revision = formRevision;
	nextTick().then(() => restoreLocalDraft(revision));
});

onBeforeUnmount(() => {
	saveDraft();
	disposed = true;
	visibleUsersReplaceGeneration++;
	stopDraftRevision();
	stopDraftSave();
	uploader.abortAll();
	if (textAutocomplete) {
		textAutocomplete.detach();
	}
	if (cwAutocomplete) {
		cwAutocomplete.detach();
	}
	if (hashtagAutocomplete) {
		hashtagAutocomplete.detach();
	}
});

async function canClose() {
	if (!uploader.allItemsUploaded.value) {
		const { canceled } = await os.confirm({
			type: 'question',
			text: i18n.ts._postForm.quitInspiteOfThereAreUnuploadedFilesConfirm,
			okText: i18n.ts.yes,
			cancelText: i18n.ts.no,
		});
		if (canceled) {
			return false;
		}
	}

	return true;
}

defineExpose({
	clear,
	abortUploader: () => uploader.abortAll(),
	canClose,
});
</script>

<style lang="scss" module>
.root {
	position: relative;
	container-type: inline-size;
}

//#region header
// 左右の余白はヘッダー・本文・下部の道具で同じ step-5 にして、左端の線を 1 本に揃える。
// ヘッダーの各ボタンは step-6 の高さで、上下の余白と合わせてヘッダーが step-7 になる。
.header {
	z-index: 1000;
	min-height: var(--MI-step-7);
	display: flex;
	flex-wrap: nowrap;
	gap: var(--MI-step-2);
}

.headerLeft {
	display: flex;
	flex: 1;
	flex-wrap: nowrap;
	align-items: center;
	gap: var(--MI-step-2);
	// 閉じるボタンの内側の余白 (step-3) を差し引き、アイコンを本文の左端に揃える。
	padding-left: calc(var(--MI-step-5) - var(--MI-step-3));
}

.cancel {
	padding: var(--MI-step-3);
}

.avatar {
	display: block;
	width: var(--MI-step-6);
	height: var(--MI-step-6);
	margin: auto;
	object-fit: cover;
}

.headerRight {
	display: flex;
	min-height: var(--MI-step-7);
	font-size: var(--MI-text-meta);
	flex-wrap: nowrap;
	align-items: center;
	margin-left: auto;
	gap: var(--MI-step-1);
	overflow: clip;
	padding-left: var(--MI-step-2);
}

.submit {
	margin: 0 var(--MI-step-5) 0 var(--MI-step-2);
	vertical-align: bottom;

	&:focus-visible {
		outline: none;

		> .submitInner {
			outline: 2px solid var(--MI_THEME-fgOnAccent);
			outline-offset: -4px;
		}
	}

	&:disabled {
		opacity: 0.7;
	}

	&.posting {
		cursor: wait;
	}

	&:not(:disabled):hover {
		> .submitInner {
			background: linear-gradient(90deg, hsl(from var(--MI_THEME-accent) h s calc(l + 5)), hsl(from var(--MI_THEME-accent) h s calc(l + 5)));
		}
	}

	&:not(:disabled):active {
		> .submitInner {
			background: linear-gradient(90deg, hsl(from var(--MI_THEME-accent) h s calc(l + 5)), hsl(from var(--MI_THEME-accent) h s calc(l + 5)));
		}
	}
}

.colorBar {
	position: absolute;
	top: 0;
	left: var(--MI-step-3);
	width: var(--MI-step-2);
	height: 100%;
	border-radius: 999px;
	pointer-events: none;
}

.submitInner {
	padding: 0 var(--MI-step-4);
	line-height: var(--MI-step-6);
	font-weight: bold;
	border-radius: var(--MI-radius-md);
	// 最小の幅を 89px にし、文言が短くても押しやすい横長にする。
	min-width: 89px;
	box-sizing: border-box;
	color: var(--MI_THEME-fgOnAccent);
	background: linear-gradient(90deg, var(--MI_THEME-buttonGradateA), var(--MI_THEME-buttonGradateB));
}

.headerRightItem {
	margin: 0;
	padding: var(--MI-step-3);
	border-radius: var(--MI-radius-md);

	&:hover {
		background: light-dark(rgba(0, 0, 0, 0.05), rgba(255, 255, 255, 0.05));
	}

	&:disabled {
		background: none;
	}
}

.headerRightButtonText {
	padding-left: var(--MI-step-2);
}

.visibility {
	overflow: clip;
	text-overflow: ellipsis;
	white-space: nowrap;
	max-width: 210px;

	&:enabled {
		> .headerRightButtonText {
			opacity: 0.8;
		}
	}
}
//#endregion

// 投稿前の見た目は無地の一段沈んだ面に置き、入力欄と区別する。
.preview {
	padding: var(--MI-step-4) var(--MI-step-5) 0;
	min-height: 75px;
	max-height: 150px;
	overflow: auto;
	background: var(--MI-surface-subtle);
}

.targetNote {
	padding: 0 var(--MI-step-5) var(--MI-step-4);
}

.withQuote {
	margin: 0 0 var(--MI-step-3) 0;
	color: var(--MI_THEME-accent);
}

.toSpecified {
	padding: var(--MI-step-2) var(--MI-step-5);
	margin-bottom: var(--MI-step-3);
	overflow: auto;
	white-space: nowrap;
}

.visibleUsers {
	display: inline;
	top: -1px;
	font-size: 1rem;
}

.visibleUser {
	margin-right: var(--MI-step-4);
	padding: var(--MI-step-3) 0 var(--MI-step-3) var(--MI-step-3);
	border-radius: var(--MI-radius-lg);
	background: light-dark(rgba(0, 0, 0, 0.1), rgba(255, 255, 255, 0.1));
}

.hasNotSpecifiedMentions,
.scheduledAt,
.showHowToUse,
.serverRulesNotice {
	margin: 0 var(--MI-step-5) var(--MI-step-4);
}

.cw,
.hashtags,
.text {
	display: block;
	box-sizing: border-box;
	padding: 0 var(--MI-step-5);
	margin: 0;
	width: 100%;
	font-size: var(--MI-text-large);
	line-height: var(--MI-leading);
	border: none;
	border-radius: 0;
	background: transparent;
	color: var(--MI_THEME-fg);
	font-family: inherit;

	&:focus {
		outline: none;
	}

	&:disabled {
		opacity: 0.5;
	}
}

.cwOuter {
	width: 100%;
	position: relative;
}

.cw {
	z-index: 1;
	padding-bottom: var(--MI-step-3);
	border-bottom: solid 0.5px var(--MI_THEME-divider);
}

.cwTextCount {
	position: absolute;
	top: 0;
	right: var(--MI-step-1);
	padding: var(--MI-step-1) var(--MI-step-2);
	font-size: var(--MI-text-meta);
	color: var(--MI_THEME-warn);
	border-radius: var(--MI-radius-md);
	max-width: 100%;
	min-width: 1.6em;
	text-align: center;
}

.hashtags {
	z-index: 1;
	padding-top: var(--MI-step-3);
	padding-bottom: var(--MI-step-3);
	border-top: solid 0.5px var(--MI_THEME-divider);
}

.textOuter {
	width: 100%;
	position: relative;

	&.withCw {
		padding-top: var(--MI-step-3);
	}
}

// 空のときも 3 行分の高さを持たせ、書き始める場所を示す。
.text {
	max-width: 100%;
	min-width: 100%;
	width: 100%;
	min-height: calc(3em * var(--MI-leading));
	max-height: 500px;
	field-sizing: content;
}

.textCount {
	position: absolute;
	top: 0;
	right: var(--MI-step-1);
	padding: var(--MI-step-2);
	font-size: var(--MI-text-meta);
	color: var(--MI_THEME-warn);
	border-radius: var(--MI-radius-md);
	min-width: 1.6em;
	text-align: center;
}

.headerRightItem.danger,
.cwTextCount.cwTextOver,
.textCount.textOver {
	color: #ff2a2a;
}

// 道具のマスは step-6 角。マスの内側の余白ぶん外側を詰め、アイコン (幅およそ 1.25em) の左端を本文に揃える。
.footer {
	--cell: var(--MI-step-6);
	--icon: 1.25em;

	display: flex;
	padding: var(--MI-step-3) var(--MI-step-4) var(--MI-step-4) calc(var(--MI-step-5) - (var(--cell) - var(--icon)) / 2);
	font-size: 1em;
}

.footerLeft {
	flex: 1;
	display: grid;
	grid-auto-flow: row;
	grid-template-columns: repeat(auto-fill, var(--cell));
	grid-auto-rows: var(--cell);
}

.footerRight {
	flex: none;
	margin-left: auto;
	display: grid;
	grid-auto-flow: row;
	grid-template-columns: repeat(auto-fill, var(--cell));
	grid-auto-rows: var(--cell);
	direction: rtl;
}

.footerButton {
	display: inline-block;
	padding: 0;
	margin: 0;
	font-size: 1em;
	width: 100%;
	height: 100%;
	border-radius: var(--MI-radius-md);

	&:hover {
		background: light-dark(rgba(0, 0, 0, 0.05), rgba(255, 255, 255, 0.05));
	}

	&.footerButtonActive {
		color: var(--MI_THEME-accent);
	}
}

.previewButtonActive {
	color: var(--MI_THEME-accent);
}

// 狭い幅では左右の余白を物差しの 1 段下にし、道具のマスは指で押せる 48px にする。
@container (max-width: 500px) {
	.headerRightButtonText {
		display: none;
	}

	.visibility {
		overflow: initial;
	}

	.headerLeft {
		padding-left: calc(var(--MI-step-4) - var(--MI-step-3));
	}

	.submit {
		margin: 0 var(--MI-step-4) 0 var(--MI-step-1);
	}

	.toSpecified,
	.preview,
	.cw,
	.hashtags,
	.text {
		padding-left: var(--MI-step-4);
		padding-right: var(--MI-step-4);
	}

	.hasNotSpecifiedMentions,
	.scheduledAt,
	.showHowToUse,
	.serverRulesNotice {
		margin: 0 var(--MI-step-4) var(--MI-step-4);
	}

	.targetNote {
		padding: 0 var(--MI-step-4) var(--MI-step-4);
	}

	.footer {
		--cell: var(--MI-control-md);

		padding: var(--MI-step-2) var(--MI-step-3) var(--MI-step-3) calc(var(--MI-step-4) - (var(--cell) - var(--icon)) / 2);
	}
}

@container (max-width: 350px) {
	.footer {
		--cell: var(--MI-step-6);
	}

	.headerRight {
		gap: 0;
	}
}
</style>
