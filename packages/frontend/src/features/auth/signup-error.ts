/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { i18n } from '@/i18n.js';

/** 登録のエラーのうち、利用者か管理者が対処できるものの説明。ほかは null。 */
export function getSignupErrorText(code: string | undefined): string | null {
	switch (code) {
		case 'INVITATION_REQUIRED':
		case 'INVALID_INVITATION_CODE':
			return i18n.ts._signup.invalidInvitationCode;
		case 'DUPLICATED_USERNAME':
		case 'USED_USERNAME':
			return i18n.ts._signup.usernameTaken;
		case 'EMAIL_REQUIRED_FOR_SIGNUP':
		case 'INVALID_EMAIL_ADDRESS':
			return i18n.ts._signup.invalidEmailAddress;
		case 'EMAIL_NOT_CONFIGURED':
			return i18n.ts._signup.emailNotConfigured;
		case 'EMAIL_SEND_FAILED':
			return i18n.ts._signup.emailSendFailed;
		case 'RATE_LIMIT_EXCEEDED':
			return i18n.ts.rateLimitExceeded;
		default:
			return null;
	}
}
