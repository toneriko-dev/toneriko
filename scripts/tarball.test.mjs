/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { list } from 'tar';
import { listTrackedFiles, writeTarball } from './tarball.mjs';

test('listTrackedFiles excludes untracked secrets', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'misskey-tarball-'));

	try {
		execFileSync('git', ['init', '--quiet'], { cwd: directory });
		await writeFile(join(directory, 'tracked.txt'), 'public');
		await writeFile(join(directory, '.env'), 'SECRET=do-not-package');
		execFileSync('git', ['add', 'tracked.txt'], { cwd: directory });

		assert.deepEqual(await listTrackedFiles(directory), ['tracked.txt']);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('writeTarball archives the content of tracked files only', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'misskey-tarball-'));

	try {
		const repository = join(directory, 'repository');
		const output = join(directory, 'built', 'source.tar.gz');
		await mkdir(join(repository, 'nested'), { recursive: true });
		execFileSync('git', ['init', '--quiet'], { cwd: repository });
		await writeFile(join(repository, 'tracked.txt'), 'public');
		await writeFile(join(repository, 'nested', 'file.txt'), 'nested');
		await writeFile(join(repository, '.env'), 'SECRET=do-not-package');
		execFileSync('git', ['add', 'tracked.txt', 'nested/file.txt'], { cwd: repository });

		await writeTarball(repository, output);

		const sizes = {};
		await list({
			file: output,
			onEntry: (entry) => {
				sizes[entry.path] = entry.size;
			},
		});
		assert.deepEqual(sizes, { 'nested/file.txt': 6, 'tracked.txt': 6 });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test('writeTarball fails when a tracked file is missing', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'misskey-tarball-'));

	try {
		execFileSync('git', ['init', '--quiet'], { cwd: directory });
		await writeFile(join(directory, 'removed.txt'), 'public');
		execFileSync('git', ['add', 'removed.txt'], { cwd: directory });
		await rm(join(directory, 'removed.txt'));

		await assert.rejects(writeTarball(directory, join(directory, 'source.tar.gz')), { code: 'ENOENT' });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
