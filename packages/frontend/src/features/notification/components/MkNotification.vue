<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="[$style.root, { [$style.contentVisibilityAuto]: contentVisibilityAuto }]">
	<div :class="$style.head">
		<MkAvatar v-if="['pollEnded', 'note'].includes(notification.type) && 'note' in notification" :class="$style.icon" :user="notification.note.user" link preview/>
		<MkAvatar v-else-if="['roleAssigned', 'exportCompleted', 'login', 'createToken', 'scheduledNotePosted', 'scheduledNotePostFailed'].includes(notification.type)" :class="$style.icon" :user="$i" link preview/>
		<div v-else-if="notification.type === 'reaction:grouped' && notification.note.reactionAcceptance === 'likeOnly'" :class="[$style.icon, $style.icon_reactionGroupHeart]"><i class="ti ti-heart" aria-hidden="true"></i></div>
		<div v-else-if="notification.type === 'reaction:grouped'" :class="[$style.icon, $style.icon_reactionGroup]"><i class="ti ti-plus" aria-hidden="true"></i></div>
		<div v-else-if="notification.type === 'renote:grouped'" :class="[$style.icon, $style.icon_renoteGroup]"><i class="ti ti-repeat" aria-hidden="true"></i></div>
		<MkAvatar v-else-if="'user' in notification" :class="$style.icon" :user="notification.user" link preview/>
		<img v-else-if="'icon' in notification && notification.icon != null" :class="[$style.icon, $style.icon_app]" :src="notification.icon" alt=""/>
		<div
			:class="[$style.subIcon, {
				[$style.t_follow]: notification.type === 'follow',
				[$style.t_followRequestAccepted]: notification.type === 'followRequestAccepted',
				[$style.t_receiveFollowRequest]: notification.type === 'receiveFollowRequest',
				[$style.t_renote]: notification.type === 'renote',
				[$style.t_reply]: notification.type === 'reply',
				[$style.t_mention]: notification.type === 'mention',
				[$style.t_quote]: notification.type === 'quote',
				[$style.t_pollEnded]: notification.type === 'pollEnded',
				[$style.t_scheduledNotePosted]: notification.type === 'scheduledNotePosted',
				[$style.t_scheduledNotePostFailed]: notification.type === 'scheduledNotePostFailed',
				[$style.t_exportCompleted]: notification.type === 'exportCompleted',
				[$style.t_login]: notification.type === 'login',
				[$style.t_createToken]: notification.type === 'createToken',
				[$style.t_chatRoomInvitationReceived]: notification.type === 'chatRoomInvitationReceived',
				[$style.t_roleAssigned]: notification.type === 'roleAssigned' && notification.role.iconUrl == null,
			}]"
		>
			<i v-if="notification.type === 'follow'" class="ti ti-plus" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'receiveFollowRequest'" class="ti ti-clock" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'followRequestAccepted'" class="ti ti-check" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'renote'" class="ti ti-repeat" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'reply'" class="ti ti-arrow-back-up" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'mention'" class="ti ti-at" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'quote'" class="ti ti-quote" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'pollEnded'" class="ti ti-chart-arrows" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'scheduledNotePosted'" class="ti ti-send" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'scheduledNotePostFailed'" class="ti ti-alert-triangle" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'exportCompleted'" class="ti ti-archive" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'login'" class="ti ti-login-2" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'createToken'" class="ti ti-key" aria-hidden="true"></i>
			<i v-else-if="notification.type === 'chatRoomInvitationReceived'" class="ti ti-messages" aria-hidden="true"></i>
			<template v-else-if="notification.type === 'roleAssigned'">
				<img v-if="notification.role.iconUrl" :class="$style.roleIcon" :src="notification.role.iconUrl" alt=""/>
				<i v-else class="ti ti-badges" aria-hidden="true"></i>
			</template>
			<MkReactionIcon
				v-else-if="notification.type === 'reaction'"
				:withTooltip="true"
				:reaction="notification.reaction.replace(/^:(\w+):$/, ':$1@.:')"
				:noStyle="true"
				:class="$style.reactionIcon"
			/>
		</div>
	</div>
	<div :class="$style.tail">
		<header :class="$style.header">
			<span v-if="notification.type === 'pollEnded'">{{ i18n.ts._notification.pollEnded }}</span>
			<span v-else-if="notification.type === 'scheduledNotePosted'">{{ i18n.ts._notification.scheduledNotePosted }}</span>
			<span v-else-if="notification.type === 'scheduledNotePostFailed'">{{ i18n.ts._notification.scheduledNotePostFailed }}</span>
			<span v-else-if="notification.type === 'note'">{{ i18n.ts._notification.newNote }}: <MkUserName :user="notification.note.user"/></span>
			<span v-else-if="notification.type === 'roleAssigned'">{{ i18n.ts._notification.roleAssigned }}</span>
			<span v-else-if="notification.type === 'chatRoomInvitationReceived'">{{ i18n.ts._notification.chatRoomInvitationReceived }}</span>
			<span v-else-if="notification.type === 'login'">{{ i18n.ts._notification.login }}</span>
			<span v-else-if="notification.type === 'createToken'">{{ i18n.ts._notification.createToken }}</span>
			<span v-else-if="notification.type === 'test'">{{ i18n.ts._notification.testNotification }}</span>
			<span v-else-if="notification.type === 'exportCompleted'">{{ i18n.tsx._notification.exportOfXCompleted({ x: exportEntityName[notification.exportedEntity] }) }}</span>
			<MkA v-else-if="notification.type === 'follow' || notification.type === 'mention' || notification.type === 'reply' || notification.type === 'renote' || notification.type === 'quote' || notification.type === 'reaction' || notification.type === 'receiveFollowRequest' || notification.type === 'followRequestAccepted'" v-user-preview="notification.user.id" :class="$style.headerName" :to="userPage(notification.user)"><MkUserName :user="notification.user"/></MkA>
			<span v-else-if="notification.type === 'reaction:grouped' && notification.note.reactionAcceptance === 'likeOnly'">{{ i18n.tsx._notification.likedBySomeUsers({ n: getActualReactedUsersCount(notification) }) }}</span>
			<span v-else-if="notification.type === 'reaction:grouped'">{{ i18n.tsx._notification.reactedBySomeUsers({ n: getActualReactedUsersCount(notification) }) }}</span>
			<span v-else-if="notification.type === 'renote:grouped'">{{ i18n.tsx._notification.renotedBySomeUsers({ n: notification.users.length }) }}</span>
			<span v-else-if="notification.type === 'app'">{{ notification.header }}</span>
			<MkTime v-if="withTime" :time="notification.createdAt" :class="$style.headerTime"/>
		</header>
		<div>
			<MkA v-if="mutedNote != null" :class="[$style.text, $style.textSub]" :to="notePage(mutedNote)">
				<I18n :src="i18n.ts.userSaysSomething" tag="span">
					<template #name><MkUserName :user="mutedNote.user"/></template>
				</I18n>
			</MkA>
			<MkA v-else-if="notification.type === 'reaction' || notification.type === 'reaction:grouped'" :class="$style.text" :to="notePage(notification.note)" :title="getNoteSummary(notification.note)">
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
				<Mfm :text="getNoteSummary(notification.note)" :plain="true" :nowrap="true" :author="notification.note.user"/>
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
			</MkA>
			<MkA v-else-if="notification.type === 'renote' || notification.type === 'renote:grouped'" :class="$style.text" :to="notePage(notification.note)" :title="getNoteSummary(notification.note.renote)">
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
				<Mfm :text="getNoteSummary(notification.note.renote)" :plain="true" :nowrap="true" v-bind="notification.note.renote?.user === undefined ? {} : { author: notification.note.renote.user }"/>
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
			</MkA>
			<MkA v-else-if="notification.type === 'reply' || notification.type === 'mention' || notification.type === 'quote' || notification.type === 'note'" :class="$style.text" :to="notePage(notification.note)" :title="getNoteSummary(notification.note)">
				<Mfm :text="getNoteSummary(notification.note)" :plain="true" :nowrap="true" :author="notification.note.user"/>
			</MkA>
			<MkA v-else-if="notification.type === 'pollEnded'" :class="$style.text" :to="notePage(notification.note)" :title="getNoteSummary(notification.note)">
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
				<Mfm :text="getNoteSummary(notification.note)" :plain="true" :nowrap="true" :author="notification.note.user"/>
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
			</MkA>
			<MkA v-else-if="notification.type === 'scheduledNotePosted'" :class="$style.text" :to="notePage(notification.note)" :title="getNoteSummary(notification.note)">
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
				<Mfm :text="getNoteSummary(notification.note)" :plain="true" :nowrap="true" :author="notification.note.user"/>
				<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
			</MkA>
			<div v-else-if="notification.type === 'roleAssigned'" :class="$style.text">
				{{ notification.role.name }}
			</div>
			<div v-else-if="notification.type === 'chatRoomInvitationReceived'" :class="$style.text">
				{{ notification.invitation.room.name }}
			</div>
			<MkA v-else-if="notification.type === 'exportCompleted'" :class="$style.text" :to="`/my/drive/file/${notification.fileId}`">
				{{ i18n.ts.showFile }}
			</MkA>
			<MkA v-else-if="notification.type === 'createToken'" :class="$style.text" to="/settings/apps">
				<Mfm :text="i18n.tsx._notification.createTokenDescription({ text: i18n.ts.manageAccessTokens })"/>
			</MkA>
			<template v-else-if="notification.type === 'follow'">
				<span :class="[$style.text, $style.textSub]">{{ i18n.ts.youGotNewFollower }}</span>
			</template>
			<template v-else-if="notification.type === 'followRequestAccepted'">
				<div :class="[$style.text, $style.textSub]">{{ i18n.ts.followRequestAccepted }}</div>
				<div v-if="notification.message" :class="[$style.text, $style.textSub, $style.textQuoted]">
					<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
					<Mfm :text="notification.message" :author="notification.user" :plain="true" :nowrap="true"/>
					<i class="ti ti-quote" :class="$style.quote" aria-hidden="true"></i>
				</div>
			</template>
			<template v-else-if="notification.type === 'receiveFollowRequest'">
				<span :class="[$style.text, $style.textSub]">{{ i18n.ts.receiveFollowRequest }}</span>
				<div v-if="full && !followRequestDone" :class="$style.followRequestCommands">
					<MkButton :class="$style.followRequestCommandButton" rounded primary @click="acceptFollowRequest()"><i class="ti ti-check" aria-hidden="true"></i> {{ i18n.ts.accept }}</MkButton>
					<MkButton :class="$style.followRequestCommandButton" rounded danger @click="rejectFollowRequest()"><i class="ti ti-x" aria-hidden="true"></i> {{ i18n.ts.reject }}</MkButton>
				</div>
			</template>
			<span v-else-if="notification.type === 'test'" :class="$style.text">{{ i18n.ts._notification.notificationWillBeDisplayedLikeThis }}</span>
			<span v-else-if="notification.type === 'app'" :class="$style.text">
				<Mfm :text="notification.body" :nowrap="false"/>
			</span>

			<div v-if="notification.type === 'reaction:grouped'">
				<div v-for="reaction of notification.reactions" :key="reaction.user.id + reaction.reaction" :class="$style.reactionsItem">
					<MkAvatar :class="$style.reactionsItemAvatar" :user="reaction.user" link preview/>
					<div :class="$style.reactionsItemReaction">
						<MkReactionIcon
							:withTooltip="true"
							:reaction="reaction.reaction.replace(/^:(\w+):$/, ':$1@.:')"
							:noStyle="true"
							:class="$style.reactionIcon"
						/>
					</div>
				</div>
			</div>
			<div v-else-if="notification.type === 'renote:grouped'">
				<div v-for="user of notification.users" :key="user.id" :class="$style.reactionsItem">
					<MkAvatar :class="$style.reactionsItemAvatar" :user="user" link preview/>
				</div>
			</div>
		</div>
	</div>
