/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { dateUTC, isTimeSame, isTimeBefore, subtractTime, addTime } from '@/misc/prelude/time.js';
import type { Logger } from '@/logger.js';
import type { MiDrizzleDatabase } from '@/drizzle.js';

/** `chartDb` 本体でもトランザクションでも同じように使えるよう、必要な口だけ切り出したもの */
type ChartQueryExecutor = Pick<MiDrizzleDatabase, 'execute'>;

const COLUMN_PREFIX = '___' as const;
const UNIQUE_TEMP_COLUMN_PREFIX = 'unique_temp___' as const;
const COLUMN_DELIMITER = '_' as const;

export type ChartSchema = Record<
	string,
	{
		uniqueIncrement?: boolean;

		intersection?: string[] | readonly string[];

		range?: 'big' | 'small' | 'medium';

		accumulate?: boolean;
	}
>;

type ChartColumnDefinition = {
	type: 'integer' | 'bigint' | 'smallint' | 'varchar';
	array?: boolean;
	default?: string | number;
	generated?: boolean;
	length?: number;
};

export type ChartEntity = {
	name: string;
	tableName: string;
	columns: Record<string, ChartColumnDefinition>;
	uniqueColumns: string[];
};

type KeyToColumnName<T extends string> = T extends `${infer R1}.${infer R2}`
	? `${R1}${typeof COLUMN_DELIMITER}${KeyToColumnName<R2>}`
	: T;

type Columns<S extends ChartSchema> = {
	[K in keyof S as `${typeof COLUMN_PREFIX}${KeyToColumnName<string & K>}`]: number;
};

type TempColumnsForUnique<S extends ChartSchema> = {
	[
		K in keyof S as `${typeof UNIQUE_TEMP_COLUMN_PREFIX}${KeyToColumnName<string & K>}`
	]: S[K]['uniqueIncrement'] extends true ? string[] : never;
};

type RawRecord<S extends ChartSchema> = {
	id: number;

	group?: string | null;

	date: number;
} & TempColumnsForUnique<S> &
	Columns<S>;

/**
 * 列の型 (smallint / integer) の範囲。超える値を書くと UPDATE ごと失敗し、
 * 値が範囲外のままでは再試行も失敗する (instance の requests.* などは smallint で、日次の行は 32767 を超えうる)。
 * bigint は実質超えないので範囲を持たない。
 */
function columnRange(range: ChartSchema[string]['range']): { min: number; max: number } | null {
	if (range === 'big') return null;
	if (range === 'small') return { min: -32768, max: 32767 };
	return { min: -2147483648, max: 2147483647 };
}

function clampToColumn(value: number, range: ChartSchema[string]['range']): number {
	const bounds = columnRange(range);
	return bounds == null ? value : Math.min(Math.max(value, bounds.min), bounds.max);
}

const camelToSnake = (str: string): string => {
	return str.replaceAll(/([A-Z])/g, (s) => '_' + s.charAt(0).toLowerCase());
};

const removeDuplicates = <T>(array: T[]) => Array.from(new Set(array));

const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;

const identifierSql = (value: string): SQL => sql.raw(quoteIdentifier(value));

const hashedRelationName = (prefix: string, ...parts: string[]): string => {
	const hash = createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 32);
	return `${prefix}_${hash}`;
};

const arrayValueSql = (value: unknown[]): SQL => {
	return sql`ARRAY[${sql.join(
		value.map((item) => sql`${item}`),
		sql`, `,
	)}]::varchar[]`;
};

const assignmentValueSql = (value: number | SQL | unknown[]): SQL => {
	if (Array.isArray(value)) {
		return arrayValueSql(value);
	}

	return sql`${value}`;
};

type Commit<S extends ChartSchema> = {
	[K in keyof S]?: S[K]['uniqueIncrement'] extends true ? string[] : number;
};

export type KVs<S extends ChartSchema> = {
	[K in keyof S]: number;
};

type ChartResult<T extends ChartSchema> = {
	[P in keyof T]: number[];
};

type UnionToIntersection<T> = (T extends any ? (x: T) => any : never) extends (x: infer R) => any ? R : never;

