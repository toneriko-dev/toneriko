/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	fetchAccessTokenByTokenFromDatabase,
	updateAccessTokenLastUsedAtInDatabase,
} from '@/core/app/access-token-store.js';
import {
	fetchLocalUserByIdFromDatabase,
	fetchLocalUserByNativeTokenWithRolesVersionFromDatabase,
} from '@/core/user/user-store.js';
import { memoizeInRequest } from '@/misc/request-scope.js';
import { ROLES_VERSION_MEMO_KEY } from '@/core/role/role-policy.js';
import { deserializeAccessToken } from '@/db/schema/access-token.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { isNativeUserToken } from '@/misc/token.js';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type { MiLocalUser } from '@/models/User.js';
import {
	accessDeniedError,
	accountMovedError,
	authenticationFailedError,
	credentialRequiredError,
	permissionDeniedError,
	userSuspendedError,
} from '../error.js';

export type AuthDependencies = {
	db: MiDrizzleDatabase;
};

export type Authenticated = {
	user: MiLocalUser | null;
	token: MiAccessToken | null;
};

/** 削除の処理中のアカウントのトークンは、行が残っていても無効なトークンとして扱う。 */
export async function authenticateApiToken(
	deps: AuthDependencies,
	token: string | null | undefined,
): Promise<Authenticated> {
	if (token == null) {
		return { user: null, token: null };
	}

	if (isNativeUserToken(token)) {
		const found = await fetchLocalUserByNativeTokenWithRolesVersionFromDatabase(deps.db, token);
		if (found == null || found.user.isDeleted) {
			throw authenticationFailedError();
		}

		// 認証と同じ往復で取った世代番号をリクエスト内に置き、続くロール解決の DB 読みを省く
		void memoizeInRequest(ROLES_VERSION_MEMO_KEY, () => Promise.resolve(found.rolesVersion));

		return { user: found.user, token: null };
	}

	const accessToken = await fetchAccessTokenByTokenFromDatabase(deps.db, token);
	if (accessToken == null) {
		throw authenticationFailedError();
	}

	void updateAccessTokenLastUsedAtInDatabase(deps.db, accessToken.id, new Date());

	const user = await fetchLocalUserByIdFromDatabase(deps.db, accessToken.userId);
	if (user == null || user.isDeleted) {
		throw authenticationFailedError();
	}

	return {
		user,
		token: deserializeAccessToken(accessToken),
	};
}

export function assertCredential(auth: Authenticated): asserts auth is {
	user: MiLocalUser;
	token: MiAccessToken | null;
} {
	if (auth.user == null) {
		throw credentialRequiredError();
	}
	if (auth.user.isSuspended) {
		throw userSuspendedError();
	}
}

export function assertOptionalCredential(auth: Authenticated): void {
	if (auth.user?.isSuspended) {
		throw userSuspendedError();
	}
}

export function assertTokenPermission(auth: { token: MiAccessToken | null }, permission: string): void {
	if (auth.token != null && !auth.token.permission.includes(permission)) {
		throw permissionDeniedError();
	}
}

export function assertSecureCredential(auth: { user: MiLocalUser; token: MiAccessToken | null }): void {
	if (auth.token != null) {
		throw accessDeniedError();
	}
}

export function assertProhibitMoved(user: MiLocalUser): void {
	if (user.movedToUri != null) {
		throw accountMovedError();
	}
}
