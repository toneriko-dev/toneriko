/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as fs from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { Busboy } from '@fastify/busboy';
import type { BusboyInstance } from '@fastify/busboy';
import { createTemp } from '@/misc/create-temp.js';

// ファイル欠如・サイズ超過は、API互換性のためエラーボディ無しの生ステータスとして呼び出し元へ返す。
export type MultipartResult =
	| { status: 'missing-file' }
	| { status: 'too-large' }
	| {
			status: 'ok';
			file: { name: string | null; path: string };
			cleanup: () => Promise<void>;
			fields: Record<string, unknown>;
	  };

// 項目は本文を読み終えるまでメモリに置く。認証の前に読むので、件数と大きさを小さく抑える。
const MAX_FIELDS = 16;
const MAX_FIELD_SIZE = 16 * 1024;

// ファイル以外 (項目、各部のヘッダー、境界文字列) に許す大きさ。
const MULTIPART_OVERHEAD = 1024 * 1024;

/**
 * multipart の本文を届いた順に読み、ファイルを一時ファイルへ書き出す。本文全体をメモリに溜めない。
 *
 * ファイルが現れたら、それより前に届いた項目を authorize へ渡す。authorize が終わるまでファイルは書き出さず、
 * reject したら残りを読まずに同じエラーで reject する。
 *
 * `status: 'ok'` のときは、呼び出し元が cleanup を呼んで一時ファイルを消す。それ以外では、戻る前にここで消す。
 */
export async function readMultipartUpload(
	request: Request,
	maxFileSize: number,
	authorize: (fields: Record<string, unknown>) => Promise<void>,
): Promise<MultipartResult> {
	const contentType = request.headers.get('content-type') ?? '';
	const maxBodySize = maxFileSize + MULTIPART_OVERHEAD;
	if (Number(request.headers.get('content-length') ?? 0) > maxBodySize) {
		return { status: 'too-large' };
	}
	if (request.body == null || !/^multipart\/form-data\s*;/i.test(contentType)) {
		return { status: 'missing-file' };
	}

	let parser: BusboyInstance;
	try {
		parser = new Busboy({
			headers: { 'content-type': contentType },
			preservePath: true,
			limits: {
				files: 1,
				fileSize: maxFileSize,
				fields: MAX_FIELDS,
				fieldSize: MAX_FIELD_SIZE,
				parts: MAX_FIELDS + 1,
			},
		});
	} catch {
		// 境界文字列が無い。
		return { status: 'missing-file' };
	}

	let path: string | null = null;
	// createTemp() の cleanup は production 以外で一時ファイルを残すため、環境によらずディレクトリごと消すものを使う。
	const cleanup = async (): Promise<void> => {
		if (path != null) {
			await rm(dirname(path), { recursive: true, force: true });
		}
	};

	const controller = new AbortController();
	const { signal } = controller;
	// 1 つの stream が止まると残りもエラーになるので、最初に起きたことだけを結果に使う。
	let failure: { status: 'missing-file' | 'too-large' } | { error: unknown } | null = null;
	const stop = (reason: NonNullable<typeof failure>): void => {
		failure ??= reason;
		controller.abort();
	};
	const reject = (status: 'missing-file' | 'too-large'): void => stop({ status });
	const fail = (error: unknown): void => stop({ error });

	const fields: Record<string, unknown> = {};
	let fileName: string | null = null;
	let fileWrite: Promise<void> | null = null;

	parser.on('partsLimit', () => reject('too-large'));
	parser.on('fieldsLimit', () => reject('too-large'));
	parser.on('filesLimit', () => reject('too-large'));
	parser.on('error', () => reject('missing-file'));
	parser.on('field', (name, value, nameTruncated, valueTruncated) => {
		if (nameTruncated || valueTruncated) {
			reject('too-large');
		} else if (name !== undefined) {
			fields[name] = value;
		}
	});
	parser.on('file', (name, stream, filename) => {
		if (name !== 'file') {
			stream.on('error', () => {});
			stream.resume();
			return;
		}
		fileName = filename || null;
		stream.on('limit', () => reject('too-large'));
		// 本文が途中で終わると、ファイルの stream だけがエラーになる。
		stream.on('error', () => reject('missing-file'));
		// 小さいファイルでは authorize の間に後ろの項目まで読み進むため、この時点の写しを渡す。
		const precedingFields = { ...fields };
		fileWrite = (async () => {
			await authorize(precedingFields);
			[path] = await createTemp();
			const output = fs.createWriteStream(path);
			output.on('error', fail);
			await pipeline(stream, output, { signal });
		})().catch(fail);
	});

	let received = 0;
	const limitBodySize = new Transform({
		transform(chunk: Uint8Array, _encoding, callback) {
			received += chunk.byteLength;
			if (received > maxBodySize) {
				reject('too-large');
				return;
			}
			callback(null, chunk);
		},
	});

	const source = Readable.fromWeb(request.body as NodeReadableStream);
	source.on('error', fail);
	await pipeline(source, limitBodySize, parser, { signal }).catch(fail);
	await fileWrite;

	// コールバックの中の代入は型の絞り込みに反映されないため、宣言した型へ戻す。
	const result = failure as { status: 'missing-file' | 'too-large' } | { error: unknown } | null;
	if (result != null || path == null) {
		await cleanup();
		if (result != null && 'error' in result) {
			throw result.error;
		}
		return { status: result?.status ?? 'missing-file' };
	}

	return { status: 'ok', file: { name: fileName, path }, cleanup, fields };
}
