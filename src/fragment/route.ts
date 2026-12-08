import { leadingKeyword, scan, type Token } from '../sql-scan.js';

export type Engine = 'native' | 'packed';

export class MixedEngineError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MixedEngineError';
	}
}

export class CrossEngineTriggerError extends MixedEngineError {
	constructor(message: string) {
		super(message);
		this.name = 'CrossEngineTriggerError';
	}
}

export class PackListError extends RangeError {
	constructor(message: string) {
		super(message);
		this.name = 'PackListError';
	}
}

const DDB = '__ddb_';

/** Host tables the DURABLEDB_PACK list routes packed; names are lowercase. */
export interface PackList {
	readonly exact: ReadonlySet<string>;
	readonly prefixes: readonly string[];
}

/**
 * Parses a comma-separated list of table names and `prefix*` patterns. Unset or blank is an
 * empty list. A name that could match a `__ddb_` table is refused, because those stay native.
 */
export function parsePackList(raw: string | undefined): PackList {
	const exact = new Set<string>();
	const prefixes: string[] = [];
	for (const entry of (raw ?? '').split(',')) {
		const item = entry.trim().toLowerCase();
		if (item === '') continue;
		const star = item.indexOf('*');
		const stem = star === -1 ? item : item.slice(0, star);
		if ((star !== -1 && star !== item.length - 1) || !/^[a-z_][a-z0-9_]*$/.test(stem)) {
			throw new PackListError(`"${item}" is not a table name or a pattern ending in *`);
		}
		if (stem.startsWith(DDB) || DDB.startsWith(stem)) {
			throw new PackListError(`"${item}" would pack __ddb_ tables, which stay native`);
		}
		if (star === -1) exact.add(stem);
		else prefixes.push(stem);
	}
	return { exact, prefixes };
}

export function isPackListed(name: string, list: PackList): boolean {
	const lower = name.toLowerCase();
	if (lower.startsWith(DDB)) return false;
	return list.exact.has(lower) || list.prefixes.some((stem) => lower.startsWith(stem));
}

export interface RouteContext {
	packed: ReadonlySet<string>;
	nativePrefix: string;
	origin: Engine;
	pack?: PackList;
}

const CREATED_KINDS = new Set(['table', 'index', 'view', 'trigger']);
// a name after one of these is a table, view, index or trigger; anything else is a column or alias
const TABLE_AFTER = new Set(['from', 'join', 'into', 'table', 'view', 'references', 'analyze']);
// ends the table list of a FROM clause, so a later comma is not another table
const FROM_END = new Set([
	'where',
	'group',
	'order',
	'limit',
	'having',
	'union',
	'intersect',
	'except',
	'window',
	'returning'
]);

/**
 * Picks the engine a statement runs on from the table names it mentions.
 *
 * Only membership counts: a keyword or column that matches no known table is ignored, and
 * so is a name outside table position (after FROM, JOIN, INTO, UPDATE, TABLE, ...), so a
 * column called like a packed table does not drag a native statement to the packed side.
 * A statement that names both sides throws rather than splitting, because a join across
 * the two engines has no single transaction.
 */
export function route(sql: string, ctx: RouteContext): Engine {
	return named(sql, ctx) ?? ctx.origin;
}

