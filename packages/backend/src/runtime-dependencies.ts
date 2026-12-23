/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Redis from 'ioredis';
import { fetchMetaFromDatabase } from '@/core/meta/meta-store.js';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/entities.js';
import { createBunSqlRuntime } from '@/db/bun-sql.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { allSettled } from '@/misc/promise-tracker.js';
import type { GlobalEvents } from '@/core/global-events.js';
import { createAiService } from '@/core/ai/ai-service.js';
import { createDownloadService } from '@/core/net/download-service.js';
import type { DownloadService } from '@/core/net/download-service.js';
import { createFileInfoService } from '@/core/drive/file-info-service.js';
import type { FileInfoService } from '@/core/drive/file-info-service.js';
import { createHttpRequestService } from '@/core/net/http-request-service.js';
import type { HttpRequestService } from '@/core/net/http-request-service.js';
import { createImageProcessingService } from '@/core/drive/image-processing-service.js';
import type { ImageProcessingService } from '@/core/drive/image-processing-service.js';
import { createInternalStorageService } from '@/core/drive/internal-storage-service.js';
import type { InternalStorageService } from '@/core/drive/internal-storage-service.js';
import { createLoggerService } from '@/core/logger-service.js';
import type { LoggerService } from '@/core/logger-service.js';
import { createS3Service } from '@/core/drive/s3-service.js';
import type { S3Service } from '@/core/drive/s3-service.js';
import { createEmailService } from '@/core/email/email-service.js';
import type { EmailService } from '@/core/email/email-service.js';
import { createUserAuthService } from '@/core/account/user-auth-service.js';
import type { UserAuthService } from '@/core/account/user-auth-service.js';
import { createUtilityService } from '@/core/net/utility-service.js';
import { createWebAuthnService } from '@/core/account/webauthn-service.js';
import type { WebAuthnService } from '@/core/account/webauthn-service.js';
import {
	createDbQueue,
	createDeliverQueue,
	createEndedPollNotificationQueue,
	createInboxQueue,
	createObjectStorageQueue,
	createPostScheduledNoteQueue,
	createRelationshipQueue,
	createSystemQueue,
	createSystemWebhookDeliverQueue,
	createUserWebhookDeliverQueue,
} from '@/core/queue/queues.js';
import type {
	DbQueue,
	DeliverQueue,
	EndedPollNotificationQueue,
	InboxQueue,
	ObjectStorageQueue,
	PostScheduledNoteQueue,
	RelationshipQueue,
	SystemQueue,
	SystemWebhookDeliverQueue,
	UserWebhookDeliverQueue,
} from '@/core/queue/queues.js';
import { createVideoProcessingService } from '@/core/drive/video-processing-service.js';
import type { VideoProcessingService } from '@/core/drive/video-processing-service.js';
import { createUrlPreviewService } from '@/server/web/url-preview-service.js';
import type { UrlPreviewService } from '@/server/web/url-preview-service.js';
import { createChartWriters, saveChartWriters, startChartWriterSaveInterval } from '@/core/chart/chart-runtime.js';
import { flushInstanceNoteCounts } from '@/core/instance/instance-notes-counter.js';
import type { ChartWriters } from '@/core/chart/chart-runtime.js';
import { createNotePostProcessing, notePostProcessingConcurrency } from '@/core/note/note-post-processing.js';
import { resolveDatabasePoolSize } from '@/misc/process-topology.js';
import type { NotePostProcessing } from '@/core/note/note-post-processing.js';

export type RuntimeDependencies = {
	config: Config;
	db: MiDrizzleDatabase;
	meta: MiMeta;
	downloadService: DownloadService;
	emailService: EmailService;
	fileInfoService: FileInfoService;
	httpRequestService: HttpRequestService;
	imageProcessingService: ImageProcessingService;
	internalStorageService: InternalStorageService;
	loggerService: LoggerService;
	s3Service: S3Service;
	userAuthService: UserAuthService;
	urlPreviewService: UrlPreviewService;
	videoProcessingService: VideoProcessingService;
	webAuthnService: WebAuthnService;
	systemQueue: SystemQueue;
	endedPollNotificationQueue: EndedPollNotificationQueue;
	postScheduledNoteQueue: PostScheduledNoteQueue;
	deliverQueue: DeliverQueue;
	inboxQueue: InboxQueue;
	dbQueue: DbQueue;
	relationshipQueue: RelationshipQueue;
	objectStorageQueue: ObjectStorageQueue;
	userWebhookDeliverQueue: UserWebhookDeliverQueue;
	systemWebhookDeliverQueue: SystemWebhookDeliverQueue;
	redis: Redis.Redis;
	redisForPub: Redis.Redis;
	redisForSub: Redis.Redis;
	redisForTimelines: Redis.Redis;
	chartWriters: ChartWriters;
	notePostProcessing: NotePostProcessing;
	dispose: () => Promise<void>;
};

