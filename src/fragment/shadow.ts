import type { SqlValue } from './engine.js';
import type { SqlLike } from './store.js';

const SAMPLE_LIMIT = 20;
const READ_EVERY = 25;
const SAMPLE_SQL = 120;
const SAMPLE_VALUE = 120;

export interface ShadowSample {
	kind: 'write' | 'read';
	sql: string;
	native: string;
	mirror: string;
}

export interface ShadowStats {
	disabled: string | null;
	events: number;
	nativeRowsPackedSide: number;
	wouldBeRows: number;
	hostRows: number;
	alarmRows: number;
	kvRows: number;
	reads: number;
	readMismatches: number;
	writeMismatches: number;
	mixed: number;
	samples: ShadowSample[];
}

export class ShadowStoreError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ShadowStoreError';
	}
}

export class ShadowLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ShadowLimitError';
	}
}

// counters for one object's mirror; native stays authoritative and these only observe
export class Shadow {
	disabled: string | null = null;
	events = 0;
	nativeRowsPackedSide = 0;
	wouldBeRows = 0;
	hostRows = 0;
	alarmRows = 0;
	kvRows = 0;
	reads = 0;
	readMismatches = 0;
	writeMismatches = 0;
	mixed = 0;
	#selects = 0;
	#samples: ShadowSample[] = [];
	#tables = new MirrorTables();

	// the in-memory stand-in for the packed store's three tables; persists nothing
	get tables(): SqlLike {
		return this.#tables;
	}

	resetTables(): void {
		this.#tables = new MirrorTables();
	}

	readDue(): boolean {
		return ++this.#selects % READ_EVERY === 0;
	}

	disable(reason: unknown): void {
		this.disabled ??= String(reason);
	}

	countKeys(arg: unknown): void {
		if (Array.isArray(arg)) this.kvRows += arg.length;
		else if (typeof arg === 'object' && arg !== null) this.kvRows += Object.keys(arg).length;
		else this.kvRows++;
	}

	sample(kind: ShadowSample['kind'], sql: string, native: string, mirror: string): void {
		if (this.#samples.length >= SAMPLE_LIMIT) return;
		this.#samples.push({
			kind,
			sql: sql.slice(0, SAMPLE_SQL),
			native: native.slice(0, SAMPLE_VALUE),
			mirror: mirror.slice(0, SAMPLE_VALUE)
		});
	}

	stats(): ShadowStats {
		return {
			disabled: this.disabled,
			events: this.events,
			nativeRowsPackedSide: this.nativeRowsPackedSide,
			wouldBeRows: this.wouldBeRows,
			hostRows: this.hostRows,
			alarmRows: this.alarmRows,
			kvRows: this.kvRows,
			reads: this.reads,
			readMismatches: this.readMismatches,
			writeMismatches: this.writeMismatches,
			mixed: this.mixed,
			samples: [...this.#samples]
		};
	}
}

interface CursorLike {
	raw(): Iterable<unknown[]>;
	columnNames?: string[];
	readonly rowsRead: number;
	readonly rowsWritten: number;
}

export interface Drained {
	rows: Record<string, SqlValue>[];
	columns: string[];
	values: SqlValue[][];
	rowsRead: number;
	rowsWritten: number;
}

// reads a native cursor once, keeping the counters that come with it
export function drain(cursor: CursorLike): Drained {
	const columns = cursor.columnNames ?? [];
	// row objects collapse columns that share a name, so the values come from raw()
	const values = Array.from(cursor.raw()) as SqlValue[][];
	return {
		rows: values.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]!]))),
		columns,
		values,
		rowsRead: cursor.rowsRead,
		rowsWritten: cursor.rowsWritten
	};
}

// first difference between two row sets, or null; column order is ignored
export function firstRowDiff(
	native: Record<string, unknown>[],
	mirror: Record<string, unknown>[]
): { native: string; mirror: string } | null {
	if (native.length !== mirror.length) {
		return { native: `${native.length} rows`, mirror: `${mirror.length} rows` };
	}
	for (const [i, row] of native.entries()) {
		const other = mirror[i]!;
		for (const key of new Set([...Object.keys(row), ...Object.keys(other)])) {
			if (sameValue(row[key], other[key])) continue;
			return {
				native: `row ${i} ${key}: ${show(row[key])}`,
				mirror: `row ${i} ${key}: ${show(other[key])}`
			};
		}
	}
	return null;
}

function sameValue(a: unknown, b: unknown): boolean {
	if (isBytes(a) || isBytes(b)) {
		return isBytes(a) && isBytes(b) && sameBytes(toBytes(a), toBytes(b));
	}
	if (typeof a === 'bigint' || typeof b === 'bigint') {
		const x = exactInt(a);
		return x !== null && x === exactInt(b);
	}
	return a === b;
}

// a lossy double is not the same integer as the engine's bigint, so it counts as a mismatch
function exactInt(v: unknown): bigint | null {
	if (typeof v === 'bigint') return v;
	if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
	return null;
}