</div>
</template>

<script lang="ts" setup>
import { computed, ref } from 'vue';
import * as Misskey from 'misskey-js';
import MkReactionIcon from '@/features/note/components/MkReactionIcon.vue';
import MkButton from '@/components/form/MkButton.vue';
import { isNoteSummaryWordMuted } from '@/features/note/check-word-mute.js';
import { getAppearNote } from '@/features/note/get-appear-note.js';
import { getNoteSummary } from '@/features/note/get-note-summary.js';
import { notePage } from '@/filters/note.js';
import { userPage } from '@/filters/user.js';
import { i18n } from '@/i18n.js';
import { refreshReceivedFollowRequestMark } from '@/features/user/received-follow-request.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { ensureSignin } from '@/i.js';

const $i = ensureSignin();

const props = withDefaults(
	defineProps<{
		notification: Misskey.entities.Notification;
		withTime?: boolean;
		full?: boolean;
		/** 一覧では画面外の描画を省く。画面外から滑り込むトーストでは、省くと中身が遅れて現れるので切る。 */
		contentVisibilityAuto?: boolean;
	}>(),
	{
		withTime: false,
		full: false,
		contentVisibilityAuto: true,
	},
);

type ExportCompletedNotification = Misskey.entities.Notification & { type: 'exportCompleted' };