/** The engine a statement's table names point at, or null when it names no table. */
export function named(
	sql: string,
	ctx: Omit<RouteContext, 'origin'>,
	bindings: readonly unknown[] = []
): Engine | null {
	// ponytail: rebuilds the lowercase set per statement; cache it if route shows in a profile
	const packed = new Set([...ctx.packed].map((name) => name.toLowerCase()));
	const prefix = ctx.nativePrefix.toLowerCase();
	const listed = (name: string) => ctx.pack !== undefined && isPackListed(name, ctx.pack);
	const isNative = (name: string) =>
		name.startsWith('__ddb_') || (name.startsWith(prefix) && !listed(name));
	// a table already in the packed store stays packed until it moves back, even once unlisted
	const onPacked = (name: string) => packed.has(name) || listed(name);

	const sig = [...scan(sql)].filter((t) => t.kind !== 'space' && t.kind !== 'comment');
	const created = createdTarget(sig, sql);

	const found: Array<[string, Engine]> = [];
	if (created !== null)
		found.push([created, isNative(created) && !onPacked(created) ? 'native' : 'packed']);
	for (const name of tableNames(sig, sql, bindings)) {
		if (onPacked(name)) found.push([name, 'packed']);
		else if (isNative(name)) found.push([name, 'native']);
	}

	const native = found.find(([, side]) => side === 'native');
	const packedHit = found.find(([, side]) => side === 'packed');
	if (native !== undefined && packedHit !== undefined) {
		if (createsTrigger(sig)) {
			const [owner, side] = found[0]!;
			const [other, otherSide] = side === 'native' ? packedHit : native;
			throw new CrossEngineTriggerError(
				`trigger on ${side} table "${owner}" names ${otherSide} table "${other}"; ` +
					'packed mode does not support triggers that cross engines'
			);
		}
		throw new MixedEngineError(
			`statement names native table "${native[0]}" and packed table "${packedHit[0]}"; ` +
				'a statement runs on one engine'
		);
	}
	if (packedHit !== undefined) return 'packed';
	if (native !== undefined) return 'native';
	return null;
}

function createsTrigger(sig: Token[]): boolean {
	let i = 1;
	while (isWord(sig, i, 'temp') || isWord(sig, i, 'temporary')) i++;
	return isWord(sig, 0, 'create') && isWord(sig, i, 'trigger');
}

/** True for DROP INDEX, DROP TRIGGER and REINDEX, whose target may be an index or trigger name. */
export function namesSchemaObject(sql: string): boolean {
	const sig = [...scan(sql)].filter((t) => t.kind !== 'space' && t.kind !== 'comment');
	if (isWord(sig, 0, 'reindex')) return true;
	return isWord(sig, 0, 'drop') && (isWord(sig, 1, 'index') || isWord(sig, 1, 'trigger'));
}

function isWord(sig: Token[], k: number, word: string): boolean {
	return sig[k]?.kind === 'word' && sig[k]?.name === word;
}

function isPunct(sig: Token[], k: number, ch: string, sql: string): boolean {
	const t = sig[k];
	return t?.kind === 'other' && sql[t.start] === ch;
}

function isIdent(t: Token | undefined): boolean {
	return t?.kind === 'word' || t?.kind === 'quoted';
}

/** The name at `k`, or the one after its `schema.` qualifier. */
function qualified(sig: Token[], k: number, sql: string): Token | undefined {
	const first = sig[k];
	if (first === undefined || !isIdent(first)) return undefined;
	const next = sig[k + 2];
	if (next !== undefined && isPunct(sig, k + 1, '.', sql) && isIdent(next)) return next;
	return first;
}

/** The value bound to the parameter token at `k`, when it is a `?` or `?N` holding a string. */
function boundString(
	sig: Token[],
	k: number,
	sql: string,
	bindings: readonly unknown[]
): string | null {
	let next = 0;
	for (let i = 0; i <= k; i++) {
		const tok = sig[i]!;
		if (tok.kind !== 'param') continue;
		const text = sql.slice(tok.start, tok.end);
		const numbered = /^\?(\d+)$/.exec(text);
		const index = numbered ? Number(numbered[1]) : ++next;
		if (numbered) next = Math.max(next, index);
		if (i === k) {
			if (text !== '?' && !numbered) return null;
			const value = bindings[index - 1];
			return typeof value === 'string' ? value.toLowerCase() : null;
		}
	}
	return null;
}

/** A pragma's argument, which may be a bare name, a quoted name, a string or a bound string. */
function argumentName(
	sig: Token[],
	k: number,
	sql: string,
	bindings: readonly unknown[]
): string | null {
	const tok = sig[k];
	if (tok === undefined) return null;
	if (isIdent(tok)) return tok.name.toLowerCase();
	if (tok.kind === 'param') return boundString(sig, k, sql, bindings);
	if (tok.kind !== 'string') return null;
	return sql
		.slice(tok.start + 1, tok.end - 1)
		.split("''")
		.join("'")
		.toLowerCase();
}

