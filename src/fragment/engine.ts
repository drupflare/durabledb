import loadFactory from '../../engine/wa-sqlite.mjs';
import type { FactoryArg, WaSqlite } from './engine-glue.js';

const Factory = loadFactory as unknown as (arg: FactoryArg) => Promise<WaSqlite>;

type CacheflushGlue = WaSqlite & { _sqlite3_db_cacheflush(db: number): number };

export type SqlValue = null | number | bigint | string | ArrayBuffer;

export interface ExecResult {
	rows: Record<string, SqlValue>[];
	// positional, so duplicate column names keep every value
	values: SqlValue[][];
	columns: string[];
	changes: number;
	lastInsertRowid: number | bigint;
}

export class EngineError extends Error {
	code: number;
	extended: number;

	constructor(message: string, code: number, extended: number) {
		super(message);
		this.name = 'EngineError';
		this.code = code;
		this.extended = extended;
	}
}

export class EngineNotReadyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'EngineNotReadyError';
	}
}

const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_MISUSE = 21;
const SQLITE_TRANSIENT = -1;
const OPEN_READWRITE_CREATE = 0x6;

const COLUMN_INTEGER = 1;
const COLUMN_FLOAT = 2;
const COLUMN_TEXT = 3;
const COLUMN_BLOB = 4;

const STATEMENT_CACHE_SIZE = 256;
const TWO_32 = 0x100000000;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
// whitespace and ';' between statements
const BLANK = new Set([9, 10, 11, 12, 13, 32, 59]);

export class Engine {
	private readonly encoder = new TextEncoder();
	private readonly decoder = new TextDecoder();
	private readonly dbs = new Map<number, Map<string, number>>();
	private prepares = 0;

	private constructor(private readonly m: WaSqlite) {}

	static async create(wasm: WebAssembly.Module): Promise<Engine> {
		const m = await Factory({
			instantiateWasm(imports, done) {
				const instance = new WebAssembly.Instance(wasm, imports);
				done(instance, wasm);
				return instance.exports;
			}
		});
		return new Engine(m);
	}

	get preparedCount(): number {
		return this.prepares;
	}

	registerVfs(vfs: object, makeDefault = false): void {
		const rc = this.m.vfs_register(vfs, makeDefault);
		if (rc !== 0) throw new EngineError(`vfs_register failed with ${rc}`, rc, rc);
	}

	open(name: string, vfs?: string): number {
		const m = this.m;
		const out = m._malloc(4);
		const zName = this.cstr(name);
		const zVfs = vfs === undefined ? 0 : this.cstr(vfs);
		const rc = m._sqlite3_open_v2(zName, out, OPEN_READWRITE_CREATE, zVfs);
		const db = m.getValue(out, 'i32');
		m._free(zName);
		if (zVfs !== 0) m._free(zVfs);
		m._free(out);
		if (rc !== 0) {
			const error = this.error(db);
			m._sqlite3_close_v2(db);
			throw error;
		}
		this.dbs.set(db, new Map());
		return db;
	}

	exec(db: number, sql: string, params: readonly unknown[] = []): ExecResult {
		const cache = this.dbs.get(db);
		if (cache === undefined) {
			throw new EngineError('database is not open', SQLITE_MISUSE, SQLITE_MISUSE);
		}
		const cached = cache.get(sql);
		if (cached !== undefined) {
			cache.delete(sql);
			cache.set(sql, cached);
			return this.run(db, cached, params);
		}
		return this.execScript(db, cache, sql, params);
	}

	autocommit(db: number): boolean {
		return this.m._sqlite3_get_autocommit(db) !== 0;
	}

	cacheflush(db: number): void {
		if (!this.dbs.has(db)) {
			throw new EngineError('database is not open', SQLITE_MISUSE, SQLITE_MISUSE);
		}
		const rc = (this.m as CacheflushGlue)._sqlite3_db_cacheflush(db);
		if (rc !== 0) throw new EngineError(`cacheflush failed with ${rc}`, rc, rc);
	}

