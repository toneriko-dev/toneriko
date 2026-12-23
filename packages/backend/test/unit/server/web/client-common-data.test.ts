/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { promises as fsp } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Manifest } from 'vite';
import { loadConfig } from '@/config.js';
import { createRuntimeDependencies } from '@/runtime-dependencies.js';
import type { RuntimeDependencies } from '@/runtime-dependencies.js';
import { collectViteAssetFiles, createClientCommonDataLoader } from '@/server/web/client-common-data.js';

describe('collectViteAssetFiles', () => {
	test('入口が静的に import するチャンクを奥まで先読みに入れ、動的 import は入れない', () => {
		const manifest: Manifest = {
			'src/boot/entry.ts': {
				file: 'boot.js',
				src: 'src/boot/entry.ts',
				isEntry: true,
				imports: ['_a.js', '_b.js'],
				css: ['boot.css'],
				dynamicImports: ['src/lazy.ts'],
			},
			'_a.js': { file: 'a.js', imports: ['_c.js'] },
			'_b.js': { file: 'b.js', imports: ['_missing.js', '_c.js', '_d.js'], css: ['b.css'] },
			'_c.js': { file: 'c.js', imports: ['_a.js'] },
			'_d.js': { file: 'd.js' },
			'src/lazy.ts': { file: 'lazy.js', src: 'src/lazy.ts', isDynamicEntry: true },
		};

		const files = collectViteAssetFiles(manifest);

		expect(files.entryJs).toBe('boot.js');
		expect([...files.modulePreloads].sort()).toEqual(['a.js', 'b.js', 'c.js', 'd.js']);
		expect([...files.css].sort()).toEqual(['b.css', 'boot.css']);
	});
});

describe('createClientCommonDataLoader', () => {
	let runtime: RuntimeDependencies;
	let rootDir: string;
	const manifest = JSON.stringify({ 'src/boot/entry.ts': { file: 'boot.js', isEntry: true } });

	async function writeAssets(directory: string): Promise<void> {
		await mkdir(join(rootDir, 'built', directory, 'loader'), { recursive: true });
		await writeFile(join(rootDir, 'built', directory, 'loader/boot.js'), `${directory} js`);
		await writeFile(join(rootDir, 'built', directory, 'loader/style.css'), `${directory} css`);
		await writeFile(join(rootDir, 'built', directory, 'manifest.json'), manifest);
	}

	function createLoader() {
		const config = loadConfig();
		return createClientCommonDataLoader({
			config: {
				...config,
				runtime: { ...config.runtime, rootDir, frontendManifestExists: true, frontendEmbedManifestExists: true },
			},
			db: runtime.db,
			meta: runtime.meta,
		});
	}

	beforeAll(async () => {
		runtime = await createRuntimeDependencies(loadConfig());
	});

	afterAll(async () => {
		await runtime.dispose();
	});

	beforeEach(async () => {
		rootDir = await mkdtemp(join(tmpdir(), 'toneriko-client-assets-'));
		await writeAssets('_frontend_vite_');
		await writeAssets('_frontend_embed_vite_');
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	const prepared = {
		frontendViteFiles: { entryJs: 'boot.js', css: [], modulePreloads: [] },
		frontendBootloaderJs: '_frontend_vite_ js',
		frontendBootloaderCss: '_frontend_vite_ css',
		frontendEmbedViteFiles: { entryJs: 'boot.js', css: [], modulePreloads: [] },
		frontendEmbedBootloaderJs: '_frontend_embed_vite_ js',
		frontendEmbedBootloaderCss: '_frontend_embed_vite_ css',
	};

	test('最初の読み込みの途中に来た要求にも、読み込み済みのファイルを返す', async () => {
		const release = Promise.withResolvers<void>();
		const readFile = fsp.readFile.bind(fsp);
		const read = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: Parameters<typeof fsp.readFile>) => {
			await release.promise;
			return await readFile(...args);
		}) as typeof fsp.readFile);
		const load = createLoader();

		const first = load();
		const second = load();
		// 読み込みを待たない実装なら、ここで準備の途中のデータを返し終える。
		await Promise.race([second, delay(500)]);
		release.resolve();

		expect(await first).toMatchObject(prepared);
		expect(await second).toMatchObject(prepared);
		// 2 組の boot.js・style.css・manifest.json を 1 回ずつ読む。
		expect(read.mock.calls.filter(([path]) => String(path).startsWith(rootDir))).toHaveLength(6);
	});

	test('読み込みに失敗した後の要求は、読み直したファイルを返す', async () => {
		const path = join(rootDir, 'built/_frontend_vite_/manifest.json');
		await writeFile(path, '{');
		const load = createLoader();
		await expect(load()).rejects.toThrow();

		await writeFile(path, manifest);

		await expect(load()).resolves.toMatchObject(prepared);
	});
});