/** Every name that sits where a table, view, index or trigger is expected. */
function tableNames(sig: Token[], sql: string, bindings: readonly unknown[]): string[] {
	const out: string[] = [];
	// paren depths of the FROM lists still open; a comma at that depth starts another table
	const lists: number[] = [];
	let depth = 0;

	const take = (k: number) => {
		let at = k;
		if (isWord(sig, at, 'if')) {
			at++;
			if (isWord(sig, at, 'not')) at++;
			if (isWord(sig, at, 'exists')) at++;
		}
		const tok = qualified(sig, at, sql);
		if (tok === undefined) return;
		const name = tok.name.toLowerCase();
		const nameAt = sig.indexOf(tok);
		// pragma_table_info('t') and the other pragma functions route by their argument
		if (name.startsWith('pragma_') && isPunct(sig, nameAt + 1, '(', sql)) {
			const arg = argumentName(sig, nameAt + 2, sql, bindings);
			if (arg !== null) out.push(arg);
		} else out.push(name);
	};

	for (let i = 0; i < sig.length; i++) {
		const t = sig[i]!;
		if (t.kind === 'other') {
			const ch = sql[t.start];
			if (ch === '(') depth++;
			else if (ch === ')') {
				depth--;
				while ((lists.at(-1) ?? -1) > depth) lists.pop();
			} else if (ch === ';') {
				depth = 0;
				lists.length = 0;
			} else if (ch === ',' && lists.at(-1) === depth) {
				take(i + 1);
			}
			continue;
		}
		if (t.kind !== 'word') continue;

		if (FROM_END.has(t.name) && lists.at(-1) === depth) lists.pop();
		if (t.name === 'from') {
			take(i + 1);
			if (lists.at(-1) !== depth) lists.push(depth);
		} else if (t.name === 'update') {
			// UPDATE OR REPLACE t, and the UPDATE SET of an upsert, which names no table
			const at = isWord(sig, i + 1, 'or') ? i + 3 : i + 1;
			if (!isWord(sig, at, 'set')) take(at);
		} else if (TABLE_AFTER.has(t.name)) {
			take(i + 1);
		} else if (t.name === 'reindex') {
			take(i + 1);
		} else if (t.name === 'to' && isWord(sig, i - 1, 'rename')) {
			take(i + 1);
		} else if ((t.name === 'index' || t.name === 'trigger') && isWord(sig, i - 1, 'drop')) {
			take(i + 1);
		} else if (t.name === 'pragma') {
			const name = isPunct(sig, i + 2, '.', sql) ? i + 3 : i + 1;
			if (isPunct(sig, name + 1, '(', sql)) {
				const arg = argumentName(sig, name + 2, sql, bindings);
				if (arg !== null) out.push(arg);
			}
		}
	}
	return out;
}

/**
 * The table a CREATE statement brings into being, by the prefix rule. Tables and views are
 * named directly; an index or trigger takes the table after its ON, and its own name is not
 * a routing name. Returns null for anything else, including CREATE VIRTUAL TABLE.
 */
function createdTarget(sig: Token[], sql: string): string | null {
	if (!isWord(sig, 0, 'create')) return null;

	let i = 1;
	while (isWord(sig, i, 'temp') || isWord(sig, i, 'temporary') || isWord(sig, i, 'unique')) i++;
	const kind = sig[i];
	if (kind?.kind !== 'word' || !CREATED_KINDS.has(kind.name)) return null;
	i++;
	if (isWord(sig, i, 'if') && isWord(sig, i + 1, 'not') && isWord(sig, i + 2, 'exists')) i += 3;

	if (kind.name === 'table' || kind.name === 'view') {
		return qualified(sig, i, sql)?.name.toLowerCase() ?? null;
	}
	const on = sig.findIndex((t, k) => k > i && t.kind === 'word' && t.name === 'on');
	if (on === -1) return null;
	return qualified(sig, on + 1, sql)?.name.toLowerCase() ?? null;
}

export type CounterFn = 'changes' | 'last_insert_rowid' | 'total_changes';

export interface CounterCall {
	name: CounterFn;
	start: number;
	end: number;
	// the call is a bare select-list item, so a replacement must keep its column name
	bare: boolean;
}