	close(db: number): void {
		const cache = this.dbs.get(db);
		if (cache === undefined) return;
		for (const stmt of cache.values()) this.m._sqlite3_finalize(stmt);
		this.dbs.delete(db);
		const rc = this.m._sqlite3_close_v2(db);
		if (rc !== 0) throw new EngineError(`close failed with ${rc}`, rc, rc);
	}

	heapBytes(): number {
		return this.m.HEAPU8.length;
	}

	// a fresh view on every call: memory growth detaches the previous one
	heap(): Uint8Array {
		return this.m.HEAPU8;
	}

	private execScript(
		db: number,
		cache: Map<string, number>,
		sql: string,
		params: readonly unknown[]
	): ExecResult {
		const m = this.m;
		const text = this.cstr(sql);
		const out = m._malloc(8);
		let at = text;
		let last: Pick<ExecResult, 'changes' | 'lastInsertRowid'> = this.summary(db);
		let withRows: ExecResult | undefined;
		try {
			for (;;) {
				this.prepares++;
				const rc = m._sqlite3_prepare_v2(db, at, -1, out, out + 4);
				const stmt = m.getValue(out, 'i32');
				const tail = m.getValue(out + 4, 'i32');
				if (rc !== 0) throw this.error(db);
				if (stmt === 0) {
					if (this.blank(tail)) break;
					at = tail;
					continue;
				}
				if (at === text && this.blank(tail)) {
					this.remember(cache, sql, stmt);
					return this.run(db, stmt, params);
				}
				try {
					const piece = this.run(db, stmt, params);
					last = piece;
					if (piece.columns.length > 0) withRows = piece;
				} finally {
					m._sqlite3_finalize(stmt);
				}
				if (this.blank(tail)) break;
				at = tail;
			}
		} finally {
			m._free(out);
			m._free(text);
		}
		return {
			rows: withRows?.rows ?? [],
			values: withRows?.values ?? [],
			columns: withRows?.columns ?? [],
			changes: last.changes,
			lastInsertRowid: last.lastInsertRowid
		};
	}

	private run(db: number, stmt: number, params: readonly unknown[]): ExecResult {
		const m = this.m;
		try {
			const count = m._sqlite3_bind_parameter_count(stmt);
			if (params.length !== count) {
				throw new RangeError(`statement takes ${count} parameters, got ${params.length}`);
			}
			for (const [i, value] of params.entries()) this.bind(db, stmt, i + 1, value);

			const width = m._sqlite3_column_count(stmt);
			const columns: string[] = [];
			for (let i = 0; i < width; i++)
				columns.push(m.UTF8ToString(m._sqlite3_column_name(stmt, i)));

			const values: SqlValue[][] = [];
			for (;;) {
				const rc = m._sqlite3_step(stmt);
				if (rc === SQLITE_DONE) break;
				if (rc !== SQLITE_ROW) throw this.error(db);
				values.push(columns.map((_, i) => this.column(stmt, i)));
			}
			// a repeated name keeps its last value, as object rows always have
			const rows = values.map((vals) => {
				const row: Record<string, SqlValue> = {};
				for (const [i, name] of columns.entries()) row[name] = vals[i]!;
				return row;
			});
			return { rows, values, columns, ...this.summary(db) };
		} finally {
			m._sqlite3_reset(stmt);
		}
	}