const exportEntityName = {
	antenna: i18n.ts.antennas,
	blocking: i18n.ts.blockedUsers,
	clip: i18n.ts.clips,
	customEmoji: i18n.ts.customEmojis,
	favorite: i18n.ts.favorites,
	following: i18n.ts.following,
	muting: i18n.ts.mutedUsers,
	note: i18n.ts.notes,
	userList: i18n.ts.lists,
} as const satisfies Record<ExportCompletedNotification['exportedEntity'], string>;

/** ワードミュートに合い、本文を出さないノート。 */
const mutedNote = computed(() => {
	if (!('note' in props.notification)) {
		return null;
	}
	const note = getAppearNote(props.notification.note) ?? props.notification.note;
	return isNoteSummaryWordMuted(note, $i, [...$i.mutedWords, ...$i.hardMutedWords]) ? note : null;
});

const followRequestDone = ref(false);

const acceptFollowRequest = () => {
	if (!('user' in props.notification)) {
		return;
	}
	followRequestDone.value = true;
	misskeyApi('following/requests/accept', { userId: props.notification.user.id }).then(
		refreshReceivedFollowRequestMark,
	);
};

const rejectFollowRequest = () => {
	if (!('user' in props.notification)) {
		return;
	}
	followRequestDone.value = true;
	misskeyApi('following/requests/reject', { userId: props.notification.user.id }).then(
		refreshReceivedFollowRequestMark,
	);
};

