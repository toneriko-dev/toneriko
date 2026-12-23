<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<button
	ref="buttonEl"
	v-ripple="canToggle"
	class="_button"
	:class="[$style.root, { [$style.reacted]: myReaction == reaction, [$style.canToggle]: canToggle, [$style.small]: prefer.reactionsDisplaySize === 'small', [$style.large]: prefer.reactionsDisplaySize === 'large' }]"
	@click="toggleReaction()"
	@contextmenu.prevent.stop="menu"
>
	<MkReactionIcon style="pointer-events: none;" :class="prefer.limitWidthOfReaction ? $style.limitWidth : ''" :reaction="reaction" v-bind="reactionEmojis[reaction.substring(1, reaction.length - 1)] === undefined ? {} : { emojiUrl: reactionEmojis[reaction.substring(1, reaction.length - 1)] }"/>
	<span :class="$style.count">{{ count }}</span>
</button>
</template>

<script lang="ts" setup>
import { computed, inject, onMounted, ref, useTemplateRef, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { getUnicodeEmojiOrNull } from '@/utility/emojilist.js';
import MkCustomEmojiDetailedDialog from '@/features/custom-emoji/components/MkCustomEmojiDetailedDialog.vue';
import type { MenuItem } from '@/types/menu.js';
import MkReactionIcon from '@/features/note/components/MkReactionIcon.vue';
import * as os from '@/os.js';
import { misskeyApi, misskeyApiGet } from '@/utility/misskey-api.js';
import { useTooltip } from '@/composables/useTooltip.js';
import { $i } from '@/i.js';
import MkReactionEffect from '@/features/note/components/MkReactionEffect.vue';
import { i18n } from '@/i18n.js';
import * as sound from '@/features/sound/sound.js';
import { checkReactionPermissions } from '@/features/note/check-reaction-permissions.js';
import { customEmojisMap } from '@/features/custom-emoji/custom-emojis.js';
import { prefer } from '@/preferences.js';
import { DI } from '@/di.js';
import { noteEvents } from '@/features/note/useNoteCapture.js';
import {
	mute as muteEmoji,
	unmute as unmuteEmoji,
	checkMuted as isEmojiMuted,
} from '@/features/custom-emoji/emoji-mute.js';
import { addToEmojiPalette } from '@/features/emoji-picker/emoji-palette.js';

const props = defineProps<{
	noteId: Misskey.entities.Note['id'];
	reaction: string;
	reactionEmojis: Misskey.entities.Note['reactionEmojis'];
	myReaction: Misskey.entities.Note['myReaction'];
	count: number;
	isInitial: boolean;
}>();

const mock = inject(DI.mock, false);
const tooltipRouteActive = inject(DI.routeActive, ref(true));

const emit = defineEmits<{
	(ev: 'reactionToggled', emoji: string, newCount: number): void;
}>();

const buttonEl = useTemplateRef('buttonEl');

const emojiName = computed(() => props.reaction.replaceAll(':', '').replace(/@\./, ''));

const canToggle = computed(() => {
	const emoji = customEmojisMap.get(emojiName.value) ?? getUnicodeEmojiOrNull(props.reaction);

	return props.reaction.match(/@\w/) == null && $i != null && emoji != null;
});
const canGetInfo = computed(() => !/@\w/.test(props.reaction) && props.reaction.includes(':'));
const isLocalCustomEmoji = props.reaction[0] === ':' && props.reaction.includes('@.');

async function toggleReaction() {
	if (!canToggle.value) {
		return;
	}
	if ($i == null) {
		return;
	}

	const me = $i;

	const oldReaction = props.myReaction;
	if (oldReaction) {
		const confirm = await os.confirm({
			type: 'warning',
			text: oldReaction !== props.reaction ? i18n.ts.changeReactionConfirm : i18n.ts.cancelReactionConfirm,
		});
		if (confirm.canceled) {
			return;
		}

		if (oldReaction !== props.reaction) {
			sound.playMisskeySfx('reaction');
		}

		if (mock) {
			emit('reactionToggled', props.reaction, props.count - 1);
			return;
		}

		misskeyApi('notes/reactions/delete', {
			noteId: props.noteId,
		}).then(() => {
			noteEvents.emit(`unreacted:${props.noteId}`, {
				userId: me.id,
				reaction: oldReaction,
			});
			if (oldReaction !== props.reaction) {
				createReaction(me.id);
			}
		}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/delete' }));
	} else {
		if (prefer.confirmOnReact) {
			const confirm = await os.confirm({
				type: 'question',
				text: i18n.tsx.reactAreYouSure({ emoji: props.reaction.replace('@.', '') }),
			});

			if (confirm.canceled) {
				return;
			}
		}

		sound.playMisskeySfx('reaction');

		if (mock) {
			emit('reactionToggled', props.reaction, props.count + 1);
			return;
		}

		createReaction(me.id);
	}
}

function createReaction(meId: string) {
	misskeyApi('notes/reactions/create', {
		noteId: props.noteId,
		reaction: props.reaction,
	}).then(() => {
		const emoji = customEmojisMap.get(emojiName.value);
		if (emoji == null && getUnicodeEmojiOrNull(props.reaction) == null) {
			return;
		}

		noteEvents.emit(`reacted:${props.noteId}`, {
			userId: meId,
			reaction: props.reaction,
			...(emoji === undefined ? {} : { emoji }),
		});
	}, (err) => os.alertApiError(err, { endpoint: 'notes/reactions/create' }));
}

async function menu(ev: PointerEvent) {
	let menuItems: MenuItem[] = [];

	if (canGetInfo.value) {
		menuItems.push({
			text: i18n.ts.info,
			icon: 'ti ti-info-circle',
			action: async () => {
				const { dispose } = os.popup(
					MkCustomEmojiDetailedDialog,
					{
						emoji: await misskeyApiGet('emoji', {
							name: props.reaction.replaceAll(':', '').replace(/@\./, ''),
						}),
					},
					{
						closed: () => dispose(),
					},
				);
			},
		});
	}

	if (isEmojiMuted(props.reaction).value) {
		menuItems.push({
			text: i18n.ts.emojiUnmute,
			icon: 'ti ti-mood-smile',
			action: () => {
				os.confirm({
					type: 'question',
					title: i18n.tsx.unmuteX({ x: isLocalCustomEmoji ? `:${emojiName.value}:` : props.reaction }),
				}).then(({ canceled }) => {
					if (canceled) {
						return;
					}
					unmuteEmoji(props.reaction);
				});
			},
		});
	} else {
		menuItems.push({
			text: i18n.ts.emojiMute,
			icon: 'ti ti-mood-off',
			action: () => {
				os.confirm({
					type: 'question',
					title: i18n.tsx.muteX({ x: isLocalCustomEmoji ? `:${emojiName.value}:` : props.reaction }),
				}).then(({ canceled }) => {
					if (canceled) {
						return;
					}
					muteEmoji(props.reaction);
				});
			},
		});
	}

	if (canToggle.value) {
		menuItems.push({
			text: i18n.ts.addToEmojiPalette,
			icon: 'ti ti-palette',
			action: () => {
				addToEmojiPalette(isLocalCustomEmoji ? `:${emojiName.value}:` : props.reaction);
			},
		});
	}

	os.popupMenu(menuItems, ev.currentTarget ?? ev.target);
}

function anime() {
	if (window.document.hidden || !prefer.animation || buttonEl.value == null) {
		return;
	}

	const rect = buttonEl.value.getBoundingClientRect();
	const x = rect.left + 16;
	const y = rect.top + buttonEl.value.offsetHeight / 2;
	const { dispose } = os.popup(
		MkReactionEffect,
		{ reaction: props.reaction, x, y },
		{
			end: () => dispose(),
		},
	);
}

watch(
	() => props.count,
	(newCount, oldCount) => {
		if (oldCount < newCount) {
			anime();
		}
	},
);

onMounted(() => {
	if (!props.isInitial) {
		anime();
	}
});

if (!mock) {
	useTooltip(
		buttonEl,
		async (showing) => {
			const anchorElement = buttonEl.value;
			if (anchorElement == null) {
				return;
			}

			const [reactions, XDetails] = await Promise.all([
				misskeyApiGet('notes/reactions', {
					noteId: props.noteId,
					type: props.reaction,
					limit: 10,
					_cacheKey_: props.count,
				}),
				import('@/features/note/components/MkReactionsViewer.Details.vue').then((x) => x.default),
			]);
			if (!showing.value || !tooltipRouteActive.value || !anchorElement.isConnected || buttonEl.value !== anchorElement) {
				return;
			}

			const users = reactions.map((x) => x.user);

			const { dispose } = os.popup(
				XDetails,
				{
					showing,
					reaction: props.reaction,
					users,
					count: props.count,
					anchorElement,
				},
				{
					closed: () => dispose(),
				},
			);
		},
		100,
	);
}
</script>

<style lang="scss" module>
@use '@/shared/styles/_reaction.scss' as reaction;

// 共有 mixin が出力するクラスを $style の型へ載せるための列挙。空のルールは CSS に出力されない。
.canToggle, .count, .large, .limitWidth, .reacted, .root, .small {}

@include reaction.base;
</style>
