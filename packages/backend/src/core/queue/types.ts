/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type * as Bull from 'bullmq';
import type { AccountMoveStage } from '@/core/queue/const.js';
import type { MiDriveFile } from '@/models/DriveFile.js';
import type { ParsedSignature } from '@/core/activitypub/http-signature.js';
import type { MiNote } from '@/models/Note.js';
import type { SystemWebhookEventType } from '@/models/SystemWebhook.js';
import type { MiUser } from '@/models/User.js';
import type { MiWebhook, WebhookEventTypes } from '@/models/Webhook.js';
import type { IActivity } from '@/core/activitypub/type.js';
import type { SystemWebhookPayload } from '@/core/webhook/system-webhook-types.js';
import type { UserWebhookPayload } from '@/core/webhook/user-webhook-types.js';

export type QueueProgressReporter = (progress: number) => Promise<void>;

export type QueueMaintenanceReporter = {
	log: (message: string) => Promise<number>;
	updateProgress: QueueProgressReporter;
};

export type DeliverJobData = {
	user: ThinUser;
	content: string;
	digest: string;
	to: string;
	isSharedInbox: boolean;
	/** 送信者のアカウントが削除されていたら送らない。 */
	skipIfSenderDeleted?: boolean;
	/** アンケートの結果の配送。登録した後に公開範囲が変わっても、送る時点の範囲に合う本文を、読める相手にだけ送る。 */
	question?: {
		noteId: MiNote['id'];
		/** 登録した本文が前提にしている公開範囲。 */
		visibility: MiNote['visibility'];
		toRelay: boolean;
	};
	userStateGuard?: UserStateGuard;
	followStateGuard?: {
		followerId: MiUser['id'];
		followeeId: MiUser['id'];
		followingId: string;
	};
};

export type DeliverJobBulkInput = {
	name: string;
	data: DeliverJobData;
	opts?: Bull.BulkJobOptions;
};

export type InboxJobData = {
	activity: IActivity;
	signature: ParsedSignature;
};

export type RelationshipJobData = {
	from: ThinUser;
	to: ThinUser;
	silent?: boolean;
	requestId?: string;
	withReplies?: boolean;
	userStateGuard?: UserStateGuard;
	/** 引っ越しに伴う処理なら、移行元の ID。実行する時点でも引き継ぐ条件を満たすときだけ行う。 */
	movedFromId?: MiUser['id'];
};

type UserStateGuard = {
	userId: MiUser['id'];
	isSuspended: boolean;
	transitionedAt: string;
	transitionId: string;
};

export type DbJobData<T extends keyof DbJobMap> = DbJobMap[T];

export type DbJobMap = {
	deleteDriveFile: DbDeleteDriveFileJobData;
	deleteDriveFiles: DbJobDataWithUser;
	exportCustomEmojis: DbJobDataWithUser;
	exportAntennas: DbExportAntennasData;
	exportNotes: DbJobDataWithUser;
	exportClips: DbJobDataWithUser;
	exportFavorites: DbJobDataWithUser;
	exportFollowing: DbExportFollowingData;
	exportMuting: DbJobDataWithUser;
	exportBlocking: DbJobDataWithUser;
	exportUserLists: DbJobDataWithUser;
	importFollowing: DbUserImportJobData;
	importFollowingToDb: DbUserImportToDbJobData;
	importMuting: DbUserImportJobData;
	importBlocking: DbUserImportJobData;
	importBlockingToDb: DbUserImportToDbJobData;
	importUserLists: DbUserImportJobData;
	importCustomEmojis: DbUserImportJobData;
	deleteAccount: DbUserDeleteJobData;
	userSuspensionPostEffects: DbUserSuspensionPostEffectsJobData;
	acceptAllFollowRequests: DbJobDataWithUser;
	accountMove: DbAccountMoveJobData;
	broadcastActivity: Record<never, never>;
	deliverAccountUpdate: DbJobDataWithUser;
	deliverQuestionUpdate: DbDeliverQuestionUpdateData;
	scheduleNoteDraft: DbScheduleNoteDraftJobData;
	notePostCreate: DbNotePostCreateJobData;
};

export type DbJobName = keyof DbJobMap;

