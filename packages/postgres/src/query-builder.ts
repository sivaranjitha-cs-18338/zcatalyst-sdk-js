import { CatalystPostgresError } from './utils/error.js';
import { jsonSafe, parseJson } from './utils/json.js';
import {
	IPostgresInsertOptions,
	IPostgresMutationOptions,
	IPostgresOrderOptions,
	IPostgresReferencedTableOptions,
	IPostgresResponse,
	IPostgresSelectOptions,
	IPostgresTextSearchOptions,
	IPostgresUpsertOptions,
	PostgresCountType,
	PostgresFilterOperator,
	PostgresFilterValue,
	PostgresFullTextOperator,
	PostgresReturning,
	PostgresRowInput,
	PostgresRowsInput
} from './utils/types.js';

/** Raw response handed back by the internal executor. */
export interface IRawPostgresResponse {
	statusCode: number;
	headers: unknown;
	data: unknown;
}

/** Internal request description built by the query builder (PostgREST table route). */
export interface IPostgresTableRequest {
	method: string;
	table: string;
	query: string;
	headers: Record<string, string>;
	body?: unknown;
}

/** Internal options for a stored function call (`rpc`). */
export interface IPostgresRpcInit {
	args?: Record<string, unknown>;
	get?: boolean;
	head?: boolean;
	count?: PostgresCountType;
}

export type PostgresExecutor = (request: IPostgresTableRequest) => Promise<IRawPostgresResponse>;

type FilterValue = PostgresFilterValue;

// A table or function name: letters of any language, digits, `_` and `$`, not starting with a digit
const NAME = /^[\p{L}_][\p{L}\p{M}\p{N}_$]*$/u;

// Characters that must be double-quoted inside PostgREST lists/values
const RESERVED = /[,.:(){}"\\\s]/;

// PostgREST operator, optionally negated or modified, e.g. `eq`, `not.in`, `like(any)`; the full-text
// operators take a text search configuration instead, e.g. `fts(english)`
const OPERATOR = /^(not\.)?([a-z]+(\((any|all)\))?|(fts|plfts|phfts|wfts)\([\w$]+\))$/;

function invalid(message: string, value?: unknown): CatalystPostgresError {
	return new CatalystPostgresError('INVALID_ARGUMENT', message, value);
}

// PostgREST reads `null` in a filter as the text "null", never as SQL NULL; only `is` compares with NULL.
function assertNotNull(column: string, operator: string, value: unknown): void {
	const name = operator.replace(/^not\./, '').replace(/\(.*$/, '');
	if (value === null && name !== 'is') {
		throw invalid(
			`The filter "${operator}" on ${column} cannot compare with null. Use is(column, null) or not(column, 'is', null).`,
			value
		);
	}
	if (name === 'in' && Array.isArray(value) && value.includes(null)) {
		throw invalid(
			`The list for ${column} cannot contain null. Use is(column, null), or or() with \`column.is.null,column.in.(...)\`.`,
			value
		);
	}
}

// a column name cannot start with punctuation such as `[`, `(` or `,`
const BAD_COLUMN_START = /^[\s[\]{}()<>,.;:&=?#!*+\-/\\|^~@%'`]/;

function assertColumn(column: unknown, name = 'column'): void {
	if (typeof column !== 'string' || column.trim() === '') {
		throw invalid(`The value provided for ${name} must be a non-empty string.`, column);
	}
	if (BAD_COLUMN_START.test(column)) {
		throw invalid(
			`The value provided for ${name} is not a valid column name: ${column}.`,
			column
		);
	}
}

function assertOperator(operator: unknown): void {
	if (typeof operator !== 'string' || !OPERATOR.test(operator)) {
		throw invalid(`The operator provided is not valid: ${String(operator)}.`, operator);
	}
}

function assertValues(values: unknown, name: string, allowArray: boolean): void {
	const isRow = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
	const ok = allowArray && Array.isArray(values) ? values.every(isRow) : isRow(values);
	if (!ok) {
		throw invalid(
			`The value provided for ${name} must be ${allowArray ? 'an object or an array of objects' : 'an object'}.`,
			values
		);
	}
}

// `child.col` filters an embedded table; a dot inside a quoted name or a JSON path key does not.
function isEmbeddedColumn(column: string): boolean {
	return column
		.replace(/"(?:\\.|[^"\\])*"/g, '')
		.split('->')[0]
		.includes('.');
}

// Query parameter names the Data API keeps for itself, and `and`/`or`, which it reads as logic trees.
const RESERVED_COLUMNS = new Set([
	'limit',
	'offset',
	'select',
	'order',
	'columns',
	'on_conflict',
	'and',
	'or'
]);
// a quoted name, a JSON arrow, a dot, or a run of anything else
const KEY_TOKEN = /"(?:\\.|[^"\\])*"|->>?|\.|(?:(?!->)[^".])+|"/g;

