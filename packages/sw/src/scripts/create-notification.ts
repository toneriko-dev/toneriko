/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { BadgeNames, PushNotificationDataMap } from '@/types.js';
import { char2fileName } from '@/scripts/twemoji-base.js';
import { cli } from '@/scripts/operations.js';
import { getAccountFromId } from '@/scripts/get-account-from-id.js';
import { swLang } from '@/scripts/lang.js';
import { getUserName } from '@/scripts/get-user-name.js';

const EMPTY_NOTIFICATION_TAG = 'read_notification';

const closeNotificationsByTags = async (tags: string[]): Promise<void> => {
	for (const n of (await Promise.all(tags.map((tag) => globalThis.registration.getNotifications({ tag })))).flat()) {
		n.close();
	}
};

// 表示した直後に getNotifications() を呼ぶと、OS への表示が済んでいない通知の記録を Chromium が消すことがある。
const waitUntilDisplayed = () => new Promise<void>((resolve) => setTimeout(resolve, 1000));

let latestDisplay = 0;

/** 残っている汎用の通知を閉じる。Push を受けたのに表示が 0 件だとブラウザが代わりの通知を出すので、ほかの通知がなければ残す。 */
async function closeEmptyNotification(): Promise<void> {
	const notifications = await globalThis.registration.getNotifications();
	if (notifications.every((n) => n.tag === EMPTY_NOTIFICATION_TAG)) {
		return;
	}
	for (const n of notifications) {
		if (n.tag === EMPTY_NOTIFICATION_TAG) {
			n.close();
		}
	}
}

const iconUrl = (name: BadgeNames): string => `/static-assets/tabler-badges/${name}.png`;

export async function createNotification<K extends keyof PushNotificationDataMap>(
	data: PushNotificationDataMap[K],
): Promise<void> {
	const n = await composeNotification(data);

	if (n) {
		const display = ++latestDisplay;
		await globalThis.registration.showNotification(...n);
		await waitUntilDisplayed();
		// 待つ間に始まった表示があれば、閉じるのはその表示に任せる。
		if (display === latestDisplay) {
			await closeEmptyNotification();
		}
		return;
	}
	console.error('Could not compose notification', data);
	return createEmptyNotification();
}