const COUNTERS = new Set(['changes', 'last_insert_rowid', 'total_changes']);
const WRITE_VERBS = new Set(['insert', 'update', 'delete', 'replace']);
// follows a table name without being its alias
const AFTER_TABLE = new Set([
	'where',
	'order',
	'limit',
	'group',
	'having',
	'union',
	'intersect',
	'except',
	'join',
	'left',
	'right',
	'inner',
	'cross',
	'natural',
	'full',
	'outer',
	'on',
	'using',
	'window',
	'returning',
	'indexed',
	'not',
	'set'
]);

function significant(sql: string): Token[] {
	return [...scan(sql)].filter((t) => t.kind !== 'space' && t.kind !== 'comment');
}

/** Every changes(), last_insert_rowid() and total_changes() call in a statement. */
export function counterCalls(sql: string): CounterCall[] {
	const sig = significant(sql);
	const out: CounterCall[] = [];
	for (let i = 0; i < sig.length; i++) {
		const t = sig[i]!;
		if (t.kind !== 'word' || !COUNTERS.has(t.name)) continue;
		if (!isPunct(sig, i + 1, '(', sql) || !isPunct(sig, i + 2, ')', sql)) continue;
		if (isPunct(sig, i - 1, '.', sql)) continue;
		const after = sig[i + 3];
		const aliased = after !== undefined && (isIdent(after) || after.kind === 'string');
		const bare = isWord(sig, i - 1, 'select') && !aliased;
		out.push({ name: t.name as CounterFn, start: t.start, end: sig[i + 2]!.end, bare });
	}
	return out;
}

/** True for a statement the caller issued that changes rows: INSERT, UPDATE, DELETE or REPLACE. */
export function isUserWrite(sql: string): boolean {
	const sig = significant(sql);
	const first = sig[0];
	if (first?.kind !== 'word') return false;
	if (first.name !== 'with') return WRITE_VERBS.has(first.name);
	let depth = 0;
	for (const [i, t] of sig.entries()) {
		if (t.kind === 'other') {
			const ch = sql[t.start];
			if (ch === '(') depth++;
			else if (ch === ')') depth--;
		} else if (depth === 0 && t.kind === 'word' && WRITE_VERBS.has(t.name)) {
			if (t.name !== 'replace' || !isPunct(sig, i + 1, '(', sql)) return true;
		}
	}
	return false;
}

export interface MasterRef {
	name: string;
	start: number;
	end: number;
	// the reference already carries an alias, or it is not in a FROM list at all
	aliased: boolean;
}

/** Every `sqlite_master` or `sqlite_schema` table reference, with an optional `main.` prefix. */
export function masterRefs(sql: string): MasterRef[] {
	const sig = significant(sql);
	const out: MasterRef[] = [];
	for (let i = 0; i < sig.length; i++) {
		const t = sig[i]!;
		const lower = t.name.toLowerCase();
		if (!isIdent(t) || (lower !== 'sqlite_master' && lower !== 'sqlite_schema')) continue;
		if (isPunct(sig, i + 1, '.', sql)) continue;
		let first = t;
		let before = i - 1;
		if (isPunct(sig, before, '.', sql)) {
			const schema = sig[before - 1];
			if (!isIdent(schema) || schema!.name.toLowerCase() !== 'main') continue;
			first = schema!;
			before -= 2;
		}
		const prev = sig[before];
		const word = prev?.kind === 'word' && (prev.name === 'from' || prev.name === 'join');
		if (!word && !(prev?.kind === 'other' && sql[prev.start] === ',')) continue;
		const after = sig[i + 1];
		const aliased =
			after !== undefined &&
			((after.kind === 'word' && (after.name === 'as' || !AFTER_TABLE.has(after.name))) ||
				after.kind === 'quoted');
		out.push({ name: lower, start: first.start, end: t.end, aliased });
	}
	return out;
}

/** True for a bare `PRAGMA table_list`, the only pragma that lists tables without an argument. */
export function isTableListPragma(sql: string): boolean {
	const sig = significant(sql);
	if (!isWord(sig, 0, 'pragma')) return false;
	let at = 1;
	if (isIdent(sig[at]) && isPunct(sig, at + 1, '.', sql)) at += 2;
	if (!isWord(sig, at, 'table_list')) return false;
	const rest = sig[at + 1];
	return rest === undefined || (rest.kind === 'other' && sql[rest.start] === ';');
}