/**
 * The query parameter key for a column filter. A column whose name the Data API would read as a
 * keyword is double quoted, otherwise the filter is silently ignored.
 */
function filterKey(column: string): string {
	const tokens: Array<string> = column.match(KEY_TOKEN) ?? [];
	const isArrow = (token: string) => token === '->' || token === '->>';
	const arrow = tokens.findIndex(isArrow);
	const end = arrow === -1 ? tokens.length : arrow;
	// the column is the last dot segment before any JSON path; earlier segments name embedded tables
	const start = tokens.lastIndexOf('.', end - 1) + 1;
	if (end - start === 1 && RESERVED_COLUMNS.has(tokens[start])) {
		tokens[start] = `"${tokens[start]}"`;
	}
	if (arrow !== -1) {
		// a last JSON key such as `a.limit` makes the whole parameter look reserved
		const last = tokens.reduce((at, token, i) => (isArrow(token) ? i : at), arrow) + 1;
		const key = tokens.slice(last).join('');
		if (!key.startsWith('"') && /\.(limit|offset|order|and|or)$/.test(key)) {
			tokens.splice(last, tokens.length - last, `"${key}"`);
		}
	}
	return tokens.join('');
}

function quote(value: unknown): string {
	const str = scalar(value);
	return str === '' || RESERVED.test(str)
		? `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
		: str;
}

// In a `{}` literal the bare word NULL, in any case, is a null element; the string must be quoted.
function arrayElement(value: unknown): string {
	if (value === null) {
		return 'NULL';
	}
	const str = quote(value);
	return str.toLowerCase() === 'null' ? `"${str}"` : str;
}

// `in` takes a parenthesised list; every other operator takes a `{}` array literal.
function formatOperatorValue(operator: string, value: FilterValue): string {
	if (Array.isArray(value) && /(^|\.)in$/.test(operator)) {
		return `(${value.map(quote).join(',')})`;
	}
	return formatValue(value);
}

// An empty list or object, as PostgREST reads it: `()`, `("")` or `{}`.
const EMPTY_VALUE = /^\(\s*(""\s*)?\)$|^\{\s*\}$/;
// The same anywhere in an `or()` string, which is deliberately not parsed.
const HAS_EMPTY_VALUE = /\(\s*(""\s*)?\)|\{\s*\}/;

// Only these match no row on an empty value, so only they still limit a write.
const MATCHES_NOTHING_WHEN_EMPTY = /^(in|ov|[a-z]+\(any\))$/;

// True when the operand is empty and the filter may match nearly every row, so it must not count.
function widensWrite(operator: string, formatted: string): boolean {
	return EMPTY_VALUE.test(formatted) && !MATCHES_NOTHING_WHEN_EMPTY.test(operator);
}

// Patterns that match any text: `%` or `*` only for LIKE, empty or `.*` for a regex.
const MATCHES_ALL_TEXT = { like: /^[%*]+$/, match: /^(\.\*)?$/ };
// A non-negated pattern operator and, when quantified, `any` or `all`.
const PATTERN_OPERATOR = /^i?(like|match)(?:\((any|all)\))?$/;
// The same terms inside an `or()` string, which is not parsed: `.not` marks a negated one.
const OR_PATTERN =
	/(\.not)?\.(i?(?:like|match)(?:\((?:any|all)\))?)\.(\{[^{}]*\}|"[^"]*"|[^,()]*)/g;

const unquote = (item: string): string => item.replace(/^"(.*)"$/, '$1');

// True when the pattern filter matches every non-null value, so it must not count on a write.
function matchesAllText(operator: string, value: unknown, formatted: string): boolean {
	const found = PATTERN_OPERATOR.exec(operator);
	if (!found) {
		return false;
	}
	const [, family, quantifier] = found;
	const test = (item: string) => MATCHES_ALL_TEXT[family as 'like' | 'match'].test(item);
	if (!quantifier) {
		return test(unquote(formatted));
	}
	const items = Array.isArray(value)
		? value.map(String)
		: formatted
				.replace(/^\{|\}$/g, '')
				.split(',')
				.map(unquote);
	return quantifier === 'all' ? items.every(test) : items.some(test);
}

function orMatchesAllText(filters: string): boolean {
	return Array.from(filters.matchAll(OR_PATTERN)).some(
		([, negated, operator, value]) => !negated && matchesAllText(operator, value, value)
	);
}

// Converts a single value to its PostgREST text form; rejects values that have none.
function scalar(value: unknown): string {
	if (value instanceof Date) {
		if (Number.isNaN(value.getTime())) {
			throw invalid('The value provided is an invalid date.', value);
		}
		return value.toISOString();
	}
	if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
		throw invalid('The value provided for the filter is not supported.', value);
	}
	if (typeof value === 'number' && !Number.isFinite(value)) {
		throw invalid('The value provided for the filter must be a finite number.', value);
	}
	if (value !== null && typeof value === 'object') {
		return JSON.stringify(jsonSafe(value));
	}
	return String(value);
}

function formatValue(value: FilterValue): string {
	if (value === null) {
		return 'null';
	}
	if (value instanceof Date) {
		return scalar(value);
	}
	if (Array.isArray(value)) {
		return `{${value.map(arrayElement).join(',')}}`;
	}
	if (typeof value === 'object') {
		return JSON.stringify(jsonSafe(value));
	}
	return scalar(value);
}

function readHeader(headers: unknown, name: string): string | null {
	if (!headers) {
		return null;
	}
	const h = headers as { get?: (n: string) => string | null } & Record<string, unknown>;
	if (typeof h.get === 'function') {
		return h.get(name);
	}
	const value = h[name.toLowerCase()];
	return Array.isArray(value) ? String(value[0]) : ((value as string | undefined) ?? null);
}

/** Removes whitespace from a column list, keeping it inside double-quoted names. */
function stripWhitespace(columns: string): string {
	let quoted = false;
	let out = '';
	for (const ch of columns) {
		if (ch === '"') {
			quoted = !quoted;
		}
		if (quoted || !/\s/.test(ch)) {
			out += ch;
		}
	}
	return out;
}

// Standard reason phrases for the statuses PostgREST returns on success
const STATUS_TEXT: Record<number, string> = {
	200: 'OK',
	201: 'Created',
	204: 'No Content',
	206: 'Partial Content'
};

function multipleRows(): CatalystPostgresError {
	return new CatalystPostgresError(
		'MULTIPLE_ROWS',
		'maybeSingle() expects at most one row but the query returned more.'
	);
}

/**
 * Reads the server's refusal of a single object request (`PGRST116`). Returns `true` when no row
 * matched and throws `MULTIPLE_ROWS` for several; `false` for any other error.
 */
function matchedNoRows(e: unknown): boolean {
	const body = (e as { value?: { code?: unknown; details?: unknown } } | undefined)?.value;
	if (body?.code !== 'PGRST116' || typeof body.details !== 'string') {
		return false;
	}
	const rows = /(\d+) rows?\b/.exec(body.details)?.[1];
	if (rows === undefined) {
		return false;
	}
	if (Number(rows) > 1) {
		throw multipleRows();
	}
	return Number(rows) === 0;
}

/** Double quoted, so a name holding a comma or a quote stays one column in `columns=`. */
function quotedNames(names: Array<string>): string {
	return names.map((name) => `"${name.replace(/[\\"]/g, '\\$&')}"`).join(',');
}

