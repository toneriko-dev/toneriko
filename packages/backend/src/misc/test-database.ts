/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Config } from '@/config.js';

/** 名前を `-` と `_` で区切った語に `test` があるものを、中身を消してよいテスト専用の DB とする。 */
const TEST_DATABASE_NAME = /(?:^|[-_])test(?:[-_]|$)/;

export class NotTestDatabaseError extends Error {
	public override readonly name = 'NotTestDatabaseError';
}

/**
 * DB の中身を消す処理が、消す前に呼ぶ。`connectedName` には、これから消す接続で読んだ current_database() を渡す。
 */
export function assertTestDatabase(connectedName: string | undefined, config: Pick<Config, 'database'>): void {
	const configuredName = config.database.primary.name;
	if (connectedName !== configuredName) {
		throw new NotTestDatabaseError(
			`Refusing to reset the database: connected to "${connectedName}", but the config names "${configuredName}".`,
		);
	}
	if (!TEST_DATABASE_NAME.test(connectedName)) {
		throw new NotTestDatabaseError(
			`Refusing to reset the database "${connectedName}": the name of a test database must contain "test" as a word separated by "-" or "_".`,
		);
	}
}