type RuntimeResources = {
	databaseClose?: () => Promise<void>;
	redis?: Redis.Redis;
	redisForPub?: Redis.Redis;
	redisForSub?: Redis.Redis;
	redisForTimelines?: Redis.Redis;
	systemQueue?: SystemQueue;
	endedPollNotificationQueue?: EndedPollNotificationQueue;
	postScheduledNoteQueue?: PostScheduledNoteQueue;
	deliverQueue?: DeliverQueue;
	inboxQueue?: InboxQueue;
	dbQueue?: DbQueue;
	relationshipQueue?: RelationshipQueue;
	objectStorageQueue?: ObjectStorageQueue;
	userWebhookDeliverQueue?: UserWebhookDeliverQueue;
	systemWebhookDeliverQueue?: SystemWebhookDeliverQueue;
	urlPreviewService?: UrlPreviewService;
};

export function createRedisClient(config: Config): Redis.Redis {
	return new Redis.Redis(config.valkey.primary);
}

export function createRedisForPub(config: Config): Redis.Redis {
	return new Redis.Redis(config.valkey.pubsub);
}

async function createRedisForSub(config: Config): Promise<Redis.Redis> {
	const redis = new Redis.Redis(config.valkey.pubsub);
	try {
		await redis.subscribe(config.runtime.host);
		return redis;
	} catch (error) {
		await closeRedisConnection(redis);
		throw error;
	}
}

function createRedisForTimelines(config: Config): Redis.Redis {
	return new Redis.Redis(config.valkey.timelines);
}

async function fetchReactiveMeta(db: MiDrizzleDatabase, redisForSub: Redis.Redis): Promise<MiMeta> {
	const meta = await fetchMetaFromDatabase(db);

	async function onMessage(_: string, data: string): Promise<void> {
		const obj = JSON.parse(data);

		if (obj.channel === 'internal') {
			const { type, body } = obj.message as GlobalEvents['internal']['payload'];
			switch (type) {
				case 'metaUpdated': {
					for (const key in body.after) {
						(meta as unknown as Record<string, unknown>)[key] = (body.after as unknown as Record<string, unknown>)[key];
					}
					meta.rootUser = null;
					break;
				}
				default:
					break;
			}
		}
	}

	redisForSub.on('message', onMessage);

	return meta;
}

export async function closeRedisConnection(redis: Redis.Redis): Promise<void> {
	try {
		await redis.quit();
	} catch {
		redis.disconnect();
	}
}

async function disposeRuntimeResources(resources: RuntimeResources): Promise<void> {
	resources.urlPreviewService?.dispose();
	await allSettled();
	const results = await Promise.allSettled([
		resources.systemQueue?.close(),
		resources.endedPollNotificationQueue?.close(),
		resources.postScheduledNoteQueue?.close(),
		resources.deliverQueue?.close(),
		resources.inboxQueue?.close(),
		resources.dbQueue?.close(),
		resources.relationshipQueue?.close(),
		resources.objectStorageQueue?.close(),
		resources.userWebhookDeliverQueue?.close(),
		resources.systemWebhookDeliverQueue?.close(),
		resources.databaseClose?.(),
		resources.redis ? closeRedisConnection(resources.redis) : undefined,
		resources.redisForPub ? closeRedisConnection(resources.redisForPub) : undefined,
		resources.redisForSub ? closeRedisConnection(resources.redisForSub) : undefined,
		resources.redisForTimelines ? closeRedisConnection(resources.redisForTimelines) : undefined,
	]);
	const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
	if (errors.length > 0)
		throw new AggregateError(
			errors.map((result) => result.reason),
			'Failed to dispose runtime resources',
		);
}

