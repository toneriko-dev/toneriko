/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ref } from 'vue';
import { EventEmitter } from 'eventemitter3';
import { i18n } from './i18n.js';
import type { Column, ColumnType, StoredWidget, DeckProfile } from '@/preferences/def.js';
import type { MenuItem } from '@/types/menu.js';
import { genId } from '@/utility/id.js';
import { deepClone } from '@/utility/clone.js';
import { prefer } from '@/preferences.js';
import * as os from '@/os.js';

type DeckEvents = {
	'column.dragStart': () => void;
	'column.dragEnd': () => void;
};

export const deckGlobalEvents = new EventEmitter<DeckEvents>();

// 列の種類の一覧。保存する形の型 (ColumnType) は preferences/def.ts が持ち、ここで過不足なく列挙する。
export const columnTypes = [
	'main',
	'widgets',
	'notifications',
	'tl',
	'antenna',
	'list',
	'channel',
	'clip',
	'mentions',
	'direct',
	'roleTimeline',
	'chat',
] as const satisfies readonly ColumnType[];

// ColumnType のうち columnTypes に無いものがあれば、ここで型エラーになる。
const _allColumnTypesListed: Exclude<ColumnType, (typeof columnTypes)[number]> extends never ? true : never = true;

const _currentProfile = prefer['deck.profiles'].find((p) => p.name === prefer['deck.profile']);
const __currentProfile = _currentProfile ? deepClone(_currentProfile) : null;
export const columns = ref(__currentProfile ? __currentProfile.columns : []);
export const layout = ref(__currentProfile ? __currentProfile.layout : []);

if (prefer['deck.profile'] == null) {
	addProfile('Main');
}

function saveCurrentDeckProfile(): void {
	const currentProfile = prefer['deck.profiles'].find((p) => p.name === prefer['deck.profile']);
	if (currentProfile == null) {
		return;
	}

	const newProfile = deepClone(currentProfile);
	newProfile.columns = columns.value;
	newProfile.layout = layout.value;

	const newProfiles = prefer['deck.profiles'].filter((p) => p.name !== prefer['deck.profile']);
	newProfiles.push(newProfile);
	prefer.commit('deck.profiles', newProfiles);
}

function switchProfile(profile: DeckProfile) {
	prefer.commit('deck.profile', profile.name);
	const currentProfile = deepClone(profile);
	columns.value = currentProfile.columns;
	layout.value = currentProfile.layout;
	saveCurrentDeckProfile();
}

function addProfile(name: string) {
	if (name.trim() === '') {
		return;
	}
	if (prefer['deck.profiles'].some((p) => p.name === name)) {
		return;
	}

	const newProfile: DeckProfile = {
		id: genId(),
		name,
		columns: [],
		layout: [],
	};
	prefer.commit('deck.profiles', [...prefer['deck.profiles'], newProfile]);
	switchProfile(newProfile);
}

function createFirstProfile() {
	addProfile('Main');
}

export function deleteProfile(name: string): void {
	const newProfiles = prefer['deck.profiles'].filter((p) => p.name !== name);
	prefer.commit('deck.profiles', newProfiles);

	if (prefer['deck.profiles'].length === 0) {
		createFirstProfile();
	} else {
		const firstProfile = prefer['deck.profiles'][0];
		if (firstProfile != null) {
			switchProfile(firstProfile);
		}
	}
}

export function addColumn(column: Column) {
	if (column.name === undefined) {
		column.name = null;
	}
	columns.value.push(column);
	layout.value.push([column.id]);
	saveCurrentDeckProfile();
}

export function removeColumn(id: Column['id']) {
	columns.value = columns.value.filter((c) => c.id !== id);
	layout.value = layout.value.map((ids) => ids.filter((_id) => _id !== id)).filter((ids) => ids.length > 0);
	saveCurrentDeckProfile();
}

