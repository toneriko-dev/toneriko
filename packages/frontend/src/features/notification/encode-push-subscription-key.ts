/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/** PushSubscription の鍵を、sw/register と sw/unregister に送る base64 の形式へ変換する。 */
export function encodePushSubscriptionKey(buffer: ArrayBuffer | null): string {
	return btoa(String.fromCharCode(...(buffer != null ? new Uint8Array(buffer) : [])));
}