function getActualReactedUsersCount(notification: Misskey.entities.Notification) {
	if (notification.type !== 'reaction:grouped') {
		return 0;
	}
	return new Set(notification.reactions.map((reaction) => reaction.user.id)).size;
}
</script>

<style lang="scss" module>
.root {
	position: relative;
	box-sizing: border-box;
	padding: 22px var(--MI-space-2xl) 18px;
	font-size: 0.9em;
	overflow-wrap: break-word;
	display: flex;
	contain: content;

	--eventFollow: var(--MI_THEME-link);
	--eventRenote: var(--MI_THEME-renote);
	--eventReply: var(--MI_THEME-accent);
	--eventReactionHeart: var(--MI_THEME-love);
	--eventReaction: var(--MI_THEME-warn);
	--eventLogin: var(--MI_THEME-accent);
	--eventOther: color-mix(in oklab, var(--MI_THEME-fg) 45%, var(--MI_THEME-panel));
}

.contentVisibilityAuto {
	content-visibility: auto;
	contain-intrinsic-size: 0 100px;
}

.head {
	position: sticky;
	top: calc(22px + var(--MI-stickyTop, 0px));
	flex-shrink: 0;
	width: 48px;
	height: 48px;
	margin-right: var(--MI-space-md);
}

.icon {
	display: block;
	width: 100%;
	height: 100%;
}

.icon_reactionGroup,
.icon_reactionGroupHeart,
.icon_renoteGroup {
	display: grid;
	align-items: center;
	justify-items: center;
	width: 80%;
	height: 80%;
	margin: 10%;
	font-size: 15px;
	line-height: 1;
	border-radius: 100%;
	color: var(--MI_THEME-fgOnAccent);
}

