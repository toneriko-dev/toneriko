/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { promises as fsp } from 'node:fs';
import { resolve } from 'node:path';
import { languages } from 'i18n/const';
import type { Manifest } from 'vite';
import type { Config } from '@/config.js';
import { packMetaDetailed } from '@/core/meta/meta-entity-packer.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { htmlSafeJsonStringify } from '@/misc/json-stringify-html-safe.js';
import type { MiMeta } from '@/models/Meta.js';
import type { CommonData, ViteFiles } from './views/common.js';

export type ClientCommonDataDependencies = {
	config: Config;
	meta: MiMeta;
	db: MiDrizzleDatabase;
};

type ClientAssets = Pick<
	CommonData,
	| 'frontendViteFiles'
	| 'frontendBootloaderJs'
	| 'frontendBootloaderCss'
	| 'frontendEmbedViteFiles'
	| 'frontendEmbedBootloaderJs'
	| 'frontendEmbedBootloaderCss'
>;

export function collectViteAssetFiles(manifest: Manifest): ViteFiles {
	const entryFile = Object.values(manifest).find((chunk) => chunk.isEntry);
	if (!entryFile) {
		return {
			entryJs: null,
			css: [],
			modulePreloads: [],
		};
	}

	const seenChunkIds = new Set<string>();
	const cssFiles = new Set<string>();
	const modulePreloads = new Set<string>();

	if (entryFile.css) {
		entryFile.css.forEach((css) => cssFiles.add(css));
	}

	if (entryFile.imports != null && Array.isArray(entryFile.imports)) {
		// ブラウザによる依存の再帰的な先読みを前提にせず、静的 import を奥まで modulepreload に含める。
		// 直下だけの先読みでは依存の発見ごとに往復待ちが増える (往復が遅い回線ほど、段数ぶんだけ初回表示が遅れる)。
		function collectImports(imports: string[]) {
			for (const importId of imports) {
				if (seenChunkIds.has(importId)) {
					continue;
				}
				seenChunkIds.add(importId);

				const importedChunk = manifest[importId];
				if (!importedChunk) {
					continue;
				}

				if (importedChunk.css) {
					importedChunk.css.forEach((css) => cssFiles.add(css));
				}

				if (importedChunk.imports != null && Array.isArray(importedChunk.imports)) {
					collectImports(importedChunk.imports);
				}

				modulePreloads.add(importedChunk.file);
			}
		}

		collectImports(entryFile.imports);
	}

	return {
		entryJs: entryFile.file,
		css: Array.from(cssFiles),
		modulePreloads: Array.from(modulePreloads),
	};
}

async function readFrontendAssets(config: Config): Promise<ClientAssets> {
	const frontendViteBuilt = resolve(config.runtime.rootDir, 'built/_frontend_vite_');
	const frontendEmbedViteBuilt = resolve(config.runtime.rootDir, 'built/_frontend_embed_vite_');
	const [bootJs, bootCss, embedBootJs, embedBootCss] = await Promise.all([
		fsp.readFile(resolve(frontendViteBuilt, 'loader/boot.js'), 'utf-8').catch(() => null),
		fsp.readFile(resolve(frontendViteBuilt, 'loader/style.css'), 'utf-8').catch(() => null),
		fsp.readFile(resolve(frontendEmbedViteBuilt, 'loader/boot.js'), 'utf-8').catch(() => null),
		fsp.readFile(resolve(frontendEmbedViteBuilt, 'loader/style.css'), 'utf-8').catch(() => null),
	]);

	let frontendViteFiles: ViteFiles | null = null;
	if (config.runtime.frontendManifestExists) {
		const manifestContent = await fsp.readFile(resolve(frontendViteBuilt, 'manifest.json'), 'utf-8').catch(() => null);
		frontendViteFiles = manifestContent ? collectViteAssetFiles(JSON.parse(manifestContent)) : null;
	}

	let frontendEmbedViteFiles: ViteFiles | null = null;
	if (config.runtime.frontendEmbedManifestExists) {
		const manifestContent = await fsp
			.readFile(resolve(frontendEmbedViteBuilt, 'manifest.json'), 'utf-8')
			.catch(() => null);
		frontendEmbedViteFiles = manifestContent ? collectViteAssetFiles(JSON.parse(manifestContent)) : null;
	}

	return {
		frontendViteFiles,
		frontendBootloaderJs: bootJs,
		frontendBootloaderCss: bootCss,
		frontendEmbedViteFiles,
		frontendEmbedBootloaderJs: embedBootJs,
		frontendEmbedBootloaderCss: embedBootCss,
	};
}

export function createClientCommonDataLoader(deps: ClientCommonDataDependencies): () => Promise<CommonData> {
	// 読み込みの Promise を共有し、読み込み中に来た要求も完了を待つ。失敗は残さず、次の要求で読み直す。
	let assetsPromise: Promise<ClientAssets> | undefined;
	const loadAssets = (): Promise<ClientAssets> =>
		(assetsPromise ??= readFrontendAssets(deps.config).catch((error: unknown) => {
			assetsPromise = undefined;
			throw error;
		}));

	return async () => {
		const assets = await loadAssets();

		return {
			version: deps.config.runtime.version,
			config: deps.config,
			langs: [...languages],
			instanceName: deps.meta.name ?? 'Toneriko',
			icon: deps.meta.iconUrl,
			appleTouchIcon: deps.meta.app512IconUrl,
			themeColor: deps.meta.themeColor,
			// 設定された画像だけを先読みする。未設定ではクライアントも画像を出さないので、外部のデフォルト画像
			// (3 枚 73 KB) を先読みしても使われず、起動に要る読み込みと帯域を取り合うだけになる。
			serverErrorImageUrl: deps.meta.serverErrorImageUrl,
			infoImageUrl: deps.meta.infoImageUrl,
			notFoundImageUrl: deps.meta.notFoundImageUrl,
			instanceUrl: deps.config.instance.url,
			metaJson: htmlSafeJsonStringify(
				await packMetaDetailed(
					{
						config: deps.config,
						meta: deps.meta,
						db: deps.db,
					},
					deps.meta,
				),
			),
			now: Date.now(),
			federationEnabled: deps.meta.federation !== 'none',
			...assets,
		};
	};
}
