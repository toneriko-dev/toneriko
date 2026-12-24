/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Hono } from 'hono';
import { assertCredential, authenticateApiToken } from '../auth/auth.js';
import type { Authenticated } from '../auth/auth.js';
import { applyEndpointGuards } from '../endpoint-guards.js';
import { endpointMetas } from '@/server/rest/endpoint-metas.js';
import { handleApiDriveFilesCreate } from '../drive/drive-file-upload.js';
import { readMultipartUpload } from '../drive/multipart-upload.js';
import { invalidParamError, payloadTooLargeError } from '../error.js';
import { jsonResponse, tokenFromRequest, getRequestIp, runApiEndpoint } from '../shell-helpers.js';
import type { ShellDependencies } from '../shell.js';

const driveFilesCreateMeta = endpointMetas['drive/files/create'].meta;

export function registerDriveRoutes(app: Hono, deps: ShellDependencies): void {
	app.post('/drive/files/create', async (c) => {
		return await runApiEndpoint(c, async () => {
			let auth: Authenticated | null = null;
			const parsed = await readMultipartUpload(
				c.req.raw,
				deps.config.limits.maximumFileSizeBytes,
				async (precedingFields) => {
					// 使えない認証情報でディスクを使わせないため、ファイルを書き出す前に検査を済ませる。
					auth = await authenticateApiToken(deps, tokenFromRequest(c, precedingFields));
					// multipart の本文から token を読むため登録は手書きだが、検査は契約と同じく meta から組み立てる。
					await applyEndpointGuards(deps, 'drive/files/create', driveFilesCreateMeta, auth, () =>
						getRequestIp(c, deps.config),
					);
				},
			);
			if (parsed.status === 'missing-file') {
				throw invalidParamError({ param: 'file', reason: 'required' });
			}
			if (parsed.status === 'too-large') {
				throw payloadTooLargeError();
			}

			const { file, cleanup, fields } = parsed;
			try {
				// コールバックの中の代入は型の絞り込みに反映されないため、宣言した型へ戻す。
				const authenticated = auth as Authenticated | null;
				if (authenticated == null) {
					throw new Error('The upload was accepted without authorization');
				}
				assertCredential(authenticated);

				const ip = getRequestIp(c, deps.config);
				const headers = Object.fromEntries(c.req.raw.headers.entries());

				return jsonResponse(c, await handleApiDriveFilesCreate(deps, authenticated.user, fields, file, ip, headers));
			} finally {
				await cleanup();
			}
		});
	});
}