.icon_reactionGroup {
	background: var(--eventReaction);
}

.icon_reactionGroupHeart {
	background: var(--eventReactionHeart);
}

.icon_renoteGroup {
	background: var(--eventRenote);
}

.icon_app {
	border-radius: var(--MI-radius-md);
}

.roleIcon {
	height: 1.3em;
	vertical-align: -22%;
}

.reactionIcon {
	width: 100%;
	height: 100% !important;
	object-fit: contain;
}

.subIcon {
	position: absolute;
	z-index: 1;
	bottom: -2px;
	right: -2px;
	width: 20px;
	height: 20px;
	line-height: 20px;
	box-sizing: border-box;
	border-radius: 100%;
	background: var(--MI_THEME-panel);
	box-shadow: 0 0 0 3px var(--MI_THEME-panel);
	font-size: 11px;
	text-align: center;
	color: var(--MI_THEME-fgOnAccent);

	&:empty {
		display: none;
	}
}

.t_follow, .t_followRequestAccepted, .t_receiveFollowRequest {
	background: var(--eventFollow);
	pointer-events: none;
}

.t_renote, .t_quote {
	background: var(--eventRenote);
	pointer-events: none;
}

.t_reply {
	background: var(--eventReply);
	pointer-events: none;
}

.t_mention,
.t_pollEnded,
.t_scheduledNotePosted,
.t_scheduledNotePostFailed,
.t_exportCompleted,
.t_roleAssigned,
.t_createToken,
.t_chatRoomInvitationReceived {
	background: var(--eventOther);
	pointer-events: none;
}

.t_login {
	background: var(--eventLogin);
	pointer-events: none;
}

.tail {
	flex: 1;
	min-width: 0;
}

.header {
	display: flex;
	align-items: baseline;
	white-space: nowrap;

	> span {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
}

.headerName {
	font-weight: bold;
	text-overflow: ellipsis;
	white-space: nowrap;
	min-width: 0;
	overflow: hidden;
}

.headerTime {
	flex-shrink: 0;
	margin-left: auto;
	padding-left: var(--MI-space-sm);
	font-size: 0.9em;
}

.text {
	display: flex;
	width: 100%;
	overflow: clip;
}

.textSub {
	opacity: 0.6;
}

.textQuoted {
	font-style: oblique;
}

.quote {
	vertical-align: super;
	font-size: 50%;
	opacity: 0.5;
}

.quote:first-child {
	margin-right: var(--MI-space-xs);
	position: relative;

	&::before {
		position: absolute;
		transform: rotate(180deg);
	}
}

.quote:last-child {
	margin-left: var(--MI-space-xs);
}

.followRequestCommands {
	display: flex;
	gap: var(--MI-space-sm);
	max-width: 300px;
	margin-top: var(--MI-space-sm);
}
.followRequestCommandButton {
	flex: 1;
}

.reactionsItem {
	display: inline-block;
	position: relative;
	width: 38px;
	height: 38px;
	margin-top: var(--MI-space-sm);
	margin-right: var(--MI-space-sm);
}

.reactionsItemAvatar {
	width: 100%;
	height: 100%;
}

.reactionsItemReaction {
	position: absolute;
	z-index: 1;
	bottom: -2px;
	right: -2px;
	width: 20px;
	height: 20px;
	box-sizing: border-box;
	border-radius: 100%;
	background: var(--MI_THEME-panel);
	box-shadow: 0 0 0 3px var(--MI_THEME-panel);
	font-size: 11px;
	text-align: center;
	color: var(--MI_THEME-fgOnAccent);
}

@container (max-width: 580px) {
	.root {
		padding: 20px 22px 16px;
	}

	.head {
		width: 46px;
		height: 46px;
	}
}

@container (max-width: 500px) {
	.root {
		padding: 17px 18px 14px;
		font-size: 0.85em;
	}
}

@container (max-width: 480px) {
	.root {
		padding: 14px 16px;
	}

	// sticky offset は行の上 padding に追従させる (MkNote と同原則)
	.head {
		top: calc(14px + var(--MI-stickyTop, 0px));
	}
}

@container (max-width: 450px) {
	.head {
		margin-right: 10px;
	}
}
</style>