export interface Copy {
	kind: 'insert' | 'create';
	// the target's own name, lowercase and unqualified
	target: string;
	// CREATE TABLE <name> for a create, null for an insert
	create: string | null;
	// everything an INSERT says before its values: the verb, the target and any column list
	into: string;
	select: string;
}

/**
 * The shape of `INSERT INTO t [(cols)] SELECT ...` and `CREATE TABLE t AS SELECT ...`, or null.
 * An upsert clause or RETURNING after the SELECT makes it null, since the SELECT cannot run alone.
 */
export function copyShape(sql: string): Copy | null {
	const sig = significant(sql);
	const first = sig[0];
	if (first?.kind !== 'word') return null;
	let at: number;
	let kind: Copy['kind'];
	if (first.name === 'insert' || first.name === 'replace') {
		at = 1;
		if (first.name === 'insert' && isWord(sig, at, 'or')) at += 2;
		if (!isWord(sig, at, 'into')) return null;
		at++;
		kind = 'insert';
	} else if (first.name === 'create' && isWord(sig, 1, 'table')) {
		at = 2;
		kind = 'create';
	} else return null;

	const name = qualified(sig, at, sql);
	if (name === undefined) return null;
	const nameStart = sig[at]!.start;
	at = sig.indexOf(name) + 1;
	let createEnd = 0;
	if (kind === 'insert' && isPunct(sig, at, '(', sql)) {
		let depth = 0;
		for (; at < sig.length; at++) {
			if (isPunct(sig, at, '(', sql)) depth++;
			else if (isPunct(sig, at, ')', sql) && --depth === 0) break;
		}
		at++;
	} else if (kind === 'create') {
		if (!isWord(sig, at, 'as')) return null;
		createEnd = sig[at]!.start;
		at++;
	}
	const start = sig[at];
	if (start?.kind !== 'word' || (start.name !== 'select' && start.name !== 'with')) return null;

	let depth = 0;
	for (let i = at; i < sig.length; i++) {
		const t = sig[i]!;
		if (t.kind === 'other') {
			const ch = sql[t.start];
			if (ch === '(') depth++;
			else if (ch === ')') depth--;
		} else if (depth === 0 && t.kind === 'word') {
			if (t.name === 'returning') return null;
			if (t.name === 'on' && isWord(sig, i + 1, 'conflict')) return null;
		}
	}
	const select = sql.slice(start.start).replace(/[\s;]+$/, '');
	const target = name.name.toLowerCase();
	if (kind === 'insert') {
		return { kind, target, create: null, into: sql.slice(0, start.start), select };
	}
	return {
		kind,
		target,
		create: sql.slice(0, createEnd),
		into: `INSERT INTO ${sql.slice(nameStart, name.end)}`,
		select
	};
}

/** The side a table name belongs to by the prefix rule or by membership, or null when unknown. */
export function sideOf(name: string, ctx: Omit<RouteContext, 'origin'>): Engine | null {
	const lower = name.toLowerCase();
	if (lower.startsWith('__ddb_')) return 'native';
	if (ctx.pack !== undefined && isPackListed(lower, ctx.pack)) return 'packed';
	for (const table of ctx.packed) if (table.toLowerCase() === lower) return 'packed';
	if (lower.startsWith(ctx.nativePrefix.toLowerCase())) return 'native';
	return null;
}

export function packEntries(list: PackList): string[] {
	return [...list.exact, ...list.prefixes.map((stem) => `${stem}*`)].sort();
}

export interface Shape {
	user: boolean;
	keyword: string | null;
	counters: CounterCall[];
	masters: MasterRef[];
	tableList: boolean;
}

/** The facts the facade reads from a statement's text, none of which depend on the catalog. */
export function shapeOf(sql: string): Shape {
	return {
		user: isUserWrite(sql),
		keyword: leadingKeyword(sql),
		counters: counterCalls(sql),
		masters: masterRefs(sql),
		tableList: isTableListPragma(sql)
	};
}
