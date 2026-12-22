/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { MAX_PAGE_BLOCK_DEPTH, MAX_PAGE_BLOCKS } from '@/const.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { MiPageContentBlock } from '@/models/Page.js';

export type PageContentCheckResult = 'ok' | 'invalid' | 'too-many-blocks';

/** 保存する前の本文が、ブロックの件数と深さの上限に収まっているかを調べる。 */
export function checkPageContent(content: unknown[]): PageContentCheckResult {
	let count = 0;

	const walk = (blocks: unknown[], depth: number): PageContentCheckResult => {
		if (depth > MAX_PAGE_BLOCK_DEPTH) {
			return 'too-many-blocks';
		}
		for (const block of blocks) {
			count++;
			if (count > MAX_PAGE_BLOCKS) {
				return 'too-many-blocks';
			}
			if (typeof block !== 'object' || block === null || Array.isArray(block)) {
				return 'invalid';
			}
			// 最も深い位置にセクションを置くと、見出しが h7 になる。
			if ('type' in block && block.type === 'section' && depth >= MAX_PAGE_BLOCK_DEPTH) {
				return 'too-many-blocks';
			}
			if (!('children' in block) || block.children == null) {
				continue;
			}
			if (!Array.isArray(block.children)) {
				return 'invalid';
			}
			const result = walk(block.children, depth + 1);
			if (result !== 'ok') {
				return result;
			}
		}
		return 'ok';
	};

	return walk(content, 1);
}

/**
 * 表示のために本文をたどり、画像のファイル ID (重複なし、出現順) と、旧形式の入力ブロックを集める。
 * DB には上限を超える本文や形の崩れた本文も入りうるので、上限に達したら打ち切り、truncated を立てる。
 */
export function scanPageContent(content: unknown): {
	attachedFileIds: MiDriveFile['id'][];
	legacyInputs: MiPageContentBlock[];
	truncated: boolean;
} {
	const attachedFileIds = new Set<MiDriveFile['id']>();
	const legacyInputs: MiPageContentBlock[] = [];
	let visited = 0;
	let truncated = false;

	const walk = (blocks: unknown, depth: number): void => {
		if (!Array.isArray(blocks) || blocks.length === 0) {
			return;
		}
		if (depth > MAX_PAGE_BLOCK_DEPTH) {
			truncated = true;
			return;
		}
		for (const value of blocks) {
			if (visited >= MAX_PAGE_BLOCKS) {
				truncated = true;
				return;
			}
			visited++;
			if (typeof value !== 'object' || value === null) {
				continue;
			}
			const block = value as MiPageContentBlock;
			if (block.type === 'image' && typeof block.fileId === 'string' && block.fileId !== '') {
				attachedFileIds.add(block.fileId);
			}
			if (block.type === 'input' && (block.inputType === 'text' || block.inputType === 'number')) {
				legacyInputs.push(block);
			}
			walk(block.children, depth + 1);
		}
	};
	walk(content, 1);

	return { attachedFileIds: [...attachedFileIds], legacyInputs, truncated };
}