type UnflattenSingleton<K extends string, V> = K extends `${infer A}.${infer B}`
	? { [_ in A]: UnflattenSingleton<B, V> }
	: { [_ in K]: V };

type Unflatten<T extends Record<string, unknown>> = UnionToIntersection<
	{
		[K in Extract<keyof T, string>]: UnflattenSingleton<K, T[K]>;
	}[Extract<keyof T, string>]
>;

type ToJsonSchema<S> = {
	type: 'object';
	properties: {
		[K in keyof S]: S[K] extends number[] ? { type: 'array'; items: { type: 'number' } } : ToJsonSchema<S[K]>;
	};
	required: (keyof S)[];
};

type JsonSchemaBuilderNode = {
	type: 'object' | 'array';
	properties?: Record<string, JsonSchemaBuilderNode>;
	items?: { type: 'number' };
	required?: string[];
};

export function getJsonSchema<S extends ChartSchema>(schema: S): ToJsonSchema<Unflatten<ChartResult<S>>> {
	const unflatten = (str: string, parent: JsonSchemaBuilderNode) => {
		const keys = str.split('.');
		const key = keys.shift();
		const nextKey = keys[0];

		if (key == null) {
			return;
		}

		parent.properties ??= {};
		if (parent.properties[key] == null) {
			parent.properties[key] = nextKey
				? {
						type: 'object',
						properties: {},
						required: [],
					}
				: {
						type: 'array',
						items: {
							type: 'number',
						},
					};
		}

		if (nextKey) {
			unflatten(keys.join('.'), parent.properties[key]);
		}
	};

	const jsonSchema: JsonSchemaBuilderNode = {
		type: 'object',
		properties: {},
		required: [],
	};

	for (const k in schema) {
		unflatten(k, jsonSchema);
	}

	return jsonSchema as ToJsonSchema<Unflatten<ChartResult<S>>>;
}

/**
 * 保存間隔中に積んだ差分を 1 つにまとめる。数値は足し、一意集計の値は重複を除いて集める。
 * 配列を concat でつなぎ直すと件数の 2 乗の複写になる。
 * 重複を除かないと、同じ値が保存済みの一時列へ繰り返し追記され、以後の保存も重くなる。
 */
export function mergeChartDiffs(diffs: Iterable<Record<string, number | string[]>>): Record<string, number | string[]> {
	const numbers = new Map<string, number>();
	const uniques = new Map<string, Set<string>>();
	for (const diff of diffs) {
		for (const [k, v] of Object.entries(diff)) {
			if (typeof v === 'number') {
				numbers.set(k, (numbers.get(k) ?? 0) + v);
				continue;
			}
			const values = uniques.get(k);
			if (values == null) uniques.set(k, new Set(v));
			else for (const item of v) values.add(item);
		}
	}
	const merged: Record<string, number | string[]> = {};
	for (const [k, v] of numbers) merged[k] = v;
	for (const [k, v] of uniques) merged[k] = [...v];
	return merged;
}

function convertSchemaToColumnDefinitions(schema: ChartSchema): Record<string, ChartColumnDefinition> {
	const columns = {} as Record<string, ChartColumnDefinition>;
	for (const [k, v] of Object.entries(schema)) {
		const name = k.replaceAll('.', COLUMN_DELIMITER);
		const type = v.range === 'big' ? 'bigint' : v.range === 'small' ? 'smallint' : 'integer';
		if (v.uniqueIncrement) {
			columns[UNIQUE_TEMP_COLUMN_PREFIX + name] = {
				type: 'varchar',
				array: true,
				default: '{}',
			};
		}
		columns[COLUMN_PREFIX + name] = {
			type,
			default: 0,
		};
	}
	return columns;
}

function dateToTimestamp(x: Date): number {
	return Math.floor(x.getTime() / 1000);
}

function parseDate(date: Date): [number, number, number, number, number, number, number] {
	const y = date.getUTCFullYear();
	const m = date.getUTCMonth();
	const d = date.getUTCDate();
	const h = date.getUTCHours();
	const _m = date.getUTCMinutes();
	const _s = date.getUTCSeconds();
	const _ms = date.getUTCMilliseconds();

	return [y, m, d, h, _m, _s, _ms];
}

