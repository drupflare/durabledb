import { decode, encode } from '../codec.js';
import { openStore, readTables, STORE_TABLES, type StoreKind } from '../continuum/open.js';
import { CapsuleStore } from '../continuum/store.js';
import { identifiers } from '../sql-scan.js';
import type { Engine, SqlValue } from './engine.js';
import { isPackListed, type PackList } from './route.js';
import type { PackedStore, SqlLike } from './store.js';
import { openPacked } from './vfs.js';

export class ConversionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ConversionError';
	}
}

export class SnapshotError extends ConversionError {
	constructor(message: string) {
		super(message);
		this.name = 'SnapshotError';
	}
}

/** A value the packed side would store or read back differently. Refused, never altered. */
export class UnconvertibleValueError extends ConversionError {
	constructor(message: string) {
		super(message);
		this.name = 'UnconvertibleValueError';
	}
}

export type Pass = 'forward' | 'reverse' | 'unlist';

export interface ConvertHost {
	readonly engine: Engine;
	readonly native: SqlStorage;
	readonly storage: DurableObjectStorage;
	readonly nativePrefix: string;
	readonly pack: PackList;
	readonly id: DurableObjectId;
	readonly snapshot?: R2Bucket;
	/** What a new store is created as; an existing store keeps its own format. */
	readonly storeKind?: StoreKind;
}

const SNAPSHOT_FORMAT = 2;
// R2 parts are at least 5 MiB but the last; UTF-8 is never fewer bytes than UTF-16 units
const SNAPSHOT_PART_CHARS = 8 << 20;
const BOUND_LIMIT = 100;
const SCRATCH_VFS = 'durabledb-convert';
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
// a first read small enough for wide rows, then rows sized to CHUNK_BYTES of values
const FIRST_CHUNK_ROWS = 16;
const MAX_CHUNK_ROWS = 500;
const CHUNK_BYTES = 1 << 20;
// staged pages are written to the store once this many wait (1 MiB at 4 KiB pages)
const FLUSH_PAGES = 256;
// meta keys: the copy-back cursors and the packed table list the runtime reads back
const REVERSE = 'reverse';
const UNLIST = 'unlist';
const TABLES_META = 'tables';

/**
 * Which pass the object should run before its first statement, or null for none.
 *
 * A reverse cursor wins over the flag: a reverse that was interrupted must finish before
 * any packed run. An unlist cursor finishes next, whatever the flag. A store (format or mode row)
 * reverses when the flag is off. With the flag on, a store takes in packed-side tables it finds
 * natively; without a store, they forward. A packed table the list no longer claims unlists.
 */
