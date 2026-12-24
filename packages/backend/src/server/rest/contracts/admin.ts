/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { supportedCaptchaProviders } from '@/core/captcha/captcha-logic.js';
import { notificationRecieveConfig } from '@/models/json-schema/user.js';
import { adminUpdateMetaParamDef } from '@/server/rest/admin/admin-update-meta-logic.js';
import {
	adminAbuseUserReportsParamDef,
	adminForwardAbuseUserReportParamDef,
	adminResolveAbuseUserReportParamDef,
	adminUpdateAbuseUserReportParamDef,
} from '@/server/rest/admin/admin-abuse-reports.js';
import {
	adminAccountCreateParamDef,
	adminAccountDeleteParamDef,
	adminAccountsFindByEmailParamDef,
	adminUpdateProxyAccountParamDef,
} from '@/server/rest/admin/admin-accounts.js';
import {
	adminAdCreateParamDef,
	adminAdDeleteParamDef,
	adminAdListParamDef,
	adminAdUpdateParamDef,
} from '@/server/rest/admin/admin-ad.js';
import {
	adminAnnouncementsCreateParamDef,
	adminAnnouncementsDeleteParamDef,
	adminAnnouncementsListParamDef,
	adminAnnouncementsUpdateParamDef,
} from '@/server/rest/admin/admin-announcements.js';
import {
	adminAvatarDecorationsCreateParamDef,
	adminAvatarDecorationsDeleteParamDef,
	adminAvatarDecorationsListParamDef,
	adminAvatarDecorationsUpdateParamDef,
} from '@/server/rest/admin/admin-avatar-decorations.js';
import {
	adminDriveFilesParamDef,
	adminDriveShowFileParamDef,
	adminDriveUserParamDef,
} from '@/server/rest/admin/admin-drive.js';
import { adminSendEmailParamDef } from '@/server/rest/admin/admin-email.js';
import { adminRelaysListParamDef, adminRelaysWriteParamDef } from '@/server/rest/admin/admin-relays.js';
import { adminServerInfoParamDef } from '@/server/rest/admin/admin-server-info.js';
import { adminStatsParamDef } from '@/server/rest/admin/admin-stats.js';
import { adminGetUserIpsParamDef } from '@/server/rest/admin/admin-user-ips.js';
import {
	adminUpdateUserNoteParamDef,
	adminUserMaintenanceParamDef,
} from '@/server/rest/admin/admin-user-maintenance.js';
import { adminUserSuspensionParamDef } from '@/server/rest/admin/admin-user-suspension.js';
import { adminShowUserParamDef, adminShowUsersParamDef } from '@/server/rest/admin/admin-users.js';
import { captchaCurrentParamDef, captchaSaveParamDef } from '@/server/rest/captcha/captcha.js';
import {
	adminFederationHostParamDef,
	adminFederationUpdateInstanceParamDef,
} from '@/server/rest/activitypub/federation.js';
import { adminInviteCreateParamDef, adminInviteListParamDef } from '@/server/rest/invite/invite.js';
import { adminShowModerationLogsParamDef } from '@/server/rest/admin/moderation-log.js';
import { adminPromoCreateParamDef } from '@/server/rest/note/promo.js';
import { z } from 'zod';
import { defineContract } from '@/server/rest/endpoint-contract.js';