function getCurrentDate() {
	return parseDate(new Date());
}

function defaultValueSql(value: string | number): string {
	return typeof value === 'number' ? value.toString() : `'${value.replaceAll("'", "''")}'`;
}

function columnDefinitionSql(name: string, definition: ChartColumnDefinition): string {
	const type = definition.generated
		? 'SERIAL'
		: definition.array
			? `${definition.type}[]`
			: definition.type === 'varchar' && definition.length != null
				? `character varying(${definition.length})`
				: definition.type;
	const defaultValue = definition.default == null ? '' : ` DEFAULT ${defaultValueSql(definition.default)}`;

	return `${quoteIdentifier(name)} ${type} NOT NULL${defaultValue}`;
}

export function entityToCreateTableSql(entity: ChartEntity): string[] {
	const uniqueColumns = entity.uniqueColumns.map((column) => quoteIdentifier(column)).join(', ');
	const tableName = quoteIdentifier(entity.tableName);
	const columns = Object.entries(entity.columns).map(([name, definition]) => columnDefinitionSql(name, definition));
	const relationKey = [entity.tableName, ...entity.uniqueColumns].join(':');

	return [
		`CREATE TABLE ${tableName} (${[
			...columns,
			`CONSTRAINT ${quoteIdentifier(hashedRelationName('UQ', relationKey))} UNIQUE (${uniqueColumns})`,
			`CONSTRAINT ${quoteIdentifier(hashedRelationName('PK', entity.tableName, 'id'))} PRIMARY KEY ("id")`,
		].join(', ')})`,
		`CREATE UNIQUE INDEX ${quoteIdentifier(hashedRelationName('IDX', relationKey))} ON ${tableName} (${uniqueColumns})`,
	];
}

export function schemaToEntity(
	name: string,
	schema: ChartSchema,
	grouped = false,
): {
	hour: ChartEntity;
	day: ChartEntity;
} {
	const createEntity = (span: 'hour' | 'day'): ChartEntity => ({
		name: span === 'hour' ? `ChartX${name}` : span === 'day' ? `ChartDayX${name}` : (new Error('not happen') as never),
		tableName:
			span === 'hour'
				? `__chart__${camelToSnake(name)}`
				: span === 'day'
					? `__chart_day__${camelToSnake(name)}`
					: (new Error('not happen') as never),
		columns: {
			id: {
				type: 'integer',
				generated: true,
			},
			date: {
				type: 'integer',
			},
			...(grouped
				? {
						group: {
							type: 'varchar',
							length: 128,
						},
					}
				: {}),
			...convertSchemaToColumnDefinitions(schema),
		},
		uniqueColumns: grouped ? ['date', 'group'] : ['date'],
	});

	return {
		hour: createEntity('hour'),
		day: createEntity('day'),
	};
}

export type ChartSaveLimiter = (save: () => Promise<void>) => Promise<void>;

/**
 * 失敗までにこの時間が掛かったグループがあれば、DB か Valkey が応答していないとみなす。
 * 接続 (5 秒) とコマンド (10 秒) の時間切れの既定値より短く、SQL のエラーがすぐ返る場合より長くする。
 */
const UNRESPONSIVE_SAVE_MS = 3000;

export type ChartOptions<T extends ChartSchema> = {
	db: MiDrizzleDatabase;
	lock: (key: string) => Promise<() => void>;
	/** グループごとの保存を、空きができるまで待たせて実行する。全チャートで共有し、保存が使う DB 接続の数を抑える。 */
	limitSave: ChartSaveLimiter;
	logger: Logger;
	name: string;
	schema: T;
	/**
	 * 1日に一回程度実行されれば良いような計算処理を入れる(主にCASCADE削除などアプリケーション側で感知できない変動によるズレの修正用)
	 */
	tickMajor?: (group: string | null) => Promise<Partial<KVs<T>>>;
	/**
	 * 少なくとも最小スパン内に1回は実行されて欲しい計算処理を入れる
	 */
	tickMinor?: (group: string | null) => Promise<Partial<KVs<T>>>;
};

/** commit を含む。commit は差分を積む側 (各集計の書き込み関数) だけが持ち、外へは渡さない。 */
type ChartCore<T extends ChartSchema> = ReturnType<typeof createChart<T>>;