export function conversionPass(
	native: SqlStorage,
	nativePrefix: string,
	flagOn: boolean,
	pack: PackList
): Pass | null {
	const db = nativeDb(native);
	const names = db
		.rows("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
		.map((r) => String(r.name));
	const meta = new Map<string, string>();
	if (names.includes('__ddb_meta')) {
		for (const r of db.rows(
			"SELECT k, v FROM __ddb_meta WHERE k IN ('format', 'mode', 'reverse', 'unlist', 'tables')"
		)) {
			meta.set(String(r.k), String(r.v));
		}
	}
	if (meta.has(REVERSE)) return 'reverse';
	if (meta.has(UNLIST)) return 'unlist';
	if (!flagOn && (meta.has('format') || meta.has('mode'))) return 'reverse';
	const packedSide = names.some((name) => !isNativeName(name, nativePrefix, pack));
	if (flagOn && packedSide) return 'forward';
	const packed = readTables(nativeSql(native)) ?? [];
	return flagOn && unlistedFrom(packed, nativePrefix, pack).length > 0 ? 'unlist' : null;
}

/**
 * Opens a packed database on `store` (already open) and copies the native packed-side schema
 * and rows into it through `engine`. Native is only read.
 */
export function buildPacked(
	native: SqlStorage,
	engine: Engine,
	store: PackedStore,
	vfs: string,
	nativePrefix: string,
	pack: PackList
): { db: number; plan: Packed } {
	const source = nativeDb(native);
	const plan = packedObjects(
		schemaObjects(source),
		(name) => !isNativeName(name, nativePrefix, pack)
	);
	const db = openPacked(engine, store, vfs);
	populate(source, engineDb(engine, db), plan, store);
	return { db, plan };
}

/**
 * Copies the planned schema and rows into `target`. The staged pages of `store` are written out
 * as the copy goes, so a large table never sits whole in memory.
 */
function populate(source: Db, target: Db, plan: Packed, store: PackedStore): void {
	const names = new Set([...plan.tables, ...plan.views].map((o) => o.name));
	const tableInfo = plan.tables.map((o) => tableOf(source, o.name, o.sql ?? ''));
	// a table that cannot convert fails before any row is copied
	for (const t of tableInfo) perInsert(t);
	for (const [i, obj] of plan.tables.entries()) {
		target.run(obj.sql ?? '');
		copyTable(source, target, tableInfo[i]!, store);
	}
	syncSequences(source, target, names);
	for (const obj of [...plan.indexes, ...plan.triggers, ...plan.views]) target.run(obj.sql ?? '');
	verifyCounts(source, target, tableInfo);
	store.flush();
}

function copyTable(source: Db, target: Db, t: Table, store: PackedStore): void {
	for (const batch of batches(source, t)) {
		insertRows(target, t, batch, false);
		if (store.dirty() >= FLUSH_PAGES) store.flush();
	}
}

/** Rows of `t` in key order, a batch at a time, sized so one batch holds about CHUNK_BYTES. */
function* batches(source: Db, t: Table): Generator<Row[]> {
	let key: unknown[] | null = null;
	let limit = FIRST_CHUNK_ROWS;
	for (;;) {
		const batch = selectRows(source, t, key, limit);
		if (batch.length === 0) return;
		yield batch;
		if (batch.length < limit) return;
		key = keyOf(batch[batch.length - 1]!, t);
		const bytes = batch.reduce((sum, row) => sum + rowBytes(row), 0);
		limit = Math.min(
			MAX_CHUNK_ROWS,
			Math.floor((CHUNK_BYTES * batch.length) / Math.max(1, bytes))
		);
	}
}

function rowBytes(row: Row): number {
	return row.cells.reduce((sum, cell) => {
		const v = cell.value;
		if (typeof v === 'string') return sum + v.length;
		return sum + (v instanceof ArrayBuffer ? v.byteLength : 8);
	}, 0);
}

export async function forward(host: ConvertHost): Promise<void> {
	const native = nativeDb(host.native);
	if (storeExists(native)) return importStray(host);
	// the dump reads native before anything moves, so a failed upload leaves native untouched
	const meta: Record<string, string | number> =
		host.snapshot === undefined ? {} : { snapshot: await putSnapshot(host) };
	return forwardInPlace(host, meta);
}

/** Builds the store on native inside one transaction: a failure rolls the whole conversion back. */
function forwardInPlace(host: ConvertHost, meta: Record<string, string | number> = {}): void {
	const native = nativeDb(host.native);
	host.storage.transactionSync(() => {
		const plan = packedObjects(
			schemaObjects(native),
			(name) => !isNativeName(name, host.nativePrefix, host.pack)
		);
		const store = openStore(nativeSql(host.native), {}, host.storeKind ?? 'pages');
		store.open();
		const target = engineDb(host.engine, openPacked(host.engine, store, SCRATCH_VFS));
		populate(native, target, plan, store);
		const converted = conversionMeta(plan);
		retireNative(native, plan, { ...meta, ...converted });
		carryTables(store, String(converted.tables));
	});
}

/**
 * A store exists already, so the packed-side tables found natively join it rather than rebuild
 * it. A name that is on both sides refuses the whole import and nothing moves.
 */
function importStray(host: ConvertHost): void {
	const native = nativeDb(host.native);
	const plan = packedObjects(
		schemaObjects(native),
		(name) => !isNativeName(name, host.nativePrefix, host.pack)
	);
	if (plan.tables.length === 0 && plan.views.length === 0) return;
	host.storage.transactionSync(() => {
		const store = openStore(nativeSql(host.native), {}, host.storeKind ?? 'pages');
		store.open();
		const target = engineDb(host.engine, openPacked(host.engine, store, SCRATCH_VFS));
		const taken = new Set(
			target.rows('SELECT name FROM sqlite_master').map((r) => String(r.name).toLowerCase())
		);
		const clash = [...plan.tables, ...plan.views, ...plan.indexes, ...plan.triggers].find((o) =>
			taken.has(o.name.toLowerCase())
		);
		if (clash !== undefined) {
			throw new ConversionError(
				`${clash.name}: already in the packed store, nothing was moved`
			);
		}
		populate(native, target, plan, store);
		const have = readTables(nativeSql(host.native)) ?? [];
		const tables = JSON.stringify([...new Set([...have, ...movedNames(plan)])].sort());
		retireNative(native, plan, { mode: 'packed', tables });
		carryTables(store, tables);
	});
}

// a capsule store's newest capsule states the table list; it has to agree with the meta row just written
function carryTables(store: PackedStore, tables: string): void {
	if (!(store instanceof CapsuleStore)) return;
	store.setMeta(TABLES_META, tables);
	store.flush();
}

function movedNames(plan: Packed): string[] {
	return [...plan.tables, ...plan.views].map((o) => o.name);
}

function conversionMeta(plan: Packed): Record<string, string | number> {
	const tables = JSON.stringify(movedNames(plan).sort());
	return { mode: 'packed', tables, converted_at: Date.now() };
}

/** Writes the meta and drops the moved objects from native. Call it inside the transaction. */
function retireNative(native: Db, plan: Packed, meta: Record<string, string | number>): void {
	for (const [k, v] of Object.entries(meta)) writeMeta(native, k, v);
	for (const obj of plan.views) native.run(`DROP VIEW ${q(obj.name)}`);
	for (const obj of plan.tables) native.run(`DROP TABLE ${q(obj.name)}`);
}

function storeExists(native: Db): boolean {
	if (!hasSchema(native, '__ddb_meta')) return false;
	return native.rows("SELECT 1 AS x FROM __ddb_meta WHERE k IN ('format', 'mode')").length > 0;
}

/**
 * Copies the packed image back to native tables. Resumable: the cursor in meta `reverse`
 * is written in the same transaction as each batch, so a restart continues at the next row.
 * The cursor carries the packed position it started from; a different position restarts the copy.
 */
export async function reverse(host: ConvertHost): Promise<void> {
	const native = nativeDb(host.native);
	const store = openStore(nativeSql(host.native), {}, host.storeKind ?? 'pages');
	store.open();
	const engine = engineDb(host.engine, openPacked(host.engine, store, SCRATCH_VFS));
	const plan = packedObjects(
		schemaObjects(engine),
		(name) => !name.toLowerCase().startsWith('sqlite_')
	);
	const names = new Set([...plan.tables, ...plan.views].map((o) => o.name));

	const pos = packedPosition(native);
	let cursor = readCursor(native, REVERSE);
	// a copy stamped at another packed position predates a commit; it is dropped and recopied
	if (cursor !== null && cursor.pos !== pos) {
		abandonCopies(host, packedNames(native), REVERSE);
		cursor = null;
	}
	const tableInfo = copyBack(host, engine, plan, REVERSE, { pos }, cursor);

	host.storage.transactionSync(() => {
		for (const obj of [...plan.views, ...plan.indexes, ...plan.triggers]) {
			if (!hasSchema(native, obj.name)) native.run(obj.sql ?? '');
		}
		syncSequences(engine, native, names);
		writeCursor(native, { pos, t: plan.tables.length, k: null }, REVERSE);
	});
	verifyCounts(engine, native, tableInfo);
	host.storage.transactionSync(() => {
		for (const name of STORE_TABLES)
			if (hasSchema(native, name)) native.run(`DROP TABLE ${q(name)}`);
	});
}

/**
 * Moves the packed tables the list no longer claims back to native, then drops them from the
 * store. Resumable like reverse. The cursor in meta `unlist` carries the names it moves, so a
 * restart does not read the list again. The drop, the store flush and the table list commit in
 * one transaction; a crash before that leaves every table packed.
 */
export async function unlist(host: ConvertHost): Promise<void> {
	const native = nativeDb(host.native);
	const store = openStore(nativeSql(host.native), {}, host.storeKind ?? 'pages');
	store.open();
	const engine = engineDb(host.engine, openPacked(host.engine, store, SCRATCH_VFS));

	const pos = packedPosition(native);
	let cursor = readCursor(native, UNLIST);
	if (cursor !== null && cursor.pos !== pos) {
		abandonCopies(host, cursor.names ?? [], UNLIST);
		cursor = null;
	}
	const names = cursor?.names ?? unlistedFrom(packedNames(native), host.nativePrefix, host.pack);
	const moving = new Set(names.map(lower));
	const plan = packedObjects(schemaObjects(engine), (name) => moving.has(lower(name)));
	if (cursor === null) {
		for (const name of movedNames(plan)) {
			if (hasSchema(native, name)) {
				throw new ConversionError(`${name}: already on the native side, nothing was moved`);
			}
		}
	}

	const tableInfo = copyBack(host, engine, plan, UNLIST, { pos, names }, cursor);
	host.storage.transactionSync(() => {
		for (const obj of [...plan.views, ...plan.indexes, ...plan.triggers]) {
			if (!hasSchema(native, obj.name)) native.run(obj.sql ?? '');
		}
		syncSequences(engine, native, new Set(movedNames(plan)));
		writeCursor(native, { pos, names, t: plan.tables.length, k: null }, UNLIST);
	});
	verifyCounts(engine, native, tableInfo);
	host.storage.transactionSync(() => {
		for (const obj of plan.views) engine.run(`DROP VIEW ${q(obj.name)}`);
		for (const obj of plan.tables) engine.run(`DROP TABLE ${q(obj.name)}`);
		const left = JSON.stringify(
			engine
				.rows(PACKED_LIST)
				.map((r) => String(r.name))
				.sort()
		);
		if (store instanceof CapsuleStore) store.setMeta(TABLES_META, left);
		store.flush();
		writeMeta(native, TABLES_META, left);
		native.run('DELETE FROM __ddb_meta WHERE k = ?', [UNLIST]);
	});
}

const PACKED_LIST =
	"SELECT name FROM sqlite_master WHERE type IN ('table', 'view') " +
	"AND substr(name, 1, 7) <> 'sqlite_'";

/**
 * Copies each planned table back to native a batch at a time. The cursor under `key` commits
 * with each batch, and `base` (the packed position, and for unlist the names) is stamped on it.
 */
function copyBack(
	host: ConvertHost,
	engine: Db,
	plan: Packed,
	key: string,
	base: Pick<Cursor, 'pos' | 'names'>,
	cursor: Cursor | null
): Table[] {
	const native = nativeDb(host.native);
	const tableInfo = plan.tables.map((o) => tableOf(engine, o.name, o.sql ?? ''));
	// a table that cannot convert fails here, so a doomed copy moves no rows on any start
	const widths = tableInfo.map(perInsert);

	const start = cursor ?? { ...base, t: 0, k: null };
	let k = start.k;
	for (let at = start.t; at < plan.tables.length; at++, k = null) {
		const obj = plan.tables[at]!;
		const t = tableInfo[at]!;
		const per = widths[at]!;
		host.storage.transactionSync(() => {
			if (!hasSchema(native, obj.name)) native.run(obj.sql ?? '');
			writeCursor(native, { ...base, t: at, k }, key);
		});
		for (;;) {
			const batch = selectRows(engine, t, k, per);
			const done = batch.length < per;
			const last = batch[batch.length - 1];
			host.storage.transactionSync(() => {
				if (batch.length > 0) insertRows(native, t, batch, true);
				writeCursor(
					native,
					done ? { ...base, t: at + 1, k: null } : { ...base, t: at, k: keyOf(last!, t) },
					key
				);
			});
			if (done) break;
			k = keyOf(last!, t);
		}
	}
	return tableInfo;
}

/** Moves on every packed commit: a flush takes a higher log seq, and compaction raises `compacted`. */
function packedPosition(db: Db): number {
	if (hasSchema(db, '__ddb_capsule'))
		return Number(db.rows('SELECT max(seq) AS s FROM __ddb_capsule')[0]?.s ?? 0);
	const top = db.rows('SELECT max(seq) AS s FROM __ddb_log')[0];
	const compacted = db.rows("SELECT v FROM __ddb_meta WHERE k = 'compacted'")[0];
	return Math.max(Number(top?.s ?? 0), Number(compacted?.v ?? 0));
}

/** Drops the native copies a copy pass made and its cursor, so the next start copies from zero. */
function abandonCopies(host: ConvertHost, names: string[], key: string): void {
	const native = nativeDb(host.native);
	host.storage.transactionSync(() => {
		for (const name of names) {
			const kind = native.rows(
				"SELECT type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
				[name]
			)[0];
			if (kind === undefined) continue;
			native.run(`DROP ${kind.type === 'view' ? 'VIEW' : 'TABLE'} ${q(name)}`);
		}
		native.run('DELETE FROM __ddb_meta WHERE k = ?', [key]);
	});
}

/** The packed-side table list the runtime keeps in meta `tables`. */
function packedNames(db: Db): string[] {
	return (
		readTables({
			exec: (sql: string, ...b: unknown[]) => ({
				toArray: () => db.rows(sql, b),
				rowsWritten: 0,
				rowsRead: 0
			})
		}) ?? []
	);
}

/** The packed names the list no longer claims, which the native prefix claims: they move back. */
function unlistedFrom(packed: string[], nativePrefix: string, pack: PackList): string[] {
	return packed.filter((name) => isNativeName(name, nativePrefix, pack));
}

// --- sides -----------------------------------------------------------------

/** One side of a conversion: the native SqlStorage or an open engine database. */
interface Db {
	rows(sql: string, params?: unknown[]): Record<string, unknown>[];
	run(sql: string, params?: unknown[]): number;
}

function nativeDb(sql: SqlStorage): Db {
	return {
		rows: (text, params = []) => sql.exec(text, ...params).toArray(),
		run(text, params = []) {
			const cursor = sql.exec(text, ...params);
			cursor.toArray();
			return cursor.rowsWritten;
		}
	};
}

function engineDb(engine: Engine, db: number): Db {
	return {
		rows: (text, params = []) => engine.exec(db, text, params).rows,
		run(text, params = []) {
			engine.exec(db, text, params);
			return 0;
		}
	};
}

function nativeSql(sql: SqlStorage): SqlLike {
	return { exec: (text, ...bindings) => sql.exec(text, ...bindings) };
}

// --- schema ----------------------------------------------------------------

interface SchemaObject {
	type: string;
	name: string;
	table: string;
	sql: string | null;
}

export interface Packed {
	tables: SchemaObject[];
	views: SchemaObject[];
	indexes: SchemaObject[];
	triggers: SchemaObject[];
}

interface Column {
	name: string;
	type: string;
	pk: number;
}

interface Table {
	name: string;
	cols: Column[];
	rowid: boolean;
	pk: Column[];
}

function schemaObjects(db: Db): SchemaObject[] {
	return db
		.rows('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY rowid')
		.map((r) => ({
			type: String(r.type),
			name: String(r.name),
			table: String(r.tbl_name),
			sql: r.sql === null ? null : String(r.sql)
		}));
}

/**
 * The packed-side tables, the views that read them, and the indexes and triggers of those.
 * A view or trigger that names a table on the other side cannot run on either engine, so the
 * conversion is refused with that object's name.
 */
function packedObjects(objs: SchemaObject[], isSide: (name: string) => boolean): Packed {
	const side = new Set(
		objs
			.filter((o) => (o.type === 'table' || o.type === 'view') && isSide(o.name))
			.map((o) => lower(o.name))
	);
	const refs = (o: SchemaObject): string[] =>
		identifiers(o.sql ?? '')
			.map(lower)
			.filter((n) => n !== lower(o.name));
	let grew = true;
	while (grew) {
		grew = false;
		for (const o of objs) {
			if (o.type !== 'view' || side.has(lower(o.name))) continue;
			if (refs(o).some((n) => side.has(n))) {
				side.add(lower(o.name));
				grew = true;
			}
		}
	}
	const native = new Set(
		objs
			.filter((o) => (o.type === 'table' || o.type === 'view') && !side.has(lower(o.name)))
			.map((o) => lower(o.name))
	);
	for (const o of objs) {
		if (o.type === 'view' && side.has(lower(o.name))) {
			if (!isSide(o.name)) {
				throw new ConversionError(
					`${o.name}: a view in the host namespace cannot read packed tables`
				);
			}
			crossing(o.name, refs(o), native);
		}
		if (o.type === 'trigger' && side.has(lower(o.table))) crossing(o.name, refs(o), native);
		if (o.type === 'trigger' && !side.has(lower(o.table)) && refs(o).some((n) => side.has(n))) {
			throw new ConversionError(`${o.name}: a native trigger cannot name a packed table`);
		}
	}
	return {
		tables: objs.filter((o) => o.type === 'table' && o.sql !== null && side.has(lower(o.name))),
		views: objs.filter((o) => o.type === 'view' && side.has(lower(o.name))),
		indexes: objs.filter(
			(o) => o.type === 'index' && o.sql !== null && side.has(lower(o.table))
		),
		triggers: objs.filter((o) => o.type === 'trigger' && side.has(lower(o.table)))
	};
}

function lower(name: string): string {
	return name.toLowerCase();
}

function crossing(name: string, refs: string[], native: Set<string>): void {
	const hit = refs.find((n) => native.has(n));
	if (hit !== undefined)
		throw new ConversionError(`${name}: names ${hit}, which is on the other side`);
}

/**
 * Native means not `__ddb_`, not `_cf_`, not `__miniflare`, not `sqlite_`, and not the native prefix
 * unless the list claims the name. `wrangler dev` keeps `__miniflare_do_name` in every object, and
 * a conversion that moved it failed with "already in the packed store".
 */
function isNativeName(name: string, nativePrefix: string, pack: PackList): boolean {
	const n = name.toLowerCase();
	return (
		n.startsWith('__ddb_') ||
		(n.startsWith(nativePrefix.toLowerCase()) && !isPackListed(n, pack)) ||
		n.startsWith('_cf_') ||
		n.startsWith('__miniflare') ||
		n.startsWith('sqlite_')
	);
}

function tableOf(db: Db, name: string, sql: string): Table {
	const cols = db.rows(`PRAGMA table_info(${q(name)})`).map((r) => ({
		name: String(r.name),
		type: String(r.type),
		pk: Number(r.pk)
	}));
	const pk = cols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
	return { name, cols, rowid: !/\bWITHOUT\s+ROWID\s*$/i.test(sql), pk };
}

function hasSchema(db: Db, name: string): boolean {
	return db.rows('SELECT 1 AS x FROM sqlite_master WHERE name = ?', [name]).length > 0;
}

// --- rows ------------------------------------------------------------------

interface Cell {
	type: string;
	value: SqlValue;
}

interface Row {
	rowid: number | bigint | null;
	cells: Cell[];
}

const q = (id: string) => `"${id.replace(/"/g, '""')}"`;

/** Parses an INTEGER read as text: a number when it is exact, a bigint beyond 2^53. */
function intOf(text: string): number | bigint {
	const n = Number(text);
	return Number.isSafeInteger(n) ? n : BigInt(text);
}

/**
 * Each value is read as its typeof and, for an INTEGER, as its text. A native cursor hands
 * an integer beyond 2^53 back as a lossy double; the text form is exact.
 */
function valueCols(t: Table): string[] {
	return t.cols.flatMap((c, i) => {
		const ref = q(c.name);
		return [
			`typeof(${ref}) AS "t${i}"`,
			`CASE WHEN typeof(${ref}) = 'integer' THEN CAST(${ref} AS TEXT) ELSE ${ref} END AS "v${i}"`
		];
	});
}

function selectRows(db: Db, t: Table, after: unknown[] | null, limit: number | null): Row[] {
	const list = [...(t.rowid ? ['CAST(rowid AS TEXT) AS "rid"'] : []), ...valueCols(t)];
	const where: string[] = [];
	const params: unknown[] = [];
	if (after !== null && t.rowid) {
		where.push('rowid > ?');
		params.push(after[0]);
	} else if (after !== null) {
		const refs = t.pk.map((c) => q(c.name));
		where.push(`(${refs.join(', ')}) > (${refs.map(() => '?').join(', ')})`);
		params.push(...after);
	}
	const order = t.rowid ? 'rowid' : t.pk.map((c) => q(c.name)).join(', ');
	let sql = `SELECT ${list.join(', ')} FROM ${q(t.name)}`;
	if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
	sql += ` ORDER BY ${order}`;
	if (limit !== null) {
		sql += ' LIMIT ?';
		params.push(limit);
	}
	return db.rows(sql, params).map((raw) => ({
		rowid: t.rowid ? intOf(String(raw.rid)) : null,
		cells: t.cols.map((_, i) => {
			const type = String(raw[`t${i}`]);
			const value = raw[`v${i}`];
			return { type, value: (type === 'integer' ? intOf(String(value)) : value) as SqlValue };
		})
	}));
}

/** The resume key of a row: its rowid, or its primary key values for a WITHOUT ROWID table. */
function keyOf(row: Row, t: Table): unknown[] {
	if (t.rowid) return [row.rowid];
	return t.pk.map((c) => row.cells[t.cols.indexOf(c)]!.value);
}

function perInsert(t: Table): number {
	const width = t.cols.length + (t.rowid ? 1 : 0);
	if (width > BOUND_LIMIT) {
		throw new ConversionError(
			`${t.name}: ${width} columns exceed the ${BOUND_LIMIT} bound parameters`
		);
	}
	return Math.floor(BOUND_LIMIT / width);
}

function insertRows(db: Db, t: Table, rows: Row[], toNative: boolean): void {
	const per = perInsert(t);
	const names = [...(t.rowid ? ['rowid'] : []), ...t.cols.map((c) => q(c.name))].join(', ');
	for (let at = 0; at < rows.length; at += per) {
		const batch = rows.slice(at, at + per);
		const params: unknown[] = [];
		const tuples = batch.map((row) => {
			const cells: Cell[] = t.rowid
				? [{ type: 'integer', value: row.rowid! }, ...row.cells]
				: row.cells;
			const slots = cells.map((cell) => {
				const slot = slotOf(cell, toNative);
				if (slot.bind)
					params.push(
						toNative && typeof cell.value === 'bigint'
							? cell.value.toString()
							: cell.value
					);
				return slot.sql;
			});
			return `(${slots.join(', ')})`;
		});
		db.run(`INSERT INTO ${q(t.name)} (${names}) VALUES ${tuples.join(', ')}`, params);
	}
}

/**
 * How one value is written. Typed placeholders matter: the host may bind a JS number as REAL,
 * so an INTEGER written to a native table is cast, and a REAL is cast so an integral value
 * stays REAL. An integer beyond 2^53 reaches native as its decimal text, which CAST turns back
 * into an exact INTEGER whatever the column's affinity. An empty blob is a literal because a
 * zero-length bind can arrive as NULL.
 */
function slotOf(cell: Cell, toNative: boolean): { sql: string; bind: boolean } {
	if (cell.type === 'real') return { sql: 'CAST(? AS REAL)', bind: true };
	if (cell.type === 'integer') {
		if (!toNative) return { sql: '?', bind: true };
		return { sql: 'CAST(? AS INTEGER)', bind: true };
	}
	if (cell.type === 'blob' && isEmptyBlob(cell.value)) return { sql: "X''", bind: false };
	return { sql: '?', bind: true };
}

function isEmptyBlob(value: SqlValue): boolean {
	return (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) && value.byteLength === 0;
}

function verifyCounts(a: Db, b: Db, tables: Table[]): void {
	for (const t of tables) {
		const count = (db: Db) => Number(db.rows(`SELECT count(*) AS n FROM ${q(t.name)}`)[0]?.n);
		const [ca, cb] = [count(a), count(b)];
		if (ca !== cb) throw new ConversionError(`${t.name}: ${ca} rows copied as ${cb}`);
	}
}

/** Copies AUTOINCREMENT high-water marks for the named tables; DROP would otherwise lose them. */
function syncSequences(from: Db, to: Db, names: Set<string>): void {
	if (!hasSchema(from, 'sqlite_sequence') || !hasSchema(to, 'sqlite_sequence')) return;
	for (const r of from.rows('SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence')) {
		const name = String(r.name);
		if (!names.has(name)) continue;
		const seq = Number(r.seq);
		if (!Number.isSafeInteger(seq)) {
			throw new UnconvertibleValueError(`${name}: sequence ${String(r.seq)} is beyond 2^53`);
		}
		to.run('DELETE FROM sqlite_sequence WHERE name = ?', [name]);
		to.run('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', [name, seq]);
	}
}

// --- image, snapshot, meta -------------------------------------------------

export interface DumpStats {
	bytes: number;
	// most characters buffered at once, and the largest single statement batch appended
	peak: number;
	largest: number;
}

/**
 * Writes the packed-side schema and rows of `native` as SQL text, handed to `put` a part at a
 * time. Every part but the last is at least `partChars` characters, which is at least that many
 * UTF-8 bytes. The text restores with the stock sqlite3 CLI. Native is only read.
 */
export async function streamSnapshot(
	native: SqlStorage,
	nativePrefix: string,
	pack: PackList,
	put: (part: Uint8Array) => Promise<void>,
	partChars = SNAPSHOT_PART_CHARS
): Promise<DumpStats> {
	const source = nativeDb(native);
	const objects = schemaObjects(source);
	const plan = packedObjects(objects, (name) => !isNativeName(name, nativePrefix, pack));
	const encoder = new TextEncoder();
	const stats: DumpStats = { bytes: 0, peak: 0, largest: 0 };
	let pending = '';
	const flush = async () => {
		const part = encoder.encode(pending);
		pending = '';
		stats.bytes += part.byteLength;
		await put(part);
	};
	const append = async (sql: string) => {
		pending += sql;
		stats.largest = Math.max(stats.largest, sql.length);
		stats.peak = Math.max(stats.peak, pending.length);
		if (pending.length >= partChars) await flush();
	};

	await append('PRAGMA foreign_keys=OFF;\nBEGIN;\n');
	for (const obj of plan.tables) {
		const t = tableOf(source, obj.name, obj.sql ?? '');
		await append(`${obj.sql};\n`);
		for (const batch of batches(source, t)) {
			await append(batch.map((row) => insertSql(t, row)).join(''));
		}
	}
	const tables = new Set(plan.tables.map((o) => o.name));
	if (hasSchema(source, 'sqlite_sequence')) {
		for (const r of source.rows('SELECT name, CAST(seq AS TEXT) AS seq FROM sqlite_sequence')) {
			const name = String(r.name);
			if (!tables.has(name)) continue;
			const seq = Number(r.seq);
			if (!Number.isSafeInteger(seq)) {
				throw new UnconvertibleValueError(
					`${name}: sequence ${String(r.seq)} is beyond 2^53`
				);
			}
			await append(
				`DELETE FROM sqlite_sequence WHERE name = ${sqlText(name)};\n` +
					`INSERT INTO sqlite_sequence (name, seq) VALUES (${sqlText(name)}, ${seq});\n`
			);
		}
	}
	// after the rows so triggers do not fire on load; in sqlite_master order like .dump
	const deferred = new Set([...plan.indexes, ...plan.triggers, ...plan.views]);
	for (const obj of objects.filter((o) => deferred.has(o))) {
		await append(`${obj.sql};\n`);
	}
	await append('COMMIT;\n');
	if (pending !== '') await flush();
	return stats;
}

function insertSql(t: Table, row: Row): string {
	const cells: Cell[] = t.rowid
		? [{ type: 'integer', value: row.rowid! }, ...row.cells]
		: row.cells;
	const names = [...(t.rowid ? ['rowid'] : []), ...t.cols.map((c) => q(c.name))].join(', ');
	return `INSERT INTO ${q(t.name)} (${names}) VALUES (${cells.map(literal).join(', ')});\n`;
}

/** An exact SQL literal for a value, so the restored row equals the source row. */
function literal({ type, value }: Cell): string {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'string') return sqlText(value);
	if (typeof value === 'bigint') return value.toString();
	if (typeof value === 'number') return type === 'real' ? realText(value) : String(value);
	if (value instanceof ArrayBuffer) {
		return `X'${Array.from(new Uint8Array(value), (b) => HEX[b]).join('')}'`;
	}
	throw new UnconvertibleValueError(`a ${typeof value} value cannot be dumped`);
}

