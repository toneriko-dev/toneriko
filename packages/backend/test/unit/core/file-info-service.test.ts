/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { beforeAll, describe, expect, test } from 'vitest';
import { createFileInfoService } from '@/core/drive/file-info-service.js';
import type { FileInfo, FileInfoService } from '@/core/drive/file-info-service.js';
import type { AiService } from '@/core/ai/ai-service.js';
import { createLoggerService } from '@/core/logger-service.js';
import { createTempDir } from '@/misc/create-temp.js';
import { runFfmpeg } from '@/misc/ffmpeg.js';

const _filename = fileURLToPath(import.meta.url);
const _dirname = dirname(_filename);
const resources = `${_dirname}/../../resources`;

describe('FileInfoService', () => {
	let fileInfoService: FileInfoService;
	const strip = (
		fileInfo: FileInfo,
		includeFileMetadata = false,
	): Omit<Partial<FileInfo>, 'warnings' | 'blurhash' | 'sensitive' | 'porn'> => {
		const fi: Partial<FileInfo> = fileInfo;
		delete fi.warnings;
		delete fi.sensitive;
		delete fi.blurhash;
		delete fi.porn;
		if (!includeFileMetadata) {
			delete fi.size;
			delete fi.md5;
		}

		return fi;
	};

	beforeAll(() => {
		const loggerService = createLoggerService();
		const aiService = {
			detectSensitive: async () => null,
			detectSensitiveMany: async (sources: Buffer[]) => sources.map(() => null),
		} as unknown as AiService;
		fileInfoService = createFileInfoService(aiService, loggerService);
	});

	test('Empty file', async () => {
		const path = `${resources}/emptyfile`;
		const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }), true);
		expect(info).toStrictEqual({
			size: 0,
			md5: 'd41d8cd98f00b204e9800998ecf8427e',
			type: {
				mime: 'application/octet-stream',
				ext: null,
			},
			width: undefined,
			height: undefined,
			orientation: undefined,
		});
	});

	describe('IMAGE', () => {
		test('Generic JPEG', async () => {
			const path = `${resources}/192.jpg`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }), true);
			expect(info).toStrictEqual({
				size: 5131,
				md5: '8c9ed0677dd2b8f9f7472c3af247e5e3',
				type: {
					mime: 'image/jpeg',
					ext: 'jpg',
				},
				width: 192,
				height: 192,
				orientation: undefined,
			});
		});

		test('Generic APNG', async () => {
			const path = `${resources}/anime.png`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'image/apng',
					ext: 'apng',
				},
				width: 256,
				height: 256,
				orientation: undefined,
			});
		});

		test('Generic AGIF', async () => {
			const path = `${resources}/anime.gif`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'image/gif',
					ext: 'gif',
				},
				width: 256,
				height: 256,
				orientation: undefined,
			});
		});

		test('PNG with alpha', async () => {
			const path = `${resources}/with-alpha.png`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'image/png',
					ext: 'png',
				},
				width: 256,
				height: 256,
				orientation: undefined,
			});
		});

		test('Generic SVG', async () => {
			const path = `${resources}/image.svg`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'image/svg+xml',
					ext: 'svg',
				},
				width: 256,
				height: 256,
				orientation: undefined,
			});
		});

		test('SVG with XML definition', async () => {
			// https://github.com/misskey-dev/misskey/issues/4413
			const path = `${resources}/with-xml-def.svg`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'image/svg+xml',
					ext: 'svg',
				},
				width: 256,
				height: 256,
				orientation: undefined,
			});
		});

		test('Dimension limit', async () => {
			const path = `${resources}/25000x25000.png`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'application/octet-stream', // 画像として扱わない
					ext: null,
				},
				width: 25_000,
				height: 25_000,
				orientation: undefined,
			});
		});

		test('Rotate JPEG', async () => {
			const path = `${resources}/rotate.jpg`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			expect(info).toStrictEqual({
				type: {
					mime: 'image/jpeg',
					ext: 'jpg',
				},
				width: 512,
				height: 256,
				orientation: 8,
			});
		});
	});

	describe('VIDEO', () => {
		test('動画の判定に、3 枚目以降の候補もフィボナッチ数の番号で選ぶ', async () => {
			const [directory, dispose] = await createTempDir();
			try {
				const path = join(directory, 'frames.avi');
				// 全フレームが I フレームで、輝度 (60 + 番号 * 12) から番号が分かる動画。輝度 16〜235 は画像では 0〜255 になる。
				await runFfmpeg([
					'-f',
					'lavfi',
					'-i',
					"color=gray:s=128x128:r=10:d=1.2,geq=lum='60+N*12':cb=128:cr=128",
					'-c:v',
					'mjpeg',
					'-q:v',
					'2',
					path,
				]);
				const selected: number[] = [];
				const service = createFileInfoService(
					{
						detectSensitive: async () => null,
						detectSensitiveMany: async (sources: Buffer[]) => {
							for (const source of sources) {
								const { channels } = await sharp(source).stats();
								const luminance = (channels[0]!.mean * 219) / 255 + 16;
								selected.push(Math.round(luminance / 12) - 5);
							}
							// 後半の候補だけをセンシティブと判定する。
							return selected.map((index) => [{ className: 'Porn', probability: index >= 2 ? 1 : 0 }]);
						},
					} as unknown as AiService,
					createLoggerService(),
				);

				const info = await service.fetchFileInfo(path, {
					skipSensitiveDetection: false,
					enableSensitiveMediaDetectionForVideos: true,
				});

				expect(selected).toEqual([0, 1, 2, 3, 5, 8]);
				expect(info.sensitive).toBe(true);
			} finally {
				dispose();
			}
		});
	});

	describe('AUDIO', () => {
		test('MP3', async () => {
			const path = `${resources}/kick_gaba7.mp3`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			delete info.width;
			delete info.height;
			delete info.orientation;
			expect(info).toStrictEqual({
				type: {
					mime: 'audio/mpeg',
					ext: 'mp3',
				},
			});
		});

		test('MPEG-4 AUDIO (M4A)', async () => {
			const path = `${resources}/kick_gaba7.m4a`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			delete info.width;
			delete info.height;
			delete info.orientation;
			expect(info).toStrictEqual({
				type: {
					mime: 'audio/mp4',
					ext: 'm4a',
				},
			});
		});

		test('WEBM AUDIO', async () => {
			const path = `${resources}/kick_gaba7.webm`;
			const info = strip(await fileInfoService.fetchFileInfo(path, { skipSensitiveDetection: true }));
			delete info.width;
			delete info.height;
			delete info.orientation;
			expect(info).toStrictEqual({
				type: {
					mime: 'audio/webm',
					ext: 'webm',
				},
			});
		});
	});
});