/** The `columns` option; it must be an array of column names, not a comma separated string. */
function columnList(columns: unknown): string {
	if (!Array.isArray(columns) || columns.some((c) => typeof c !== 'string' || c.trim() === '')) {
		throw invalid(
			'The value provided for columns must be an array of column names, e.g. ["id", "name"].',
			columns
		);
	}
	return quotedNames(columns);
}

/** Unique, double-quoted keys of a bulk payload (PostgREST `columns=`). */
function payloadColumns(values: unknown): string | undefined {
	if (!Array.isArray(values)) {
		return undefined;
	}
	const keys = new Set<string>();
	values.forEach((row) => Object.keys(row as object).forEach((k) => keys.add(k)));
	return keys.size ? quotedNames([...keys]) : undefined;
}

function assertNonNegativeInt(value: unknown, name: string): void {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
		throw new CatalystPostgresError(
			'INVALID_ARGUMENT',
			`The value provided for ${name} must be a non-negative integer.`,
			value
		);
	}
}

/**
 * Query builder over the PostgREST table API.
 * It is thenable, so it can be awaited directly: `await pg.from('people').select().eq('id', 1)`.
 */
export class PostgresQueryBuilder<T = Record<string, unknown>> implements PromiseLike<
	IPostgresResponse<T>