function isBytes(v: unknown): v is ArrayBuffer | ArrayBufferView {
	return v instanceof ArrayBuffer || ArrayBuffer.isView(v);
}

function toBytes(v: ArrayBuffer | ArrayBufferView): Uint8Array {
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function show(v: unknown): string {
	if (isBytes(v)) return `blob(${toBytes(v).length})`;
	if (typeof v === 'bigint') return `${v}n`;
	return JSON.stringify(v) ?? String(v);
}

interface LogRow {
	seq: number;
	idx: Uint8Array;
	isum: number;
	data: Uint8Array;
}

const INSERT_META =
	'INSERT INTO __ddb_meta(k, v) VALUES (?, ?) ' + 'ON CONFLICT(k) DO UPDATE SET v = excluded.v';
const INSERT_BASE =
	'INSERT INTO __ddb_base(frag, data) VALUES (?, ?) ' +
	'ON CONFLICT(frag) DO UPDATE SET data = excluded.data';
const INSERT_LOG =
	'INSERT INTO __ddb_log(slot, seq, idx, isum, data) VALUES (?, ?, ?, ?, ?) ' +
	'ON CONFLICT(slot) DO UPDATE SET seq = excluded.seq, idx = excluded.idx, ' +
	'isum = excluded.isum, data = excluded.data';
const SHORTEN_BASE =
	"UPDATE __ddb_base SET data = coalesce(substr(data, 1, max(0, ? - frag * ?)), X'') " +
	'WHERE (frag + 1) * ? > ?';

// the store's three tables, held in JS memory; any statement the store does not issue throws
export class MirrorTables implements SqlLike {
	readonly #base = new Map<number, Uint8Array>();
	readonly #log = new Map<number, LogRow>();
	readonly #meta = new Map<string, unknown>();

	exec(sql: string, ...bindings: unknown[]) {
		const { rows, written } = this.#run(sql.replace(/\s+/g, ' ').trim(), bindings);
		return { toArray: () => rows, rowsWritten: written, rowsRead: rows.length };
	}

	#run(sql: string, b: unknown[]): { rows: Record<string, unknown>[]; written: number } {
		if (/^CREATE TABLE IF NOT EXISTS __ddb_(base|log|meta)\b/.test(sql)) {
			return { rows: [], written: 0 };
		}
		switch (sql) {
			case 'SELECT k, v FROM __ddb_meta':
				return { rows: [...this.#meta].map(([k, v]) => ({ k, v })), written: 0 };
			case 'SELECT slot, seq, idx, isum FROM __ddb_log':
				return { rows: [...this.#log].map(([slot, e]) => logRow(slot, e)), written: 0 };
			case 'SELECT data FROM __ddb_base WHERE frag = ?': {
				const data = this.#base.get(Number(b[0]));
				return { rows: data ? [{ data: data.slice() }] : [], written: 0 };
			}
			case 'SELECT seq, data FROM __ddb_log WHERE slot = ?': {
				const e = this.#log.get(Number(b[0]));
				return { rows: e ? [{ seq: e.seq, data: e.data.slice() }] : [], written: 0 };
			}
			case INSERT_META:
				this.#meta.set(String(b[0]), b[1]);
				return { rows: [], written: 1 };
			case 'DELETE FROM __ddb_base WHERE frag >= ?':
				return this.#deleteBase(Number(b[0]));
			case 'DELETE FROM __ddb_log': {
				const n = this.#log.size;
				this.#log.clear();
				return { rows: [], written: n };
			}
			case INSERT_BASE:
				this.#base.set(Number(b[0]), bytes(b[1]));
				return { rows: [], written: 1 };
			case INSERT_LOG:
				this.#log.set(Number(b[0]), {
					seq: Number(b[1]),
					idx: bytes(b[2]),
					isum: Number(b[3]),
					data: bytes(b[4])
				});
				return { rows: [], written: 1 };
			case SHORTEN_BASE:
				return this.#shorten(Number(b[0]), Number(b[1]));
			default:
				throw new ShadowStoreError(
					`mirror store: unhandled statement: ${sql.slice(0, 80)}`
				);
		}
	}

	#deleteBase(from: number): { rows: Record<string, unknown>[]; written: number } {
		let written = 0;
		for (const frag of [...this.#base.keys()]) {
			if (frag < from) continue;
			this.#base.delete(frag);
			written++;
		}
		return { rows: [], written };
	}

	// the store's shrink: every base fragment that reaches past `keep` is cut at it
	#shorten(keep: number, fragLen: number): { rows: Record<string, unknown>[]; written: number } {
		let written = 0;
		for (const [frag, data] of this.#base) {
			if ((frag + 1) * fragLen <= keep) continue;
			this.#base.set(frag, data.slice(0, Math.max(0, keep - frag * fragLen)));
			written++;
		}
		return { rows: [], written };
	}
}

function logRow(slot: number, e: LogRow): Record<string, unknown> {
	return { slot, seq: e.seq, idx: e.idx, isum: e.isum };
}

function bytes(v: unknown): Uint8Array {
	return toBytes(v as ArrayBuffer | ArrayBufferView).slice();
}