export type DbScheduleNoteDraftJobData = {
	noteDraftId: string;
	/** この変更の前の予約日時 (ミリ秒)。予約がなかったら null。 */
	previousScheduledAt: number | null;
};

type DbAccountMoveJobData = {
	srcId: MiUser['id'];
	dstId: MiUser['id'];
	stage: AccountMoveStage;
	/** 引っ越しを確定した時点の対象者。後の操作で変わった関係から選び直さない。 */
	userIds: MiUser['id'][];
};

export type DbJobDataWithUser = {
	user: ThinUser;
};

/** 組み立て済みの activity を、保存した時点の宛先へ配る。SQL の行だけが持ち、ジョブは持たない。 */
export type DbBroadcastActivityData = {
	user: ThinUser;
	activity: Record<string, unknown>;
	inboxes: string[];
	sharedInboxes: string[];
	relayInboxes: string[];
	/** 指定した値が同じ活動を、宛先ごとに登録した順で届ける。 */
	orderingGroup?: string;
};

export type DbDeliverQuestionUpdateData = {
	noteId: MiNote['id'];
};

export type DbExportFollowingData = {
	user: ThinUser;
	excludeMuting: boolean;
	excludeInactive: boolean;
};

export type DbExportAntennasData = {
	user: ThinUser;
};

export type DbUserDeleteJobData = {
	user: ThinUser;
	soft?: boolean;
	accountDeleteCoordinatorId?: string;
};

export type DbDeleteDriveFileJobData = {
	operationId: string;
	file: Pick<
		MiDriveFile,
		| 'id'
		| 'userId'
		| 'userHost'
		| 'size'
		| 'uri'
		| 'storedInternal'
		| 'isLink'
		| 'accessKey'
		| 'thumbnailUrl'
		| 'thumbnailAccessKey'
		| 'webpublicUrl'
		| 'webpublicAccessKey'
	> & { userUsername: MiUser['username'] | null };
	isExpired: boolean;
	replacementKeys?: {
		accessKey: string;
		thumbnailAccessKey: string;
		webpublicAccessKey: string;
	};
	deleterId?: MiUser['id'];
};

// 凍結の後処理は、凍結状態の遷移そのものを渡し、実行時にまだその状態かを確かめる。
export type DbUserSuspensionPostEffectsJobData = UserStateGuard;

export type DbNotePostCreateJobData = {
	noteId: MiNote['id'];
	mentionedUserIds: MiUser['id'][];
	reply: {
		id: MiNote['id'];
		userId: MiUser['id'];
		userHost: MiUser['host'];
		threadId: MiNote['threadId'];
	} | null;
	renote: {
		id: MiNote['id'];
		userId: MiUser['id'];
		userHost: MiUser['host'];
		uri: MiNote['uri'];
	} | null;
	silent: boolean;
	stage: DbNotePostCreateStage;
};

export type DbNotePostCreateStage =
	| 'fanout'
	| 'antennas'
	| 'followerNotifications'
	| 'poll'
	| 'streamsAndRole'
	| 'notifications'
	| 'webhooks'
	| 'federation';

export type DbUserImportJobData = {
	user: ThinUser;
	fileId: MiDriveFile['id'];
	withReplies?: boolean;
};

export type DbUserImportToDbJobData = {
	user: ThinUser;
	target: string;
	withReplies?: boolean;
};

export type ObjectStorageJobData = ObjectStorageFileJobData | Record<string, unknown>;

export type ObjectStorageFileJobData = {
	key: string;
};

export type EndedPollNotificationJobData = {
	noteId: MiNote['id'];
};

export type PostScheduledNoteJobData = {
	noteDraftId: string;
	scheduledAt?: number;
};

export type SystemWebhookDeliverJobData<T extends SystemWebhookEventType = SystemWebhookEventType> = {
	type: T;
	content: SystemWebhookPayload<T>;
	webhookId: MiWebhook['id'];
	to: string;
	secret: string;
	createdAt: number;
	eventId: string;
};

export type UserWebhookDeliverJobData<T extends WebhookEventTypes = WebhookEventTypes> = {
	type: T;
	content: UserWebhookPayload<T>;
	webhookId: MiWebhook['id'];
	userId: MiUser['id'];
	to: string;
	secret: string;
	createdAt: number;
	eventId: string;
};

export type ThinUser = {
	id: MiUser['id'];
};