const HEX = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, '0'));

// a REAL keeps its type on restore only if the literal has a point or an exponent
function realText(v: number): string {
	if (Number.isNaN(v)) return 'NULL';
	if (!Number.isFinite(v)) return v > 0 ? '9e999' : '-9e999';
	const text = Object.is(v, -0) ? '-0.0' : String(v);
	return /[.e]/.test(text) ? text : `${text}.0`;
}

function sqlText(s: string): string {
	return `'${s.replace(/'/g, "''")}'`;
}

// one key per object: a complete multipart upload replaces it, an aborted one leaves it untouched
async function putSnapshot(host: ConvertHost): Promise<string> {
	const key = `durabledb/${host.id.toString()}/forward-${SNAPSHOT_FORMAT}.sql`;
	const upload = await host.snapshot!.createMultipartUpload(key);
	const parts: R2UploadedPart[] = [];
	try {
		const { bytes } = await streamSnapshot(
			host.native,
			host.nativePrefix,
			host.pack,
			async (part) => {
				parts.push(await upload.uploadPart(parts.length + 1, part));
			}
		);
		const stored = await upload.complete(parts);
		if (stored?.size !== bytes) {
			throw new SnapshotError(
				`snapshot ${key}: stored ${stored?.size ?? 'nothing'} of ${bytes} bytes`
			);
		}
	} catch (e) {
		await upload.abort().catch(() => {});
		throw e;
	}
	return key;
}

function writeMeta(db: Db, key: string, value: string | number): void {
	db.run(
		'INSERT INTO __ddb_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
		[key, value]
	);
}

interface Cursor {
	t: number;
	k: unknown[] | null;
	pos: number;
	names?: string[];
}

function readCursor(db: Db, key: string): Cursor | null {
	const row = db.rows('SELECT v FROM __ddb_meta WHERE k = ?', [key])[0];
	return row === undefined ? null : (decode(JSON.parse(String(row.v))) as Cursor);
}

function writeCursor(db: Db, cursor: Cursor, key: string): void {
	writeMeta(db, key, JSON.stringify(encode(cursor)));
}