export const endpointMetas = {
	'admin/abuse-user-reports': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:abuse-user-reports',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					properties: {
						id: {
							type: 'string',
							nullable: false,
							optional: false,
							format: 'id',
							example: 'xxxxxxxxxx',
						},
						createdAt: {
							type: 'string',
							nullable: false,
							optional: false,
							format: 'date-time',
						},
						comment: {
							type: 'string',
							nullable: false,
							optional: false,
						},
						resolved: {
							type: 'boolean',
							nullable: false,
							optional: false,
							example: false,
						},
						reporterId: {
							type: 'string',
							nullable: false,
							optional: false,
							format: 'id',
						},
						targetUserId: {
							type: 'string',
							nullable: false,
							optional: false,
							format: 'id',
						},
						assigneeId: {
							type: 'string',
							nullable: true,
							optional: false,
							format: 'id',
						},
						reporter: {
							type: 'object',
							nullable: false,
							optional: false,
							ref: 'UserDetailedNotMe',
						},
						targetUser: {
							type: 'object',
							nullable: false,
							optional: false,
							ref: 'UserDetailedNotMe',
						},
						assignee: {
							type: 'object',
							nullable: true,
							optional: false,
							ref: 'UserDetailedNotMe',
						},
						forwarded: {
							type: 'boolean',
							nullable: false,
							optional: false,
						},
						resolvedAs: {
							type: 'string',
							nullable: true,
							optional: false,
							enum: ['accept', 'reject', null],
						},
						moderationNote: {
							type: 'string',
							nullable: false,
							optional: false,
						},
					},
				},
			},
		},
		paramDef: adminAbuseUserReportsParamDef,
	}),
	'admin/accounts/create': defineContract({
		meta: {
			tags: ['admin'],

			errors: {
				accessDenied: {
					message: 'Access denied.',
					code: 'ACCESS_DENIED',
					id: '1fb7cb09-d46a-4fff-b8df-057708cce513',
				},

				wrongInitialPassword: {
					message: 'Initial password is incorrect.',
					code: 'INCORRECT_INITIAL_PASSWORD',
					id: '97147c55-1ae1-4f6f-91d6-e1c3e0e76d62',
				},

				duplicatedUsername: {
					message: 'DUPLICATED_USERNAME',
					code: 'DUPLICATED_USERNAME',
					id: 'b973e8da-5e72-4efd-8de0-822ae5e4cfc7',
				},

				usedUsername: {
					message: 'USED_USERNAME',
					code: 'USED_USERNAME',
					id: 'b973e8da-5e72-4efd-8de0-822ae5e4cfc7',
				},
			},

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				allOf: [
					{
						type: 'object',
						ref: 'MeDetailed',
					},
					{
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							token: {
								type: 'string',
								optional: false,
								nullable: false,
							},
						},
					},
				],
			},
		},
		paramDef: adminAccountCreateParamDef,
	}),
	'admin/accounts/delete': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'write:admin:account',

			errors: {
				noSuchUser: {
					message: 'No such user.',
					code: 'NO_SUCH_USER',
					id: 'f26ff6c4-278d-4c07-af5a-224c9d1e53f3',
				},
			},
		},
		paramDef: adminAccountDeleteParamDef,
	}),
	'admin/accounts/find-by-email': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'read:admin:account',

			errors: {
				userNotFound: {
					message: 'No such user who has the email address.',
					code: 'USER_NOT_FOUND',
					id: 'cb865949-8af5-4062-a88c-ef55e8786d1d',
				},
			},
			res: {
				type: 'object',
				optional: false,
				nullable: false,
				ref: 'UserDetailedNotMe',
			},
		},
		paramDef: adminAccountsFindByEmailParamDef,
	}),
	'admin/ad/create': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:ad',
			res: {
				type: 'object',
				optional: false,
				nullable: false,
				ref: 'Ad',
			},
		},
		paramDef: adminAdCreateParamDef,
	}),
	'admin/ad/delete': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:ad',

			errors: {
				noSuchAd: {
					message: 'No such ad.',
					code: 'NO_SUCH_AD',
					id: 'ccac9863-3a03-416e-b899-8a64041118b1',
				},
			},
		},
		paramDef: adminAdDeleteParamDef,
	}),
	'admin/ad/list': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:ad',
			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					ref: 'Ad',
				},
			},
		},
		paramDef: adminAdListParamDef,
	}),
	'admin/ad/update': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:ad',

			errors: {
				noSuchAd: {
					message: 'No such ad.',
					code: 'NO_SUCH_AD',
					id: 'b7aa1727-1354-47bc-a182-3a9c3973d300',
				},
			},
		},
		paramDef: adminAdUpdateParamDef,
	}),
	'admin/announcements/create': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:announcements',

			errors: {
				invalidAutoArchiveAt: {
					message: 'The end time must be in the future.',
					code: 'INVALID_AUTO_ARCHIVE_AT',
					id: '0f7a4c0b-6d1e-4f43-a7a5-3b0c9d8e5f21',
				},
			},

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					id: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'id',
						example: 'xxxxxxxxxx',
					},
					createdAt: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'date-time',
					},
					updatedAt: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'date-time',
					},
					title: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					text: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					imageUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
				},
			},
		},
		paramDef: adminAnnouncementsCreateParamDef,
	}),
	'admin/announcements/delete': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:announcements',

			errors: {
				noSuchAnnouncement: {
					message: 'No such announcement.',
					code: 'NO_SUCH_ANNOUNCEMENT',
					id: 'ecad8040-a276-4e85-bda9-015a708d291e',
				},
			},
		},
		paramDef: adminAnnouncementsDeleteParamDef,
	}),
	'admin/announcements/list': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:announcements',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					properties: {
						id: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'id',
							example: 'xxxxxxxxxx',
						},
						createdAt: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'date-time',
						},
						updatedAt: {
							type: 'string',
							optional: false,
							nullable: true,
							format: 'date-time',
						},
						text: {
							type: 'string',
							optional: false,
							nullable: false,
						},
						title: {
							type: 'string',
							optional: false,
							nullable: false,
						},
						icon: {
							type: 'string',
							optional: false,
							nullable: false,
							enum: ['info', 'warning', 'error', 'success'],
						},
						display: {
							type: 'string',
							optional: false,
							nullable: false,
							enum: ['normal', 'banner', 'dialog'],
						},
						isActive: {
							type: 'boolean',
							optional: false,
							nullable: false,
						},
						autoArchiveAt: {
							type: 'string',
							optional: false,
							nullable: true,
							format: 'date-time',
						},
						forExistingUsers: {
							type: 'boolean',
							optional: false,
							nullable: false,
						},
						silence: {
							type: 'boolean',
							optional: false,
							nullable: false,
						},
						needConfirmationToRead: {
							type: 'boolean',
							optional: false,
							nullable: false,
						},
						userId: {
							type: 'string',
							optional: false,
							nullable: true,
						},
						imageUrl: {
							type: 'string',
							optional: false,
							nullable: true,
						},
						reads: {
							type: 'number',
							optional: false,
							nullable: false,
						},
					},
				},
			},
		},
		paramDef: adminAnnouncementsListParamDef,
	}),
	'admin/announcements/update': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:announcements',

			errors: {
				noSuchAnnouncement: {
					message: 'No such announcement.',
					code: 'NO_SUCH_ANNOUNCEMENT',
					id: 'd3aae5a7-6372-4cb4-b61c-f511ffc2d7cc',
				},
				invalidAutoArchiveAt: {
					message: 'The end time must be in the future.',
					code: 'INVALID_AUTO_ARCHIVE_AT',
					id: '6b2d9e14-8c57-4a3f-9e60-c41f7a05b8d3',
				},
			},
		},
		paramDef: adminAnnouncementsUpdateParamDef,
	}),
	'admin/avatar-decorations/create': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requiredRolePolicy: 'canManageAvatarDecorations',
			kind: 'write:admin:avatar-decorations',

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					id: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'id',
					},
					createdAt: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'date-time',
					},
					updatedAt: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'date-time',
					},
					name: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					description: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					url: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					roleIdsThatCanBeUsedThisDecoration: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'id',
						},
					},
					category: {
						type: 'string',
						optional: false,
						nullable: true,
					},
				},
			},
		},
		paramDef: adminAvatarDecorationsCreateParamDef,
	}),
	'admin/avatar-decorations/delete': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requiredRolePolicy: 'canManageAvatarDecorations',
			kind: 'write:admin:avatar-decorations',
			errors: {},
		},
		paramDef: adminAvatarDecorationsDeleteParamDef,
	}),
	'admin/avatar-decorations/list': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requiredRolePolicy: 'canManageAvatarDecorations',
			kind: 'read:admin:avatar-decorations',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					properties: {
						id: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'id',
							example: 'xxxxxxxxxx',
						},
						createdAt: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'date-time',
						},
						updatedAt: {
							type: 'string',
							optional: false,
							nullable: true,
							format: 'date-time',
						},
						name: {
							type: 'string',
							optional: false,
							nullable: false,
						},
						description: {
							type: 'string',
							optional: false,
							nullable: false,
						},
						url: {
							type: 'string',
							optional: false,
							nullable: false,
						},
						roleIdsThatCanBeUsedThisDecoration: {
							type: 'array',
							optional: false,
							nullable: false,
							items: {
								type: 'string',
								optional: false,
								nullable: false,
								format: 'id',
							},
						},
						category: {
							type: 'string',
							optional: true,
							nullable: true,
						},
					},
				},
			},
		},
		paramDef: adminAvatarDecorationsListParamDef,
	}),
	'admin/avatar-decorations/update': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requiredRolePolicy: 'canManageAvatarDecorations',
			kind: 'write:admin:avatar-decorations',

			errors: {},
		},
		paramDef: adminAvatarDecorationsUpdateParamDef,
	}),
	'admin/captcha/current': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin', 'captcha'],

			requireCredential: true,
			requireAdmin: true,

			// CAPTCHA 設定は meta の一部として扱う。
			kind: 'read:admin:meta',

			res: {
				type: 'object',
				properties: {
					provider: {
						type: 'string',
						enum: supportedCaptchaProviders,
					},
					hcaptcha: {
						type: 'object',
						properties: {
							siteKey: { type: 'string', nullable: true },
							secretKey: { type: 'string', nullable: true },
						},
					},
					cap: {
						type: 'object',
						properties: {
							siteKey: { type: 'string', nullable: true },
							secretKey: { type: 'string', nullable: true },
							instanceUrl: { type: 'string', nullable: true },
						},
					},
					recaptcha: {
						type: 'object',
						properties: {
							siteKey: { type: 'string', nullable: true },
							secretKey: { type: 'string', nullable: true },
						},
					},
					turnstile: {
						type: 'object',
						properties: {
							siteKey: { type: 'string', nullable: true },
							secretKey: { type: 'string', nullable: true },
						},
					},
				},
			},
		},
		paramDef: captchaCurrentParamDef,
	}),
	'admin/captcha/save': defineContract({
		meta: {
			tags: ['admin', 'captcha'],

			requireCredential: true,
			requireAdmin: true,

			// CAPTCHA 設定は meta の一部として扱う。
			kind: 'write:admin:meta',

			errors: {
				invalidParameters: {
					message: 'Invalid parameters.',
					code: 'INVALID_PARAMETERS',
					id: '26654194-410e-44e2-b42e-460ff6f92476',
					httpStatusCode: 400,
				},
				requestFailed: {
					message: 'Request failed.',
					code: 'REQUEST_FAILED',
					id: '0f4fe2f1-2c15-4d6e-b714-efbfcde231cd',
					httpStatusCode: 500,
					kind: 'server',
				},
				verificationFailed: {
					message: 'Verification failed.',
					code: 'VERIFICATION_FAILED',
					id: 'c41c067f-24f3-4150-84b2-b5a3ae8c2214',
					httpStatusCode: 400,
				},
				unknown: {
					message: 'unknown',
					code: 'UNKNOWN',
					id: 'f868d509-e257-42a9-99c1-42614b031a97',
					httpStatusCode: 500,
					kind: 'server',
				},
			},
		},
		paramDef: captchaSaveParamDef,
	}),
	'admin/delete-account': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'write:admin:delete-account',

			errors: {
				noSuchUser: {
					message: 'No such user.',
					code: 'NO_SUCH_USER',
					id: '7ccf53b8-f359-45a7-b376-5f05a7bdfa93',
				},
			},
		},
		paramDef: adminAccountDeleteParamDef,
	}),
	'admin/delete-all-files-of-a-user': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'write:admin:delete-all-files-of-a-user',
		},
		paramDef: adminDriveUserParamDef,
	}),
	'admin/drive/clean-remote-files': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:drive',
		},
		paramDef: z.object({}),
	}),
	'admin/drive/cleanup': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:drive',
		},
		paramDef: z.object({}),
	}),
	'admin/drive/files': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:drive',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					ref: 'DriveFile',
				},
			},
		},
		paramDef: adminDriveFilesParamDef,
	}),
	'admin/drive/show-file': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:drive',

			errors: {
				noSuchFile: {
					message: 'No such file.',
					code: 'NO_SUCH_FILE',
					id: 'caf3ca38-c6e5-472e-a30c-b05377dcc240',
				},
			},

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					id: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'id',
						example: 'xxxxxxxxxx',
					},
					createdAt: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'date-time',
					},
					userId: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'id',
						example: 'xxxxxxxxxx',
					},
					userHost: {
						type: 'string',
						optional: false,
						nullable: true,
						description: 'The local host is represented with `null`.',
					},
					md5: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'md5',
						example: '15eca7fba0480996e2245f5185bf39f2',
					},
					name: {
						type: 'string',
						optional: false,
						nullable: false,
						example: '192.jpg',
					},
					type: {
						type: 'string',
						optional: false,
						nullable: false,
						example: 'image/jpeg',
					},
					size: {
						type: 'number',
						optional: false,
						nullable: false,
						example: 51_469,
					},
					comment: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					blurhash: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					properties: {
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							width: {
								type: 'number',
								optional: true,
								nullable: false,
							},
							height: {
								type: 'number',
								optional: true,
								nullable: false,
							},
							orientation: {
								type: 'number',
								optional: true,
								nullable: false,
							},
							avgColor: {
								type: 'string',
								optional: true,
								nullable: false,
							},
						},
					},
					storedInternal: {
						type: 'boolean',
						optional: false,
						nullable: true,
						example: true,
					},
					url: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'url',
					},
					thumbnailUrl: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'url',
					},
					webpublicUrl: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'url',
					},
					accessKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					thumbnailAccessKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					webpublicAccessKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					uri: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					src: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					folderId: {
						type: 'string',
						optional: false,
						nullable: true,
						format: 'id',
						example: 'xxxxxxxxxx',
					},
					isSensitive: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					isLink: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					maybeSensitive: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					maybePorn: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					requestIp: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					requestHeaders: {
						type: 'object',
						optional: false,
						nullable: true,
					},
				},
			},
		},
		paramDef: adminDriveShowFileParamDef,
	}),
	'admin/federation/delete-all-files': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:federation',
		},
		paramDef: adminFederationHostParamDef,
	}),
	'admin/federation/refresh-remote-instance-metadata': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:federation',
		},
		paramDef: adminFederationHostParamDef,
	}),
	'admin/federation/remove-all-following': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:federation',
		},
		paramDef: adminFederationHostParamDef,
	}),
	'admin/federation/update-instance': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:federation',
		},
		paramDef: adminFederationUpdateInstanceParamDef,
	}),
	'admin/forward-abuse-user-report': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:resolve-abuse-user-report',

			errors: {
				noSuchAbuseReport: {
					message: 'No such abuse report.',
					code: 'NO_SUCH_ABUSE_REPORT',
					id: '8763e21b-d9bc-40be-acf6-54c1a6986493',
					kind: 'server',
					httpStatusCode: 404,
				},
			},
		},
		paramDef: adminForwardAbuseUserReportParamDef,
	}),
	'admin/get-index-stats': defineContract({
		meta: {
			allowQuery: true,
			requireCredential: true,
			requireAdmin: true,
			kind: 'read:admin:index-stats',

			tags: ['admin'],
			res: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						tablename: { type: 'string' },
						indexname: { type: 'string' },
					},
				},
			},
		},
		paramDef: adminStatsParamDef,
	}),
	'admin/get-table-stats': defineContract({
		meta: {
			allowQuery: true,
			requireCredential: true,
			requireAdmin: true,
			kind: 'read:admin:table-stats',

			tags: ['admin'],

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					databaseSize: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					tables: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'object',
							optional: false,
							nullable: false,
							properties: {
								name: { type: 'string', optional: false, nullable: false },
								count: { type: 'number', optional: false, nullable: false },
								dataSize: { type: 'number', optional: false, nullable: false },
								indexSize: { type: 'number', optional: false, nullable: false },
								totalSize: { type: 'number', optional: false, nullable: false },
							},
						},
					},
				},
				example: {
					databaseSize: 10_485_760,
					tables: [
						{
							name: 'note',
							count: 120,
							dataSize: 65_536,
							indexSize: 229_376,
							totalSize: 294_912,
						},
					],
				},
			},
		},
		paramDef: adminStatsParamDef,
	}),
	'admin/get-user-ips': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'read:admin:user-ips',
			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					properties: {
						ip: { type: 'string' },
						createdAt: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'date-time',
						},
					},
				},
			},
		},
		paramDef: adminGetUserIpsParamDef,
	}),
	'admin/invite/create': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:invite-codes',

			errors: {
				invalidDateTime: {
					message: 'Invalid date-time format',
					code: 'INVALID_DATE_TIME',
					id: 'f1380b15-3760-4c6c-a1db-5c3aaf1cbd49',
				},
			},

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					ref: 'InviteCode',
				},
			},
		},
		paramDef: adminInviteCreateParamDef,
	}),
	'admin/invite/list': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:invite-codes',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					ref: 'InviteCode',
				},
			},
		},
		paramDef: adminInviteListParamDef,
	}),
	'admin/meta': defineContract({
		meta: {
			allowQuery: true,
			tags: ['meta'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'read:admin:meta',

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					cacheRemoteFiles: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					cacheRemoteSensitiveFiles: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					emailRequiredForSignup: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableHcaptcha: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					hcaptchaSiteKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableCap: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					capSiteKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					capInstanceUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableRecaptcha: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					recaptchaSiteKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableTurnstile: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					turnstileSiteKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableTestcaptcha: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					googleAnalyticsMeasurementId: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					swPublickey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					mascotImageUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					bannerUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					serverErrorImageUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					infoImageUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					notFoundImageUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					iconUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					app192IconUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					app512IconUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableEmail: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableServiceWorker: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					translatorAvailable: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					silencedHosts: {
						type: 'array',
						optional: true,
						nullable: false,
						items: {
							type: 'string',
							optional: false,
							nullable: false,
						},
					},
					mediaSilencedHosts: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
							optional: false,
							nullable: false,
						},
					},
					pinnedUsers: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					hiddenTags: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					blockedHosts: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					sensitiveWords: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					prohibitedWords: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					prohibitedWordsForNameOfUser: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					bannedEmailDomains: {
						type: 'array',
						optional: true,
						nullable: false,
						items: {
							type: 'string',
							optional: false,
							nullable: false,
						},
					},
					preservedUsernames: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					hcaptchaSecretKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					capSecretKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					recaptchaSecretKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					turnstileSecretKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					sensitiveMediaDetection: {
						type: 'string',
						optional: false,
						nullable: false,
						enum: ['none', 'all', 'local', 'remote'],
					},
					sensitiveMediaDetectionSensitivity: {
						type: 'string',
						optional: false,
						nullable: false,
						enum: ['medium', 'low', 'high', 'veryLow', 'veryHigh'],
					},
					setSensitiveFlagAutomatically: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableSensitiveMediaDetectionForVideos: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					sensitiveMediaDetectionApiUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					sensitiveMediaDetectionApiKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					sensitiveMediaDetectionTimeout: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					sensitiveMediaDetectionMaxImagesPerRequest: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					proxyAccountId: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'id',
					},
					email: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					smtpSecure: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					smtpHost: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					smtpPort: {
						type: 'number',
						optional: false,
						nullable: true,
					},
					smtpUser: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					smtpPass: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					swPrivateKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					useObjectStorage: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					objectStorageBaseUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStorageBucket: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStoragePrefix: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStorageEndpoint: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStorageRegion: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStoragePort: {
						type: 'number',
						optional: false,
						nullable: true,
					},
					objectStorageAccessKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStorageSecretKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStorageUseSSL: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					objectStorageUseProxy: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					objectStorageSetPublicRead: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableIpLogging: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableActiveEmailValidation: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableVerifymailApi: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					verifymailAuthKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableTruemailApi: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					truemailInstance: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					truemailAuthKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					enableChartsForRemoteUser: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableChartsForFederatedInstances: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableStatsForFederatedInstances: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableServerMachineStats: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableIdenticonGeneration: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					manifestJsonOverride: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					policies: {
						type: 'object',
						optional: false,
						nullable: false,
					},
					enableFanoutTimeline: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableFanoutTimelineDbFallback: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					perLocalUserUserTimelineCacheMax: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					perRemoteUserUserTimelineCacheMax: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					perUserHomeTimelineCacheMax: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					perUserListTimelineCacheMax: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					notesPerOneAd: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					backgroundImageUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					deeplAuthKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					deeplIsPro: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					translatorProvider: {
						type: 'string',
						enum: ['deepl', 'libreTranslate'],
						optional: false,
						nullable: false,
					},
					libreTranslateApiUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					libreTranslateApiKey: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					defaultDarkTheme: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					defaultLightTheme: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					clientOptions: {
						ref: 'MetaClientOptions',
					},
					description: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					disableRegistration: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					signupRateLimitMinIntervalSeconds: {
						type: 'integer',
						optional: false,
						nullable: false,
					},
					signupRateLimitMaxPerHour: {
						type: 'integer',
						optional: false,
						nullable: false,
					},
					impressumUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					maintainerEmail: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					maintainerName: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					name: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					shortName: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					objectStorageS3ForcePathStyle: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					privacyPolicyUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					inquiryUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					repositoryUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					feedbackUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					themeColor: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					tosUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					uri: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					version: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					urlPreviewEnabled: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					urlPreviewAllowRedirect: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					urlPreviewTimeout: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					urlPreviewMaximumContentLength: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					urlPreviewRequireContentLength: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					urlPreviewUserAgent: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					urlPreviewSummaryProxyUrl: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					urlPreviewSensitiveList: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
							optional: false,
							nullable: false,
						},
					},
					federation: {
						type: 'string',
						enum: ['all', 'specified', 'none'],
						optional: false,
						nullable: false,
					},
					federationHosts: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
							optional: false,
							nullable: false,
						},
					},
					deliverSuspendedSoftware: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'object',
							optional: false,
							nullable: false,
							properties: {
								software: {
									type: 'string',
									optional: false,
									nullable: false,
								},
								versionRange: {
									type: 'string',
									optional: false,
									nullable: false,
								},
							},
						},
					},
					singleUserMode: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					ugcVisibilityForVisitor: {
						type: 'string',
						enum: ['all', 'local', 'none'],
						optional: false,
						nullable: false,
					},
					proxyRemoteFiles: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					signToActivityPubGet: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					allowExternalApRedirect: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					enableRemoteNotesCleaning: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					remoteNotesCleaningExpiryDaysForEachNotes: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					remoteNotesCleaningMaxProcessingDurationInMinutes: {
						type: 'number',
						optional: false,
						nullable: false,
					},
					showRoleBadgesOfRemoteUsers: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
				},
			},
		},
		paramDef: z.object({}),
	}),
	'admin/promo/create': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:promo',

			errors: {
				noSuchNote: {
					message: 'No such note.',
					code: 'NO_SUCH_NOTE',
					id: 'ee449fbe-af2a-453b-9cae-cf2fe7c895fc',
				},

				alreadyPromoted: {
					message: 'The note has already promoted.',
					code: 'ALREADY_PROMOTED',
					id: 'ae427aa2-7a41-484f-a18c-2c1104051604',
				},
			},
		},
		paramDef: adminPromoCreateParamDef,
	}),
	'admin/relays/add': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:relays',

			errors: {
				invalidUrl: {
					message: 'Invalid URL',
					code: 'INVALID_URL',
					id: 'fb8c92d3-d4e5-44e7-b3d4-800d5cef8b2c',
				},
			},

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					id: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'id',
					},
					inbox: {
						type: 'string',
						optional: false,
						nullable: false,
						format: 'url',
					},
					status: {
						type: 'string',
						optional: false,
						nullable: false,
						default: 'requesting',
						enum: ['requesting', 'accepted', 'rejected'],
					},
				},
			},
		},
		paramDef: adminRelaysWriteParamDef,
	}),
	'admin/relays/list': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:relays',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					properties: {
						id: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'id',
						},
						inbox: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'url',
						},
						status: {
							type: 'string',
							optional: false,
							nullable: false,
							default: 'requesting',
							enum: ['requesting', 'accepted', 'rejected'],
						},
					},
				},
			},
		},
		paramDef: adminRelaysListParamDef,
	}),
	'admin/relays/remove': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:relays',
		},
		paramDef: adminRelaysWriteParamDef,
	}),
	'admin/reset-password': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:reset-password',

			errors: {
				noSuchUser: {
					message: 'No such user.',
					code: 'NO_SUCH_USER',
					id: 'ccafc7fe-5074-4edd-9dc0-8ef9ef6a701d',
				},
				accessDenied: {
					message: 'Access denied.',
					code: 'ACCESS_DENIED',
					id: 'cda8f8ce-89a6-4f92-8055-33bbe0c1464d',
				},
			},

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					password: {
						type: 'string',
						optional: false,
						nullable: false,
						minLength: 8,
						maxLength: 8,
					},
				},
			},
		},
		paramDef: adminUserMaintenanceParamDef,
	}),
	'admin/resolve-abuse-user-report': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:resolve-abuse-user-report',

			errors: {
				noSuchAbuseReport: {
					message: 'No such abuse report.',
					code: 'NO_SUCH_ABUSE_REPORT',
					id: 'ac3794dd-2ce4-d878-e546-73c60c06b398',
					kind: 'server',
					httpStatusCode: 404,
				},
			},
		},
		paramDef: adminResolveAbuseUserReportParamDef,
	}),
	'admin/send-email': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:send-email',
		},
		paramDef: adminSendEmailParamDef,
	}),
	'admin/server-info': defineContract({
		meta: {
			allowQuery: true,
			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:server-info',

			tags: ['admin', 'meta'],

			res: {
				type: 'object',
				optional: false,
				nullable: false,
				properties: {
					machine: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					os: {
						type: 'string',
						optional: false,
						nullable: false,
						example: 'linux',
					},
					node: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					psql: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					redis: {
						type: 'string',
						optional: true,
						nullable: false,
						description: 'Valkey server version. The property name is retained for API compatibility.',
					},
					cpu: {
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							model: {
								type: 'string',
								optional: false,
								nullable: false,
							},
							cores: {
								type: 'number',
								optional: false,
								nullable: false,
							},
						},
					},
					mem: {
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							total: {
								type: 'number',
								optional: false,
								nullable: false,
								format: 'bytes',
							},
						},
					},
					fs: {
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							total: {
								type: 'number',
								optional: false,
								nullable: false,
								format: 'bytes',
							},
							used: {
								type: 'number',
								optional: false,
								nullable: false,
								format: 'bytes',
							},
						},
					},
					net: {
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							interface: {
								type: 'string',
								optional: false,
								nullable: false,
								example: 'eth0',
							},
						},
					},
				},
			},
		},
		paramDef: adminServerInfoParamDef,
	}),
	'admin/show-moderation-logs': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'read:admin:show-moderation-log',

			res: {
				type: 'array',
				optional: false,
				nullable: false,
				items: {
					type: 'object',
					optional: false,
					nullable: false,
					properties: {
						id: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'id',
						},
						createdAt: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'date-time',
						},
						type: {
							type: 'string',
							optional: false,
							nullable: false,
						},
						info: {
							type: 'object',
							optional: false,
							nullable: false,
						},
						userId: {
							type: 'string',
							optional: false,
							nullable: false,
							format: 'id',
						},
						user: {
							type: 'object',
							optional: false,
							nullable: false,
							ref: 'UserDetailedNotMe',
						},
					},
				},
			},
		},
		paramDef: adminShowModerationLogsParamDef,
	}),
	'admin/show-user': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:show-user',

			res: {
				type: 'object',
				nullable: false,
				optional: false,
				properties: {
					email: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					emailVerified: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					followedMessage: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					autoAcceptFollowed: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					noCrawle: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					preventAiLearning: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					alwaysMarkNsfw: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					autoSensitive: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					carefulBot: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					injectFeaturedNote: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					receiveAnnouncementEmail: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					mutedWords: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							anyOf: [
								{
									type: 'string',
								},
								{
									type: 'array',
									items: {
										type: 'string',
									},
								},
							],
						},
					},
					mutedInstances: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'string',
						},
					},
					notificationRecieveConfig: {
						type: 'object',
						optional: false,
						nullable: false,
						properties: {
							note: { optional: true, ...notificationRecieveConfig },
							follow: { optional: true, ...notificationRecieveConfig },
							mention: { optional: true, ...notificationRecieveConfig },
							reply: { optional: true, ...notificationRecieveConfig },
							renote: { optional: true, ...notificationRecieveConfig },
							quote: { optional: true, ...notificationRecieveConfig },
							reaction: { optional: true, ...notificationRecieveConfig },
							pollEnded: { optional: true, ...notificationRecieveConfig },
							scheduledNotePosted: { optional: true, ...notificationRecieveConfig },
							scheduledNotePostFailed: { optional: true, ...notificationRecieveConfig },
							receiveFollowRequest: { optional: true, ...notificationRecieveConfig },
							followRequestAccepted: { optional: true, ...notificationRecieveConfig },
							roleAssigned: { optional: true, ...notificationRecieveConfig },
							chatRoomInvitationReceived: { optional: true, ...notificationRecieveConfig },
							app: { optional: true, ...notificationRecieveConfig },
							test: { optional: true, ...notificationRecieveConfig },
						},
					},
					isModerator: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					isSilenced: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					isSuspended: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					isHibernated: {
						type: 'boolean',
						optional: false,
						nullable: false,
					},
					lastActiveDate: {
						type: 'string',
						optional: false,
						nullable: true,
					},
					moderationNote: {
						type: 'string',
						optional: false,
						nullable: false,
					},
					signins: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							ref: 'Signin',
						},
					},
					policies: {
						type: 'object',
						optional: false,
						nullable: false,
						ref: 'RolePolicies',
					},
					roles: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'object',
							ref: 'Role',
						},
					},
					roleAssigns: {
						type: 'array',
						optional: false,
						nullable: false,
						items: {
							type: 'object',
							properties: {
								createdAt: {
									type: 'string',
									optional: false,
									nullable: false,
								},
								expiresAt: {
									type: 'string',
									optional: false,
									nullable: true,
								},
								roleId: {
									type: 'string',
									optional: false,
									nullable: false,
								},
							},
						},
					},
				},
			},
		},
		paramDef: adminShowUserParamDef,
	}),
	'admin/show-users': defineContract({
		meta: {
			allowQuery: true,
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'read:admin:show-user',

			res: {
				type: 'array',
				nullable: false,
				optional: false,
				items: {
					type: 'object',
					nullable: false,
					optional: false,
					ref: 'UserDetailed',
				},
			},
		},
		paramDef: adminShowUsersParamDef,
	}),
	'admin/suspend-user': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:suspend-user',
		},
		paramDef: adminUserSuspensionParamDef,
	}),
	'admin/unset-mfa': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:unset-mfa',

			errors: {
				noSuchUser: {
					message: 'No such user.',
					code: 'NO_SUCH_USER',
					id: 'ccafc7fe-5074-4edd-9dc0-8ef9ef6a701d',
				},
				accessDenied: {
					message: 'Access denied.',
					code: 'ACCESS_DENIED',
					id: 'cda8f8ce-89a6-4f92-8055-33bbe0c1464d',
				},
			},
		},
		paramDef: adminUserMaintenanceParamDef,
	}),
	'admin/unset-user-avatar': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:unset-user-avatar',
		},
		paramDef: adminUserMaintenanceParamDef,
	}),
	'admin/unset-user-banner': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:unset-user-banner',
		},
		paramDef: adminUserMaintenanceParamDef,
	}),
	'admin/unsuspend-user': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:unsuspend-user',
		},
		paramDef: adminUserSuspensionParamDef,
	}),
	'admin/update-abuse-user-report': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:resolve-abuse-user-report',

			errors: {
				noSuchAbuseReport: {
					message: 'No such abuse report.',
					code: 'NO_SUCH_ABUSE_REPORT',
					id: '15f51cf5-46d1-4b1d-a618-b35bcbed0662',
					kind: 'server',
					httpStatusCode: 404,
				},
			},
		},
		paramDef: adminUpdateAbuseUserReportParamDef,
	}),
	'admin/update-meta': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireAdmin: true,
			kind: 'write:admin:meta',
		},
		paramDef: adminUpdateMetaParamDef,
	}),
	'admin/update-proxy-account': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:account',

			res: {
				type: 'object',
				nullable: false,
				optional: false,
				ref: 'UserDetailed',
			},
		},
		paramDef: adminUpdateProxyAccountParamDef,
	}),
	'admin/update-user-note': defineContract({
		meta: {
			tags: ['admin'],

			requireCredential: true,
			requireModerator: true,
			kind: 'write:admin:user-note',
		},
		paramDef: adminUpdateUserNoteParamDef,
	}),
};
