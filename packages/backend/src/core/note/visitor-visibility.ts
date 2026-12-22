/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { MiMeta } from '@/models/entities.js';

export type VisitorVisibilityMeta = Pick<MiMeta, 'ugcVisibilityForVisitor'>;

/**
 * 未ログインの閲覧者に、`userHost` の利用者が作った内容を見せてよいか。SQL で絞る側は note-store.ts の
 * visitorNoteConditions が同じ条件を持つ。連合の配送・取得は閲覧者ではないので、この判定を通さない。
 */
export function isUgcVisibleToVisitor(meta: VisitorVisibilityMeta, userHost: string | null): boolean {
	return meta.ugcVisibilityForVisitor === 'all' || (meta.ugcVisibilityForVisitor === 'local' && userHost == null);
}

/** 未ログインの閲覧者に何も見せない設定か。投稿者のホストで分けず、ノートに付随する情報も含めて隠すときに使う。 */
export function isAllUgcHiddenFromVisitor(meta: VisitorVisibilityMeta): boolean {
	return meta.ugcVisibilityForVisitor === 'none';
}