export async function createRuntimeDependencies(config: Config): Promise<RuntimeDependencies> {
	const resources: RuntimeResources = {};
	try {
		const runtime = createBunSqlRuntime(config);
		resources.databaseClose = runtime.close;
		const db = runtime.db;
		const redis = (resources.redis = createRedisClient(config));
		const redisForPub = (resources.redisForPub = createRedisForPub(config));
		const redisForSub = (resources.redisForSub = await createRedisForSub(config));
		const redisForTimelines = (resources.redisForTimelines = createRedisForTimelines(config));
		const systemQueue = (resources.systemQueue = createSystemQueue(config));
		const endedPollNotificationQueue = (resources.endedPollNotificationQueue =
			createEndedPollNotificationQueue(config));
		const postScheduledNoteQueue = (resources.postScheduledNoteQueue = createPostScheduledNoteQueue(config));
		const deliverQueue = (resources.deliverQueue = createDeliverQueue(config));
		const inboxQueue = (resources.inboxQueue = createInboxQueue(config));
		const dbQueue = (resources.dbQueue = createDbQueue(config));
		const relationshipQueue = (resources.relationshipQueue = createRelationshipQueue(config));
		const objectStorageQueue = (resources.objectStorageQueue = createObjectStorageQueue(config));
		const userWebhookDeliverQueue = (resources.userWebhookDeliverQueue = createUserWebhookDeliverQueue(config));
		const systemWebhookDeliverQueue = (resources.systemWebhookDeliverQueue = createSystemWebhookDeliverQueue(config));
		// Bull の初回 ready 待ちは commandTimeout の対象外。公開前に期限を設け、
		// 失敗時は catch でこの runtime が作った接続だけを閉じて ready 待ちも解除する。
		let queueReadyTimer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				Promise.all([
					systemQueue.waitUntilReady(),
					endedPollNotificationQueue.waitUntilReady(),
					postScheduledNoteQueue.waitUntilReady(),
					deliverQueue.waitUntilReady(),
					inboxQueue.waitUntilReady(),
					dbQueue.waitUntilReady(),
					relationshipQueue.waitUntilReady(),
					objectStorageQueue.waitUntilReady(),
					userWebhookDeliverQueue.waitUntilReady(),
					systemWebhookDeliverQueue.waitUntilReady(),
				]),
				new Promise<never>((_, reject) => {
					queueReadyTimer = setTimeout(
						() => reject(new Error('Queue producer initialization timed out')),
						config.valkey.jobQueue.connectTimeout + config.valkey.jobQueue.commandTimeout,
					);
				}),
			]);
		} finally {
			clearTimeout(queueReadyTimer);
		}
		const meta = await fetchReactiveMeta(db, redisForSub);
		const loggerService = createLoggerService();
		const httpRequestService = createHttpRequestService(config);
		const aiService = createAiService(meta, httpRequestService, loggerService);
		const fileInfoService = createFileInfoService(aiService, loggerService);
		const downloadService = createDownloadService(config, httpRequestService, loggerService);
		const urlPreviewService = (resources.urlPreviewService = createUrlPreviewService(
			config,
			meta,
			httpRequestService,
			loggerService,
		));
		const imageProcessingService = createImageProcessingService();
		const videoProcessingService = createVideoProcessingService(config, imageProcessingService);
		const internalStorageService = createInternalStorageService(config);
		const s3Service = createS3Service();
		const utilityService = createUtilityService(config, meta);
		const emailService = createEmailService(config, meta, db, loggerService, utilityService, httpRequestService);
		const userAuthService = createUserAuthService(redis, db);
		const webAuthnService = createWebAuthnService(config, meta, redis, db);
		const chartWriters = createChartWriters({
			db,
			redis,
			meta,
			logger: loggerService.getLogger('chart', 'white'),
			databasePoolSize: resolveDatabasePoolSize(config),
		});
		const notePostProcessing = createNotePostProcessing(
			(error) => {
				loggerService.getLogger('note-post-processing').error('Failed to drain post-create stages', { e: error });
			},
			notePostProcessingConcurrency(resolveDatabasePoolSize(config)),
		);
		const chartWriterSaveIntervalId = startChartWriterSaveInterval(chartWriters);
		let disposePromise: Promise<void> | undefined;

		return {
			config,
			db,
			meta,
			downloadService,
			emailService,
			fileInfoService,
			httpRequestService,
			imageProcessingService,
			internalStorageService,
			loggerService,
			s3Service,
			userAuthService,
			urlPreviewService,
			videoProcessingService,
			webAuthnService,
			systemQueue,
			endedPollNotificationQueue,
			postScheduledNoteQueue,
			deliverQueue,
			inboxQueue,
			dbQueue,
			relationshipQueue,
			objectStorageQueue,
			userWebhookDeliverQueue,
			systemWebhookDeliverQueue,
			redis,
			redisForPub,
			redisForSub,
			redisForTimelines,
			chartWriters,
			notePostProcessing,
			dispose: () => {
				if (disposePromise != null) return disposePromise;
				disposePromise = (async () => {
					clearInterval(chartWriterSaveIntervalId);
					const errors: unknown[] = [];
					try {
						await notePostProcessing.close();
					} catch (error) {
						errors.push(error);
					}
					try {
						if (process.env['NODE_ENV'] !== 'test') {
							await saveChartWriters(chartWriters);
						}
					} catch (error) {
						errors.push(error);
					}
					try {
						// まとめて反映する前のリモート投稿数を捨てない。
						await flushInstanceNoteCounts();
					} catch (error) {
						errors.push(error);
					}
					try {
						await disposeRuntimeResources(resources);
					} catch (error) {
						errors.push(error);
					}
					if (errors.length > 0) {
						throw new AggregateError(errors, 'Runtime shutdown failed', { cause: errors[0] });
					}
				})();
				return disposePromise;
			},
		};
	} catch (error) {
		try {
			await disposeRuntimeResources(resources);
		} catch (disposeError) {
			throw new AggregateError([error, disposeError], 'Runtime initialization and cleanup failed', {
				cause: disposeError,
			});
		}
		throw error;
	}
}