export function swapColumn(a: Column['id'], b: Column['id']) {
	const aX = layout.value.findIndex((ids) => ids.includes(a));
	const bX = layout.value.findIndex((ids) => ids.includes(b));
	const aRow = layout.value[aX];
	const bRow = layout.value[bX];
	if (aRow == null || bRow == null) {
		return;
	}
	const aY = aRow.findIndex((id) => id === a);
	const bY = bRow.findIndex((id) => id === b);
	if (aY === -1 || bY === -1) {
		return;
	}
	const newLayout = deepClone(layout.value);
	const newARow = newLayout[aX];
	const newBRow = newLayout[bX];
	if (newARow == null || newBRow == null) {
		return;
	}
	newARow[aY] = b;
	newBRow[bY] = a;
	layout.value = newLayout;
	saveCurrentDeckProfile();
}

export function swapLeftColumn(id: Column['id']) {
	const newLayout = deepClone(layout.value);
	layout.value.some((ids, i) => {
		if (ids.includes(id)) {
			const left = layout.value[i - 1];
			const current = layout.value[i];
			if (left && current) {
				newLayout[i - 1] = current;
				newLayout[i] = left;
				layout.value = newLayout;
			}
			return true;
		}
		return false;
	});
	saveCurrentDeckProfile();
}

export function swapRightColumn(id: Column['id']) {
	const newLayout = deepClone(layout.value);
	layout.value.some((ids, i) => {
		if (ids.includes(id)) {
			const right = layout.value[i + 1];
			const current = layout.value[i];
			if (right && current) {
				newLayout[i + 1] = current;
				newLayout[i] = right;
				layout.value = newLayout;
			}
			return true;
		}
		return false;
	});
	saveCurrentDeckProfile();
}

export function swapUpColumn(id: Column['id']) {
	const newLayout = deepClone(layout.value);
	const idsIndex = layout.value.findIndex((ids) => ids.includes(id));
	const sourceIds = layout.value[idsIndex];
	if (sourceIds == null) {
		return;
	}
	const ids = deepClone(sourceIds);
	ids.some((x, i) => {
		if (x === id) {
			const up = ids[i - 1];
			if (up) {
				ids[i - 1] = id;
				ids[i] = up;

				newLayout[idsIndex] = ids;
				layout.value = newLayout;
			}
			return true;
		}
		return false;
	});
	saveCurrentDeckProfile();
}

export function swapDownColumn(id: Column['id']) {
	const newLayout = deepClone(layout.value);
	const idsIndex = layout.value.findIndex((ids) => ids.includes(id));
	const sourceIds = layout.value[idsIndex];
	if (sourceIds == null) {
		return;
	}
	const ids = deepClone(sourceIds);
	ids.some((x, i) => {
		if (x === id) {
			const down = ids[i + 1];
			if (down) {
				ids[i + 1] = id;
				ids[i] = down;

				newLayout[idsIndex] = ids;
				layout.value = newLayout;
			}
			return true;
		}
		return false;
	});
	saveCurrentDeckProfile();
}

export function stackLeftColumn(id: Column['id']) {
	let newLayout = deepClone(layout.value);
	const i = layout.value.findIndex((ids) => ids.includes(id));
	if (i <= 0) {
		return;
	}
	newLayout = newLayout.map((ids) => ids.filter((_id) => _id !== id));
	const left = newLayout[i - 1];
	if (left == null) {
		return;
	}
	left.push(id);
	newLayout = newLayout.filter((ids) => ids.length > 0);
	layout.value = newLayout;
	saveCurrentDeckProfile();
}

export function popRightColumn(id: Column['id']) {
	let newLayout = deepClone(layout.value);
	const i = layout.value.findIndex((ids) => ids.includes(id));
	const affected = newLayout[i];
	if (affected == null) {
		return;
	}
	newLayout = newLayout.map((ids) => ids.filter((_id) => _id !== id));
	newLayout.splice(i + 1, 0, [id]);
	newLayout = newLayout.filter((ids) => ids.length > 0);
	layout.value = newLayout;

	const newColumns = deepClone(columns.value);
	for (const column of newColumns) {
		if (affected.includes(column.id)) {
			column.active = true;
		}
	}
	columns.value = newColumns;

	saveCurrentDeckProfile();
}