/** 集計を保存・読み出す側から見える操作。 */
export type Chart<T extends ChartSchema> = Omit<ChartCore<T>, 'commit'>;

export function createChart<T extends ChartSchema>({
	db: chartDb,
	lock,
	limitSave,
	logger,
	name: chartName,
	schema: chartSchema,
	tickMajor = async () => ({}),
	tickMinor = async () => ({}),
}: ChartOptions<T>) {
	const tableForHour = `__chart__${camelToSnake(chartName)}`;
	const tableForDay = `__chart_day__${camelToSnake(chartName)}`;
	let pendingBuffer: {
		diff: Commit<T>;
		group: string | null;
	}[] = [];
	let saveTail: Promise<void> = Promise.resolve();

	function getTable(span: 'hour' | 'day'): string {
		return span === 'hour' ? tableForHour : tableForDay;
	}

	function groupCondition(group: string | null): SQL {
		return group ? sql`AND "group" = ${group}` : sql``;
	}

	async function getLogByDate(group: string | null, span: 'hour' | 'day', date: number): Promise<RawRecord<T> | null> {
		const result = await chartDb.execute(sql`
			SELECT *
			FROM ${identifierSql(getTable(span))}
			WHERE "date" = ${date}
				${groupCondition(group)}
			LIMIT 1
		`);

		return (result.rows[0] as RawRecord<T> | undefined) ?? null;
	}

	async function insertLog(
		span: 'hour' | 'day',
		values: Record<string, number | string | null | unknown[]>,
	): Promise<RawRecord<T>> {
		const entries = Object.entries(values);
		const result = await chartDb.execute(sql`
			INSERT INTO ${identifierSql(getTable(span))}
				(${sql.join(
					entries.map(([column]) => identifierSql(column)),
					sql`, `,
				)})
			VALUES
				(${sql.join(
					entries.map(([, value]) => sql`${value}`),
					sql`, `,
				)})
			RETURNING *
		`);

		return result.rows[0] as RawRecord<T>;
	}

	async function updateLogById(
		span: 'hour' | 'day',
		id: number,
		values: Record<string, number | SQL | unknown[]>,
		executor: ChartQueryExecutor = chartDb,
	): Promise<void> {
		const entries = Object.entries(values);
		if (entries.length === 0) {
			return;
		}

		await executor.execute(sql`
			UPDATE ${identifierSql(getTable(span))}
			SET ${sql.join(
				entries.map(([column, value]) => sql`${identifierSql(column)} = ${assignmentValueSql(value)}`),
				sql`, `,
			)}
			WHERE "id" = ${id}
		`);
	}

	async function updateLogsByDateRange(
		span: 'hour' | 'day',
		gt: number,
		lt: number,
		values: Record<string, unknown[]>,
	): Promise<void> {
		const entries = Object.entries(values);
		if (entries.length === 0) {
			return;
		}

		await chartDb.execute(sql`
			UPDATE ${identifierSql(getTable(span))}
			SET ${sql.join(
				entries.map(([column, value]) => sql`${identifierSql(column)} = ${assignmentValueSql(value)}`),
				sql`, `,
			)}
			WHERE "date" > ${gt}
				AND "date" < ${lt}
		`);
	}

	function convertRawRecord(x: RawRecord<T>): KVs<T> {
		const kvs = {} as Record<string, number>;
		for (const k of Object.keys(x).filter((k) => k.startsWith(COLUMN_PREFIX)) as (keyof Columns<T>)[]) {
			kvs[(k as string).substring(COLUMN_PREFIX.length).split(COLUMN_DELIMITER).join('.')] = x[k] as unknown as number;
		}
		return kvs as KVs<T>;
	}

	function getNewLog(latest: KVs<T> | null): KVs<T> {
		const log = {} as Record<keyof T, number>;
		for (const [k, v] of Object.entries(chartSchema) as [keyof T, T[string]][]) {
			if (v.accumulate && latest) {
				log[k] = latest[k];
			} else {
				log[k] = 0;
			}
		}
		return log as KVs<T>;
	}

	function getLatestLog(group: string | null, span: 'hour' | 'day'): Promise<RawRecord<T> | null> {
		return chartDb
			.execute(sql`
			SELECT *
			FROM ${identifierSql(getTable(span))}
			WHERE TRUE
				${groupCondition(group)}
			ORDER BY "date" DESC
			LIMIT 1
		`)
			.then((result) => (result.rows[0] as RawRecord<T> | undefined) ?? null);
	}

	async function claimCurrentLog(group: string | null, span: 'hour' | 'day'): Promise<RawRecord<T>> {
		const [y, m, d, h] = getCurrentDate();

		const current = dateUTC(
			span === 'hour' ? [y, m, d, h] : span === 'day' ? [y, m, d] : (new Error('not happen') as never),
		);

		const currentLog = await getLogByDate(group, span, dateToTimestamp(current));

		if (currentLog != null) {
			return currentLog;
		}

		let log: RawRecord<T>;
		let data: KVs<T>;

		// 更新の無い集計期間にはログが存在しないため、直前区間ではなく最新ログを引き継ぐ。
		const latest = await getLatestLog(group, span);

		if (latest != null) {
			data = getNewLog(convertRawRecord(latest));
		} else {
			data = getNewLog(null);

			logger.info(`${chartName + (group ? `:${group}` : '')}(${span}): Initial commit created`);
		}

		const date = dateToTimestamp(current);
		const lockKey = group ? `${chartName}:${date}:${span}:${group}` : `${chartName}:${date}:${span}`;

		const unlock = await lock(lockKey);
		try {
			// 同じ区間を重複作成しないため、ロック取得後に再確認する。
			const currentLog = await getLogByDate(group, span, date);

			if (currentLog != null) {
				return currentLog;
			}

			const columns = {} as Record<string, number | unknown[]>;
			for (const [k, v] of Object.entries(data)) {
				const name = k.replaceAll('.', COLUMN_DELIMITER);
				columns[COLUMN_PREFIX + name] = v;
			}

			log = await insertLog(span, {
				date,
				...(group ? { group } : {}),
				...columns,
			});

			logger.info(`${chartName + (group ? `:${group}` : '')}(${span}): New commit created`);

			return log;
		} finally {
			unlock();
		}
	}

	function commit(diff: Commit<T>, group: string | null = null): void {
		for (const [k, v] of Object.entries(diff)) {
			if (v == null || v === 0 || (Array.isArray(v) && v.length === 0)) {
				delete diff[k];
			}
		}
		pendingBuffer.push({
			diff,
			group,
		});
	}

	function save(): Promise<void> {
		const save = saveTail.then(() => saveBuffer());
		saveTail = save.catch(() => undefined);
		return save;
	}

	async function saveBuffer(): Promise<void> {
		if (pendingBuffer.length === 0) {
			logger.info(`${chartName}: Write skipped`);
			return;
		}

		// バッファは保存時刻の区間へ集約されるため、保存間隔をまたいだ差分を発生時刻の区間へ戻せない。
		const buffer = pendingBuffer.slice();

		const update = async (logHour: RawRecord<T>, logDay: RawRecord<T>): Promise<void> => {
			const bufferedDiffs = [...ungrouped, ...(byGroup.get(logHour.group ?? null) ?? [])];
			const finalDiffs = mergeChartDiffs(
				bufferedDiffs.map(({ diff }) => diff as unknown as Record<string, number | string[]>),
			);

			const queryForHour: Record<string, number | SQL> = {};
			const queryForDay: Record<string, number | SQL> = {};
			for (const [k, v] of Object.entries(finalDiffs)) {
				if (typeof v === 'number') {
					const name = (COLUMN_PREFIX + k.replaceAll('.', COLUMN_DELIMITER)) as string & keyof Columns<T>;
					const bounds = columnRange(chartSchema[k]?.range);
					// bigint で計算してから列の範囲に丸める。列の型のままだと丸める前に桁あふれで失敗する。
					const delta =
						v > 0
							? bounds == null
								? sql`${identifierSql(name)} + ${v}`
								: sql`LEAST(${identifierSql(name)}::bigint + ${v}, ${bounds.max})`
							: v < 0
								? bounds == null
									? sql`${identifierSql(name)} - ${Math.abs(v)}`
									: sql`GREATEST(${identifierSql(name)}::bigint - ${Math.abs(v)}, ${bounds.min})`
								: null;
					if (delta != null) {
						queryForHour[name] = delta;
						queryForDay[name] = delta;
					}
				} else if (Array.isArray(v) && v.length > 0) {
					const tempColumnName = (UNIQUE_TEMP_COLUMN_PREFIX + k.replaceAll('.', COLUMN_DELIMITER)) as string &
						keyof TempColumnsForUnique<T>;
					const storedForHour = new Set(logHour[tempColumnName] as unknown as string[]);
					const storedForDay = new Set(logDay[tempColumnName] as unknown as string[]);
					const itemsForHour = v.filter((item) => !storedForHour.has(item));
					const itemsForDay = v.filter((item) => !storedForDay.has(item));
					if (itemsForHour.length > 0) {
						queryForHour[tempColumnName] =
							sql`array_cat(${identifierSql(tempColumnName)}, ${arrayValueSql(itemsForHour)})`;
					}
					if (itemsForDay.length > 0) {
						queryForDay[tempColumnName] =
							sql`array_cat(${identifierSql(tempColumnName)}, ${arrayValueSql(itemsForDay)})`;
					}
				}
			}

			for (const [k, v] of Object.entries(finalDiffs)) {
				const schema = chartSchema[k];
				if (schema == null) {
					throw new Error(`Unknown chart field: ${k}`);
				}
				if (schema.uniqueIncrement) {
					const name = (COLUMN_PREFIX + k.replaceAll('.', COLUMN_DELIMITER)) as keyof Columns<T>;
					const tempColumnName = (UNIQUE_TEMP_COLUMN_PREFIX +
						k.replaceAll('.', COLUMN_DELIMITER)) as keyof TempColumnsForUnique<T>;
					const cardinalityOfHour = new Set([...(v as string[]), ...(logHour[tempColumnName] as unknown as string[])])
						.size;
					const cardinalityOfDay = new Set([...(v as string[]), ...(logDay[tempColumnName] as unknown as string[])])
						.size;
					queryForHour[name] = clampToColumn(cardinalityOfHour, schema.range);
					queryForDay[name] = clampToColumn(cardinalityOfDay, schema.range);
				}
			}

			// intersection が別の intersection を参照する構成には対応していない。
			for (const [k, v] of Object.entries(chartSchema)) {
				const intersection = v.intersection;
				if (intersection) {
					const name = (COLUMN_PREFIX + k.replaceAll('.', COLUMN_DELIMITER)) as keyof Columns<T>;
					const [firstKey, ...remainingKeys] = intersection;
					if (firstKey == null) {
						continue;
					}
					const firstTempColumnName = (UNIQUE_TEMP_COLUMN_PREFIX +
						firstKey.replaceAll('.', COLUMN_DELIMITER)) as keyof TempColumnsForUnique<T>;
					const firstValues = finalDiffs[firstKey] as string[] | undefined;
					const currentValuesForHour = new Set([
						...(firstValues ?? []),
						...(logHour[firstTempColumnName] as unknown as string[]),
					]);
					const currentValuesForDay = new Set([
						...(firstValues ?? []),
						...(logDay[firstTempColumnName] as unknown as string[]),
					]);
					for (const targetKey of remainingKeys) {
						const targetTempColumnName = (UNIQUE_TEMP_COLUMN_PREFIX +
							targetKey.replaceAll('.', COLUMN_DELIMITER)) as keyof TempColumnsForUnique<T>;
						const targetValues = finalDiffs[targetKey] as string[] | undefined;
						const targetValuesForHour = new Set([
							...(targetValues ?? []),
							...(logHour[targetTempColumnName] as unknown as string[]),
						]);
						const targetValuesForDay = new Set([
							...(targetValues ?? []),
							...(logDay[targetTempColumnName] as unknown as string[]),
						]);
						currentValuesForHour.forEach((v) => {
							if (!targetValuesForHour.has(v)) {
								currentValuesForHour.delete(v);
							}
						});
						currentValuesForDay.forEach((v) => {
							if (!targetValuesForDay.has(v)) {
								currentValuesForDay.delete(v);
							}
						});
					}
					queryForHour[name] = clampToColumn(currentValuesForHour.size, v.range);
					queryForDay[name] = clampToColumn(currentValuesForDay.size, v.range);
				}
			}

			// hour と day を別トランザクションで書くと、片方だけ成功したときも buffer が残り、
			// 次回 save で成功済みの span へ同じ diff が再加算される。
			await chartDb.transaction(async (transaction) => {
				await updateLogById('hour', logHour.id, queryForHour, transaction);
				await updateLogById('day', logDay.id, queryForDay, transaction);
			});

			logger.info(`${chartName + (logHour.group ? `:${logHour.group}` : '')}: Updated`);

			for (const entry of bufferedDiffs) savedEntries.add(entry);
		};

		// グループごとに buffer 全体を絞り込み直すと、グループ数 × 件数になる。1 度だけ振り分ける。
		const ungrouped: typeof buffer = [];
		const byGroup = new Map<string | null, typeof buffer>();
		for (const entry of buffer) {
			if (entry.group == null) {
				ungrouped.push(entry);
				continue;
			}
			const entries = byGroup.get(entry.group);
			if (entries == null) byGroup.set(entry.group, [entry]);
			else entries.push(entry);
		}
		const groups = removeDuplicates(buffer.map((log) => log.group));

		// 保存できたグループの差分だけを最後に 1 度で buffer から除く。保存中に積まれた差分は残る。
		const savedEntries = new Set<(typeof buffer)[number]>();
		let unresponsive = false;
		const saveGroup = async (group: string | null): Promise<void> => {
			// 応答しない相手を残りのグループで待ち続けると、グループ数に比例して保存が終わらなくなる。
			// 始めていないグループの差分は buffer に残り、次の保存で書く。
			if (unresponsive) return;
			const startedAt = performance.now();
			try {
				const [logHour, logDay] = await Promise.all([claimCurrentLog(group, 'hour'), claimCurrentLog(group, 'day')]);
				await update(logHour, logDay);
			} catch (error) {
				if (performance.now() - startedAt >= UNRESPONSIVE_SAVE_MS) unresponsive = true;
				throw error;
			}
		};
		const results = await Promise.allSettled(groups.map((group) => limitSave(() => saveGroup(group))));
		pendingBuffer = pendingBuffer.filter((q) => !savedEntries.has(q));
		const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (failure != null) throw failure.reason;
	}

	async function tick(major: boolean, group: string | null = null): Promise<void> {
		const data = major ? await tickMajor(group) : await tickMinor(group);

		const columns = {} as Record<keyof Columns<T>, number>;
		for (const [k, v] of Object.entries(data) as [keyof typeof data, number][]) {
			const name = (COLUMN_PREFIX + (k as string).replaceAll('.', COLUMN_DELIMITER)) as keyof Columns<T>;
			columns[name] = clampToColumn(v, chartSchema[k as string]?.range);
		}

		if (Object.keys(columns).length === 0) {
			return;
		}

		const update = async (logHour: RawRecord<T>, logDay: RawRecord<T>): Promise<void> => {
			// hour と day の片方だけが更新された状態を残さない。
			await chartDb.transaction(async (transaction) => {
				await updateLogById('hour', logHour.id, columns, transaction);
				await updateLogById('day', logDay.id, columns, transaction);
			});
		};

		return Promise.all([claimCurrentLog(group, 'hour'), claimCurrentLog(group, 'day')]).then(([logHour, logDay]) =>
			update(logHour, logDay),
		);
	}

	function resync(group: string | null = null): Promise<void> {
		return tick(true, group);
	}

	async function clean(): Promise<void> {
		const current = dateUTC(getCurrentDate());

		const gt = dateToTimestamp(current) - 60 * 60 * 24 * 3;
		const lt = dateToTimestamp(current) - 60 * 60 * 24;

		const columns = {} as Record<keyof TempColumnsForUnique<T>, []>;
		for (const [k, v] of Object.entries(chartSchema)) {
			if (v.uniqueIncrement) {
				const name = (UNIQUE_TEMP_COLUMN_PREFIX + k.replaceAll('.', COLUMN_DELIMITER)) as keyof TempColumnsForUnique<T>;
				columns[name] = [];
			}
		}

		if (Object.keys(columns).length === 0) {
			return;
		}

		await Promise.all([updateLogsByDateRange('hour', gt, lt, columns), updateLogsByDateRange('day', gt, lt, columns)]);
	}

	async function getChartRaw(
		span: 'hour' | 'day',
		amount: number,
		cursor: Date | null,
		group: string | null = null,
	): Promise<ChartResult<T>> {
		const [y, m, d, h, _m, _s, _ms] = cursor ? parseDate(subtractTime(addTime(cursor, 1, span), 1)) : getCurrentDate();
		const [y2, m2, d2, h2] = cursor ? parseDate(addTime(cursor, 1, span)) : ([] as never);

		const lt = dateUTC([y, m, d, h, _m, _s, _ms]);

		const gt =
			span === 'day'
				? subtractTime(cursor ? dateUTC([y2, m2, d2, 0]) : dateUTC([y, m, d, 0]), amount - 1, 'day')
				: span === 'hour'
					? subtractTime(cursor ? dateUTC([y2, m2, d2, h2]) : dateUTC([y, m, d, h]), amount - 1, 'hour')
					: (new Error('not happen') as never);

		let logs = (
			await chartDb.execute(sql`
			SELECT *
			FROM ${identifierSql(getTable(span))}
			WHERE "date" BETWEEN ${dateToTimestamp(gt)} AND ${dateToTimestamp(lt)}
				${groupCondition(group)}
			ORDER BY "date" DESC
		`)
		).rows as RawRecord<T>[];

		if (logs.length === 0) {
			// 補間の起点として最新ログを 1 件確保する。
			const recentLog = await getLatestLog(group, span);

			if (recentLog) {
				logs = [recentLog];
			}
		} else if (!isTimeSame(new Date(logs.at(-1)!.date * 1000), gt)) {
			// 範囲先頭を補間できるよう、範囲より前の最新ログを追加する。
			const outdatedLog = (
				await chartDb.execute(sql`
				SELECT *
				FROM ${identifierSql(getTable(span))}
				WHERE "date" < ${dateToTimestamp(gt)}
					${groupCondition(group)}
				ORDER BY "date" DESC
				LIMIT 1
			`)
			).rows[0] as RawRecord<T> | undefined;

			if (outdatedLog) {
				logs.push(outdatedLog);
			}
		}

		const chart: KVs<T>[] = [];

		for (let i = amount - 1; i >= 0; i--) {
			const current =
				span === 'hour'
					? subtractTime(dateUTC([y, m, d, h]), i, 'hour')
					: span === 'day'
						? subtractTime(dateUTC([y, m, d]), i, 'day')
						: (new Error('not happen') as never);

			const log = logs.find((l) => isTimeSame(new Date(l.date * 1000), current));

			if (log) {
				chart.unshift(convertRawRecord(log));
			} else {
				const latest = logs.find((l) => isTimeBefore(new Date(l.date * 1000), current));
				const data = latest ? convertRawRecord(latest) : null;
				chart.unshift(getNewLog(data));
			}
		}

		const res = {} as ChartResult<T>;

		for (const record of chart) {
			for (const [k, v] of Object.entries(record) as [keyof typeof record, number][]) {
				if (res[k]) {
					res[k].push(v);
				} else {
					res[k] = [v];
				}
			}
		}

		return res;
	}

	async function getChart(
		span: 'hour' | 'day',
		amount: number,
		cursor: Date | null,
		group: string | null = null,
	): Promise<Unflatten<ChartResult<T>>> {
		const result = await getChartRaw(span, amount, cursor, group);
		const object: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(result)) {
			const keys = k.split('.');
			let cursor = object;
			for (const key of keys.slice(0, -1)) {
				cursor = (cursor[key] ??= {}) as Record<string, unknown>;
			}
			cursor[keys.at(-1)!] = v;
		}
		return object as Unflatten<ChartResult<T>>;
	}

	return { schema: chartSchema, commit, save, tick, resync, clean, getChartRaw, getChart };
}
