/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as createTempModule from '@/misc/create-temp.js';
import { readMultipartUpload } from '@/server/rest/drive/multipart-upload.js';

const BOUNDARY = 'test-boundary';
const MAX_FILE_SIZE = 4 * 1024 * 1024;

const allow = async () => {};

type Part = { name: string; value: string; filename?: string };

const file: Part = { name: 'file', value: 'file body', filename: 'a.bin' };

function encode(parts: Part[], end = true): Buffer {
	const chunks = parts.map(
		({ name, value, filename }) =>
			`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"${filename == null ? '' : `; filename="${filename}"`}\r\n\r\n${value}\r\n`,
	);
	return Buffer.from(chunks.join('') + (end ? `--${BOUNDARY}--\r\n` : ''));
}

function toRequest(body: Uint8Array | ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
	return new Request('http://localhost/', {
		method: 'POST',
		headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}`, ...headers },
		body,
		duplex: 'half',
	} as RequestInit & { duplex: 'half' });
}

/** 本文を size バイトずつ流す。長さが先に分からない本文 (chunked) と同じ形になる。 */
function streamOf(body: Uint8Array, size: number): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream({
		pull(controller) {
			if (offset >= body.length) {
				controller.close();
				return;
			}
			controller.enqueue(body.slice(offset, offset + size));
			offset += size;
		},
	});
}

describe('readMultipartUpload', () => {
	let tempDirs: string[];

	beforeEach(() => {
		tempDirs = [];
		const createTemp = createTempModule.createTemp;
		vi.spyOn(createTempModule, 'createTemp').mockImplementation(async () => {
			const created = await createTemp();
			tempDirs.push(dirname(created[0]));
			return created;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const expectNoTempLeft = () => {
		expect(tempDirs.filter((dir) => existsSync(dir))).toStrictEqual([]);
	};

	test.each([1, 7, 64 * 1024])('%i バイトずつ届く本文を読み、項目の前後どちらも受け取る', async (size) => {
		const body = encode([
			{ name: 'i', value: 'token' },
			{ ...file, filename: '写真.png', value: '本文\r\n--test' },
			{ name: 'name', value: '名前' },
			{ name: 'comment', value: '' },
		]);
		const result = await readMultipartUpload(toRequest(streamOf(body, size)), MAX_FILE_SIZE, allow);

		expect(result).toMatchObject({
			status: 'ok',
			file: { name: '写真.png' },
			fields: { i: 'token', name: '名前', comment: '' },
		});
		if (result.status !== 'ok') {
			return;
		}
		expect(await fs.readFile(result.file.path, 'utf8')).toBe('本文\r\n--test');
		await result.cleanup();
		expectNoTempLeft();
	});

	test('標準の FormData が作る本文から、同じ名前と中身を読む', async () => {
		const form = new FormData();
		form.append('file', new Blob([new Uint8Array(MAX_FILE_SIZE).fill(7)]), 'a b+%20;"c".png');
		form.append('name', 'x\ny');
		const expected = await new Response(form).formData();
		const result = await readMultipartUpload(
			new Request('http://localhost/', { method: 'POST', body: form }),
			MAX_FILE_SIZE,
			allow,
		);

		expect(result.status).toBe('ok');
		if (result.status !== 'ok') {
			return;
		}
		expect(result.file.name).toBe((expected.get('file') as File).name);
		expect(result.fields).toStrictEqual({ name: expected.get('name') });
		expect((await fs.stat(result.file.path)).size).toBe(MAX_FILE_SIZE);
		await result.cleanup();
	});

	test.each<[string, Part[]]>([
		['ファイルの前の長い項目', [{ name: 'comment', value: 'x'.repeat(16 * 1024 + 1) }, file]],
		['ファイルの後の長い項目', [file, { name: 'comment', value: 'x'.repeat(16 * 1024 + 1) }]],
		['ファイルの前の多すぎる項目', [...Array.from({ length: 17 }, (_, i) => ({ name: `f${i}`, value: 'x' })), file]],
		['ファイルの後の多すぎる項目', [file, ...Array.from({ length: 17 }, (_, i) => ({ name: `f${i}`, value: 'x' }))]],
		['2 つのファイル', [file, { ...file, name: 'file2' }]],
		['上限より大きいファイル', [{ ...file, value: 'x'.repeat(MAX_FILE_SIZE + 1) }]],
		['上限より大きい、使わない部分', [{ ...file, name: 'other', value: 'x'.repeat(MAX_FILE_SIZE + 2 * 1024 * 1024) }]],
	])('%s を拒否し、一時ファイルを残さない', async (_, parts) => {
		const result = await readMultipartUpload(toRequest(streamOf(encode(parts), 64 * 1024)), MAX_FILE_SIZE, allow);
		expect(result).toStrictEqual({ status: 'too-large' });
		expectNoTempLeft();
	});

	test.each([1, 64 * 1024])(
		'ファイルより前の項目だけを渡して許可を求め、断られたら何も書き出さない (%i バイトずつ)',
		async (size) => {
			const body = encode([{ name: 'name', value: 'a' }, file, { name: 'i', value: 'token' }]);
			const seen: Record<string, unknown>[] = [];
			const denied = readMultipartUpload(toRequest(streamOf(body, size)), MAX_FILE_SIZE, async (fields) => {
				seen.push({ ...fields });
				// 残りの本文が先に届いても、渡した項目は変わらない。
				await new Promise((resolve) => setTimeout(resolve, 20));
				seen.push({ ...fields });
				throw new Error('denied');
			});
			await expect(denied).rejects.toThrow('denied');
			expect(seen).toStrictEqual([{ name: 'a' }, { name: 'a' }]);
			expect(tempDirs).toStrictEqual([]);
		},
	);

	test('断られたら、ファイルの残りを読まない', async () => {
		let sent = 0;
		const chunk = new Uint8Array(64 * 1024);
		const endless = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encode([file], false).subarray(0, -2));
			},
			pull(controller) {
				sent += chunk.length;
				controller.enqueue(chunk);
			},
		});
		const denied = readMultipartUpload(toRequest(endless), MAX_FILE_SIZE, async () => {
			throw new Error('denied');
		});
		await expect(denied).rejects.toThrow('denied');
		expect(sent).toBeLessThan(MAX_FILE_SIZE / 2);
	});

	test('大きすぎる本文は、残りを読まずに打ち切る', async () => {
		let sent = 0;
		const chunk = new Uint8Array(64 * 1024);
		const endless = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encode([file], false).subarray(0, -2));
			},
			pull(controller) {
				sent += chunk.length;
				if (sent > MAX_FILE_SIZE * 8) {
					controller.close();
					return;
				}
				controller.enqueue(chunk);
			},
		});
		expect(await readMultipartUpload(toRequest(endless), MAX_FILE_SIZE, allow)).toStrictEqual({ status: 'too-large' });
		expect(sent).toBeLessThan(MAX_FILE_SIZE * 2);
		expectNoTempLeft();
	});

	test.each<[string, Uint8Array, Record<string, string>]>([
		['ファイルが無い', encode([{ name: 'i', value: 'token' }]), {}],
		['ファイルの名前が違う', encode([{ ...file, name: 'other' }]), {}],
		['ファイルの途中で終わる', encode([file], false).subarray(0, -4), {}],
		['項目の途中で終わる', encode([file, { name: 'name', value: 'a' }], false).subarray(0, -2), {}],
		['空の本文', new Uint8Array(0), {}],
		['境界文字列が無い', encode([file]), { 'content-type': 'multipart/form-data' }],
		['multipart ではない', Buffer.from('{}'), { 'content-type': 'application/json' }],
	])('%s 本文を拒否し、一時ファイルを残さない', async (_, body, headers) => {
		const result = await readMultipartUpload(toRequest(body, headers), MAX_FILE_SIZE, allow);
		expect(result).toStrictEqual({ status: 'missing-file' });
		expectNoTempLeft();
	});

	test('受信の途中で接続が切れたらエラーにし、一時ファイルを残さない', async () => {
		let pulls = 0;
		const broken = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls++ === 0) {
					controller.enqueue(encode([file], false));
				} else {
					controller.error(new Error('connection lost'));
				}
			},
		});
		await expect(readMultipartUpload(toRequest(broken), MAX_FILE_SIZE, allow)).rejects.toThrow('connection lost');
		expectNoTempLeft();
	});

	test('一時ファイルへ書き出せなければ、残りを読まずにエラーにする', async () => {
		const dir = await fs.mkdtemp('multipart-test-');
		// ディレクトリは書き込み用に開けない。
		vi.mocked(createTempModule.createTemp).mockResolvedValue([`${dir}/file`, () => {}]);
		await fs.mkdir(`${dir}/file`);
		const body = encode([{ ...file, value: 'x'.repeat(MAX_FILE_SIZE - 1) }]);
		await expect(readMultipartUpload(toRequest(streamOf(body, 64 * 1024)), MAX_FILE_SIZE, allow)).rejects.toThrow(
			'EISDIR',
		);
		expect(existsSync(dir)).toBe(false);
	});
});