	private bind(db: number, stmt: number, i: number, value: unknown): void {
		const m = this.m;
		let rc: number;
		switch (typeof value) {
			case 'number':
				if (Number.isSafeInteger(value)) {
					const hi = Math.floor(value / TWO_32);
					rc = m._sqlite3_bind_int64(stmt, i, value - hi * TWO_32, hi);
				} else {
					rc = m._sqlite3_bind_double(stmt, i, value);
				}
				break;
			case 'bigint':
				if (value < INT64_MIN || value > INT64_MAX) {
					throw new RangeError('bigint is outside the int64 range');
				}
				rc = m._sqlite3_bind_int64(
					stmt,
					i,
					Number(BigInt.asUintN(32, value)),
					Number(BigInt.asIntN(64, value) >> 32n)
				);
				break;
			case 'boolean':
				rc = m._sqlite3_bind_int64(stmt, i, value ? 1 : 0, 0);
				break;
			case 'string':
				rc = this.bindBytes(stmt, i, this.encoder.encode(value), false);
				break;
			case 'undefined':
				rc = m._sqlite3_bind_null(stmt, i);
				break;
			case 'object':
				if (value === null) {
					rc = m._sqlite3_bind_null(stmt, i);
				} else if (value instanceof ArrayBuffer) {
					rc = this.bindBytes(stmt, i, new Uint8Array(value), true);
				} else if (ArrayBuffer.isView(value)) {
					const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
					rc = this.bindBytes(stmt, i, bytes, true);
				} else {
					throw new TypeError('unsupported parameter type: object');
				}
				break;
			default:
				throw new TypeError(`unsupported parameter type: ${typeof value}`);
		}
		if (rc !== 0) throw this.error(db);
	}

	private bindBytes(stmt: number, i: number, bytes: Uint8Array, blob: boolean): number {
		const m = this.m;
		const ptr = m._malloc(Math.max(bytes.length, 1));
		m.HEAPU8.set(bytes, ptr);
		const rc = blob
			? m._sqlite3_bind_blob(stmt, i, ptr, bytes.length, SQLITE_TRANSIENT)
			: m._sqlite3_bind_text(stmt, i, ptr, bytes.length, SQLITE_TRANSIENT);
		m._free(ptr);
		return rc;
	}

	private column(stmt: number, i: number): SqlValue {
		const m = this.m;
		switch (m._sqlite3_column_type(stmt, i)) {
			case COLUMN_INTEGER:
				return this.int64(m._sqlite3_column_int64(stmt, i), m.getTempRet0());
			case COLUMN_FLOAT:
				return m._sqlite3_column_double(stmt, i);
			case COLUMN_TEXT: {
				const ptr = m._sqlite3_column_text(stmt, i);
				const n = m._sqlite3_column_bytes(stmt, i);
				return this.decoder.decode(m.HEAPU8.subarray(ptr, ptr + n));
			}
			case COLUMN_BLOB: {
				const ptr = m._sqlite3_column_blob(stmt, i);
				const n = m._sqlite3_column_bytes(stmt, i);
				return m.HEAPU8.slice(ptr, ptr + n).buffer;
			}
			default:
				return null;
		}
	}

	private int64(lo: number, hi: number): number | bigint {
		const value = hi * TWO_32 + (lo >>> 0);
		if (Number.isSafeInteger(value)) return value;
		return (BigInt(hi) << 32n) + BigInt(lo >>> 0);
	}

	private summary(db: number): Pick<ExecResult, 'changes' | 'lastInsertRowid'> {
		const m = this.m;
		const changes = m._sqlite3_changes(db);
		const lo = m._sqlite3_last_insert_rowid(db);
		return { changes, lastInsertRowid: this.int64(lo, m.getTempRet0()) };
	}

	private error(db: number): EngineError {
		const m = this.m;
		const extended = m._sqlite3_extended_errcode(db);
		return new EngineError(m.UTF8ToString(m._sqlite3_errmsg(db)), extended & 0xff, extended);
	}

	private remember(cache: Map<string, number>, sql: string, stmt: number): void {
		cache.set(sql, stmt);
		if (cache.size <= STATEMENT_CACHE_SIZE) return;
		const [oldSql, oldStmt] = cache.entries().next().value as [string, number];
		cache.delete(oldSql);
		this.m._sqlite3_finalize(oldStmt);
	}

	private blank(from: number): boolean {
		const heap = this.m.HEAPU8;
		for (let p = from; heap[p] !== 0; p++) {
			if (!BLANK.has(heap[p]!)) return false;
		}
		return true;
	}

	private cstr(text: string): number {
		const bytes = this.encoder.encode(text);
		const ptr = this.m._malloc(bytes.length + 1);
		this.m.HEAPU8.set(bytes, ptr);
		this.m.HEAPU8[ptr + bytes.length] = 0;
		return ptr;
	}
}