export function addColumnWidget(id: Column['id'], widget: StoredWidget) {
	const newColumns = deepClone(columns.value);
	const columnIndex = columns.value.findIndex((c) => c.id === id);
	const column = newColumns[columnIndex];
	if (column == null) {
		return;
	}
	if (column.widgets == null) {
		column.widgets = [];
	}
	column.widgets.unshift(widget);
	newColumns[columnIndex] = column;
	columns.value = newColumns;
	saveCurrentDeckProfile();
}

export function removeColumnWidget(id: Column['id'], widget: StoredWidget) {
	const newColumns = deepClone(columns.value);
	const columnIndex = columns.value.findIndex((c) => c.id === id);
	const column = newColumns[columnIndex];
	if (column == null) {
		return;
	}
	if (column.widgets == null) {
		column.widgets = [];
	}
	column.widgets = column.widgets.filter((w) => w.id !== widget.id);
	newColumns[columnIndex] = column;
	columns.value = newColumns;
	saveCurrentDeckProfile();
}

export function setColumnWidgets(id: Column['id'], widgets: StoredWidget[]) {
	const newColumns = deepClone(columns.value);
	const columnIndex = columns.value.findIndex((c) => c.id === id);
	const column = newColumns[columnIndex];
	if (column == null) {
		return;
	}
	column.widgets = widgets;
	newColumns[columnIndex] = column;
	columns.value = newColumns;
	saveCurrentDeckProfile();
}

export function updateColumnWidget(id: Column['id'], widgetId: string, widgetData: any) {
	const newColumns = deepClone(columns.value);
	const columnIndex = columns.value.findIndex((c) => c.id === id);
	const column = newColumns[columnIndex];
	if (column == null) {
		return;
	}
	if (column.widgets == null) {
		column.widgets = [];
	}
	column.widgets = column.widgets.map((w) =>
		w.id === widgetId
			? {
					...w,
					data: widgetData,
				}
			: w,
	);
	newColumns[columnIndex] = column;
	columns.value = newColumns;
	saveCurrentDeckProfile();
}

export function updateColumn(id: Column['id'], column: Partial<Column>) {
	const newColumns = deepClone(columns.value);
	const columnIndex = columns.value.findIndex((c) => c.id === id);
	const currentColumn = newColumns[columnIndex];
	if (currentColumn == null) {
		return;
	}
	for (const [k, v] of Object.entries(column)) {
		(currentColumn[k as keyof typeof column] as any) = v;
	}
	newColumns[columnIndex] = currentColumn;
	columns.value = newColumns;
	saveCurrentDeckProfile();
}

export function switchProfileMenu(ev: PointerEvent) {
	const items: MenuItem[] = prefer['deck.profile']
		? [
				{
					text: prefer['deck.profile'],
					active: true,
					action: () => {},
				},
			]
		: [];

	const profiles = prefer['deck.profiles'];

	items.push(
		...profiles
			.filter((p) => p.name !== prefer['deck.profile'])
			.map((p) => ({
				text: p.name,
				action: () => {
					switchProfile(p);
				},
			})),
		{ type: 'divider' as const },
		{
			text: i18n.ts._deck.newProfile,
			icon: 'ti ti-plus',
			action: async () => {
				const { canceled, result: name } = await os.inputText({
					title: i18n.ts._deck.profile,
					minLength: 1,
				});

				if (canceled || name == null || name.trim() === '') {
					return;
				}

				addProfile(name);
			},
		},
	);

	os.popupMenu(items, ev.currentTarget ?? ev.target);
}
