import { openStore, readTables, type StoreKind } from '../continuum/open.js';
import { type AddressSpace, addressSpace, type SpaceOptions } from '../continuum/space.js';
import { type CapsuleOptions, CapsuleStore } from '../continuum/store.js';
import { identifiers, leadingKeyword, scan } from '../sql-scan.js';
import { buildPacked, type ConvertHost, forward, type Pass, reverse, unlist } from './convert.js';
import {
	Engine,
	EngineError,
	EngineNotReadyError,
	type ExecResult,
	type SqlValue
} from './engine.js';
import {
	type Copy,
	copyShape,
	type CounterCall,
	isPackListed,
	isUserWrite,
	type MasterRef,
	MixedEngineError,
	named,
	namesSchemaObject,
	type PackList,
	type Shape,
	shapeOf,
	type Engine as Side,
	sideOf
} from './route.js';
import {
	drain,
	type Drained,
	firstRowDiff,
	Shadow,
	ShadowLimitError,
	type ShadowStats
} from './shadow.js';
import {
	type PackedStore,
	PageStore,
	type SqlLike,
	StoreFlushError,
	type StoreOptions,
	type StoreStats
} from './store.js';
import { openPacked, takeVfsError } from './vfs.js';
import engineModule from './wasm.js';

const PACKED_VFS = 'durabledb-packed';
const TABLES_KEY = 'tables';
const TABLES_UPSERT =
	'INSERT INTO __ddb_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v';
// statements name the implicit indexes, and sqlite_sequence says whether the engine has counters
const SCHEMA_OBJECTS =
	"SELECT type, name, 0 AS tmp FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' " +
	"OR name = 'sqlite_sequence' OR substr(name, 1, 17) = 'sqlite_autoindex_' " +
	'UNION ALL SELECT type, name, 1 FROM sqlite_temp_master ' +
	"WHERE substr(name, 1, 7) <> 'sqlite_'";
const DDL = new Set(['create', 'drop', 'alter']);
const MASTER_TABLES = new Set([
	'sqlite_master',
	'sqlite_schema',
	'sqlite_temp_master',
	'sqlite_temp_schema'
]);
const SEQUENCE_TABLES = new Set(['sqlite_sequence']);
const TXN_CONTROL = new Set(['begin', 'commit', 'end', 'rollback', 'savepoint', 'release']);
const READS = new Set(['select', 'explain', 'pragma']);
// a pragma argument can be a bound string, so its routing is not a function of the text alone
const PRAGMA_TEXT = /pragma/i;
// the cache is cleared when full, so a stream of one-off statements cannot grow it
const SHAPE_LIMIT = 512;
// the platform allows 100 bound parameters per native statement
const MAX_BINDINGS = 100;
// the mirror holds the whole packed side for the object's life, so a larger database runs native only
export const SHADOW_MAX_BYTES = 32 * 1048576;
const HIDDEN =
	"substr(lower(name), 1, 6) <> '__ddb_' AND substr(lower(tbl_name), 1, 6) <> '__ddb_'";
const CATALOG_COLUMNS = 'type, name, tbl_name, rootpage, sql';
const ROWID_NAMES = new Set(['rowid', '_rowid_', 'oid']);
const NATIVE_CATALOG = `SELECT ${CATALOG_COLUMNS} FROM sqlite_master WHERE ${HIDDEN} ORDER BY rowid`;
const TABLE_LIST = "SELECT * FROM pragma_table_list WHERE substr(lower(name), 1, 6) <> '__ddb_'";
const PACKED_NAMES =
	"SELECT name FROM sqlite_master WHERE type IN ('table', 'view') " +
	"AND substr(name, 1, 7) <> 'sqlite_'";

// an error the statement itself raises, as opposed to the mirror failing underneath it
function isStatementError(e: unknown): boolean {
	return e instanceof EngineError || e instanceof RangeError || e instanceof TypeError;
}

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

function literal(value: unknown): string {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'number') return String(value);
	return `'${String(value).split("'").join("''")}'`;
}

function quoteName(name: string): string {
	return `"${name.split('"').join('""')}"`;
}

const COPY_SAVEPOINT = 'ddb_copy';

function insertish(sql: string): boolean {
	const keyword = leadingKeyword(sql);
	return keyword === 'insert' || keyword === 'replace';
}

// a copied value with its storage class; an integer keeps its exact value
interface CopyCell {
	type: string;
	value: SqlValue;
}

// typeof and value per column; an INTEGER comes back as text, since a native cursor rounds it past 2^53
function typedSelect(columns: string[], select: string): string {
	const cells = columns.flatMap((name, i) => {
		const ref = quoteName(name);
		return [
			`typeof(${ref}) AS "t${i}"`,
			`CASE WHEN typeof(${ref}) = 'integer' THEN CAST(${ref} AS TEXT) ELSE ${ref} END AS "v${i}"`
		];
	});
	return `SELECT ${cells.join(', ')} FROM (${select})`;
}

function cellOf(type: string, value: SqlValue): CopyCell {
	if (type !== 'integer') return { type, value };
	const text = String(value);
	const n = Number(text);
	return { type, value: Number.isSafeInteger(n) ? n : BigInt(text) };
}

// JSON that SQLite reads back as the cell's own storage class
function jsonToken(cell: CopyCell): string {
	switch (cell.type) {
		case 'integer':
			return String(cell.value);
		case 'real':
			return realToken(cell.value as number);
		case 'text':
			return JSON.stringify(cell.value);
		case 'blob':
			return `{"x":"${hexOf(cell.value as ArrayBuffer)}"}`;
		default:
			return 'null';
	}
}

// a point or exponent keeps SQLite from reading an integral REAL as an INTEGER
function realToken(value: number): string {
	if (Number.isNaN(value)) return 'null';
	if (!Number.isFinite(value)) return value > 0 ? '1e999' : '-1e999';
	const text = String(value);
	return /[.e]/.test(text) ? text : `${text}.0`;
}

