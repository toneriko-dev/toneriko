/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { z } from 'zod';
import { fetchUserByIdOrFailFromDatabase } from '@/core/user/user-store.js';
import {
	countVerifiedUserProfilesByEmailFromDatabase,
	fetchUserProfileByEmailVerifyCodeFromDatabase,
	lockUserProfileByUserIdInDatabase,
	updateUserProfileInDatabase,
} from '@/core/user/user-profile-store.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { acquireAdvisoryTransactionLockInDatabase } from '@/misc/db-advisory-lock.js';
import { ApiError } from '../error.js';
import type { MainStreamPublisher } from '../../../core/notification/notification.js';
import { packMeDetailed } from '../user/user.js';
import type { UserPackingDependencies } from '../../../core/user/user-packing.js';
import { parseApiParams } from '../validation.js';

export type VerifyEmailDependencies = UserPackingDependencies & {
	db: MiDrizzleDatabase;
	publishMainStream?: MainStreamPublisher;
};

export const verifyEmailParamDef = z.object({
	code: z.string(),
});

function noSuchCodeError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'No such code.',
		code: 'NO_SUCH_CODE',
		id: '97c1f576-e4b8-4b8a-a6dc-9cb65e7f6f85',
	});
}

function usedEmailAddressError(): ApiError {
	return new ApiError({
		status: 400,
		message: 'This email address is already in use.',
		code: 'USED_EMAIL_ADDRESS',
		id: 'ee4a2c40-3a5a-4a0e-9d1c-6f5c0b8f6c57',
	});
}

export async function handleApiVerifyEmail(
	deps: VerifyEmailDependencies,
	body: Record<string, unknown>,
): Promise<void> {
	const params = parseApiParams(verifyEmailParamDef, body);
	const found = await fetchUserProfileByEmailVerifyCodeFromDatabase(deps.db, params.code);
	const email = found?.email;

	if (found == null || email == null) {
		throw noSuchCodeError();
	}

	// 新規登録の確認と同じ宛先のロックを使い、確認済みのアカウントを 1 つのアドレスに 1 つまでにする。
	const profile = await deps.db.transaction(async (tx) => {
		await acquireAdvisoryTransactionLockInDatabase(tx, 'signup-email', email.toLowerCase());
		const current = await lockUserProfileByUserIdInDatabase(tx, found.userId);
		// ロックを待つ間に、確認が済むか、別のアドレスへ変わることがある。
		if (current.emailVerifyCode !== params.code || current.email !== email) {
			throw noSuchCodeError();
		}
		if ((await countVerifiedUserProfilesByEmailFromDatabase(tx, email)) !== 0) {
			throw usedEmailAddressError();
		}
		await updateUserProfileInDatabase(tx, found.userId, {
			emailVerified: true,
			emailVerifyCode: null,
		});
		return current;
	});

	const user = await fetchUserByIdOrFailFromDatabase(deps.db, profile.userId);
	deps.publishMainStream?.(
		profile.userId,
		'meUpdated',
		await packMeDetailed(deps, user, {
			includeSecrets: true,
			profile: {
				...profile,
				emailVerified: true,
				emailVerifyCode: null,
			},
		}),
	);
}
