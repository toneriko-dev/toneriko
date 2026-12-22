/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { SQL } from 'bun';
import { drizzle } from 'drizzle-orm/bun-sql';
import type { Config } from '@/config.js';
import { createDrizzleQueryLogger } from '@/drizzle.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';
import { resolveDatabasePoolSize } from '@/misc/process-topology.js';
import { createLogger } from '@/logger.js';
import { registerPlanCacheDatabase } from '@/db/prepared.js';

const logger = createLogger('db').createSubLogger('bun-sql', 'gray');

export type BunSqlRuntime = {
	db: MiDrizzleDatabase;
	close: () => Promise<void>;
};

type BunSqlQuery = {
	values: () => Promise<unknown[][]>;
	then: <T>(onFulfilled: (rows: unknown[]) => T, onRejected?: (error: unknown) => T) => Promise<T>;
};

type DrizzleBunSqlClient = {
	unsafe: (query: string, params?: unknown[]) => BunSqlQuery;
	begin: (callback: (client: DrizzleBunSqlClient) => Promise<unknown>) => Promise<unknown>;
	savepoint: (callback: (client: DrizzleBunSqlClient) => Promise<unknown>) => Promise<unknown>;
};

function padNumber(value: number, length = 2): string {
	return String(Math.abs(value)).padStart(length, '0');
}

// Bun.sql は Date を `toString()` (例: `Fri Aug 07 2026 03:29:40 GMT+0900 (Japan Standard Time)`) で送るため
// PostgreSQL が `time zone "gmt+0900" not recognized` で拒否する。ローカル時刻 +
// オフセット表記へ変換する。
function encodeDate(value: Date): string {
	const offsetMinutes = -value.getTimezoneOffset();
	const sign = offsetMinutes < 0 ? '-' : '+';
	const date = `${padNumber(value.getFullYear(), 4)}-${padNumber(value.getMonth() + 1)}-${padNumber(value.getDate())}`;
	const time = `${padNumber(value.getHours())}:${padNumber(value.getMinutes())}:${padNumber(value.getSeconds())}.${padNumber(value.getMilliseconds(), 3)}`;
	const offset = `${sign}${padNumber(Math.trunc(offsetMinutes / 60))}:${padNumber(offsetMinutes % 60)}`;
	return `${date}T${time}${offset}`;
}

