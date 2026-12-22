/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/entities.js';
import { BiosPage } from './web/views/bios.js';
import { CliPage } from './web/views/cli.js';
import { FlushPage } from './web/views/flush.js';
import { InfoCardPage } from './web/views/info-card.js';

export type WebUtilityDependencies = {
	config: Config;
	meta: MiMeta;
};

function htmlResponse(
	c: Context,
	html: unknown,
	options: {
		status?: number;
		xFrameOptions?: 'DENY' | null;
		headers?: Record<string, string>;
	} = {},
): Response {
	const headers = new Headers({
		'Content-Type': 'text/html; charset=utf-8',
		...options.headers,
	});

	if (options.xFrameOptions !== null) {
		headers.set('X-Frame-Options', options.xFrameOptions ?? 'DENY');
	}

	if (c.req.method === 'HEAD') {
		return new Response(null, {
			status: options.status ?? 200,
			headers,
		});
	}

	return new Response(String(html), {
		status: options.status ?? 200,
		headers,
	});
}

/**
 * Clear-Site-Data は、利用者がこのページを開いたときだけ付ける。
 * ほかのサイトが画像や fetch として読み込んだときに付けると、利用者のログイン状態が消える。
 */
function shouldSendFlushHeader(c: Context, configUrl: URL): boolean {
	const origin = c.req.header('origin');
	if (origin != null) {
		// `Origin: null` は URL として読めない。
		const originUrl = URL.parse(origin);
		if (originUrl?.protocol !== 'https:' || originUrl.host !== configUrl.host) {
			return false;
		}
	}

	return (
		(c.req.header('sec-fetch-dest') ?? 'document') === 'document' &&
		(c.req.header('sec-fetch-mode') ?? 'navigate') === 'navigate'
	);
}

export function createWebUtilityApp(deps: WebUtilityDependencies): Hono {
	const app = new Hono();
	const configUrl = new URL(deps.config.instance.url);

	app.get('/_info_card_', (c) =>
		htmlResponse(
			c,
			InfoCardPage({
				version: deps.config.runtime.version,
				config: deps.config,
				meta: deps.meta,
			}),
			{
				xFrameOptions: null,
			},
		),
	);

	app.get('/bios', (c) =>
		htmlResponse(
			c,
			BiosPage({
				version: deps.config.runtime.version,
			}),
		),
	);

	app.get('/cli', (c) =>
		htmlResponse(
			c,
			CliPage({
				version: deps.config.runtime.version,
			}),
		),
	);

	app.get('/flush', (c) => {
		const headers: Record<string, string> = {
			'Set-Cookie': 'http-flush-failed=1; Path=/flush; Max-Age=60',
		};

		if (shouldSendFlushHeader(c, configUrl)) {
			headers['Clear-Site-Data'] = '"*"';
		}

		return htmlResponse(c, FlushPage(), {
			headers,
		});
	});

	app.get('/streaming', (c) => {
		c.header('Cache-Control', 'private, max-age=0');
		return c.body(null, 503);
	});

	return app;
}