async function composeNotification(
	data: PushNotificationDataMap[keyof PushNotificationDataMap],
): Promise<[string, NotificationOptions] | null> {
	const i18n = await (swLang.i18n ?? swLang.fetchLocale());
	switch (data.type) {
		case 'notification':
			switch (data.body.type) {
				case 'follow': {
					const account = await getAccountFromId(data.userId);
					if (!account) {
						return null;
					}
					const userDetail = await cli.request('users/show', { userId: data.body.userId }, account.token);
					return [
						i18n.ts._notification.youWereFollowed,
						{
							body: getUserName(data.body.user),
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('user-plus'),
							data,
							actions: userDetail.isFollowing
								? []
								: [
										{
											action: 'follow',
											title: i18n.ts._notification._actions.followBack,
										},
									],
						},
					];
				}

				case 'mention':
					return [
						i18n.tsx._notification.youGotMention({ name: getUserName(data.body.user) }),
						{
							body: data.body.note.text ?? '',
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('at'),
							data,
							actions: [
								{
									action: 'reply',
									title: i18n.ts._notification._actions.reply,
								},
							],
						},
					];

				case 'reply':
					return [
						i18n.tsx._notification.youGotReply({ name: getUserName(data.body.user) }),
						{
							body: data.body.note.text ?? '',
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('arrow-back-up'),
							data,
							actions: [
								{
									action: 'reply',
									title: i18n.ts._notification._actions.reply,
								},
							],
						},
					];

				case 'renote':
					return [
						i18n.tsx._notification.youRenoted({ name: getUserName(data.body.user) }),
						{
							body: data.body.note.text ?? '',
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('repeat'),
							data,
							actions: [
								{
									action: 'showUser',
									title: getUserName(data.body.user),
								},
							],
						},
					];

				case 'quote':
					return [
						i18n.tsx._notification.youGotQuote({ name: getUserName(data.body.user) }),
						{
							body: data.body.note.text ?? '',
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('quote'),
							data,
							actions: [
								{
									action: 'reply',
									title: i18n.ts._notification._actions.reply,
								},
								...(data.body.note.visibility === 'public' || data.body.note.visibility === 'home'
									? [
											{
												action: 'renote',
												title: i18n.ts._notification._actions.renote,
											},
										]
									: []),
							],
						},
					];

				case 'note':
					return [
						i18n.ts._notification.newNote + ': ' + getUserName(data.body.user),
						{
							body: data.body.note.text ?? '',
							icon: data.body.user.avatarUrl ?? undefined,
							data,
						},
					];

				case 'reaction': {
					let reaction = data.body.reaction;
					let badge: string | undefined;

					if (reaction.startsWith(':')) {
						const name = reaction.substring(1, reaction.length - 1);
						const badgeUrl = new URL(`/emoji/${name}.webp`, origin);
						badgeUrl.searchParams.set('badge', '1');
						badge = badgeUrl.href;
						reaction = name.split('@', 1)[0] ?? name;
					} else {
						badge = `/twemoji-badge/${char2fileName(reaction)}.png`;
					}

					if (
						await fetch(badge)
							.then((res) => res.status !== 200)
							.catch(() => true)
					) {
						badge = iconUrl('plus');
					}

					const tag = `reaction:${data.body.note.id}`;
					return [
						`${reaction} ${getUserName(data.body.user)}`,
						{
							body: data.body.note.text ?? '',
							icon: data.body.user.avatarUrl ?? undefined,
							tag,
							badge,
							data,
							actions: [
								{
									action: 'showUser',
									title: getUserName(data.body.user),
								},
							],
						},
					];
				}

				case 'receiveFollowRequest':
					return [
						i18n.ts._notification.youReceivedFollowRequest,
						{
							body: getUserName(data.body.user),
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('user-plus'),
							data,
							actions: [
								{
									action: 'accept',
									title: i18n.ts.accept,
								},
								{
									action: 'reject',
									title: i18n.ts.reject,
								},
							],
						},
					];

				case 'followRequestAccepted':
					return [
						i18n.ts._notification.yourFollowRequestAccepted,
						{
							body: getUserName(data.body.user),
							icon: data.body.user.avatarUrl ?? undefined,
							badge: iconUrl('circle-check'),
							data,
						},
					];

				case 'chatRoomInvitationReceived':
					return [
						i18n.ts._notification.chatRoomInvitationReceived,
						{
							body: data.body.invitation.room.name,
							icon: data.body.invitation.room.owner.avatarUrl ?? undefined,
							badge: iconUrl('messages'),
							data,
						},
					];

				case 'login':
					return [
						i18n.ts._notification.login,
						{
							badge: iconUrl('login-2'),
							data,
						},
					];

				case 'exportCompleted': {
					const entityName = {
						antenna: i18n.ts.antennas,
						blocking: i18n.ts.blockedUsers,
						clip: i18n.ts.clips,
						customEmoji: i18n.ts.customEmojis,
						favorite: i18n.ts.favorites,
						following: i18n.ts.following,
						muting: i18n.ts.mutedUsers,
						note: i18n.ts.notes,
						userList: i18n.ts.lists,
					} as const satisfies Record<typeof data.body.exportedEntity, string>;

					return [
						i18n.tsx._notification.exportOfXCompleted({ x: entityName[data.body.exportedEntity] }),
						{
							badge: iconUrl('circle-check'),
							data,
						},
					];
				}

				case 'pollEnded':
					return [
						i18n.ts._notification.pollEnded,
						{
							body: data.body.note.text ?? '',
							badge: iconUrl('chart-arrows'),
							data,
						},
					];

				case 'app':
					return [
						data.body.header ?? data.body.body,
						{
							body: data.body.header ? data.body.body : '',
							...(data.body.icon == null ? {} : { icon: data.body.icon }),
							data,
						},
					];

				case 'test':
					return [
						i18n.ts._notification.testNotification,
						{
							body: i18n.ts._notification.notificationWillBeDisplayedLikeThis,
							badge: iconUrl('bell'),
							data,
						},
					];

				default:
					return null;
			}
		case 'unreadAntennaNote':
			return [
				i18n.tsx._notification.unreadAntennaNote({ name: data.body.antenna.name }),
				{
					body: `${getUserName(data.body.note.user)}: ${data.body.note.text ?? ''}`,
					icon: data.body.note.user.avatarUrl ?? undefined,
					badge: iconUrl('antenna'),
					tag: `antenna:${data.body.antenna.id}`,
					data,
					renotify: true,
				},
			];
		case 'newChatMessage':
			if (data.body.toRoom != null) {
				return [
					`${data.body.toRoom.name}: ${getUserName(data.body.fromUser)}: ${data.body.text}`,
					{
						icon: data.body.fromUser.avatarUrl ?? undefined,
						badge: iconUrl('messages'),
						tag: `chat:room:${data.body.toRoomId}`,
						data,
						renotify: true,
					},
				];
			}
			return [
				`${getUserName(data.body.fromUser)}: ${data.body.text}`,
				{
					icon: data.body.fromUser.avatarUrl ?? undefined,
					badge: iconUrl('messages'),
					tag: `chat:user:${data.body.fromUserId}`,
					data,
					renotify: true,
				},
			];

		default:
			return null;
	}
}

export async function createEmptyNotification(): Promise<void> {
	const i18n = await (swLang.i18n ?? swLang.fetchLocale());
	latestDisplay++;
	await globalThis.registration.showNotification(new URL(origin).host, {
		body: `Toneriko v${_VERSION_}`,
		silent: true,
		badge: iconUrl('null'),
		tag: EMPTY_NOTIFICATION_TAG,
		actions: [
			{
				action: 'markAllAsRead',
				title: i18n.ts.markAllAsRead,
			},
			{
				action: 'settings',
				title: i18n.ts.notificationSettings,
			},
		],
		data: {},
	});
	await waitUntilDisplayed();
	// 通知を表示しなかった Push の後に Chromium が自動で出した通知 (このタグが付く) が残っていれば閉じる。
	await closeNotificationsByTags(['user_visible_auto_notification']);
}
