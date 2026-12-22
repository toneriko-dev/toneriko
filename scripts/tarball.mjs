/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { create } from 'tar';
import meta from '../package.json' with { type: 'json' };

const cwd = fileURLToPath(new URL('..', import.meta.url));
const execFileAsync = promisify(execFile);

export async function listTrackedFiles(repositoryRoot = cwd) {
	const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
		cwd: repositoryRoot,
		encoding: 'buffer',
		maxBuffer: 32 * 1024 * 1024,
	});

	return stdout.toString().split('\0').filter(Boolean);
}

export async function writeTarball(repositoryRoot, outputPath) {
	const trackedFiles = await listTrackedFiles(repositoryRoot);

	await mkdir(dirname(outputPath), { recursive: true });
	// strict でないと、作業ツリーに無い追跡ファイルは警告だけで飛ばされ、欠けた tarball が成功扱いになる。
	await create({ cwd: repositoryRoot, file: outputPath, gzip: true, strict: true }, trackedFiles);
}

export async function buildTarball() {
	await writeTarball(cwd, resolve(cwd, 'built', 'tarball', `misskey-${meta.version}.tar.gz`));
}