function encodePostgresArrayElement(value: unknown): string {
	if (value == null) {
		return 'NULL';
	}
	if (Array.isArray(value)) {
		return encodePostgresArray(value);
	}
	const text = value instanceof Date ? encodeDate(value) : String(value);
	return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function encodePostgresArray(values: readonly unknown[]): string {
	return `{${values.map(encodePostgresArrayElement).join(',')}}`;
}

// Bun.sql は JS の配列を PostgreSQL の配列パラメータへ変換しないため、`= ANY($1)` に配列を渡すと
// `malformed array literal` で落ちる。ドライバ境界で配列リテラルへ変換する。
function toBunSqlParameter(param: unknown): unknown {
	if (Array.isArray(param)) {
		return encodePostgresArray(param);
	}
	if (param instanceof Date) {
		return encodeDate(param);
	}
	return param;
}

// Bun.sql は行の配列そのものを返す。`db.execute()` の戻り値を `result.rows` / `result.rowCount` で読む
// コード (DatabaseQueryResult) のために、その配列へ `rows` と `rowCount` を足す。
function withRowsResultShape(rows: unknown): unknown {
	if (!Array.isArray(rows)) {
		return rows;
	}
	const affected = (rows as { count?: number }).count;
	Object.defineProperty(rows, 'rows', { value: rows, configurable: true });
	Object.defineProperty(rows, 'rowCount', { value: affected ?? rows.length, configurable: true });
	return rows;
}

// Bun.sql の PostgresError は SQLSTATE を `errno` に入れ、`code` には `ERR_POSTGRES_SERVER_ERROR` を入れる。
// 一意制約違反 (23505) やタイムアウト (57014) を `code` で判定している呼び出し側のために、`code` を SQLSTATE へ置き換える。
export function normalizeDatabaseError(error: unknown): unknown {
	if (error == null || typeof error !== 'object') {
		return error;
	}
	const candidate = error as { code?: unknown; errno?: unknown };
	if (candidate.code !== 'ERR_POSTGRES_SERVER_ERROR' || typeof candidate.errno !== 'string') {
		return error;
	}
	Object.defineProperty(error, 'code', { value: candidate.errno, configurable: true, writable: true });
	return error;
}

/**
 * Bun.sql の begin は、接続の空き待ちや新しい接続の確立を挟むと、callback を呼び出し元ではなく接続を返した
 * 側の非同期文脈 (または空の文脈) で呼ぶ。AsyncLocalStorage に載るリクエスト内 memo や trace context が
 * 他の同時リクエストのものに入れ替わるため、呼び出し時点の文脈を取っておき callback をその中で実行する。
 * savepoint も同じ形で callback を受けるので同じく包む。
 */
function runTransactionCallback(
	start: (callback: (tx: SQL) => Promise<unknown>) => Promise<unknown>,
	callback: (client: DrizzleBunSqlClient) => Promise<unknown>,
): Promise<unknown> {
	const runInCallerContext = AsyncLocalStorage.snapshot();
	return start((tx) => runInCallerContext(() => callback(wrapBunSqlClient(tx)))).catch((error: unknown) => {
		throw normalizeDatabaseError(error);
	});
}

function wrapBunSqlClient(client: SQL): DrizzleBunSqlClient {
	return {
		unsafe: (queryText, params) => {
			// Bun.sql のクエリオブジェクトは遅延実行。`.values()` と await のどちらが先に来るか
			// ドライバ側の分岐次第なので、ここでは実行せずに包むだけにする。
			const query =
				params == null || params.length === 0
					? client.unsafe(queryText)
					: client.unsafe(queryText, params.map(toBunSqlParameter) as never[]);
			return {
				values: () =>
					(query.values() as Promise<unknown[][]>).catch((error: unknown) => {
						throw normalizeDatabaseError(error);
					}),
				then: (onFulfilled, onRejected) =>
					(query.then(withRowsResultShape) as Promise<unknown[]>).then(onFulfilled, (error: unknown) => {
						const normalized = normalizeDatabaseError(error);
						if (onRejected != null) {
							return onRejected(normalized);
						}
						throw normalized;
					}),
			};
		},
		begin: (callback) => runTransactionCallback((wrapped) => client.begin(wrapped), callback),
		savepoint: (callback) => runTransactionCallback((wrapped) => client.savepoint(wrapped), callback),
	};
}

function buildConnectionUrl(config: Config): string {
	const primary = config.database.primary;
	const url = new URL(`postgres://${primary.host}:${primary.port}/${encodeURIComponent(primary.name)}`);
	url.username = encodeURIComponent(primary.user);
	url.password = encodeURIComponent(primary.password);
	// Bun.sql には接続確立時にSQLを流すフックが無いので、statement_timeout は startup parameter で渡す。
	url.searchParams.set('statement_timeout', `${config.database.pool.statementTimeoutMs}`);
	return url.toString();
}

/**
 * Bun.sql の idleTimeout は使われていない接続だけを閉じ、応答待ちのクエリや予約中の接続は切らない。
 * 使い終えたら呼び出し側がすぐ閉じる接続では 0 (無効) を渡す。
 */
export function createBunSqlClient(
	config: Config,
	maxConnections = resolveDatabasePoolSize(config),
	options: { idleTimeoutSeconds?: number; prepare?: boolean } = {},
): SQL {
	return new SQL(buildConnectionUrl(config), {
		max: maxConnections,
		idleTimeout: options.idleTimeoutSeconds ?? Math.ceil(config.database.pool.idleConnectionTimeoutMs / 1000),
		connectionTimeout: Math.ceil(config.database.pool.connectionTimeoutMs / 1000),
		// デフォルトは無名の文で、実行のたびに値に合わせて計画する。名前付き (prepare: true) は計画を使い回すので、
		// 値で最適な計画が変わる文では generic plan に落ちて遅くなる (ホームタイムラインの DB 読みなど)。
		prepare: options.prepare ?? false,
		...(config.database.primary.ssl == null ? {} : { ssl: config.database.primary.ssl }),
	});
}

export function createBunSqlDatabase(client: SQL, config: Config): MiDrizzleDatabase {
	const queryLogger = createDrizzleQueryLogger(config);
	const db = drizzle({
		client: wrapBunSqlClient(client) as unknown as SQL,
		...(queryLogger === undefined ? {} : { logger: queryLogger }),
	});

	return db as unknown as MiDrizzleDatabase;
}

/**
 * defineCachedQueryPlan の文に接続総数の 1/4 を割り当てる。値によらず計画が同じ文だけを名前付きで実行する。
 * 混合負荷では PostgreSQL の時間の約 4 割が計画作成で、主キーの 1 行取得でも実行より計画の作成のほうが
 * 数倍かかる。通常用と計画キャッシュ用を合わせた接続総数は変えない。
 */
const PLAN_CACHE_CONNECTION_SHARE = 4;

export function createBunSqlRuntime(config: Config): BunSqlRuntime {
	const maxConnections = resolveDatabasePoolSize(config);
	const planCacheConnections = Math.floor(maxConnections / PLAN_CACHE_CONNECTION_SHARE);
	const client = createBunSqlClient(config, maxConnections - planCacheConnections);
	const db = createBunSqlDatabase(client, config);
	logger.info(
		`Using Bun.sql driver (max: ${maxConnections - planCacheConnections} connections + ${planCacheConnections} for cached plans)`,
	);
	if (planCacheConnections === 0) {
		return { db, close: () => client.close() };
	}

	const planCacheClient = createBunSqlClient(config, planCacheConnections, { prepare: true });
	registerPlanCacheDatabase(db, createBunSqlDatabase(planCacheClient, config));
	return {
		db,
		close: async () => {
			await Promise.all([client.close(), planCacheClient.close()]);
		},
	};
}
