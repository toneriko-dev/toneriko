/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MenuItem } from '@/types/menu.js';
import * as os from '@/os.js';

type TimelineEntry = { id: string; name: string; hasUnreadNote?: boolean };

/**
 * 開いているアンテナやリストのタイムラインから、同じ種類の別のタイムラインへ移るメニュー。
 *
 * リンクの項目はメインの画面で開くので、ウィンドウの中でも同じ場所で切り替わるように、移動は呼び出し元のルーターに任せる。
 */
export async function openTimelineSwitchMenu(
	ev: PointerEvent,
	options: {
		fetchEntries: () => Promise<TimelineEntry[]>;
		currentId: string;
		onSelect: (id: string) => void;
		manage: { text: string; action: () => void };
	},
): Promise<void> {
	// currentTarget は、一覧の取得を待つ間に null に戻る。
	const anchor = ev.currentTarget ?? ev.target;

	let entries: TimelineEntry[];
	try {
		entries = await options.fetchEntries();
	} catch (err) {
		await os.alertApiError(err);
		return;
	}

	const items: MenuItem[] = entries.map((entry) => ({
		text: entry.name,
		active: entry.id === options.currentId,
		indicate: entry.hasUnreadNote ?? false,
		action: () => options.onSelect(entry.id),
	}));
	if (items.length > 0) {
		items.push({ type: 'divider' });
	}
	items.push({ icon: 'ti ti-settings', text: options.manage.text, action: options.manage.action });

	await os.popupMenu(items, anchor);
}