> {
	#executor: PostgresExecutor;
	#table = '';
	#method = 'GET';
	#params: Array<[string, string]> = [];
	#headers: Record<string, string> = {};
	#prefer: Record<string, string> = {};
	#body?: unknown;
	#hasFilter = false;
	#hasEmbeddedOr = false;
	#isMutation = false;
	#head = false;
	#single = false;
	#maybeSingle = false;
	#csv = false;
	#rpc = false;
	#schema?: string;

	constructor(
		executor: PostgresExecutor,
		table: string,
		rpc?: IPostgresRpcInit,
		schema?: string
	) {
		if (typeof table !== 'string' || !NAME.test(table)) {
			throw new CatalystPostgresError(
				'INVALID_ARGUMENT',
				rpc
					? 'The value provided for function name is invalid. Use a plain function name.'
					: 'The value provided for table is invalid. Use a plain table or view name.'
			);
		}
		this.#executor = executor;
		this.#schema = schema;
		if (rpc) {
			this.#initRpc(table, rpc);
		} else {
			this.#table = encodeURI(table);
		}
	}

	#initRpc(fn: string, rpc: IPostgresRpcInit): void {
		const args = rpc.args ?? {};
		if (typeof args !== 'object' || args === null || Array.isArray(args)) {
			throw new CatalystPostgresError(
				'INVALID_ARGUMENT',
				'The value provided for args must be an object.'
			);
		}
		this.#rpc = true;
		this.#table = `rpc/${encodeURI(fn)}`;
		const hasObjectArg = Object.values(args).some(
			(v) =>
				v !== null &&
				typeof v === 'object' &&
				!(v instanceof Date) &&
				(!Array.isArray(v) || v.some((x) => x !== null && typeof x === 'object'))
		);
		if (rpc.head && hasObjectArg) {
			// objects cannot be sent as URL parameters: use POST and return nothing
			this.#method = 'POST';
			this.#body = args;
			this.#head = true;
			this.#prefer.return = 'minimal';
		} else if (rpc.head || rpc.get) {
			// GET/HEAD pass the arguments as query parameters
			this.#method = rpc.head ? 'HEAD' : 'GET';
			this.#head = !!rpc.head;
			for (const [key, value] of Object.entries(args)) {
				if (value === null) {
					throw invalid(
						`The argument "${key}" is null, which a GET/HEAD query string cannot carry. Omit it or call without get/head.`,
						value
					);
				}
				if (value !== undefined) {
					// quoted so that an argument named like a query setting is not read or overwritten as one
					this.#params.push([
						RESERVED_COLUMNS.has(key) ? `"${key}"` : key,
						formatValue(value as FilterValue)
					]);
				}
			}
		} else {
			this.#method = 'POST';
			this.#body = args;
		}
		if (rpc.count) {
			this.#prefer.count = rpc.count;
		}
	}

	/**
	 * Reads rows. When chained after insert/upsert/update/delete, returns the affected rows
	 * (`Prefer: return=representation`).
	 * @param columns - Comma separated columns; supports aliases and JSON paths. Whitespace outside double
	 * quotes is removed. Default `*`.
	 * @param options.count - Row count algorithm; the total is returned in `count`.
	 * @param options.head - Sends a HEAD request, so only `count` and `status` are returned. It cannot be
	 * undone: a later `select()` on the same query only replaces the columns.
	 *
	 * @example
	 * ```ts
	 * const { data } = await postgres.from('people').select('id, name');
	 * const { count } = await postgres.from('people').select('*', { count: 'exact', head: true });
	 * ```
	 */
	select(columns = '*', options: IPostgresSelectOptions = {}): PostgresQueryBuilder<T> {
		if (typeof columns !== 'string') {
			throw invalid('The value provided for columns must be a string.', columns);
		}
		if (typeof options !== 'object' || options === null || Array.isArray(options)) {
			throw invalid('The value provided for options must be an object.', options);
		}
		if (this.#rpc) {
			// keep the method chosen by rpc(); only a GET call can become HEAD
			if (options.head && this.#method === 'GET') {
				this.#method = 'HEAD';
			}
		} else if (!this.#isMutation) {
			// `head` sticks: a later select() replaces the columns but still returns no rows
			this.#method = this.#head || options.head ? 'HEAD' : 'GET';
		} else {
			this.#prefer.return = 'representation';
		}
		this.#head = this.#head || !!options.head;
		// an empty or blank list means every column
		this.#setParam('select', stripWhitespace(columns) || '*');
		if (options.count) {
			this.#prefer.count = options.count;
		}
		return this;
	}

	/**
	 * Inserts one row or many rows. By default nothing is returned (`Prefer: return=minimal`);
	 * chain `.select()` to get the inserted rows back.
	 * @param values - A row object, or an array of row objects for a bulk insert.
	 * @param options.count - Row count algorithm; the count is returned in `count`.
	 * @param options.defaultToNull - Default `true`: keys missing from a bulk payload are inserted as
	 * `null`. When `false`, they use the column default (`Prefer: missing=default`).
	 * @param options.columns - Overrides the columns sent to PostgREST (`columns=`). Bulk inserts compute it
	 * from the keys of all rows automatically; it does not choose the returned columns.
	 *
	 * @example
	 * ```ts
	 * await postgres.from('people').insert({ name: 'John' });
	 * const { data } = await postgres.from('people').insert([{ name: 'A' }, { name: 'B' }]).select('id');
	 * ```
	 */
	insert(
		values: PostgresRowsInput,
		options: IPostgresInsertOptions = {}
	): PostgresQueryBuilder<T> {
		assertValues(values, 'values', true);
		this.#mutation('POST', values);
		if (options.count) {
			this.#prefer.count = options.count;
		}
		if (options.defaultToNull === false) {
			this.#prefer.missing = 'default';
		}
		const columns =
			options.columns == null || (Array.isArray(options.columns) && !options.columns.length)
				? payloadColumns(values)
				: columnList(options.columns);
		if (columns) {
			this.#setParam('columns', columns);
		}
		return this;
	}

	/**
	 * Inserts rows, merging (or ignoring) those that already exist.
	 * @param values - A row object, or an array of row objects.
	 * @param options.onConflict - Comma separated columns with a UNIQUE constraint (default: primary key).
	 * @param options.ignoreDuplicates - Skip existing rows instead of merging them.
	 * @param options.defaultToNull - Default `true`. When `false`, missing keys use column defaults.
	 * @param options.columns - Overrides the columns sent to PostgREST (`columns=`); bulk payloads compute it automatically.
	 * @param options.count - Row count algorithm.
	 *
	 * @example
	 * ```ts
	 * await postgres.from('people').upsert({ id: 1, name: 'Jane' });
	 * await postgres.from('people').upsert({ email: 'a@b.c', name: 'A' }, { onConflict: 'email', ignoreDuplicates: true });
	 * ```
	 */
	upsert(
		values: PostgresRowsInput,
		options: IPostgresUpsertOptions = {}
	): PostgresQueryBuilder<T> {
		assertValues(values, 'values', true);
		this.#mutation('POST', values);
		this.#prefer.resolution = options.ignoreDuplicates
			? 'ignore-duplicates'
			: 'merge-duplicates';
		if (options.onConflict) {
			this.#setParam('on_conflict', options.onConflict);
		}
		if (options.defaultToNull === false) {
			this.#prefer.missing = 'default';
		}
		if (options.count) {
			this.#prefer.count = options.count;
		}
		const columns =
			options.columns == null || (Array.isArray(options.columns) && !options.columns.length)
				? payloadColumns(values)
				: columnList(options.columns);
		if (columns) {
			this.#setParam('columns', columns);
		}
		return this;
	}

	/**
	 * Updates rows matching the filters. A filter that limits the rows is required, to avoid
	 * changing every row by mistake; see "Writes that are refused" in the README. Chain `.select()` to return the updated rows.
	 * @param values - Columns to change.
	 * @param options.count - Row count algorithm.
	 *
	 * @example
	 * ```ts
	 * await postgres.from('people').update({ category: 'child' }).lt('age', 13);
	 * ```
	 */
	update(
		values: PostgresRowInput,
		options: IPostgresMutationOptions = {}
	): PostgresQueryBuilder<T> {
		assertValues(values, 'values', false);
		this.#mutation('PATCH', values);
		if (options.count) {
			this.#prefer.count = options.count;
		}
		return this;
	}

	/**
	 * Deletes rows matching the filters. A filter that limits the rows is required, to avoid
	 * changing every row by mistake; see "Writes that are refused" in the README. Chain `.select()` to return the deleted rows.
	 * @param options.count - Row count algorithm.
	 *
	 * @example
	 * ```ts
	 * await postgres.from('people').delete().eq('id', 1);
	 * ```
	 */
	delete(options: IPostgresMutationOptions = {}): PostgresQueryBuilder<T> {
		this.#mutation('DELETE');
		if (options.count) {
			this.#prefer.count = options.count;
		}
		return this;
	}

	// ---- filters ----

	/** Adds a filter with any PostgREST operator, e.g. `filter('age', 'gte', 18)`. */
	filter(
		column: string,
		operator:
			| PostgresFilterOperator
			| `not.${PostgresFilterOperator}`
			| `${'like' | 'ilike'}(${'any' | 'all'})`
			| `not.${'like' | 'ilike'}(${'any' | 'all'})`
			| PostgresFullTextOperator
			| `not.${PostgresFullTextOperator}`,
		value: FilterValue
	): PostgresQueryBuilder<T> {
		assertColumn(column);
		assertOperator(operator);
		assertNotNull(column, operator, value);
		const formatted = formatOperatorValue(operator, value);
		this.#hasFilter ||=
			!isEmbeddedColumn(column) &&
			!widensWrite(operator, formatted) &&
			!matchesAllText(operator, value, formatted);
		this.#params.push([filterKey(column), `${operator}.${formatted}`]);
		return this;
	}

	/** column = value */
	eq(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'eq', value);
	}
	/** column <> value */
	neq(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'neq', value);
	}
	/** column > value */
	gt(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'gt', value);
	}
	/** column >= value */
	gte(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'gte', value);
	}
	/** column < value */
	lt(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'lt', value);
	}
	/** column <= value */
	lte(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'lte', value);
	}
	/** column LIKE pattern (`*` may be used instead of `%`). */
	like(column: string, pattern: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'like', pattern);
	}
	/** column ILIKE pattern (`*` may be used instead of `%`). */
	ilike(column: string, pattern: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'ilike', pattern);
	}
	/** column IS value (null, true, false or unknown). */
	is(column: string, value: null | boolean | 'unknown'): PostgresQueryBuilder<T> {
		return this.filter(column, 'is', value);
	}
	/** column IS DISTINCT FROM value. */
	isDistinct(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'isdistinct', value);
	}
	/** column IN (values) */
	in(
		column: string,
		values: Array<string | number | bigint | boolean | Date>
	): PostgresQueryBuilder<T> {
		assertColumn(column);
		if (!Array.isArray(values)) {
			throw invalid('The value provided for values must be an array.', values);
		}
		assertNotNull(column, 'in', values);
		this.#hasFilter ||= !isEmbeddedColumn(column);
		this.#params.push([filterKey(column), `in.(${[...new Set(values)].map(quote).join(',')})`]);
		return this;
	}
	/** column NOT IN (values) */
	notIn(
		column: string,
		values: Array<string | number | bigint | boolean | Date>
	): PostgresQueryBuilder<T> {
		assertColumn(column);
		if (!Array.isArray(values)) {
			throw invalid('The value provided for values must be an array.', values);
		}
		return this.filter(column, 'not.in', [...new Set(values)]);
	}
	/** column LIKE every pattern. */
	likeAllOf(column: string, patterns: Array<string>): PostgresQueryBuilder<T> {
		return this.filter(column, 'like(all)', patterns);
	}
	/** column LIKE at least one pattern. */
	likeAnyOf(column: string, patterns: Array<string>): PostgresQueryBuilder<T> {
		return this.filter(column, 'like(any)', patterns);
	}
	/** column ILIKE every pattern. */
	ilikeAllOf(column: string, patterns: Array<string>): PostgresQueryBuilder<T> {
		return this.filter(column, 'ilike(all)', patterns);
	}
	/** column ILIKE at least one pattern. */
	ilikeAnyOf(column: string, patterns: Array<string>): PostgresQueryBuilder<T> {
		return this.filter(column, 'ilike(any)', patterns);
	}
	/** Range column is strictly greater than the range, e.g. `rangeGt('during', '[2000-01-01,2000-01-02)')` (`>>`). */
	rangeGt(column: string, range: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'sr', range);
	}
	/** Range column does not extend to the left of the range (`&>`). */
	rangeGte(column: string, range: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'nxl', range);
	}
	/** Range column is strictly less than the range (`<<`). */
	rangeLt(column: string, range: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'sl', range);
	}
	/** Range column does not extend to the right of the range (`&<`). */
	rangeLte(column: string, range: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'nxr', range);
	}
	/** Range column is adjacent to the range (`-|-`). */
	rangeAdjacent(column: string, range: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'adj', range);
	}
	/** column ~ pattern */
	regexMatch(column: string, pattern: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'match', pattern);
	}
	/** column ~* pattern */
	regexIMatch(column: string, pattern: string): PostgresQueryBuilder<T> {
		return this.filter(column, 'imatch', pattern);
	}
	/** array/jsonb/range column contains value (`@>`). */
	contains(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'cs', value);
	}
	/** array/jsonb/range column is contained by value (`<@`). */
	containedBy(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'cd', value);
	}
	/** array/range column overlaps value (`&&`). */
	overlaps(column: string, value: FilterValue): PostgresQueryBuilder<T> {
		return this.filter(column, 'ov', value);
	}
	/** Full-text search on a column. */
	textSearch(
		column: string,
		query: string,
		options: IPostgresTextSearchOptions = {}
	): PostgresQueryBuilder<T> {
		assertColumn(column);
		if (typeof query !== 'string' || query === '') {
			throw invalid('The value provided for query must be a non-empty string.', query);
		}
		const ops = { plain: 'plfts', phrase: 'phfts', websearch: 'wfts' };
		const op = options.type ? ops[options.type] : 'fts';
		this.#hasFilter ||= !isEmbeddedColumn(column) && !EMPTY_VALUE.test(query);
		this.#params.push([
			filterKey(column),
			`${op}${options.config ? `(${options.config})` : ''}.${query}`
		]);
		return this;
	}
	/** Equality filter for every key of the object. */
	match(query: Record<string, FilterValue>): PostgresQueryBuilder<T> {
		// all or nothing: a refused key must not leave the earlier keys as a broader filter
		const length = this.#params.length;
		const hasFilter = this.#hasFilter;
		try {
			Object.entries(query).forEach(([column, value]) => this.eq(column, value));
		} catch (error) {
			this.#params.length = length;
			this.#hasFilter = hasFilter;
			throw error;
		}
		return this;
	}
	/** Negates a filter, e.g. `not('age', 'lt', 18)`. */
	not(
		column: string,
		operator: PostgresFilterOperator | PostgresFullTextOperator,
		value: FilterValue
	): PostgresQueryBuilder<T> {
		return this.filter(column, `not.${operator}`, value);
	}
	/**
	 * Raw logical OR, e.g. `or('age.lt.18,age.gt.21')`.
	 * @param filters - PostgREST filter list, separated by commas.
	 * @param options.referencedTable - Applies the filter to an embedded (joined) table; refused on
	 * `update` and `delete`.
	 */
	or(filters: string, options: IPostgresReferencedTableOptions = {}): PostgresQueryBuilder<T> {
		if (typeof filters !== 'string' || filters.trim() === '') {
			throw invalid('The value provided for filters must be a non-empty string.', filters);
		}
		const ref = options.referencedTable ?? options.foreignTable;
		this.#hasFilter ||= !ref && !HAS_EMPTY_VALUE.test(filters) && !orMatchesAllText(filters);
		this.#hasEmbeddedOr ||= !!ref;
		this.#params.push([ref ? `${ref}.or` : 'or', `(${filters})`]);
		return this;
	}

	// ---- modifiers ----

	/**
	 * Orders the result. May be called multiple times.
	 * @param options.ascending - Default `true`.
	 * @param options.nullsFirst - Place nulls first (`true`) or last (`false`); the database default when omitted.
	 * @param options.referencedTable - Orders an embedded (joined) table instead of the parent rows.
	 */
	order(column: string, options: IPostgresOrderOptions = {}): PostgresQueryBuilder<T> {
		assertColumn(column);
		const key = options.referencedTable ?? options.foreignTable;
		const paramKey = key ? `${key}.order` : 'order';
		let value = `${column}.${options.ascending === false ? 'desc' : 'asc'}`;
		if (options.nullsFirst !== undefined) {
			value += options.nullsFirst ? '.nullsfirst' : '.nullslast';
		}
		const existing = this.#params.find(([k]) => k === paramKey);
		if (existing) {
			existing[1] += `,${value}`;
		} else {
			this.#params.push([paramKey, value]);
		}
		return this;
	}

	/**
	 * Limits the number of rows.
	 * @param count - Maximum number of rows.
	 * @param options.referencedTable - Limits an embedded (joined) table instead.
	 */
	limit(count: number, options: IPostgresReferencedTableOptions = {}): PostgresQueryBuilder<T> {
		assertNonNegativeInt(count, 'count');
		const ref = options.referencedTable ?? options.foreignTable;
		this.#setParam(ref ? `${ref}.limit` : 'limit', String(count));
		return this;
	}

	/**
	 * Returns rows from index `from` to `to` (inclusive, zero based).
	 * @param options.referencedTable - Applies the range to an embedded (joined) table instead.
	 */
	range(
		from: number,
		to: number,
		options: IPostgresReferencedTableOptions = {}
	): PostgresQueryBuilder<T> {
		assertNonNegativeInt(from, 'from');
		assertNonNegativeInt(to, 'to');
		if (to < from) {
			throw new CatalystPostgresError(
				'INVALID_ARGUMENT',
				'The value provided for to must be greater than or equal to from.',
				to
			);
		}
		const ref = options.referencedTable ?? options.foreignTable;
		this.#setParam(ref ? `${ref}.offset` : 'offset', String(from));
		this.#setParam(ref ? `${ref}.limit` : 'limit', String(to - from + 1));
		return this;
	}

	/**
	 * Expects exactly one row and returns it as an object instead of an array. The server answers
	 * 406 (`PGRST116`) when zero or several rows match.
	 */
	single(): PostgresQueryBuilder<T> {
		this.#single = true;
		return this;
	}

	/** Returns the result as CSV text in `data`. */
	csv(): PostgresQueryBuilder<T> {
		this.#headers.Accept = 'text/csv';
		this.#csv = true;
		return this;
	}

	/** Returns the result as a GeoJSON object (`Accept: application/geo+json`). */
	geojson(): PostgresQueryBuilder<T> {
		this.#headers.Accept = 'application/geo+json';
		return this;
	}

	/**
	 * Not supported yet: always throws, and the query is not sent. The server ignores a rollback
	 * request and commits, so a write meant as a trial run would be saved.
	 * @deprecated Until the server supports rollback.
	 * @throws {CatalystPostgresError} always, with code `INVALID_OPERATION`.
	 */
	rollback(): PostgresQueryBuilder<T> {
		throw new CatalystPostgresError(
			'INVALID_OPERATION',
			'rollback() is not supported by the server yet, so nothing was run. The server would have ignored it and saved the changes.'
		);
	}

	/**
	 * Fails an update or delete that would change more than `rows` rows
	 * (`Prefer: handling=strict, max-affected=rows`).
	 */
	maxAffected(rows: number): PostgresQueryBuilder<T> {
		if (!this.#isMutation || this.#method === 'POST') {
			throw new CatalystPostgresError(
				'INVALID_OPERATION',
				'maxAffected() can only be used with update() or delete().'
			);
		}
		assertNonNegativeInt(rows, 'rows');
		this.#prefer.handling = 'strict';
		this.#prefer['max-affected'] = String(rows);
		return this;
	}

	/**
	 * Returns at most one row: the object, or `null` data when no row matches.
	 * Fails with `MULTIPLE_ROWS` when more than one row matches.
	 * On `from()` the server enforces this and rolls back an insert, update, upsert or delete.
	 * For that reason a write refuses it together with `csv()` or `geojson()`; on a read those
	 * formats are returned unchecked.
	 * On `rpc()` the result is checked after the call, so the function's writes are not rolled back.
	 */
	maybeSingle(): PostgresQueryBuilder<T> {
		this.#maybeSingle = true;
		return this;
	}

	// ---- execution ----

	/** Sends the request. Called automatically when the builder is awaited. */
	async execute(): Promise<IPostgresResponse<T>> {
		// on a write the server applies it to the written table's columns, not the embedded table's
		if (this.#isMutation && this.#method !== 'POST' && this.#hasEmbeddedOr) {
			throw new CatalystPostgresError(
				'INVALID_OPERATION',
				`${this.#method === 'PATCH' ? 'update' : 'delete'}() does not accept or() with a referencedTable; filters on embedded tables do not limit a write.`
			);
		}
		if (this.#isMutation && this.#method !== 'POST' && !this.#hasFilter) {
			throw new CatalystPostgresError(
				'INVALID_OPERATION',
				`${this.#method === 'PATCH' ? 'update' : 'delete'}() requires at least one filter on the table being written; filters on embedded tables do not limit a write. Neither does a filter on an empty list or object, a pattern that matches everything, or an or() containing one.`
			);
		}
		// the server can only limit a write to one row when asked for a single object, not CSV or GeoJSON
		if (this.#maybeSingle && !this.#single && this.#isMutation && this.#headers.Accept) {
			throw new CatalystPostgresError(
				'INVALID_OPERATION',
				'maybeSingle() cannot be used with csv() or geojson() on insert, upsert, update or delete: a write of several rows could not be rolled back.'
			);
		}
		const headers = { ...this.#headers };
		const prefer = Object.entries(this.#prefer).map(([k, v]) => `${k}=${v}`);
		if (prefer.length) {
			headers.Prefer = prefer.join(', ');
		}
		if (this.#schema) {
			// PostgREST: Accept-Profile selects the schema for GET/HEAD, Content-Profile for the rest
			headers[
				this.#method === 'GET' || this.#method === 'HEAD'
					? 'Accept-Profile'
					: 'Content-Profile'
			] = this.#schema;
		}
		// Not for rpc(): the server would roll back a function that writes and returns no rows.
		// Also keeps the csv()/geojson() format on reads. A HEAD read has no body to read the row
		// count from; a write with `head` is still a PATCH, POST or DELETE, so it is checked.
		const atMostOne =
			this.#maybeSingle &&
			!this.#single &&
			!this.#rpc &&
			(!this.#head || this.#isMutation) &&
			!headers.Accept;
		if (this.#single || atMostOne) {
			headers.Accept = 'application/vnd.pgrst.object+json';
		}
		const query = this.#params
			.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
			.join('&');

		let res: IRawPostgresResponse;
		try {
			res = await this.#executor({
				method: this.#method,
				table: this.#table,
				query,
				headers,
				body: jsonSafe(this.#body)
			});
		} catch (e) {
			if (atMostOne && matchedNoRows(e)) {
				return { data: null, error: null, count: null, status: 200, statusText: 'OK' };
			}
			throw e;
		}

		let data: unknown = null;
		if (this.#csv && !this.#head && typeof res.data === 'string' && res.data.length > 0) {
			data = res.data;
		} else if (!this.#head && typeof res.data === 'string' && res.data.length > 0) {
			try {
				data = parseJson(res.data);
			} catch {
				throw new CatalystPostgresError(
					'UNPARSABLE_RESPONSE',
					'Unable to parse the Postgres response.'
				);
			}
		}
		if (this.#maybeSingle && this.#rpc && Array.isArray(data)) {
			if (data.length > 1) {
				throw multipleRows();
			}
			data = data.length === 1 ? data[0] : null;
		}
		// Content-Range: 0-9/42 (or */42); only meaningful when a count was requested
		const total = this.#prefer.count
			? readHeader(res.headers, 'content-range')?.split('/')[1]
			: undefined;
		const count = total && total !== '*' ? Number(total) : null;
		return {
			data: data as IPostgresResponse<T>['data'],
			error: null,
			count,
			status: res.statusCode,
			statusText: STATUS_TEXT[res.statusCode] ?? ''
		};
	}

	then<R1 = IPostgresResponse<T>, R2 = never>(
		onfulfilled?: ((value: IPostgresResponse<T>) => R1 | PromiseLike<R1>) | null,
		onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null
	): Promise<R1 | R2> {
		return this.execute().then(onfulfilled, onrejected);
	}

	#mutation(method: string, body?: unknown): void {
		if (this.#isMutation) {
			throw new CatalystPostgresError(
				'INVALID_OPERATION',
				'Only one of insert, upsert, update or delete can be used per query.'
			);
		}
		this.#isMutation = true;
		this.#method = method;
		this.#body = body;
		const returning: PostgresReturning = 'minimal';
		this.#prefer.return = returning;
	}

	#setParam(key: string, value: string): void {
		const existing = this.#params.find(([k]) => k === key);
		if (existing) {
			existing[1] = value;
		} else {
			this.#params.push([key, value]);
		}
	}
}
