/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Redis from 'ioredis';
import { createRedactedConfig, loadConfig } from '@/config.js';
import { createBunSqlDatabase, createBunSqlClient } from '@/db/bun-sql.js';
import { updateMetaInDatabase } from '@/core/meta/meta-store.js';
import { createRedisForPub } from '@/runtime-dependencies.js';
import { createEventPublishers } from '@/core/events.js';
import { createDeliverQueue } from '@/core/queue/queues.js';
import { listUnsettledOrderedDeliveries } from '@/core/queue/unsettled-ordered-deliveries.js';

process.title = 'Toneriko CLI';

async function ping(): Promise<void> {
	console.log('pong');
}

function validateConfig(): void {
	loadConfig();
	console.log('Configuration is valid.');
}

function showConfig(): void {
	console.log(JSON.stringify(createRedactedConfig(loadConfig()), null, 2));
}

async function diagnoseConfig(): Promise<void> {
	const config = loadConfig();
	const pool = createBunSqlClient(config);
	const connections = Array.from(new Set(Object.values(config.valkey)));
	try {
		await pool.unsafe('SELECT 1');
		console.log('PostgreSQL: ok');
		for (const [index, options] of connections.entries()) {
			const redis = new Redis.Redis({ ...options, lazyConnect: true });
			try {
				await redis.connect();
				await redis.ping();
				console.log(`Valkey connection ${index + 1}: ok`);
			} finally {
				redis.disconnect(false);
			}
		}
	} finally {
		await pool.close();
	}
}

async function resetCaptcha(): Promise<void> {
	const config = loadConfig();
	const pool = createBunSqlClient(config);
	const db = createBunSqlDatabase(pool, config);
	const redisForPub = createRedisForPub(config);

	try {
		const { publishInternalEvent } = createEventPublishers({
			config,
			publish: (host, message) => redisForPub.publish(host, message),
		});

		const { before, after } = await updateMetaInDatabase(db, {
			enableHcaptcha: false,
			hcaptchaSiteKey: null,
			hcaptchaSecretKey: null,
			enableCap: false,
			capSiteKey: null,
			capSecretKey: null,
			capInstanceUrl: null,
			enableRecaptcha: false,
			recaptchaSiteKey: null,
			recaptchaSecretKey: null,
			enableTurnstile: false,
			turnstileSiteKey: null,
			turnstileSecretKey: null,
			enableTestcaptcha: false,
		});
		publishInternalEvent('metaUpdated', {
			...(before == null ? {} : { before }),
			after,
		});
	} finally {
		await pool.close();
		redisForPub.disconnect();
	}
}

/** 残っていれば false を返す。 */
async function checkUnsettledDeliveries(): Promise<boolean> {
	const config = loadConfig();
	const pool = createBunSqlClient(config);
	const deliverQueue = createDeliverQueue(config);
	try {
		await deliverQueue.waitUntilReady();
		const unsettled = await listUnsettledOrderedDeliveries(createBunSqlDatabase(pool, config), deliverQueue);
		for (const { place, state, type, count } of unsettled) console.log(`${place} ${state} ${type}: ${count}`);
		console.log(unsettled.length === 0 ? 'No unsettled deliveries.' : 'Unsettled deliveries remain.');
		return unsettled.length === 0;
	} finally {
		await deliverQueue.close();
		await pool.close();
	}
}

const command = process.argv[2] ?? 'help';

switch (command) {
	case 'help': {
		console.log('Available commands:');
		console.log('  help - Displays this help message');
		console.log('  reset-captcha - Resets the captcha');
		console.log('  config validate - Validates the effective server configuration');
		console.log('  config show - Prints the effective configuration with secrets redacted');
		console.log('  config doctor - Checks PostgreSQL and Valkey connectivity');
		console.log('  queue unsettled - Counts unfinished follow and block deliveries, and fails if any remain');
		break;
	}
	case 'ping': {
		await ping();
		break;
	}
	case 'reset-captcha': {
		await resetCaptcha();
		console.log('Captcha has been reset.');
		break;
	}
	case 'config': {
		switch (process.argv[3]) {
			case 'validate':
				validateConfig();
				break;
			case 'show':
				showConfig();
				break;
			case 'doctor':
				await diagnoseConfig();
				break;
			default:
				console.error('Use config validate, config show, or config doctor.');
				process.exit(1);
		}
		break;
	}
	case 'queue': {
		if (process.argv[3] !== 'unsettled') {
			console.error('Use queue unsettled.');
			process.exit(1);
		}
		if (!(await checkUnsettledDeliveries())) process.exit(1);
		break;
	}
	default: {
		console.error(`Unrecognized command: ${command}`);
		console.error('Use "help" to see available commands.');
		process.exit(1);
	}
}

process.exit(0);