function hexOf(bytes: ArrayBuffer): string {
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

// bound JSON stays under 1 MiB per statement; a row over the cap goes alone in its chunk
const JSON_CHUNK_BYTES = 1 << 20;

function jsonChunks(rows: CopyCell[][]): { payload: string; count: number }[] {
	const chunks: { payload: string; count: number }[] = [];
	let tokens: string[] = [];
	let size = 2;
	for (const row of rows) {
		const token = `[${row.map(jsonToken).join(',')}]`;
		if (tokens.length > 0 && size + token.length + 1 > JSON_CHUNK_BYTES) {
			chunks.push({ payload: `[${tokens.join(',')}]`, count: tokens.length });
			tokens = [];
			size = 2;
		}
		tokens.push(token);
		size += token.length + 1;
	}
	chunks.push({ payload: `[${tokens.join(',')}]`, count: tokens.length });
	return chunks;
}

// an empty blob is a literal because a zero-length bind can arrive as NULL
function bindCell(cell: CopyCell, params: unknown[]): string {
	if (cell.type === 'real') {
		params.push(cell.value);
		return 'CAST(? AS REAL)';
	}
	if (cell.type === 'blob' && (cell.value as ArrayBuffer).byteLength === 0) return "X''";
	params.push(cell.value);
	return '?';
}

// a write to the proxy stays on the proxy, so a wrapper or spy never reaches the real object
function localPatches<T extends object>(
	read: (target: T, prop: string | symbol) => unknown
): ProxyHandler<T> {
	const patched = new Map<string | symbol, PropertyDescriptor>();
	return {
		get(target, prop, receiver) {
			const own = patched.get(prop);
			if (own === undefined) return read(target, prop);
			return own.get === undefined ? own.value : own.get.call(receiver);
		},
		set(_target, prop, value) {
			patched.set(prop, { value, writable: true, enumerable: true, configurable: true });
			return true;
		},
		defineProperty(_target, prop, descriptor) {
			if (descriptor.configurable === false) return false;
			patched.set(prop, { ...descriptor, configurable: true });
			return true;
		},
		getOwnPropertyDescriptor(target, prop) {
			return patched.get(prop) ?? Reflect.getOwnPropertyDescriptor(target, prop);
		},
		deleteProperty(_target, prop) {
			patched.delete(prop);
			return true;
		},
		has(target, prop) {
			return patched.has(prop) || prop in target;
		}
	};
}

function hostName(name: string, prefix: string): boolean {
	const n = name.toLowerCase();
	return n.startsWith('__ddb_') || n.startsWith(prefix) || n.startsWith('_cf_');
}

export class PackedTransactionError extends Error {
	constructor(keyword: string) {
		super(
			`${keyword.toUpperCase()} is not available on the packed side; ` +
				'use ctx.storage.transactionSync()'
		);
		this.name = 'PackedTransactionError';
	}
}

function reads(sql: string, tables: ReadonlySet<string>): boolean {
	return [...scan(sql)].some(
		(t) => (t.kind === 'word' || t.kind === 'quoted') && tables.has(t.name.toLowerCase())
	);
}

interface Frame {
	name: string;
	gen: number;
	// on the stack when the packed side started, so its savepoint was taken at start
	bootstrapped: boolean;
	// store writes when the frame opened; a rollback past a later write undoes them
	writes: number;
	// the store as the frame found it; null until the store exists
	mark: object | null;
}

// counters of the store handles already dropped, so the object's totals survive a reopen
interface Carry {
	writes: number;
	spills: number;
	stagedPeakBytes: number;
	flushBytesPeak: number;
	bytesSaved: number;
}

function carried(carry: Carry, store: StoreStats): Carry {
	return {
		writes: carry.writes + store.writes,
		spills: carry.spills + store.spills,
		stagedPeakBytes: Math.max(carry.stagedPeakBytes, store.stagedPeakBytes),
		flushBytesPeak: Math.max(carry.flushBytesPeak, store.flushBytesPeak),
		bytesSaved: carry.bytesSaved + store.bytesSaved
	};
}

export interface FragmentOptions {
	nativePrefix: string;
	pack: PackList;
	id: DurableObjectId;
	outer: () => SqlLike;
	shadow?: boolean;
	// @internal: tests lower the limit to reach both sides without a large database
	shadowMaxBytes?: number;
	// @internal: tests lower the store budgets so a spill needs kilobytes, not megabytes
	store?: StoreOptions & CapsuleOptions;
	/**
	 * Format for a new store; an existing store keeps its format.
	 * @since 1.1.0
	 */
	storeKind?: StoreKind;
	/**
	 * Lets the turn's implicit transaction carry packed pages with the native writes beside them, so a
	 * native write and a transaction boundary no longer flush. Honoured on a capsule store only.
	 * @since 1.1.0
	 */
	coalesce?: boolean;
}

/**
 * Store, conversion, and shadow counters returned by `FragmentRuntime.stats()`.
 *
 * @since 1.1.0
 */
export interface FragmentStats {
	engineStarted: boolean;
	packedTables: number;
	flushes: number | null;
	segments: number | null;
	faults: number | null;
	heapBytes: number | null;
	conversionError: string | null;
	shadow?: ShadowStats;
	stagedBytes: number;
	stagedPeakBytes: number;
	spills: number;
	flushBytesPeak: number;
	compressed: boolean | null;
	bytesSaved: number;
	/**
	 * Format of the open store, or `null` before it opens.
	 * @since 1.1.0
	 */
	store: StoreKind | null;
	/**
	 * Capsule rows written by the store, or `null` for a page store.
	 * @since 1.1.0
	 */
	capsuleRows: number | null;
	/**
	 * Capsule writes that only carried live data forward, or `null` for a page store.
	 * @since 1.1.0
	 */
	compactionRows: number | null;
	/**
	 * Bytes of page images encoded, or `null` for a page store.
	 * @since 1.1.0
	 */
	encodedBytes: number | null;
	/**
	 * Live bytes carried forward by capsule writes, or `null` for a page store.
	 * @since 1.1.0
	 */
	carriedBytes: number | null;
	/**
	 * Bytes of capsule rows written, directory included, or `null` for a page store.
	 * Moves when a capsule row is written, including a full capsule written mid-transaction.
	 * @since 1.1.0
	 */
	storedBytes: number | null;
	/**
	 * Bytes in the capsule being filled but not yet written, or `null` for a page store.
	 * `storedBytes + openBytes` is what the next flush would add to what is already stored.
	 * @since 1.1.0
	 */
	openBytes: number | null;
	/**
	 * Bytes of BLOB columns read to serve frame reads, or `null` for a page store.
	 * @since 1.1.0
	 */
	frameReadBytes: number | null;
	/**
	 * Raw bytes passed to the frame compressor, or `null` for a page store.
	 * @since 1.1.0
	 */
	deflateInBytes: number | null;
	/**
	 * Bytes the frame decompressor produced for reads, or `null` for a page store.
	 * @since 1.1.0
	 */
	inflateOutBytes: number | null;
	/**
	 * Page-1 changes elided when only the SQLite change counter differed, or `null` for a page store.
	 * @since 1.1.0
	 */
	elided: number | null;
	/**
	 * Whether at least one `hold()` is active.
	 * @since 1.1.0
	 */
	held: boolean;
}

// packed writes are not native rows written, so rowsWritten stays 0 unless a shadow passes native's
class PackedCursor {
	readonly columnNames: string[];
	readonly rowsRead: number;
	readonly rowsWritten: number;
	readonly #rows: Record<string, SqlValue>[];
	readonly #values: SqlValue[][];
	#at = 0;

	constructor(
		result: Pick<ExecResult, 'rows' | 'values' | 'columns'>,
		rowsRead: number,
		rowsWritten = 0
	) {
		this.columnNames = result.columns;
		this.rowsRead = rowsRead;
		this.rowsWritten = rowsWritten;
		this.#rows = result.rows;
		this.#values = result.values;
	}

	next(): IteratorResult<Record<string, SqlValue>> {
		const row = this.#take(this.#rows);
		return row === undefined ? { done: true, value: undefined } : { done: false, value: row };
	}

	[Symbol.iterator](): this {
		return this;
	}

	toArray(): Record<string, SqlValue>[] {
		return this.#rest(this.#rows);
	}

	one(): Record<string, SqlValue> {
		const rows = this.toArray();
		if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}`);
		return rows[0]!;
	}

	raw(): IterableIterator<SqlValue[]> & { toArray(): SqlValue[][] } {
		const values = this.#values;
		return {
			next: () => {
				const row = this.#take(values);
				if (row === undefined) return { done: true, value: undefined };
				return { done: false, value: row };
			},
			toArray: () => this.#rest(values),
			[Symbol.iterator]() {
				return this;
			}
		};
	}

	#take<T>(list: T[]): T | undefined {
		return this.#at < list.length ? list[this.#at++] : undefined;
	}

	#rest<T>(list: T[]): T[] {
		const rest = list.slice(this.#at);
		this.#at = list.length;
		return rest;
	}
}

// a statement's shape plus its routing, which is dropped with the cache when the catalog changes
type Cached = Shape & { named?: Side | null };

/**
 * Routes packed SQL and exposes the packed store owned by a site object.
 * Access it through `SiteDurableObject.fragment` when packed or shadow mode is enabled.
 *
 * @since 1.1.0
 */
export class FragmentRuntime {
	// execSql sets 'packed' while it runs; table-less statements then follow lastEngine
	origin: Side = 'native';
	readonly facade: SqlStorage;
	readonly #native: SqlStorage;
	readonly #storage: DurableObjectStorage;
	readonly #opts: FragmentOptions;
	readonly #frames: Frame[] = [];
	// engine of the last statement that named a table
	#lastEngine: Side | null = null;
	// engine of the last INSERT, UPDATE, DELETE or REPLACE a caller issued, which owns the counters
	#lastWrite: Side | null = null;
	// changes() and last_insert_rowid() as the caller's connection would answer them
	#count: { changes: number | bigint; rowid: number | bigint } = { changes: 0, rowid: 0 };
	// what a copy left, read right after its statement: a frame-end flush would move last_insert_rowid()
	#copied: { changes: number; rowid: number | bigint } | null = null;
	// the engine the caller's current write runs on, for the rowid a failed write leaves
	#attempt: Side | null = null;
	// the rowid a caller's insert starts from, read after the flush that precedes it
	#before: number | bigint | null = null;
	// native changes made by the store's own statements, kept out of total_changes()
	#flushChanges = 0;
	// above zero while the store runs its own statements through the outer SqlStorage
	#internal = 0;
	#engine: Engine | null = null;
	#engineReady: Promise<void>;
	#db: number | null = null;
	#store: PackedStore | null = null;
	// open hold() tokens; while any is open the scheduled flush waits for the last release
	#holds = 0;
	#packed: Set<string> | null = null;
	// temp tables and views, and index and trigger names, of the open packed handle
	#temps = new Set<string>();
	#objects = new Set<string>();
	// whether the packed engine has a sqlite_sequence table
	#sequence = false;
	#tablesDirty = false;
	// a flush that failed in a microtask, reported by the next packed statement
	#lost: Error | null = null;
	#opens = 0;
	#spawns = 0;
	#engineFailed = false;
	#flushing = false;
	// a spill made while a frame unwinds would land in rows that the native rollback removes
	#unwinding = false;
	#queued = false;
	// bumped whenever the engine is dropped; a bracket that spans a drop must not commit
	#gen = 0;
	#conversionError: string | null = null;
	// set by retire(); the facade then passes every statement to native
	#retired = false;
	// set by a failed forward; the object stays native until a later construction converts it
	#disabled = false;
	// shadow mode: native answers every statement, the mirror only observes
	#shadow: Shadow | null;
	#shadowPacked: Set<string> | null = null;
	#carry: Carry = { writes: 0, spills: 0, stagedPeakBytes: 0, flushBytesPeak: 0, bytesSaved: 0 };
	#shapes = new Map<string, Cached>();

	constructor(native: SqlStorage, storage: DurableObjectStorage, opts: FragmentOptions) {
		this.#native = native;
		this.#storage = storage;
		this.#opts = opts;
		this.#shadow = opts.shadow ? new Shadow() : null;
		this.#engineReady = this.#spawn();
		this.facade = {
			exec: (sql: string, ...bindings: unknown[]) => this.#exec(sql, bindings),
			get databaseSize() {
				return native.databaseSize;
			}
		} as unknown as SqlStorage;
	}

	// resolves once the engine module is instantiated; packed statements need it
	ready(): Promise<void> {
		if (this.#engineFailed) this.#engineReady = this.#spawn();
		return this.#engineReady;
	}

	// resolves true when the pass completed; a failed forward stays native, a failed reverse stays packed
	async converge(pass: Pass, snapshot?: R2Bucket): Promise<boolean> {
		await this.ready();
		const engine = this.#engine;
		if (engine === null) throw new EngineNotReadyError('packed engine is not open');
		const host: ConvertHost = {
			engine,
			native: this.#native,
			storage: this.#storage,
			nativePrefix: this.#opts.nativePrefix,
			pack: this.#opts.pack,
			id: this.#opts.id,
			snapshot,
			storeKind: this.#opts.storeKind
		};
		try {
			const run = pass === 'forward' ? forward : pass === 'reverse' ? reverse : unlist;
			await run(host);
			this.#conversionError = null;
			return true;
		} catch (e) {
			this.#conversionError = String(e);
			if (pass === 'forward') this.#disabled = true;
			return false;
		} finally {
			this.#restart();
		}
	}

	// a reverse finished: the site runs native, and the facade a consumer wrapped keeps working
	retire(): void {
		this.#retired = true;
		this.#drop();
	}

	/**
	 * Keeps the scheduled flush back until the returned release runs, so the packed writes of several
	 * turns can share a flush. Held writes are not guaranteed durable until release: use it where no
	 * response depends on the held writes, such as a batch of fills one alarm drains. A native write
	 * or `storage.sync()` still flushes what is held first, so ordering never depends on the hold.
	 * Holds may be nested; the last release flushes, and each release is safe to call more than once.
	 *
	 * @returns A release function; call it in a `finally` block.
	 * @since 1.1.0
	 */
	hold(): () => void {
		this.#holds++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#holds--;
			if (this.#holds === 0) this.flush();
		};
	}

	/**
	 * Opens a binary page domain in a capsule store. Its changes share the store's flush with packed
	 * SQL. Domain 0 belongs to SQLite; each other domain keeps the page size used when it was declared.
	 *
	 * @param domain - Positive integer identifying the domain.
	 * @param pageSize - Page size in bytes, bounded by the capsule store's frame size.
	 * @param opts - Per-run options; `delta: false` stores every rewritten page whole.
	 * @returns An address space for the domain.
	 * @throws `StoreFlushError` if the packed store is not a capsule store.
	 * @throws `RangeError` if the domain or page size is invalid or the page size has changed.
	 * @since 1.1.0
	 */
	space(domain: number, pageSize: number, opts?: SpaceOptions): AddressSpace {
		this.#ensureStarted();
		const store = this.#store;
		if (!(store instanceof CapsuleStore)) {
			throw new StoreFlushError(
				'address spaces need a capsule store; set DURABLEDB_STORE=capsules'
			);
		}
		return addressSpace(store, domain, pageSize, () => this.#schedule(), opts);
	}

	/** Returns the current store and conversion counters. */
	stats(): FragmentStats {
		const capsule = this.#store instanceof CapsuleStore ? this.#store.stats() : null;
		const store = capsule ?? this.#store?.stats();
		const carry = this.#carry;
		return {
			store: this.#store === null ? null : capsule !== null ? 'capsules' : 'pages',
			capsuleRows: capsule?.capsuleRows ?? null,
			compactionRows: capsule?.compactionRows ?? null,
			encodedBytes: capsule?.encodedBytes ?? null,
			carriedBytes: capsule?.carriedBytes ?? null,
			storedBytes: capsule?.storedBytes ?? null,
			openBytes: capsule?.openBytes ?? null,
			frameReadBytes: capsule?.frameReadBytes ?? null,
			deflateInBytes: capsule?.deflateInBytes ?? null,
			inflateOutBytes: capsule?.inflateOutBytes ?? null,
			elided: capsule?.elided ?? null,
			held: this.#holds > 0,
			engineStarted: this.#db !== null,
			packedTables: this.#shadow ? this.#shadowNames().size : this.#tables().size,
			flushes: store?.flushes ?? null,
			segments: store?.segments ?? null,
			faults: store?.faults ?? null,
			heapBytes: this.#engine?.heapBytes() ?? null,
			conversionError: this.#conversionError,
			shadow: this.#shadow?.stats(),
			stagedBytes: store?.stagedBytes ?? 0,
			stagedPeakBytes: Math.max(carry.stagedPeakBytes, store?.stagedPeakBytes ?? 0),
			spills: carry.spills + (store?.spills ?? 0),
			flushBytesPeak: Math.max(carry.flushBytesPeak, store?.flushBytesPeak ?? 0),
			compressed: store?.compressed ?? null,
			bytesSaved: carry.bytesSaved + (store?.bytesSaved ?? 0)
		};
	}

	/**
	 * Whether a transaction frame or a packed SQL transaction is open. Inside one, `flush()` does
	 * nothing and the staged pages are written by the transaction's own commit.
	 *
	 * @since 1.1.0
	 */
	inTransaction(): boolean {
		return this.#frames.length > 0 || this.#inTransaction();
	}

	// writes staged pages and the table list to native rows; no-op unless the engine is idle
	flush(): void {
		if (this.#shadow !== null) return this.#shadowFlush();
		if (this.#flushing || !this.#pending() || !this.#autocommit()) return;
		this.#flushing = true;
		try {
			// an open frame already rolls back a failed flush with everything else
			if (this.#frames.length === 0)
				this.#storage.transactionSync(() => this.#writePending());
			else this.#writePending();
		} catch (e) {
			this.#drop();
			if (e instanceof StoreFlushError) throw e;
			throw new StoreFlushError('packed flush failed; staged writes were discarded', {
				cause: e
			});
		} finally {
			this.#flushing = false;
		}
	}

	#writePending(): void {
		const store = this.#store!;
		// a capsule carries the table list itself, so a schema change costs no native row of its own
		if (store instanceof CapsuleStore) {
			if (this.#tablesDirty)
				store.setMeta(TABLES_KEY, JSON.stringify([...(this.#packed ?? [])].sort()));
			store.flush();
			this.#tablesDirty = false;
			return;
		}
		store.flush();
		if (!this.#tablesDirty) return;
		const tables = JSON.stringify([...(this.#packed ?? [])].sort());
		this.#outer().exec(TABLES_UPSERT, TABLES_KEY, tables).toArray();
		this.#tablesDirty = false;
	}

	// a throw rolls both engines back; success flushes inside the native callback, so both commit
	transactionSync<T>(fn: () => T): T {
		if (this.#shadow === null) this.#beforeFrame();
		const outermost = this.#frames.length === 0;
		// a nested frame is undone after the native rollback, which removes the rows it wrote; with
		// coalescing the outermost one is too, since its store restores a mark rather than dropping
		let failed = null as Frame | null;
		const late = outermost && this.#coalescing();
		try {
			return this.#storage.transactionSync(() => {
				const frame: Frame = {
					name: `ddb_${this.#frames.length}`,
					gen: this.#gen,
					bootstrapped: false,
					writes: this.#writeCount(),
					mark: this.#store?.mark() ?? null
				};
				this.#frames.push(frame);
				let out: T;
				try {
					this.#tolerant(() => {
						if (this.#db !== null) this.#engineExec(`SAVEPOINT ${frame.name}`);
					});
					out = fn();
					this.#tolerant(() => this.#leave(frame));
				} catch (e) {
					if (outermost && !late) this.#tolerant(() => this.#unwind(frame, true));
					else failed = frame;
					throw e;
				} finally {
					this.#frames.pop();
				}
				return out;
			});
		} catch (e) {
			const frame = failed;
			if (frame !== null) this.#tolerant(() => this.#unwind(frame, late));
			throw e;
		}
	}

	// a proxy over ctx whose storage routes through this runtime
	ctxProxy(ctx: DurableObjectState): DurableObjectState {
		const storage = this.#storageProxy();
		return new Proxy(
			ctx,
			localPatches((target, prop) => {
				if (prop === 'storage') return storage;
				const value = Reflect.get(target, prop);
				return typeof value === 'function' ? value.bind(target) : value;
			})
		);
	}

	#storageProxy(): DurableObjectStorage {
		const self = this;
		const target = this.#storage;
		return new Proxy(
			target,
			localPatches((t, prop) => {
				if (prop === 'sql') return self.facade;
				if (prop === 'transactionSync') return <T>(fn: () => T) => self.transactionSync(fn);
				if (prop === 'sync') {
					return () => {
						self.flush();
						return t.sync();
					};
				}
				if (
					self.#shadow !== null &&
					(prop === 'put' || prop === 'delete' || prop === 'setAlarm')
				) {
					const shadow = self.#shadow;
					const value = Reflect.get(t, prop) as (...args: unknown[]) => unknown;
					return (...args: unknown[]) => {
						if (prop === 'setAlarm') shadow.alarmRows++;
						else shadow.countKeys(args[0]);
						return value.apply(t, args);
					};
				}
				if (prop === 'deleteAll') {
					return () => {
						self.#drop();
						self.#lost = null;
						self.#lastWrite = null;
						self.#copied = null;
						if (self.#shadow !== null) self.#shadow.kvRows++;
						return t.deleteAll();
					};
				}
				const value = Reflect.get(t, prop);
				return typeof value === 'function' ? value.bind(t) : value;
			})
		);
	}

	#exec(sql: string, bindings: unknown[]): PackedCursor | ReturnType<SqlStorage['exec']> {
		if (this.#retired) return this.#native.exec(sql, ...bindings);
		if (this.#shadow !== null) return this.#execShadow(sql, bindings);
		const shape = this.#shape(sql);
		const user = this.#internal === 0 && shape.user;
		let cursor: PackedCursor | ReturnType<SqlStorage['exec']>;
		try {
			cursor = this.#dispatch(sql, bindings, user, shape);
		} catch (e) {
			if (user) this.#failed(sql);
			throw e;
		}
		if (user) this.#settle(sql);
		return cursor;
	}

	#shape(sql: string): Cached {
		let shape = this.#shapes.get(sql);
		if (shape === undefined) {
			shape = shapeOf(sql);
			if (this.#shapes.size >= SHAPE_LIMIT) this.#shapes.clear();
			this.#shapes.set(sql, shape);
		}
		return shape;
	}

	#dispatch(
		sql: string,
		bindings: unknown[],
		user: boolean,
		shape: Cached
	): PackedCursor | ReturnType<SqlStorage['exec']> {
		let side: Side;
		this.#attempt = null;
		try {
			side = this.#route(sql, bindings, shape);
		} catch (e) {
			return this.#copyAcross(e, sql, bindings);
		}
		if (user) this.#attempt = side;
		if (user && insertish(sql)) this.#before = this.#rowidOn(side);
		// the counter rewrite changes the text, so its shape is worked out for the text that runs
		const counted = shape.counters.length > 0;
		const text = counted ? this.#withCounters(sql, shape.counters) : sql;
		const cursor = this.#run(side, text, bindings, counted ? shapeOf(text) : shape);
		if (user) this.#lastWrite = side;
		return cursor;
	}

	// native reports changes() as 0 after a failed write, and keeps the rowid of a row it inserted first
	#failed(sql: string): void {
		const side = this.#attempt;
		if (!insertish(sql) || side === null || (side === 'packed' && this.#db === null)) {
			this.#count = { ...this.#count, changes: 0 };
			return;
		}
		// a failed statement moves the rowid only by the rows it inserted before it failed
		const now = this.#rowidOn(side);
		this.#count = { changes: 0, rowid: now !== this.#before ? now : this.#count.rowid };
	}

	// the caller's connection saw this write: changes() and last_insert_rowid() now answer for it
	#settle(sql: string): void {
		const side = this.#lastWrite!;
		const copied = this.#copied;
		this.#copied = null;
		if (copied !== null) {
			this.#count = copied;
			return;
		}
		const changes = this.#changesOn(side);
		// a statement that inserted nothing leaves the rowid alone, even after a flush ran before it
		const insert = insertish(sql) && changes > 0;
		this.#count = { changes, rowid: insert ? this.#rowidOn(side) : this.#count.rowid };
	}

	#run(
		side: Side,
		sql: string,
		bindings: unknown[],
		shape: Cached
	): PackedCursor | ReturnType<SqlStorage['exec']> {
		const masters = this.#disabled ? [] : shape.masters;
		if (masters.length > 0 && this.#named(sql, bindings, shape) !== 'native') {
			return this.#catalog(sql, masters, bindings);
		}
		if (side === 'packed') return this.#execPacked(sql, bindings);
		return this.#execNative(shape.tableList ? TABLE_LIST : sql, bindings);
	}

	#execNative(sql: string, bindings: unknown[]): ReturnType<SqlStorage['exec']> {
		// e9: writes without an intervening await commit together, so the microtask flush that follows
		// lands in the same implicit transaction as this native write; a hold() turns that off
		const coalesced = this.#coalescing() && this.#holds === 0;
		if (
			!coalesced &&
			this.#pending() &&
			this.#autocommit() &&
			leadingKeyword(sql) !== 'select'
		) {
			this.flush();
			if (this.#attempt === 'native') this.#before = this.#rowidOn('native');
		}
		return this.#native.exec(sql, ...bindings);
	}

	#named(sql: string, bindings: unknown[], shape: Cached): Side | null {
		if (shape.named !== undefined) return shape.named;
		const hit = named(
			sql,
			{ packed: this.#known(), nativePrefix: this.#opts.nativePrefix, pack: this.#opts.pack },
			bindings
		);
		if (!PRAGMA_TEXT.test(sql)) shape.named = hit;
		return hit;
	}

	#route(sql: string, bindings: unknown[], shape: Cached): Side {
		if (this.#disabled) return 'native';
		// an index or trigger lives on the engine that owns its table, which only that engine knows
		if (this.origin === 'packed' && namesSchemaObject(sql) && this.#tables().size > 0) {
			this.#ensureStarted();
		}
		const hit = this.#named(sql, bindings, shape);
		if (hit !== null) {
			if (this.#internal === 0) this.#lastEngine = hit;
			return hit;
		}
		if (reads(sql, SEQUENCE_TABLES)) {
			const side = this.#sequenceSide(sql, bindings);
			if (side !== null) return side;
		}
		// the counters belong to the engine that ran the last caller write, whoever asks
		if (this.#lastWrite !== null && shape.counters.length > 0) return this.#lastWrite;
		if (this.origin !== 'packed') return 'native';
		// the schema belongs to the packed engine whatever ran last
		if (reads(sql, MASTER_TABLES)) return 'packed';
		if (this.#lastEngine !== null) return this.#lastEngine;
		return reads(sql, SEQUENCE_TABLES) ? 'packed' : 'native';
	}

	// each engine keeps its own sqlite_sequence, so the table a statement names picks the side
	#sequenceSide(sql: string, bindings: unknown[]): Side | null {
		const packed = new Set([...this.#tables()].map((name) => name.toLowerCase()));
		const literals = [...sql.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1]);
		const prefix = this.#opts.nativePrefix.toLowerCase();
		for (const value of [...bindings, ...literals]) {
			if (typeof value !== 'string') continue;
			const name = value.toLowerCase();
			if (packed.has(name)) return 'packed';
			if (name.startsWith(prefix)) return 'native';
		}
		// no table named: the packed counters are the only ones when native has none
		const native = "SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_sequence'";
		return this.#sequence && this.#nativeCount(native) === 0 ? 'packed' : null;
	}

	// total_changes() sums both engines minus the store's own writes; the others are the caller's last write
	#withCounters(sql: string, calls: CounterCall[]): string {
		let out = sql;
		for (let k = calls.length - 1; k >= 0; k--) {
			const call = calls[k]!;
			let value: number | bigint;
			if (call.name === 'total_changes') value = this.#totalChanges();
			else if (call.name === 'changes') value = this.#count.changes;
			else value = this.#count.rowid;
			const alias = call.bare ? ` AS "${call.name}()"` : '';
			out = `${out.slice(0, call.start)}(${value})${alias}${out.slice(call.end)}`;
		}
		return out;
	}

	#nativeCount(sql: string): number {
		return Number(this.#native.exec(sql).toArray()[0]?.n ?? 0);
	}

	#totalChanges(): number {
		const native = this.#nativeCount('SELECT total_changes() AS n');
		const packed =
			this.#db !== null && this.#engine !== null
				? Number(this.#engine.exec(this.#db, 'SELECT total_changes() AS n').rows[0]?.n ?? 0)
				: 0;
		return native - this.#flushChanges + packed;
	}

	#changesOn(side: Side): number {
		if (side === 'native') return this.#nativeCount('SELECT changes() AS n');
		if (this.#db === null || this.#engine === null) return 0;
		return Number(this.#engine.exec(this.#db, 'SELECT changes() AS n').rows[0]?.n ?? 0);
	}

	#rowidOn(side: Side): number | bigint {
		if (side === 'native') {
			return (this.#native.exec('SELECT last_insert_rowid() AS n').toArray()[0]?.n ?? 0) as
				number | bigint;
		}
		if (this.#db === null || this.#engine === null) return 0;
		const row = this.#engine.exec(this.#db, 'SELECT last_insert_rowid() AS n').rows[0];
		return (row?.n ?? 0) as number | bigint;
	}

	// a master read sees both engines' tables and none of the store's own
	#catalog(sql: string, masters: MasterRef[], bindings: unknown[]) {
		const both = this.#tables().size > 0 && this.#internal === 0;
		if (!both) return this.#execNative(this.#rewrite(sql, masters, null), bindings);
		this.#ensureStarted();
		const rows = this.#native.exec(NATIVE_CATALOG).toArray();
		return this.#execPacked(this.#rewrite(sql, masters, rows), bindings);
	}

	// each master reference becomes a subquery; null rows means the native catalog alone
	#rewrite(sql: string, masters: MasterRef[], rows: Record<string, unknown>[] | null): string {
		// a rowid column only when the statement names one, so SELECT * keeps the five real columns
		const rowid = identifiers(sql).some((n) => ROWID_NAMES.has(n.toLowerCase()));
		const cols = rowid ? `${CATALOG_COLUMNS}, rowid` : CATALOG_COLUMNS;
		const own = `SELECT ${cols} FROM main.sqlite_master`;
		let inner = `${own} WHERE ${HIDDEN}`;
		if (rows !== null) {
			inner = own;
			if (rows.length > 0) {
				const names = CATALOG_COLUMNS.split(', ');
				const tuples = rows.map((r, i) => {
					const values = names.map((c) => literal(r[c]));
					return `(${(rowid ? [...values, String(i + 1)] : values).join(', ')})`;
				});
				const shifted = rowid
					? ', column6 + (SELECT coalesce(max(rowid), 0) FROM main.sqlite_master)'
					: '';
				// one sqlite_sequence, the packed engine's own
				inner +=
					' UNION ALL SELECT column1, column2, column3, column4, column5' +
					`${shifted} FROM (VALUES ${tuples.join(', ')}) WHERE column2 <> 'sqlite_sequence' ` +
					"OR NOT EXISTS (SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence')";
			}
		}
		let out = sql;
		for (const ref of [...masters].reverse()) {
			const alias = ref.aliased ? '' : ` AS "${ref.name}"`;
			out = `${out.slice(0, ref.start)}(${inner})${alias}${out.slice(ref.end)}`;
		}
		return out;
	}

	// INSERT ... SELECT and CREATE TABLE ... AS SELECT across engines: read on one, write on the other
	#copyAcross(error: unknown, sql: string, bindings: unknown[]): PackedCursor {
		if (!(error instanceof MixedEngineError)) throw error;
		const copy = copyShape(sql);
		if (copy === null) throw error;
		const ctx = {
			packed: this.#known(),
			nativePrefix: this.#opts.nativePrefix,
			pack: this.#opts.pack
		};
		const to = sideOf(copy.target, ctx) ?? (copy.kind === 'create' ? 'packed' : null);
		let from: Side | null = null;
		try {
			from = named(copy.select, ctx, bindings);
		} catch {
			throw error;
		}
		if (to === null || from === null || to === from) throw error;
		const run = () => this.#copyRows(copy, from, to, bindings);
		return this.#frames.length === 0 ? this.transactionSync(run) : run();
	}

	#copyRows(copy: Copy, from: Side, to: Side, bindings: unknown[]): PackedCursor {
		this.#attempt = to;
		this.#before = this.#rowidOn(to);
		const { columns } = this.#select(from, `SELECT * FROM (${copy.select}) LIMIT 0`, bindings);
		const typed = this.#select(from, typedSelect(columns, copy.select), bindings).rows;
		const rows = typed.map((raw) =>
			columns.map((_, i) => cellOf(String(raw[2 * i]), raw[2 * i + 1] as SqlValue))
		);
		const done =
			to === 'native'
				? this.#copyNative(copy, columns, rows)
				: this.#copyPacked(copy, columns, rows);
		this.#lastWrite = to;
		this.#copied = {
			changes: done.changes,
			rowid: done.changes > 0 ? this.#rowidOn(to) : this.#count.rowid
		};
		return new PackedCursor({ rows: [], values: [], columns: [] }, rows.length, done.written);
	}

	#select(
		side: Side,
		sql: string,
		bindings: unknown[]
	): { columns: string[]; rows: SqlValue[][] } {
		const cursor =
			side === 'packed'
				? this.#execPacked(sql, bindings)
				: this.#native.exec(sql, ...bindings);
		return { columns: cursor.columnNames, rows: [...cursor.raw()] as SqlValue[][] };
	}

	// one statement per chunk; a multi-chunk copy is one native transaction, so a failure rolls it back
	#copyNative(
		copy: Copy,
		columns: string[],
		rows: CopyCell[][]
	): { written: number; changes: number } {
		const values = columns.map(
			(_, i) =>
				`CASE json_type(j.value, '$[${i}]') WHEN 'object' ` +
				`THEN unhex(json_extract(j.value, '$[${i}].x')) ELSE json_extract(j.value, '$[${i}]') END`
		);
		const source = 'FROM json_each(?) AS j';
		const names = columns.map(quoteName).join(', ');
		const chunks = jsonChunks(rows);
		let written = 0;
		const run = () =>
			chunks.forEach(({ payload, count }, i) => {
				const select = `SELECT ${values.join(', ')} ${source}`;
				let sql: string;
				if (copy.create === null) sql = `${copy.into} ${select}`;
				else if (i === 0) {
					const aliased = values.map(
						(value, k) => `${value} AS ${quoteName(columns[k]!)}`
					);
					sql = `${copy.create.trimEnd()} AS SELECT ${aliased.join(', ')} ${source}`;
				} else sql = `INSERT INTO ${quoteName(copy.target)} (${names}) ${select}`;
				const cursor = this.#execNative(sql, [payload]);
				cursor.toArray();
				// a new table has no index rows, so a CREATE writes exactly one row per value row
				written += copy.create === null ? cursor.rowsWritten : count;
			});
		// the caller may catch a failed copy inside its frame, so the chunks roll back together
		if (chunks.length > 1) this.#storage.transactionSync(run);
		else run();
		return { written, changes: this.#changesOn('native') };
	}

	// the chunks share one savepoint, so a failure in any chunk undoes the copy on the packed side
	#copyPacked(
		copy: Copy,
		columns: string[],
		rows: CopyCell[][]
	): { written: number; changes: number } {
		this.#ensureStarted();
		this.#engineExec(`SAVEPOINT ${COPY_SAVEPOINT}`);
		let changes = 0;
		try {
			if (copy.create !== null)
				this.#execPacked(`${copy.create}(${columns.map(quoteName).join(', ')})`, []);
			const perStatement = Math.max(
				1,
				Math.floor(MAX_BINDINGS / Math.max(1, columns.length))
			);
			for (let at = 0; at < rows.length; at += perStatement) {
				const params: unknown[] = [];
				const tuples = rows.slice(at, at + perStatement).map((row) => {
					const marks = row.map((cell) => bindCell(cell, params));
					return `(${marks.join(', ')})`;
				});
				this.#execPacked(`${copy.into} VALUES ${tuples.join(', ')}`, params);
				changes += this.#changesOn('packed');
			}
		} catch (e) {
			this.#rollbackCopy(copy);
			throw e;
		}
		this.#engineExec(`RELEASE ${COPY_SAVEPOINT}`);
		return { written: 0, changes };
	}

	#rollbackCopy(copy: Copy): void {
		if (this.#db === null) return;
		try {
			this.#engineExec(`ROLLBACK TO ${COPY_SAVEPOINT}`);
			this.#engineExec(`RELEASE ${COPY_SAVEPOINT}`);
		} catch {
			// an engine that cannot roll back is not one to keep staging on
			this.#drop();
			return;
		}
		if (copy.create !== null) this.#refreshSchema(this.#engine!, this.#db!);
	}

	#execPacked(sql: string, bindings: unknown[]): PackedCursor {
		const keyword = leadingKeyword(sql);
		if (keyword !== null && TXN_CONTROL.has(keyword)) throw new PackedTransactionError(keyword);
		const lost = this.#lost;
		if (lost !== null) {
			this.#lost = null;
			throw lost;
		}
		const engine = this.#ensureStarted();
		const db = this.#db!;
		const store = this.#store!;
		const faults = store.faults();
		const staged = store.pending();
		takeVfsError(store);
		let result: ExecResult;
		try {
			result = engine.exec(db, sql, bindings);
		} catch (e) {
			throw this.#storageFailure(store, e, staged);
		}
		if (DDL.has(leadingKeyword(sql) ?? '')) {
			const before = this.#packed!;
			this.#refreshSchema(engine, db);
			if (
				before.size !== this.#packed!.size ||
				[...before].some((name) => !this.#packed!.has(name))
			) {
				this.#tablesDirty = true;
			}
		}
		this.#schedule();
		return new PackedCursor(result, store.faults() - faults);
	}

	// a store error inside a VFS callback reached sqlite as IOERR; the original is the one to report
	#storageFailure(store: PackedStore, error: unknown, staged: boolean): unknown {
		const original = takeVfsError(store);
		if (original === undefined) return error;
		if (staged && this.#frames.length === 0) {
			this.#lost = new StoreFlushError(
				'packed side dropped after a storage error; staged writes were discarded',
				{ cause: original }
			);
		}
		this.#drop();
		return original;
	}

	// a mirror failure disables the mirror; it never reaches the native transaction
	#tolerant(fn: () => void): void {
		if (this.#shadow === null) return fn();
		try {
			fn();
		} catch (e) {
			this.#disable(e);
		}
	}

	#disable(error: unknown): void {
		this.#shadow!.disable(error);
		this.#drop();
	}

	// native runs the statement and answers; the mirror replays writes and spot-checks reads
	#execShadow(sql: string, bindings: unknown[]): PackedCursor {
		const shadow = this.#shadow!;
		const keyword = leadingKeyword(sql) ?? '';
		const side = this.#shadowSide(sql);
		const mirror = side === 'packed' && shadow.disabled === null && !TXN_CONTROL.has(keyword);
		// the mirror copies native, so it starts before native runs this statement
		if (mirror) this.#startShadow();
		if (side === 'native' && keyword !== 'select') this.#shadowFlush();
		let drained: Drained | null = null;
		let failure: unknown = null;
		try {
			drained = drain(this.#native.exec(sql, ...bindings));
		} catch (e) {
			failure = e;
		}
		if (DDL.has(keyword)) this.#shadowPacked = null;
		if (drained !== null && side === 'packed')
			shadow.nativeRowsPackedSide += drained.rowsWritten;
		if (drained !== null && side === 'native') shadow.hostRows += drained.rowsWritten;
		if (mirror && shadow.disabled === null) {
			this.#shadowMirror(sql, bindings, keyword, drained, failure);
		}
		if (drained === null) throw failure;
		return new PackedCursor(drained, drained.rowsRead, drained.rowsWritten);
	}

	// a failed start disables the mirror; native keeps running the statement
	#startShadow(): void {
		const limit = this.#opts.shadowMaxBytes ?? SHADOW_MAX_BYTES;
		const size = this.#native.databaseSize;
		if (size > limit) {
			const mib = (bytes: number) => (bytes / 1048576).toFixed(1);
			this.#disable(
				new ShadowLimitError(
					`database ${mib(size)} MiB exceeds the ${mib(limit)} MiB shadow limit`
				)
			);
			return;
		}
		try {
			this.#ensureStarted();
		} catch (e) {
			this.#disable(e);
		}
	}

	#shadowMirror(
		sql: string,
		bindings: unknown[],
		keyword: string,
		drained: Drained | null,
		failure: unknown
	): void {
		if (!READS.has(keyword)) return this.#replay(sql, bindings, drained !== null, failure);
		if (drained !== null && this.#shadow!.readDue()) this.#spotCheck(sql, bindings, drained);
	}

	// a write the native side ran must succeed on the mirror too, and the reverse
	#replay(sql: string, bindings: unknown[], nativeOk: boolean, failure: unknown): void {
		const shadow = this.#shadow!;
		const mirror = this.#mirrorRun(sql, bindings);
		if (mirror === null) return;
		const mirrorOk = !('error' in mirror);
		if (nativeOk === mirrorOk) return;
		shadow.writeMismatches++;
		shadow.sample(
			'write',
			sql,
			nativeOk ? 'ok' : errorText(failure),
			mirrorOk ? 'ok' : errorText(mirror.error)
		);
	}

	#spotCheck(sql: string, bindings: unknown[], drained: Drained): void {
		const shadow = this.#shadow!;
		shadow.reads++;
		const mirror = this.#mirrorRun(sql, bindings);
		if (mirror === null) return;
		if ('error' in mirror) {
			shadow.readMismatches++;
			shadow.sample('read', sql, `${drained.rows.length} rows`, errorText(mirror.error));
			return;
		}
		const diff = firstRowDiff(drained.rows, mirror.rows);
		if (diff === null) return;
		shadow.readMismatches++;
		shadow.sample('read', sql, diff.native, diff.mirror);
	}

	// null means the mirror failed underneath the statement and has been disabled
	#mirrorRun(
		sql: string,
		bindings: unknown[]
	): { rows: Record<string, SqlValue>[] } | { error: unknown } | null {
		try {
			return { rows: this.#mirror(sql, bindings).rows };
		} catch (e) {
			if (isStatementError(e)) return { error: e };
			this.#disable(e);
			return null;
		}
	}

	#mirror(sql: string, bindings: unknown[]): ExecResult {
		const engine = this.#ensureStarted();
		const ddl = DDL.has(leadingKeyword(sql) ?? '');
		const names = () =>
			JSON.stringify(
				engine
					.exec(this.#db!, PACKED_NAMES)
					.rows.map((r) => r.name)
					.sort()
			);
		const before = ddl ? names() : '';
		const result = engine.exec(this.#db!, sql, bindings);
		if (ddl && before !== names()) this.#tablesDirty = true;
		this.#schedule();
		return result;
	}

	// the statement's side as native's own schema has it; a mixed statement is native-only
	#shadowSide(sql: string): Side | 'mixed' {
		const shadow = this.#shadow!;
		if (shadow.disabled !== null) return 'native';
		try {
			const packed = this.#shadowNames();
			return (
				named(sql, {
					packed,
					nativePrefix: this.#opts.nativePrefix,
					pack: this.#opts.pack
				}) ?? 'native'
			);
		} catch (e) {
			if (e instanceof MixedEngineError) {
				shadow.mixed++;
				return 'mixed';
			}
			this.#disable(e);
			return 'native';
		}
	}

	#shadowNames(): Set<string> {
		if (this.#shadowPacked === null) {
			const prefix = this.#opts.nativePrefix.toLowerCase();
			const rows = this.#native.exec(PACKED_NAMES).toArray();
			this.#shadowPacked = new Set(
				rows
					.map((r) => String(r.name))
					.filter(
						(name) => !hostName(name, prefix) || isPackListed(name, this.#opts.pack)
					)
			);
		}
		return this.#shadowPacked;
	}

	// the packed flush with its rows counted and nothing written to native
	#shadowFlush(): void {
		if (this.#flushing || !this.#pending() || !this.#autocommit()) return;
		this.#flushing = true;
		try {
			const rows = this.#store!.flush().rows + (this.#tablesDirty ? 1 : 0);
			if (rows > 0) this.#shadow!.events++;
			this.#shadow!.wouldBeRows += rows;
			this.#tablesDirty = false;
		} catch (e) {
			this.#disable(e);
		} finally {
			this.#flushing = false;
		}
	}

	#ensureStarted(): Engine {
		const engine = this.#engine;
		if (engine === null) {
			throw new EngineNotReadyError('packed engine is still starting; await ready() first');
		}
		if (this.#db === null) this.#start(engine);
		return engine;
	}

	#start(engine: Engine): void {
		const opts = { ...this.#opts.store, inTransaction: () => this.#inTransaction() };
		// the shadow mirror emulates the page store's tables, so shadow mode keeps that format
		const store =
			this.#shadow !== null
				? new PageStore(this.#sqlLike(), opts)
				: openStore(this.#sqlLike(), opts, this.#opts.storeKind ?? 'pages');
		try {
			const created = store.open();
			if (created && this.#shadow === null) {
				this.#outer().exec(TABLES_UPSERT, 'mode', 'packed').toArray();
			}
			const vfs = `${PACKED_VFS}-${++this.#opens}`;
			let db: number;
			if (this.#shadow === null) db = openPacked(engine, store, vfs);
			else {
				// the copy is not a counted write, so it is flushed before the first counted flush
				db = buildPacked(
					this.#native,
					engine,
					store,
					vfs,
					this.#opts.nativePrefix,
					this.#opts.pack
				).db;
				store.flush();
			}
			this.#db = db;
			this.#store = store;
			this.#refreshSchema(engine, db);
			for (const frame of this.#frames) {
				// bootstrap rows made inside a frame vanish when the native side rolls it back;
				// a mirror copied mid-frame is undone the same way, so it counts as bootstrapped
				frame.bootstrapped = created || this.#shadow !== null;
				frame.mark = store.mark();
				engine.exec(db, `SAVEPOINT ${frame.name}`);
			}
		} catch (e) {
			const original = takeVfsError(store);
			this.#drop();
			throw original ?? e;
		}
	}

	#leave(frame: Frame): void {
		if (frame.gen !== this.#gen) {
			throw new EngineNotReadyError('packed side was dropped inside this transaction');
		}
		if (this.#db !== null) this.#engineExec(`RELEASE ${frame.name}`);
		if (this.#coalescing() && this.#frames.length === 1) this.#schedule();
		else this.flush();
	}

	// runs inside the native frame for the outermost one, after its rollback for a nested one
	#unwind(frame: Frame, outermost: boolean): void {
		if (frame.gen !== this.#gen) {
			// a handle opened after the drop would outlive the native rollback of this frame
			if (this.#db !== null) this.#drop();
			return;
		}
		// a native rollback removes rows this handle holds; the outermost frame reopens from the
		// table, a nested one puts the store back as its mark has it
		const wrote = frame.writes !== this.#writeCount();
		const undoable =
			(!outermost || this.#coalescing()) && frame.mark !== null && this.#shadow === null;
		if (frame.bootstrapped || (wrote && !undoable)) {
			const gen = this.#gen;
			this.#drop();
			// frames below began before the store did, so the drop leaves them as they were
			if (frame.bootstrapped && this.#shadow === null) {
				for (const below of this.#frames) if (below.gen === gen) below.gen = this.#gen;
			}
			return;
		}
		if (this.#db === null || this.#engine === null) return;
		this.#unwinding = outermost;
		try {
			if (wrote) this.#store!.restore(frame.mark!);
			// release of the outermost savepoint commits and bumps the page-1 change counter
			// that the next flush would write as a row
			if (outermost) this.#engineExec('ROLLBACK');
			else {
				this.#engineExec(`ROLLBACK TO ${frame.name}`);
				this.#engineExec(`RELEASE ${frame.name}`);
			}
		} finally {
			this.#unwinding = false;
		}
		this.#refreshSchema(this.#engine, this.#db);
	}

	// pages the engine holds dirty must reach the store before a nested frame: a spill inside the
	// frame writes rows that its rollback removes, and the restored store has to hold those pages
	#beforeFrame(): void {
		// a capsule store restores a mark if the outermost frame fails, so the staged pages may stay
		if (this.#frames.length === 0 && !this.#coalescing()) {
			this.flush();
			return;
		}
		if (this.#db === null || this.#engine === null) return;
		try {
			this.#engine.cacheflush(this.#db);
		} catch (e) {
			const original = takeVfsError(this.#store!);
			this.#drop();
			throw original ?? e;
		}
	}

	// a spill is rolled back by the native transaction only when the engine is inside one
	#inTransaction(): boolean {
		if (this.#unwinding || this.#shadow !== null) return false;
		if (this.#db === null || this.#engine === null) return false;
		return !this.#engine.autocommit(this.#db);
	}

	// store writes so far, across handles; a frame compares it to know whether a rollback reaches them
	#writeCount(): number {
		return this.#carry.writes + (this.#store?.stats().writes ?? 0);
	}

	// closes the handle and forgets the store; the engine instance stays, so the next start is sync
	#drop(): void {
		if (this.#store !== null) this.#carry = carried(this.#carry, this.#store.stats());
		this.#gen++;
		this.#shapes.clear();
		const engine = this.#engine;
		const db = this.#db;
		this.#db = null;
		this.#store = null;
		this.#packed = null;
		this.#temps = new Set();
		this.#shadow?.resetTables();
		this.#shadowPacked = null;
		this.#objects = new Set();
		this.#sequence = false;
		this.#tablesDirty = false;
		if (engine === null || db === null) return;
		try {
			engine.close(db);
		} catch {
			// a handle that will not close is left behind; nothing reads it again
		}
	}

	// a fresh engine instance, for a pass that registered its own VFS names on the old one
	#restart(): void {
		this.#drop();
		this.#engine = null;
		this.#engineReady = this.#spawn();
	}

	#spawn(): Promise<void> {
		const id = ++this.#spawns;
		this.#engineFailed = false;
		const ready = Engine.create(engineModule).then(
			(engine) => {
				if (id === this.#spawns) this.#engine = engine;
			},
			(error) => {
				if (id === this.#spawns) this.#engineFailed = true;
				throw error;
			}
		);
		// a rejection is reported by ready() to whoever awaits it, not as an unhandled one
		ready.catch(() => {});
		return ready;
	}

	#tables(): Set<string> {
		if (this.#packed === null) this.#packed = this.#nativeTables();
		return this.#packed;
	}

	// tables, temp tables and the index and trigger names a statement may name
	#known(): ReadonlySet<string> {
		const tables = this.#tables();
		if (this.#temps.size === 0 && this.#objects.size === 0) return tables;
		return new Set([...tables, ...this.#temps, ...this.#objects]);
	}

	// the table list before the engine starts, from the copy flush keeps in __ddb_meta
	#nativeTables(): Set<string> {
		const native = this.#native;
		return new Set(readTables({ exec: (sql, ...b) => native.exec(sql, ...b) }) ?? []);
	}

	#refreshSchema(engine: Engine, db: number): void {
		const packed = new Set<string>();
		const temps = new Set<string>();
		const objects = new Set<string>();
		let sequence = false;
		for (const row of engine.exec(db, SCHEMA_OBJECTS).rows) {
			const name = String(row.name);
			if (name === 'sqlite_sequence') sequence = true;
			else if (row.type !== 'table' && row.type !== 'view') objects.add(name);
			else if (row.tmp === 1) temps.add(name);
			else packed.add(name);
		}
		this.#sequence = sequence;
		this.#packed = packed;
		this.#temps = temps;
		this.#objects = objects;
		this.#shapes.clear();
	}

	#engineExec(sql: string): void {
		if (this.#engine === null || this.#db === null) {
			throw new EngineNotReadyError('packed engine is not open');
		}
		this.#engine.exec(this.#db, sql);
	}

	#autocommit(): boolean {
		return this.#db !== null && this.#engine !== null && this.#engine.autocommit(this.#db);
	}

	#pending(): boolean {
		return this.#store !== null && (this.#store.pending() || this.#tablesDirty);
	}

	#coalescing(): boolean {
		return (
			this.#opts.coalesce === true &&
			this.#shadow === null &&
			this.#store instanceof CapsuleStore
		);
	}

	#schedule(): void {
		if (this.#holds > 0) return;
		if (this.#queued || !this.#autocommit()) return;
		this.#queued = true;
		queueMicrotask(() => {
			this.#queued = false;
			try {
				this.flush();
			} catch (e) {
				this.#lost = e as Error;
			}
		});
	}

	#sqlLike(): SqlLike {
		if (this.#shadow !== null) return this.#shadow.tables;
		return this.#outer();
	}

	// the store's own statements run as native and never count as the caller's writes
	#outer(): SqlLike {
		return {
			exec: (sql, ...bindings) => {
				const origin = this.origin;
				const counted = isUserWrite(sql);
				this.origin = 'native';
				this.#internal++;
				const before = counted ? this.#nativeCount('SELECT total_changes() AS n') : 0;
				try {
					return this.#opts.outer().exec(sql, ...bindings);
				} finally {
					if (counted)
						this.#flushChanges +=
							this.#nativeCount('SELECT total_changes() AS n') - before;
					this.#internal--;
					// the store's own write moves native's rowid; a failed write reads this to tell it apart
					this.origin = origin;
				}
			}
		};
	}
}
