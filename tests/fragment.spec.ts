/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { SiteDurableObject, type SiteEnv } from '../src/do-sqlite.js';
import { streamSnapshot } from '../src/fragment/convert.js';
import { Engine, EngineError } from '../src/fragment/engine.js';
import {
	CrossEngineTriggerError,
	MixedEngineError,
	PackListError,
	parsePackList,
	route,
	shapeOf,
	sideOf,
	type RouteContext
} from '../src/fragment/route.js';
import { FragmentRuntime, PackedTransactionError } from '../src/fragment/runtime.js';
import { ShadowLimitError } from '../src/fragment/shadow.js';
import {
	PageStore,
	StoreCorruptError,
	StoreFlushError,
	type SqlLike
} from '../src/fragment/store.js';
import { openPacked, PageVfs, PageVfsError, takeVfsError } from '../src/fragment/vfs.js';
import engineModule from '../src/fragment/wasm.js';
import { identifiers } from '../src/sql-scan.js';

/**
 * SqlLike over node:sqlite. Writes report `changes`, reads report the rows returned. The
 * crash fake counts writes after `failAt` is armed and throws on the Nth one.
 */
class NodeSql implements SqlLike {
	readonly log: string[] = [];
	failAt = 0;
	writes = 0;

	constructor(readonly db: DatabaseSync) {}

	exec(sql: string, ...bindings: unknown[]) {
		this.log.push(sql);
		const stmt = this.db.prepare(sql);
		const args = bindings as SQLInputValue[];
		if (/^\s*select/i.test(sql)) {
			const rows = stmt.all(...args) as Record<string, unknown>[];
			return { toArray: () => rows, rowsWritten: 0, rowsRead: rows.length };
		}
		if (this.failAt > 0 && ++this.writes === this.failAt) {
			throw new Error('injected write failure');
		}
		const info = stmt.run(...args);
		return { toArray: () => [], rowsWritten: Number(info.changes), rowsRead: 0 };
	}
}

const PS = 256;
const PAGES = 40;
const CAP = PAGES * PS;
const HISTORY_OPTS = {
	pageSize: PS,
	fragPages: 4,
	ringSlots: 4,
	segmentCap: 1024,
	cacheBytes: 1024
};
const CRASH_OPTS = { ...HISTORY_OPTS, ringSlots: 2 };

/** mulberry32 */
function prng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A flat byte image and its logical size: the oracle the store is checked against. */
interface Image {
	bytes: Uint8Array;
	size: number;
}

const empty = (): Image => ({ bytes: new Uint8Array(CAP), size: 0 });
const clone = (img: Image): Image => ({ bytes: img.bytes.slice(), size: img.size });

function randomPage(rnd: () => number): Uint8Array {
	const page = new Uint8Array(PS);
	for (let i = 0; i < PS; i++) page[i] = Math.floor(rnd() * 256);
	return page;
}

/** Stages `ops` random writes and truncates on both the store and the oracle. */
function edit(store: PageStore, work: Image, rnd: () => number, ops: number): void {
	for (let i = 0; i < ops; i++) {
		if (rnd() < 0.6) {
			const page = Math.floor(rnd() * PAGES);
			const cur = work.bytes.slice(page * PS, (page + 1) * PS);
			const data = rnd() < 0.5 ? randomPage(rnd) : cur;
			if (data === cur) {
				const touches = 1 + Math.floor(rnd() * 3);
				for (let k = 0; k < touches; k++)
					cur[Math.floor(rnd() * PS)] = Math.floor(rnd() * 256);
			}
			store.write(page, data);
			work.bytes.set(data, page * PS);
			work.size = Math.max(work.size, (page + 1) * PS);
		} else if (rnd() < 0.5) {
			const bytes = Math.floor(rnd() * CAP);
			store.truncate(bytes);
			if (bytes < work.size) work.bytes.fill(0, bytes, work.size);
			work.size = bytes;
		}
	}
}

function readAll(store: PageStore): Uint8Array {
	const out = new Uint8Array(CAP);
	for (let p = 0; p < PAGES; p++) out.set(store.read(p), p * PS);
	return out;
}

function expectImage(store: PageStore, want: Image): void {
	expect(store.size()).toBe(want.size);
	expect(readAll(store)).toEqual(want.bytes);
}

describe('PageStore', () => {
	it('releases overwritten segment checksums while preserving live pages', () => {
		const db = new DatabaseSync(':memory:');
		const opts = { pageSize: PS, fragPages: 4, ringSlots: 4, cacheBytes: 0 };
		const store = new PageStore(new NodeSql(db), opts);
		store.open();
		for (let i = 0; i < 80; i++) {
			const page = new Uint8Array(PS).fill(i + 1);
			store.write(i % 12, page);
			store.flush();
			expect(store.read(i % 12)).toEqual(page);
			expect(store.stats().checksumEntries).toBeLessThanOrEqual(opts.ringSlots);
			expect(store.stats().verifiedSegments).toBeLessThanOrEqual(opts.ringSlots);
		}
		const reopened = new PageStore(new NodeSql(db), opts);
		reopened.open();
		for (let p = 0; p < 12; p++) expect(reopened.read(p)).toEqual(store.read(p));
	});

	it('round trips random page histories, including after a fresh reopen', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const rnd = prng(7);
		const store = new PageStore(sql, HISTORY_OPTS);
		store.open();

		let committed = empty();
		let multiSegment = 0;
		for (let f = 0; f < 200; f++) {
			const work = clone(committed);
			edit(store, work, rnd, 1 + Math.floor(rnd() * 6));
			expectImage(store, work);

			let want: Image;
			if (rnd() < 0.05) {
				store.discard();
				want = committed;
			} else {
				const res = store.flush();
				if (res.segments > 1) multiSegment++;
				want = work;
				committed = clone(work);
			}
			expectImage(store, want);

			const fresh = new PageStore(sql, HISTORY_OPTS);
			fresh.open();
			expectImage(fresh, want);
		}

		const stats = store.stats();
		expect(multiSegment).toBeGreaterThan(0);
		expect(stats.compactions).toBeGreaterThan(0);
		expect(stats.faults).toBeGreaterThan(0);
	});

	it('writes one row per flush that fits the segment cap and never deletes', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql);
		store.open();
		for (let p = 0; p < 3; p++) {
			const page = new Uint8Array(store.pageSize);
			page.fill(p + 1, 0, 8);
			store.write(p, page);
		}
		expect(store.flush()).toEqual({ rows: 1, segments: 1, compacted: false });
		expect(sql.log.some((s) => /^\s*delete/i.test(s))).toBe(false);

		const tight = new PageStore(new NodeSql(new DatabaseSync(':memory:')), { ringSlots: 1 });
		tight.open();
		const one = new Uint8Array(tight.pageSize);
		one[0] = 1;
		tight.write(0, one);
		tight.flush();
		one[1] = 2;
		tight.write(0, one);
		// one base fragment, one fold mark, one segment
		expect(tight.flush()).toEqual({ rows: 3, segments: 1, compacted: true });
	});

	it('bounds each segment row, index included, by segmentCap', () => {
		const db = new DatabaseSync(':memory:');
		const cap = 1024;
		const opts = { pageSize: PS, fragPages: 4, ringSlots: 64, segmentCap: cap };
		const store = new PageStore(new NodeSql(db), opts);
		store.open();
		const pageOf = (p: number, tweak: boolean) => {
			const page = new Uint8Array(PS).fill(p + 1);
			if (tweak) page[p] = 0xee;
			return page;
		};
		for (let p = 0; p < 80; p++) store.write(p, pageOf(p, false));
		store.flush();
		// one-byte deltas: the data alone would fit one segment, the index does not
		for (let p = 0; p < 80; p++) store.write(p, pageOf(p, true));
		expect(store.flush().segments).toBeGreaterThan(1);

		const rows = db.prepare('SELECT length(data) + length(idx) AS n FROM __ddb_log').all() as {
			n: number;
		}[];
		expect(rows.length).toBeGreaterThan(1);
		for (const { n } of rows) expect(n).toBeLessThanOrEqual(cap);

		const fresh = new PageStore(new NodeSql(db), opts);
		fresh.open();
		for (let p = 0; p < 80; p++) expect(fresh.read(p)).toEqual(pageOf(p, true));
	});

	it('rejects a segment cap or a base fragment too large for one record', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const max = 2097152;
		expect(() => new PageStore(sql, { segmentCap: max })).not.toThrow();
		expect(() => new PageStore(sql, { segmentCap: max + 1 })).toThrow(RangeError);
		expect(() => new PageStore(sql, { pageSize: 4096, fragPages: 512 })).not.toThrow();
		expect(() => new PageStore(sql, { pageSize: 4096, fragPages: 513 })).toThrow(RangeError);
	});

	it('encodes a one-byte rewrite as a delta far smaller than a page', () => {
		const db = new DatabaseSync(':memory:');
		const store = new PageStore(new NodeSql(db), { pageSize: PS, ringSlots: 1 });
		store.open();
		const page = randomPage(prng(3));
		store.write(0, page);
		store.flush();
		page[100]! ^= 0x5a;
		store.write(0, page);
		// ringSlots 1 makes this flush compact first, so the delta is against the page above
		expect(store.flush().compacted).toBe(true);
		const row = db
			.prepare('SELECT length(data) AS n FROM __ddb_log ORDER BY seq DESC LIMIT 1')
			.get() as { n: number };
		expect(row.n).toBeLessThan(PS / 8);
	});

	it('leaves the pre-flush state when a write fails mid-flush inside a transaction', () => {
		let failedTrials = 0;
		for (let failAt = 1; failAt < 200; failAt++) {
			const db = new DatabaseSync(':memory:');
			const sql = new NodeSql(db);
			const rnd = prng(11);
			const store = new PageStore(sql, CRASH_OPTS);
			store.open();
			let committed = empty();
			for (let f = 0; f < 4; f++) {
				const work = clone(committed);
				edit(store, work, rnd, 1 + Math.floor(rnd() * 6));
				store.flush();
				committed = work;
			}

			const work = clone(committed);
			edit(store, work, rnd, 5);
			const staged = store.dirty();

			// the runtime runs a flush inside transactionSync; BEGIN and ROLLBACK stand in for it here
			sql.failAt = failAt;
			sql.writes = 0;
			db.exec('BEGIN');
			let ok = true;
			try {
				store.flush();
			} catch (err) {
				ok = false;
				expect(err).toBeInstanceOf(StoreFlushError);
				db.exec('ROLLBACK');
			}
			if (ok) db.exec('COMMIT');
			sql.failAt = 0;

			if (ok) {
				expectImage(store, work);
				const fresh = new PageStore(sql, CRASH_OPTS);
				fresh.open();
				expectImage(fresh, work);
				break;
			}

			failedTrials++;
			const reopened = new PageStore(sql, CRASH_OPTS);
			reopened.open();
			expectImage(reopened, committed);

			expect(() => store.size()).toThrow(StoreFlushError);
			store.open();
			expect(store.dirty()).toBe(staged);
			store.flush();
			expectImage(store, work);
			const after = new PageStore(sql, CRASH_OPTS);
			after.open();
			expectImage(after, work);
		}
		expect(failedTrials).toBeGreaterThanOrEqual(3);
	});

	it('refuses to read a page from a segment whose data fails its checksum', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql, HISTORY_OPTS);
		store.open();
		store.write(0, randomPage(prng(5)));
		store.flush();

		const row = db
			.prepare('SELECT slot, data FROM __ddb_log ORDER BY seq DESC LIMIT 1')
			.get() as { slot: number; data: Uint8Array };
		const data = new Uint8Array(row.data);
		data[0]! ^= 0xff;
		db.prepare('UPDATE __ddb_log SET data = ? WHERE slot = ?').run(data, row.slot);

		sql.log.length = 0;
		const reopened = new PageStore(sql, HISTORY_OPTS);
		reopened.open();
		expect(sql.log.some((s) => /SELECT.*\bdata\b.*__ddb_log/.test(s))).toBe(false);
		expect(() => reopened.read(0)).toThrow(StoreCorruptError);
	});

	it('refuses to open a store whose segment index fails its checksum', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql, HISTORY_OPTS);
		store.open();
		store.write(0, randomPage(prng(5)));
		store.flush();

		const row = db
			.prepare('SELECT slot, idx FROM __ddb_log ORDER BY seq DESC LIMIT 1')
			.get() as { slot: number; idx: Uint8Array };
		const idx = new Uint8Array(row.idx);
		idx[idx.length - 1]! ^= 0x01;
		db.prepare('UPDATE __ddb_log SET idx = ? WHERE slot = ?').run(idx, row.slot);

		expect(() => new PageStore(sql, HISTORY_OPTS).open()).toThrow(StoreCorruptError);
	});

	it('reads zeros after a truncate shrinks and regrows over old data', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, { pageSize: PS });
		store.open();
		store.write(1, new Uint8Array(PS).fill(0xaa));
		store.write(3, new Uint8Array(PS).fill(0xbb));
		store.flush();

		store.truncate(PS + 10);
		store.flush();
		expect(store.read(1).subarray(0, 10)).toEqual(new Uint8Array(10).fill(0xaa));
		expect(store.read(1).subarray(10)).toEqual(new Uint8Array(PS - 10));

		store.truncate(4 * PS);
		store.flush();
		expect(store.read(1).subarray(10)).toEqual(new Uint8Array(PS - 10));
		expect(store.read(3)).toEqual(new Uint8Array(PS));

		const fresh = new PageStore(sql, { pageSize: PS });
		fresh.open();
		expect(fresh.read(3)).toEqual(new Uint8Array(PS));
		expect(fresh.size()).toBe(4 * PS);
	});

	it('writes nothing when every staged page already matches the committed image', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, { pageSize: PS });
		store.open();
		const img = randomPage(prng(9));
		store.write(0, img);
		store.flush();

		store.write(0, img.slice());
		expect(store.flush()).toEqual({ rows: 0, segments: 0, compacted: false });

		store.write(
			0,
			img.map((b) => b ^ 1)
		);
		store.write(0, img);
		expect(store.flush()).toEqual({ rows: 0, segments: 0, compacted: false });
	});

	it('stages only the new size on truncate and reads zeros past it after a regrow', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, { pageSize: PS });
		store.open();
		for (let p = 0; p < 40; p++) store.write(p, new Uint8Array(PS).fill(p + 1));
		store.flush();

		store.truncate(0);
		expect(store.dirty()).toBe(0);
		store.truncate(3 * PS);
		expect(store.read(1)).toEqual(new Uint8Array(PS));
		expect(store.read(39)).toEqual(new Uint8Array(PS));
		store.flush();

		const fresh = new PageStore(sql, { pageSize: PS });
		fresh.open();
		expect(fresh.size()).toBe(3 * PS);
		expect(fresh.read(1)).toEqual(new Uint8Array(PS));
		expect(fresh.read(2)).toEqual(new Uint8Array(PS));
	});

	it('zeroes base bytes past a shrink folded into a compacted fragment', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const opts = { pageSize: PS, fragPages: 4, ringSlots: 1 };
		const store = new PageStore(sql, opts);
		store.open();
		for (let p = 0; p < 4; p++) store.write(p, new Uint8Array(PS).fill(0xcc));
		store.flush();
		store.write(0, new Uint8Array(PS).fill(0xdd));
		expect(store.flush().compacted).toBe(true);

		store.truncate(2 * PS);
		expect(store.flush().compacted).toBe(true);
		store.truncate(4 * PS);
		store.flush();

		const fresh = new PageStore(sql, opts);
		fresh.open();
		expect(fresh.read(0)).toEqual(new Uint8Array(PS).fill(0xdd));
		expect(fresh.read(1)).toEqual(new Uint8Array(PS).fill(0xcc));
		expect(fresh.read(2)).toEqual(new Uint8Array(PS));
		expect(fresh.read(3)).toEqual(new Uint8Array(PS));
	});
});

const ctx = (packed: string[] = [], origin: 'native' | 'packed' = 'native'): RouteContext => ({
	packed: new Set(packed),
	nativePrefix: 'cfw_',
	origin
});

describe('identifiers', () => {
	it('lowercases bare words and keeps quoted names as written', () => {
		expect(identifiers('SELECT Name FROM "Orders"')).toEqual([
			'select',
			'name',
			'from',
			'Orders'
		]);
	});

	it('reads the doubled-quote and doubled-backtick escapes inside a name', () => {
		expect(identifiers('FROM "a""b" JOIN `c``d`')).toEqual(['from', 'a"b', 'join', 'c`d']);
	});

	it('reads a bracketed name, which has no escape', () => {
		expect(identifiers('FROM [My Table]')).toEqual(['from', 'My Table']);
	});

	it('skips string literals and comments', () => {
		expect(identifiers("SELECT 'from packed' -- join x\n FROM t /* where y */")).toEqual([
			'select',
			'from',
			't'
		]);
	});

	it('does not read placeholders as names', () => {
		expect(identifiers('WHERE a = ? AND b = :b AND c = @c AND d = $d AND e = ?12')).toEqual([
			'where',
			'a',
			'and',
			'b',
			'and',
			'c',
			'and',
			'd',
			'and',
			'e'
		]);
	});
});

describe('route: membership', () => {
	it('routes a cfw_ table native', () => {
		expect(route('SELECT * FROM cfw_cache', ctx())).toBe('native');
	});

	it('routes a __ddb_ table native whatever the prefix', () => {
		expect(route('SELECT * FROM __ddb_meta', ctx(['orders']))).toBe('native');
	});

	it('routes a packed table packed, ignoring case on both sides', () => {
		expect(route('select * from ORDERS', ctx(['Orders']))).toBe('packed');
	});

	it('refuses a statement naming both a packed and a native table', () => {
		const run = () =>
			route('SELECT * FROM orders o JOIN cfw_cache c ON c.id = o.id', ctx(['orders']));
		expect(run).toThrow(MixedEngineError);
		expect(run).toThrow(/cfw_cache/);
		expect(run).toThrow(/orders/);
	});

	it('reads a quoted name by its content', () => {
		expect(route('SELECT * FROM "cfw_cache"', ctx())).toBe('native');
		expect(route('SELECT * FROM "Orders"', ctx(['orders']))).toBe('packed');
	});

	it('refuses a JOIN across the sides even when the packed name is quoted', () => {
		expect(() => route('SELECT 1 FROM cfw_a JOIN "orders" ON 1', ctx(['orders']))).toThrow(
			MixedEngineError
		);
	});

	it('ignores column names that are in neither set', () => {
		expect(route('SELECT id, title FROM orders WHERE id = 1', ctx(['orders']))).toBe('packed');
	});

	it.each(['native', 'packed'] as const)(
		'reads a statement naming no known table as the origin (%s)',
		(origin) => {
			expect(route('SELECT 1', ctx([], origin))).toBe(origin);
			expect(route('PRAGMA journal_mode', ctx(['orders'], origin))).toBe(origin);
			const master = 'SELECT name FROM sqlite_master WHERE name = ?';
			expect(route(master, ctx(['orders'], origin))).toBe(origin);
		}
	);

	it('routes a PRAGMA that names a table by that table', () => {
		expect(route('PRAGMA table_info(orders)', ctx(['orders'], 'native'))).toBe('packed');
		expect(route('PRAGMA table_info(cfw_cache)', ctx([], 'packed'))).toBe('native');
	});
});

describe('route: DDL', () => {
	it.each(['native', 'packed'] as const)('routes a new table packed, origin %s', (origin) => {
		expect(route('CREATE TABLE node (nid INTEGER)', ctx([], origin))).toBe('packed');
	});

	it('routes a new table with the native prefix native, with IF NOT EXISTS', () => {
		expect(route('CREATE TABLE IF NOT EXISTS cfw_cache (k TEXT)', ctx())).toBe('native');
	});

	it('routes CREATE INDEX by the table it is on', () => {
		expect(route('CREATE INDEX idx_k ON cfw_cache (k)', ctx())).toBe('native');
		expect(route('CREATE INDEX idx_id ON orders (id)', ctx(['orders']))).toBe('packed');
	});

	it('does not read the index name as the target', () => {
		expect(route('CREATE INDEX cfw_idx ON orders (id)', ctx(['orders']))).toBe('packed');
		const unique = 'CREATE UNIQUE INDEX cfw_idx ON cfw_cache (k)';
		expect(route(unique, ctx([], 'packed'))).toBe('native');
	});

	it('routes CREATE VIEW and CREATE TRIGGER by their target', () => {
		expect(route('CREATE VIEW cfw_v AS SELECT 1', ctx())).toBe('native');
		const trigger = 'CREATE TRIGGER trg AFTER INSERT ON orders BEGIN SELECT 1; END';
		expect(route(trigger, ctx(['orders']))).toBe('packed');
	});

	it('refuses a trigger whose table and body sit on different engines, with a named error', () => {
		const onPacked =
			'CREATE TRIGGER cfw_wt_orders_i AFTER INSERT ON orders BEGIN ' +
			'UPDATE cfw_mark SET writes = writes + 1; END';
		expect(() => route(onPacked, ctx(['orders']))).toThrow(CrossEngineTriggerError);
		expect(() => route(onPacked, ctx(['orders']))).toThrow(
			'trigger on packed table "orders" names native table "cfw_mark"; ' +
				'packed mode does not support triggers that cross engines'
		);
		const onNative =
			'CREATE TEMP TRIGGER IF NOT EXISTS t AFTER DELETE ON cfw_log BEGIN ' +
			'INSERT INTO orders (id) VALUES (OLD.id); END';
		expect(() => route(onNative, ctx(['orders']))).toThrow(
			'trigger on native table "cfw_log" names packed table "orders"; ' +
				'packed mode does not support triggers that cross engines'
		);
		expect(() => route(onPacked, ctx(['orders']))).toThrow(MixedEngineError);
	});

	it('routes a trigger whose body stays on its own side', () => {
		const packed =
			'CREATE TRIGGER t AFTER INSERT ON orders BEGIN UPDATE totals SET n = n + 1; END';
		expect(route(packed, ctx(['orders', 'totals']))).toBe('packed');
		const native =
			'CREATE TRIGGER t AFTER INSERT ON cfw_a BEGIN UPDATE cfw_b SET n = n + 1; END';
		expect(route(native, ctx(['orders']))).toBe('native');
	});

	it('refuses a new packed table that reads a native table', () => {
		expect(() => route('CREATE TABLE copy AS SELECT * FROM cfw_cache', ctx())).toThrow(
			MixedEngineError
		);
	});
});

describe('Engine', () => {
	// workers types mark WebAssembly.Module abstract; node constructs it anyway
	const CompiledModule = WebAssembly.Module as unknown as new (
		bytes: Uint8Array
	) => WebAssembly.Module;
	const newEngine = () => {
		const bytes = readFileSync(new URL('../engine/wa-sqlite.wasm', import.meta.url).pathname);
		return Engine.create(new CompiledModule(bytes));
	};

	it('round-trips text, float, null and blob columns', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT, f REAL, b BLOB)');
		const blob = new Uint8Array([0, 1, 254, 255]);
		const inserted = engine.exec(db, 'INSERT INTO t (s, f, b) VALUES (?, ?, ?)', [
			'héllo',
			1.5,
			blob
		]);
		expect(inserted.changes).toBe(1);
		expect(inserted.lastInsertRowid).toBe(1);
		expect(engine.autocommit(db)).toBe(true);

		const row = engine.exec(db, 'SELECT s, f, b, NULL AS n FROM t').rows[0]!;
		expect(row).toMatchObject({ s: 'héllo', f: 1.5, n: null });
		expect(new Uint8Array(row.b as ArrayBuffer)).toEqual(blob);
	});

	it('keeps integers exact past 2^53', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'CREATE TABLE n (v INTEGER)');
		const edges: Array<[bigint | number, bigint | number]> = [
			[Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
			[-Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER],
			[2n ** 53n, 2n ** 53n],
			[2n ** 53n + 1n, 2n ** 53n + 1n],
			[-(2n ** 53n), -(2n ** 53n)],
			[-(2n ** 63n), -(2n ** 63n)],
			[2n ** 63n - 1n, 2n ** 63n - 1n]
		];
		for (const [input, expected] of edges) {
			engine.exec(db, 'DELETE FROM n');
			engine.exec(db, 'INSERT INTO n VALUES (?)', [input]);
			expect(engine.exec(db, 'SELECT v FROM n').rows[0]?.v).toBe(expected);
		}
	});

	it('copies blobs out of the heap', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'CREATE TABLE b (v BLOB)');
		const source = new Uint8Array([1, 2, 3]);
		engine.exec(db, 'INSERT INTO b VALUES (?)', [source]);
		source[0] = 9;

		const first = engine.exec(db, 'SELECT v FROM b').rows[0]!.v as ArrayBuffer;
		expect(new Uint8Array(first)).toEqual(Uint8Array.of(1, 2, 3));

		engine.exec(db, 'UPDATE b SET v = ?', [new Uint8Array(65536).fill(7)]);
		expect(new Uint8Array(first)).toEqual(Uint8Array.of(1, 2, 3));
	});

	it('runs every statement of a string and keeps rows from the last one with columns', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		const script = engine.exec(
			db,
			'CREATE TABLE m (a); INSERT INTO m VALUES (1); INSERT INTO m VALUES (2);' +
				' SELECT a FROM m ORDER BY a;'
		);
		expect(script.rows).toEqual([{ a: 1 }, { a: 2 }]);
		expect(script.columns).toEqual(['a']);

		const mixed = engine.exec(db, 'SELECT 1 AS x; INSERT INTO m VALUES (3)');
		expect(mixed.rows).toEqual([{ x: 1 }]);
		expect(mixed.changes).toBe(1);
	});

	it('reports a UNIQUE violation with the sqlite message and both codes', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'CREATE TABLE u (k UNIQUE)');
		engine.exec(db, 'INSERT INTO u VALUES (1)');

		let caught: unknown;
		try {
			engine.exec(db, 'INSERT INTO u VALUES (1)');
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(EngineError);
		expect(caught).toMatchObject({
			message: 'UNIQUE constraint failed: u.k',
			code: 19,
			extended: 2067
		});
		expect(engine.exec(db, 'SELECT count(*) AS n FROM u').rows).toEqual([{ n: 1 }]);
	});

	it('reuses a prepared statement for identical SQL', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'SELECT ?', [0]);
		const before = engine.preparedCount;
		for (let i = 0; i < 1000; i++) {
			expect(engine.exec(db, 'SELECT ? AS v', [i]).rows).toEqual([{ v: i }]);
		}
		expect(engine.preparedCount).toBe(before + 1);
	});

	it('refuses statements on a closed handle', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.close(db);
		expect(() => engine.exec(db, 'SELECT 1')).toThrow(EngineError);
	});

	it('flushes a write transaction and refuses cacheflush on a closed handle', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'CREATE TABLE f (v BLOB)');
		expect(() => engine.cacheflush(db)).not.toThrow();
		engine.exec(db, 'BEGIN');
		engine.exec(db, 'INSERT INTO f VALUES (?)', [new Uint8Array(65536)]);
		expect(() => engine.cacheflush(db)).not.toThrow();
		engine.exec(db, 'COMMIT');
		engine.close(db);
		expect(() => engine.cacheflush(db)).toThrow(EngineError);
	});

	it('reports changes and lastInsertRowid for INSERT, UPDATE and OR IGNORE', async () => {
		const engine = await newEngine();
		const db = engine.open(':memory:');
		engine.exec(db, 'CREATE TABLE c (id INTEGER PRIMARY KEY, k UNIQUE, v)');

		const one = engine.exec(db, "INSERT INTO c (k, v) VALUES ('a', 1)");
		expect([one.changes, one.lastInsertRowid]).toEqual([1, 1]);

		const two = engine.exec(db, "INSERT INTO c (k, v) VALUES ('b', 2), ('c', 3)");
		expect([two.changes, two.lastInsertRowid]).toEqual([2, 3]);

		const update = engine.exec(db, 'UPDATE c SET v = v + 1');
		expect(update.changes).toBe(3);

		const ignored = engine.exec(db, "INSERT OR IGNORE INTO c (k, v) VALUES ('a', 9)");
		expect([ignored.changes, ignored.lastInsertRowid]).toEqual([0, 3]);
	});
});

describe('PageVfs', () => {
	const CompiledModule = WebAssembly.Module as unknown as new (
		bytes: Uint8Array
	) => WebAssembly.Module;
	const newEngine = () => {
		const bytes = readFileSync(new URL('../engine/wa-sqlite.wasm', import.meta.url).pathname);
		return Engine.create(new CompiledModule(bytes));
	};

	class CountingSql extends NodeSql {
		written = 0;

		override exec(sql: string, ...bindings: unknown[]) {
			const cursor = super.exec(sql, ...bindings);
			this.written += cursor.rowsWritten;
			return cursor;
		}
	}

	const NOTHING_STAGED = { rows: 0, segments: 0, compacted: false };
	const text = new TextEncoder();

	/** A store and a VFS over a fake heap, for calls that bypass SQLite. */
	function unitVfs() {
		const heap = new Uint8Array(8192);
		const store = new PageStore(new NodeSql(new DatabaseSync(':memory:')), { pageSize: PS });
		store.open();
		const vfs = new PageVfs('unit', store, () => heap);
		const place = (s: string, at: number) => {
			heap.set(text.encode(`${s}\0`), at);
			return at;
		};
		return { heap, store, vfs, place };
	}

	it('reads 2,000 indexed rows back through a new engine and store', async () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql);
		store.open();
		const engine = await newEngine();
		const db = openPacked(engine, store, 'writer');
		engine.exec(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, k INTEGER, s TEXT)');
		engine.exec(db, 'CREATE INDEX t_k ON t (k)');
		engine.exec(db, 'BEGIN');
		for (let i = 0; i < 2000; i++) {
			engine.exec(db, 'INSERT INTO t (k, s) VALUES (?, ?)', [
				(i * 7) % 2000,
				`row ${i} ${'x'.repeat(i % 40)}`
			]);
		}
		engine.exec(db, 'COMMIT');
		const want = engine.exec(db, 'SELECT id, k, s FROM t ORDER BY id').rows;
		expect(want).toHaveLength(2000);
		store.flush();

		const reopened = new PageStore(sql);
		reopened.open();
		const engine2 = await newEngine();
		const db2 = openPacked(engine2, reopened, 'reader');
		expect(engine2.exec(db2, 'SELECT id, k, s FROM t ORDER BY id').rows).toEqual(want);
		expect(engine2.exec(db2, 'SELECT count(*) AS n FROM t WHERE k = 14').rows).toEqual([
			{ n: 1 }
		]);
		expect(engine2.exec(db2, 'PRAGMA integrity_check').rows).toEqual([
			{ integrity_check: 'ok' }
		]);
	});

	it('flushes nothing after a rolled-back transaction that spilled to the file', async () => {
		const sql = new CountingSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql);
		store.open();
		const engine = await newEngine();
		const db = openPacked(engine, store, 'rollback');
		engine.exec(db, 'CREATE TABLE r (id INTEGER PRIMARY KEY, s TEXT)');
		engine.exec(db, 'INSERT INTO r (s) VALUES (?)', ['seed']);
		store.flush();

		engine.exec(db, 'BEGIN');
		for (let i = 0; i < 2000; i++) {
			engine.exec(db, 'INSERT INTO r (s) VALUES (?)', [`pad ${i} ${'y'.repeat(240)}`]);
		}
		expect(store.dirty()).toBeGreaterThan(0);
		engine.exec(db, 'ROLLBACK');
		expect(store.flush()).toEqual(NOTHING_STAGED);
		expect(engine.exec(db, 'SELECT count(*) AS n FROM r').rows).toEqual([{ n: 1 }]);
	});

	it('flushes nothing after a rolled-back savepoint that spilled to the file', async () => {
		const sql = new CountingSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql);
		store.open();
		const engine = await newEngine();
		const db = openPacked(engine, store, 'savepoint');
		engine.exec(db, 'CREATE TABLE p (id INTEGER PRIMARY KEY, s TEXT)');
		engine.exec(db, 'INSERT INTO p (s) VALUES (?)', ['seed']);
		store.flush();

		engine.exec(db, 'BEGIN');
		engine.exec(db, 'SAVEPOINT s1');
		for (let i = 0; i < 2000; i++) {
			engine.exec(db, 'INSERT INTO p (s) VALUES (?)', [`pad ${i} ${'z'.repeat(240)}`]);
		}
		expect(store.dirty()).toBeGreaterThan(0);
		engine.exec(db, 'ROLLBACK TO s1');
		engine.exec(db, 'RELEASE s1');
		// a COMMIT here would bump the file change counter on page 1, which is a real write
		engine.exec(db, 'ROLLBACK');
		expect(store.flush()).toEqual(NOTHING_STAGED);
		expect(engine.exec(db, 'SELECT count(*) AS n FROM p').rows).toEqual([{ n: 1 }]);
	});

	it('flushes a 50-row transaction as one native row', async () => {
		const sql = new CountingSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql);
		store.open();
		const engine = await newEngine();
		const db = openPacked(engine, store, 'one-row');
		engine.exec(db, 'CREATE TABLE f (id INTEGER PRIMARY KEY, v TEXT)');
		engine.exec(db, 'BEGIN');
		for (let i = 0; i < 50; i++) engine.exec(db, 'INSERT INTO f (v) VALUES (?)', [`v${i}`]);
		engine.exec(db, 'COMMIT');

		const before = sql.written;
		expect(store.flush()).toEqual({ rows: 1, segments: 1, compacted: false });
		expect(sql.written - before).toBe(1);
	});

	it('opens with exclusive locking, a memory journal and the store page size', async () => {
		const store = new PageStore(new NodeSql(new DatabaseSync(':memory:')));
		store.open();
		const engine = await newEngine();
		const db = openPacked(engine, store, 'pragmas');
		expect(engine.exec(db, 'PRAGMA locking_mode').rows).toEqual([
			{ locking_mode: 'exclusive' }
		]);
		expect(engine.exec(db, 'PRAGMA journal_mode').rows).toEqual([{ journal_mode: 'memory' }]);
		expect(engine.exec(db, 'PRAGMA page_size').rows).toEqual([{ page_size: 4096 }]);
	});

	it('refuses to register the same VFS name twice on one engine', async () => {
		const store = new PageStore(new NodeSql(new DatabaseSync(':memory:')));
		store.open();
		const engine = await newEngine();
		openPacked(engine, store, 'once');
		expect(() => openPacked(engine, store, 'once')).toThrow(PageVfsError);
	});

	it('reads past the end of the main file as zeros and reports a short read', () => {
		const { heap, store, vfs, place } = unitVfs();
		expect(vfs.xOpen(0, place('main', 4000), 1, 0x106, 0)).toBe(0);
		store.write(0, new Uint8Array(PS).fill(0xaa));

		heap.fill(0xee);
		expect(vfs.xRead(1, 0, 100, 0, 0)).toBe(0);
		expect(heap.subarray(0, 100)).toEqual(new Uint8Array(100).fill(0xaa));

		heap.fill(0xee, 0, 512);
		expect(vfs.xRead(1, 0, 512, 0, 0)).toBe(522);
		expect(heap.subarray(0, PS)).toEqual(new Uint8Array(PS).fill(0xaa));
		expect(heap.subarray(PS, 512)).toEqual(new Uint8Array(512 - PS));
	});

	it('rejects a main-file write that is not one whole page', () => {
		const { heap, store, vfs, place } = unitVfs();
		vfs.xOpen(0, place('main', 4000), 1, 0x106, 0);
		heap.fill(0x55, 0, PS);
		expect(vfs.xWrite(1, 0, 100, 0, 0)).toBe(778);
		expect(takeVfsError(store)).toBeInstanceOf(PageVfsError);
		expect(vfs.xWrite(1, 0, PS, 1, 0)).toBe(778);
		expect(takeVfsError(store)).toBeInstanceOf(PageVfsError);
		expect(takeVfsError(store)).toBeUndefined();

		expect(vfs.xWrite(1, 0, PS, PS, 0)).toBe(0);
		expect(store.read(1)).toEqual(new Uint8Array(PS).fill(0x55));
		expect(vfs.xFileSize(1, 6000)).toBe(0);
		expect(new DataView(heap.buffer).getBigInt64(6000, true)).toBe(BigInt(2 * PS));
	});

	it('returns IOERR instead of throwing when the store fails, and keeps the first error', () => {
		const store = new PageStore(new NodeSql(new DatabaseSync(':memory:')), { pageSize: PS });
		const heap = new Uint8Array(8192);
		const vfs = new PageVfs('unopened', store, () => heap);
		heap.set(text.encode('main\0'), 4000);
		vfs.xOpen(0, 4000, 1, 0x106, 0);

		expect(vfs.xFileSize(1, 6000)).toBe(1802);
		expect(vfs.xRead(1, 0, PS, 0, 0)).toBe(266);
		expect(vfs.xWrite(1, 0, PS, 0, 0)).toBe(778);
		expect(vfs.xTruncate(1, 0, 0)).toBe(1546);
		const first = takeVfsError(store);
		expect(first).toBeInstanceOf(Error);
		expect((first as Error).message).toMatch(/call open\(\) first/);
		expect(takeVfsError(store)).toBeUndefined();
	});

	it('keeps temp and journal files in memory and reports int64 sizes', () => {
		const { heap, vfs } = unitVfs();
		expect(vfs.xOpen(0, 0, 3, 0x1000 | 0x2 | 0x4, 0)).toBe(0);
		heap.fill(7, 0, 300);
		expect(vfs.xWrite(3, 0, 300, 0, 0)).toBe(0);
		heap.fill(0, 0, 300);
		expect(vfs.xRead(3, 0, 300, 0, 0)).toBe(0);
		expect(heap.subarray(0, 300)).toEqual(new Uint8Array(300).fill(7));

		expect(vfs.xFileSize(3, 6000)).toBe(0);
		expect(new DataView(heap.buffer).getBigInt64(6000, true)).toBe(300n);
		expect(vfs.xTruncate(3, 10, 0)).toBe(0);
		expect(vfs.xFileSize(3, 6000)).toBe(0);
		expect(new DataView(heap.buffer).getBigInt64(6000, true)).toBe(10n);
	});
});

/** node:sqlite as the native SqlStorage: writes report changes, reads report the rows returned. */
class NativeSql {
	constructor(readonly db: DatabaseSync) {}

	get databaseSize() {
		const pages = this.db.prepare('PRAGMA page_count').get();
		const size = this.db.prepare('PRAGMA page_size').get();
		return Number(pages?.page_count) * Number(size?.page_size);
	}

	exec(sql: string, ...bindings: unknown[]) {
		const stmt = this.db.prepare(sql);
		// the platform binds and returns blobs as ArrayBuffer
		const args = bindings.map((b) =>
			b instanceof ArrayBuffer ? new Uint8Array(b) : b
		) as SQLInputValue[];
		const names = stmt.columns().map((c) => c.name);
		if (names.length > 0) {
			stmt.setReturnArrays(true);
			stmt.setReadBigInts(true);
			// the platform hands back a lossy double above 2^53
			const raw = (stmt.all(...args) as unknown as unknown[][]).map((row) =>
				row.map((v) => {
					if (typeof v === 'bigint') return Number(v);
					return v instanceof Uint8Array ? v.slice().buffer : v;
				})
			);
			const rows = raw.map((row) =>
				Object.fromEntries(names.map((name, i) => [name, row[i]]))
			) as Record<string, unknown>[];
			return {
				toArray: () => rows,
				raw: () => ({
					toArray: () => raw,
					[Symbol.iterator]: () => raw[Symbol.iterator]()
				}),
				columnNames: names,
				rowsRead: rows.length,
				rowsWritten: 0
			};
		}
		const info = stmt.run(...args);
		return {
			toArray: () => [],
			raw: () => ({
				toArray: () => [] as unknown[][],
				[Symbol.iterator]: () => [][Symbol.iterator]()
			}),
			columnNames: names,
			rowsRead: 0,
			rowsWritten: Number(info.changes)
		};
	}
}

class NativeStorage {
	readonly sql: NativeSql;
	depth = 0;

	constructor(readonly db: DatabaseSync) {
		this.sql = new NativeSql(db);
	}

	// nested calls are savepoints, as the platform's transactionSync nests
	transactionSync<T>(fn: () => T): T {
		const outer = this.depth === 0;
		const name = `ddb_txn_${this.depth}`;
		this.db.exec(outer ? 'BEGIN' : `SAVEPOINT ${name}`);
		this.depth++;
		try {
			const out = fn();
			this.db.exec(outer ? 'COMMIT' : `RELEASE ${name}`);
			return out;
		} catch (e) {
			this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
			throw e;
		} finally {
			this.depth--;
		}
	}

	sync(): Promise<void> {
		return Promise.resolve();
	}

	deleteAll(): Promise<void> {
		const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
		for (const { name } of tables) this.db.exec(`DROP TABLE "${String(name)}"`);
		return Promise.resolve();
	}
}

async function packedSite(db: DatabaseSync, env: Partial<SiteEnv> = {}) {
	const storage = new NativeStorage(db);
	const obj = new SiteDurableObject({ storage } as unknown as DurableObjectState, {
		ASSETS: {} as Fetcher,
		DURABLEDB_FRAGMENT: '1',
		...env
	});
	await obj.fragment!.ready();
	return { storage, obj };
}

/** Counts rows written through `obj.sql`, the way the worker's countingSql wrapper does. */
function counting(obj: SiteDurableObject): { rows: number } {
	const inner = obj.sql;
	const written = { rows: 0 };
	obj.sql = {
		exec: (sql: string, ...bindings: unknown[]) => {
			const cursor = inner.exec(sql, ...bindings);
			written.rows += cursor.rowsWritten;
			return cursor;
		}
	} as unknown as SqlStorage;
	return written;
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('packed mode', () => {
	it('leaves the engine idle for a cfw_ statement', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE cfw_page (x INTEGER)');
		obj.sql.exec('INSERT INTO cfw_page (x) VALUES (1)');
		expect(obj.sql.exec('SELECT x FROM cfw_page').toArray()).toEqual([{ x: 1 }]);
		expect(obj.fragment!.stats().engineStarted).toBe(false);
	});

	it('batches 100 inserts into one flush', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		const written = counting(obj);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		for (let i = 1; i <= 100; i++) {
			obj.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `title ${i}`]);
		}
		expect(obj.fragment!.stats().flushes).toBe(0);
		await settle();
		expect(obj.fragment!.stats().flushes).toBe(1);
		// the open writes five meta keys and the mode row, the flush one segment row and the table list
		expect(written.rows).toBe(8);
	});

	it('reads 100 rows back through a new object over the same native database', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj: first } = await packedSite(db);
		first.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		for (let i = 1; i <= 100; i++) {
			first.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `title ${i}`]);
		}
		await settle();

		const { obj } = await packedSite(db);
		expect(obj.sql.exec('SELECT count(*) AS c FROM node').toArray()).toEqual([{ c: 100 }]);
		expect(obj.sql.exec('SELECT title FROM node WHERE nid = 42').toArray()).toEqual([
			{ title: 'title 42' }
		]);
		expect(db.prepare("SELECT v FROM __ddb_meta WHERE k = 'tables'").get()).toEqual({
			v: '["node"]'
		});
	});

	it('rolls packed and native writes back together when a transaction throws', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.sql.exec('CREATE TABLE cfw_log (x INTEGER)');
		await settle();

		expect(() =>
			obj.ctx.storage.transactionSync(() => {
				obj.execSql('INSERT INTO node (nid) VALUES (1)');
				obj.sql.exec('INSERT INTO cfw_log (x) VALUES (1)');
				throw new Error('abort');
			})
		).toThrow('abort');
		await settle();

		expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
		expect(db.prepare('SELECT count(*) AS c FROM cfw_log').get()).toEqual({ c: 0 });
	});

	it('discards an engine started inside a transaction that throws', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		expect(() =>
			obj.ctx.storage.transactionSync(() => {
				obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
				throw new Error('abort');
			})
		).toThrow('abort');
		await obj.fragment!.ready();
		await settle();

		expect(obj.fragment!.stats().engineStarted).toBe(false);
		expect(
			db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE name = '__ddb_meta'").get()
		).toEqual({ c: 0 });
		expect(() => obj.execSql('SELECT count(*) AS c FROM node')).toThrow(/no such table/);
	});

	it('keeps an engine started inside a transaction that commits', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.ctx.storage.transactionSync(() => {
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			obj.execSql('INSERT INTO node (nid) VALUES (7)');
		});
		await settle();

		const { obj: again } = await packedSite(db);
		expect(again.sql.exec('SELECT nid FROM node').toArray()).toEqual([{ nid: 7 }]);
	});

	it('serves the SqlStorage cursor surface from packed reads after a cold reopen', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj: first } = await packedSite(db);
		first.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		first.execSql("INSERT INTO node (nid, title) VALUES (1, 'one'), (2, 'two')");
		// more segments than the store memoizes, so a full scan has to read them back
		for (let batch = 0; batch < 6; batch++) {
			const values = Array.from(
				{ length: 50 },
				(_, i) => `(${10 + batch * 50 + i}, '${'x'.repeat(100)}')`
			);
			first.execSql(`INSERT INTO node (nid, title) VALUES ${values.join(', ')}`);
			await settle();
		}

		const { obj } = await packedSite(db);
		// starts the store, so the open reads fall outside the measured statement
		obj.sql.exec('SELECT 1');
		const before = obj.fragment!.stats().faults!;
		const cursor = obj.sql.exec('SELECT nid, title FROM node');
		expect(cursor.columnNames).toEqual(['nid', 'title']);
		expect(cursor.rowsRead).toBeGreaterThan(0);
		expect(cursor.rowsRead).toBeLessThanOrEqual(obj.fragment!.stats().faults! - before);
		expect(cursor.rowsWritten).toBe(0);
		expect([...cursor.raw()].slice(0, 2)).toEqual([
			[1, 'one'],
			[2, 'two']
		]);
		expect(obj.sql.exec('SELECT nid FROM node WHERE nid = 2').one()).toEqual({ nid: 2 });
		expect(() => obj.sql.exec('SELECT nid FROM node').one()).toThrow(/exactly one row/);
	});

	it('discards a speculative replay without writing native rows', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql("INSERT INTO node (nid, title) VALUES (1, 'a'), (2, 'b')");
		await settle();
		const written = counting(obj);

		const out = obj.execTxn({
			statements: [{ sql: 'INSERT INTO node (nid, title) VALUES (?, ?)', params: [3, 'c'] }],
			commit: false,
			read: { sql: 'SELECT count(*) AS c FROM node' }
		});
		if (!out.ok) throw new Error(out.error);
		expect(out.readResult?.rows).toEqual([{ c: 3 }]);
		expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 2 }]);
		await settle();
		expect(written.rows).toBe(0);
	});

	it('drops the packed side and throws StoreFlushError when a flush write fails', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.execSql('INSERT INTO node (nid) VALUES (1)');
		const inner = obj.sql;
		obj.sql = {
			exec: (sql: string, ...bindings: unknown[]) => {
				if (/^\s*insert/i.test(sql)) throw new Error('disk full');
				return inner.exec(sql, ...bindings);
			}
		} as unknown as SqlStorage;

		expect(() => obj.fragment!.flush()).toThrow(StoreFlushError);
		expect(obj.fragment!.stats().engineStarted).toBe(false);
		await settle();
	});

	it('refuses a join between a packed table and a native one', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.sql.exec('CREATE TABLE cfw_page (nid INTEGER)');
		expect(() =>
			obj.execSql('SELECT * FROM node JOIN cfw_page ON node.nid = cfw_page.nid')
		).toThrow(MixedEngineError);
	});

	it('returns integers above 2^53 exact, blobs as ArrayBuffer, counters after writes', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql("INSERT INTO node (nid, title) VALUES (1, 'seed')");
		const [row] = obj.execSql(
			"SELECT 9007199254740993 AS big, X'0102' AS blob, 1.5 AS f FROM node WHERE nid = 1"
		).rows;
		expect(row!.big).toBe(9007199254740993n);
		expect(row!.blob).toBeInstanceOf(ArrayBuffer);
		expect([...new Uint8Array(row!.blob as ArrayBuffer)]).toEqual([1, 2]);
		expect(row!.f).toBe(1.5);

		const one = obj.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [500, 'x']);
		expect([one.lastInsertRowid, one.changes]).toEqual([500, 1]);
		const two = obj.execSql("INSERT INTO node (nid, title) VALUES (501, 'y'), (502, 'z')");
		expect([two.lastInsertRowid, two.changes]).toEqual([502, 2]);
		const upd = obj.execSql("UPDATE node SET title = 'u' WHERE nid >= 501");
		expect(upd.changes).toBe(2);
	});

	it('drops the packed tables with deleteAll', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.execSql('INSERT INTO node (nid) VALUES (1)');
		await settle();

		await obj.ctx.storage.deleteAll();
		await obj.fragment!.ready();
		expect(() => obj.execSql('SELECT count(*) AS c FROM node')).toThrow(/no such table/);
	});

	it('reports the fragment counters on /__stats', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		const res = await obj.fetch(new Request('http://site/__stats'));
		const body = (await res.json()) as { fragment: Record<string, unknown> };
		expect(body.fragment).toMatchObject({
			mode: '1',
			engineStarted: true,
			packedTables: 1
		});
		expect(body.fragment.heapBytes).not.toBeNull();
	});

	it('reports the compression counters on /__stats', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql(
			'INSERT INTO node (nid, title) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL ' +
				"SELECT i + 1 FROM c WHERE i < 200) SELECT i, 'the same title' FROM c"
		);
		await settle();
		const res = await obj.fetch(new Request('http://site/__stats'));
		const body = (await res.json()) as { fragment: Record<string, unknown> };
		expect(body.fragment).toMatchObject({ compressed: true });
		expect(body.fragment.bytesSaved).toBeGreaterThan(0);
	});

	it('leaves ctx.storage.sql in place when the flag is unset', () => {
		const storage = new NativeStorage(new DatabaseSync(':memory:'));
		const obj = new SiteDurableObject({ storage } as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher
		});
		expect(obj.sql).toBe(storage.sql);
		expect(obj.fragment).toBeUndefined();
	});
});

describe('route: table position', () => {
	it('ignores a column or alias named like a packed table', () => {
		const packed = ['queue'];
		expect(route('SELECT queue FROM cfw_jobs', ctx(packed))).toBe('native');
		expect(route('SELECT * FROM cfw_jobs WHERE queue = ?', ctx(packed))).toBe('native');
		expect(route("INSERT INTO cfw_jobs (queue, n) VALUES ('a', 1)", ctx(packed))).toBe(
			'native'
		);
		expect(route('CREATE TABLE cfw_jobs (queue TEXT, n INTEGER)', ctx(packed))).toBe('native');
		expect(route('CREATE INDEX cfw_jobs_q ON cfw_jobs (queue)', ctx(packed))).toBe('native');
		expect(route('SELECT cfw_flag FROM orders', ctx(['orders']))).toBe('packed');
	});

	it('reads every table of a comma FROM list and no other comma', () => {
		const orders = ctx(['orders']);
		expect(() => route('SELECT 1 FROM orders o, cfw_c c WHERE o.id = c.id', orders)).toThrow(
			MixedEngineError
		);
		expect(() => route('SELECT 1 FROM cfw_c c, orders o', orders)).toThrow(MixedEngineError);
		expect(route('SELECT a, orders FROM cfw_c ORDER BY a, orders', orders)).toBe('native');
		expect(route('SELECT * FROM cfw_c WHERE a IN (SELECT 1 FROM x, y)', orders)).toBe('native');
	});

	it('reads the target of UPDATE, DELETE and INSERT, and not the SET of an upsert', () => {
		const orders = ctx(['orders']);
		expect(route('UPDATE orders SET a = 1', orders)).toBe('packed');
		expect(route('UPDATE OR REPLACE orders SET a = 1', orders)).toBe('packed');
		expect(route('DELETE FROM main.orders', orders)).toBe('packed');
		expect(route('DELETE FROM "main"."orders"', orders)).toBe('packed');
		const upsert = 'INSERT INTO cfw_k (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2';
		expect(route(upsert, orders)).toBe('native');
	});

	it('reads a schema-qualified CREATE by its table name', () => {
		expect(route('CREATE TABLE main.cfw_x (a)', ctx())).toBe('native');
		expect(route('CREATE TABLE main.x (a)', ctx([], 'native'))).toBe('packed');
	});

	it('resolves DROP, ALTER, REINDEX and REFERENCES', () => {
		const known = ctx(['orders', 'orders_idx']);
		expect(route('DROP TABLE IF EXISTS orders', known)).toBe('packed');
		expect(route('DROP INDEX orders_idx', known)).toBe('packed');
		expect(route('REINDEX orders_idx', known)).toBe('packed');
		expect(route('DROP INDEX IF EXISTS cfw_i', known)).toBe('native');
		expect(() => route('ALTER TABLE orders RENAME TO cfw_o', known)).toThrow(MixedEngineError);
		expect(() => route('CREATE TABLE copy (c INTEGER REFERENCES cfw_c (id))', known)).toThrow(
			MixedEngineError
		);
	});

	it('reads the string argument of a PRAGMA as a table name', () => {
		const orders = ctx(['orders'], 'native');
		expect(route("PRAGMA table_info('orders')", orders)).toBe('packed');
		expect(route('PRAGMA table_info("orders")', orders)).toBe('packed');
		expect(route("PRAGMA main.table_info('cfw_cache')", orders)).toBe('native');
		expect(route("PRAGMA user_version = 'orders'", orders)).toBe('native');
	});
});

describe('packed mode: review fixes', () => {
	const filled = (n: number) => new Uint8Array(PS).fill(n);
	const heads = (store: PageStore, pages: number[]) => pages.map((p) => store.read(p)[0]);

	/** Makes every write to a __ddb_ table throw on the nth one; returns whether it fired. */
	function armFlushFault(obj: SiteDurableObject, failAt: number) {
		const inner = obj.sql;
		const state = { writes: 0, fired: false };
		obj.sql = {
			exec: (sql: string, ...bindings: unknown[]) => {
				const flushWrite = /^\s*(insert into|update|delete from) __ddb_/i.test(sql);
				if (flushWrite && ++state.writes === failAt) {
					state.fired = true;
					throw new Error('injected write failure');
				}
				return inner.exec(sql, ...bindings);
			}
		} as unknown as SqlStorage;
		return { state, disarm: () => void (obj.sql = inner) };
	}

	async function nodeSite() {
		const db = new DatabaseSync(':memory:');
		const { obj, storage } = await packedSite(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql('CREATE INDEX node_title_idx ON node (title)');
		obj.execSql('CREATE TABLE node_log (n INTEGER)');
		obj.execSql(
			'CREATE TRIGGER node_ins AFTER INSERT ON node BEGIN INSERT INTO node_log VALUES (new.nid); END'
		);
		obj.sql.exec('CREATE TABLE cfw_page (x INTEGER)');
		await settle();
		return { db, obj, storage };
	}

	const schemaNames = (obj: SiteDurableObject, type: string) =>
		obj
			.execSql('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name', [type])
			.rows.map((r) => r.name);

	describe('store: ring wrap after a staged truncate', () => {
		const opts = {
			pageSize: PS,
			fragPages: 4,
			ringSlots: 3,
			segmentCap: PS * 2,
			cacheBytes: 1024
		};
		const pages = [10, 11, 12, 13, 14, 15];

		it('keeps pages written after a rolled-back growth', () => {
			const sql = new NodeSql(new DatabaseSync(':memory:'));
			const store = new PageStore(sql, opts);
			store.open();
			store.write(0, filled(1));
			store.flush();
			store.write(20, filled(9));
			store.truncate(5 * PS);
			for (const p of pages) store.write(p, filled(100 + p));
			store.flush();

			const want = pages.map((p) => 100 + p);
			expect(heads(store, pages)).toEqual(want);
			expect(store.size()).toBe(16 * PS);
			const fresh = new PageStore(sql, opts);
			fresh.open();
			expect(heads(fresh, pages)).toEqual(want);
			expect(fresh.read(0)[0]).toBe(1);
		});

		it('keeps pages regrown after a shrink on a two-slot ring', () => {
			const tight = { ...opts, ringSlots: 2, segmentCap: PS };
			const sql = new NodeSql(new DatabaseSync(':memory:'));
			const store = new PageStore(sql, tight);
			store.open();
			for (let p = 0; p < 6; p++) store.write(p, filled(p + 1));
			store.flush();
			store.truncate(2 * PS);
			for (let p = 2; p < 8; p++) store.write(p, filled(100 + p));
			store.flush();

			const regrown = [2, 3, 4, 5, 6, 7];
			expect(heads(store, regrown)).toEqual([102, 103, 104, 105, 106, 107]);
			const fresh = new PageStore(sql, tight);
			fresh.open();
			expect(heads(fresh, regrown)).toEqual([102, 103, 104, 105, 106, 107]);
			expect(heads(fresh, [0, 1])).toEqual([1, 2]);
			expect(fresh.size()).toBe(8 * PS);
		});

		it.each([
			['three-page segments on a ring of 3', 3, PS * 3],
			['one-page segments on a ring of 2', 2, PS]
		])('matches the oracle over 50 seeds of shrinks and regrowth, %s', (_name, ring, cap) => {
			const o = { ...opts, ringSlots: ring, segmentCap: cap };
			const matches = (store: PageStore, want: Image) => {
				if (store.size() !== want.size) return false;
				const got = readAll(store);
				return got.every((b, i) => b === want.bytes[i]);
			};
			const mismatches: number[] = [];
			for (let seed = 1; seed <= 50; seed++) {
				const rnd = prng(seed);
				const sql = new NodeSql(new DatabaseSync(':memory:'));
				const store = new PageStore(sql, o);
				store.open();
				let committed = empty();
				for (let f = 0; f < 25; f++) {
					const work = clone(committed);
					edit(store, work, rnd, 1 + Math.floor(rnd() * 12));
					store.flush();
					committed = work;
					const fresh = new PageStore(sql, o);
					fresh.open();
					if (!matches(store, committed) || !matches(fresh, committed)) {
						mismatches.push(seed);
						break;
					}
				}
			}
			expect(mismatches).toEqual([]);
		});
	});

	describe('flush atomicity', () => {
		async function vacuumTrial(failAt: number) {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT)');
			obj.execSql(
				'INSERT INTO t (s) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c ' +
					"WHERE i < 300) SELECT printf('%0100d', i) FROM c"
			);
			await settle();
			const fault = armFlushFault(obj, failAt);
			obj.execSql('DELETE FROM t');
			obj.execSql('VACUUM');
			await settle();
			fault.disarm();

			const { obj: again } = await packedSite(db);
			return {
				fired: fault.state.fired,
				rows: Number(again.execSql('SELECT count(*) AS c FROM t').rows[0]!.c),
				integrity: again.execSql('PRAGMA integrity_check').rows,
				base: Number(db.prepare('SELECT count(*) AS c FROM __ddb_base').get()!.c)
			};
		}

		it('leaves exactly the pre-flush or post-flush state when a compacting flush fails', async () => {
			let failed = 0;
			for (let failAt = 1; failAt <= 12; failAt++) {
				const out = await vacuumTrial(failAt);
				expect(out.integrity).toEqual([{ integrity_check: 'ok' }]);
				if (!out.fired) {
					expect(out.rows).toBe(0);
					expect(out.base).toBeGreaterThan(0);
					break;
				}
				failed++;
				expect(out.rows).toBe(300);
			}
			expect(failed).toBeGreaterThan(3);
		});

		it('rolls the native write back with a flush that fails inside a transaction', async () => {
			const { db, obj } = await nodeSite();
			obj.sql.exec('CREATE TABLE cfw_log (x INTEGER)');
			const fault = armFlushFault(obj, 1);
			expect(() =>
				obj.ctx.storage.transactionSync(() => {
					obj.execSql('INSERT INTO node (nid, title) VALUES (1, ?)', ['a']);
					obj.sql.exec('INSERT INTO cfw_log (x) VALUES (1)');
				})
			).toThrow(StoreFlushError);
			fault.disarm();

			expect(db.prepare('SELECT count(*) AS c FROM cfw_log').get()).toEqual({ c: 0 });
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
		});
	});

	describe('engine reuse', () => {
		it('serves the next statement after a speculative replay on a cold object', async () => {
			const db = new DatabaseSync(':memory:');
			const { obj: first } = await packedSite(db);
			first.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
			first.execSql("INSERT INTO node VALUES (1, 'one')");
			await settle();

			const { obj } = await packedSite(db);
			const out = obj.execTxn({
				statements: [{ sql: "INSERT INTO node VALUES (2, 'two')" }],
				commit: false,
				read: { sql: 'SELECT count(*) AS c FROM node' }
			});
			expect(out).toMatchObject({ ok: true, readResult: { rows: [{ c: 2 }] } });
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
			expect(obj.fragment!.stats().engineStarted).toBe(true);
		});

		it('serves the next statement after a throwing transaction on a cold object', async () => {
			const db = new DatabaseSync(':memory:');
			const { obj: first } = await packedSite(db);
			first.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			first.execSql('INSERT INTO node VALUES (1)');
			await settle();

			const { obj } = await packedSite(db);
			expect(() =>
				obj.ctx.storage.transactionSync(() => {
					obj.execSql('INSERT INTO node VALUES (2)');
					throw new Error('abort');
				})
			).toThrow('abort');
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
		});

		it('serves a packed statement right after a drop, without awaiting ready()', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			await settle();
			obj.execSql('INSERT INTO node VALUES (1)');
			const fault = armFlushFault(obj, 1);
			expect(() => obj.fragment!.flush()).toThrow(StoreFlushError);
			fault.disarm();

			expect(obj.fragment!.stats().engineStarted).toBe(false);
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
		});

		it('retries the engine start on a later ready() after a failed one', async () => {
			const spy = vi.spyOn(Engine, 'create').mockRejectedValueOnce(new Error('wasm refused'));
			try {
				const obj = new SiteDurableObject(
					{
						storage: new NativeStorage(new DatabaseSync(':memory:'))
					} as unknown as DurableObjectState,
					{ ASSETS: {} as Fetcher, DURABLEDB_FRAGMENT: '1' }
				);
				await expect(obj.fragment!.ready()).rejects.toThrow('wasm refused');
				await obj.fragment!.ready();
				obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
				expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
			} finally {
				spy.mockRestore();
			}
		});
	});

	describe('routing', () => {
		it('reads the schema from the packed side whichever engine ran last', async () => {
			const { obj } = await nodeSite();
			obj.execSql('SELECT 1 FROM cfw_page');
			const exact = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?";
			expect(obj.execSql(exact, ['node']).rows).toEqual([{ name: 'node' }]);

			obj.execSql('SELECT 1 FROM cfw_page');
			const like = "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?";
			expect(obj.execSql(like, ['node']).rows).toEqual([{ name: 'node' }]);
			obj.execSql('SELECT 1 FROM cfw_page');
			expect(obj.execSql('SELECT name FROM sqlite_temp_master').rows).toEqual([]);
		});

		it('resolves a PRAGMA name given as a string or a quoted name', async () => {
			const { obj } = await nodeSite();
			for (const arg of ["'node'", '"node"', 'node']) {
				obj.execSql('SELECT 1 FROM cfw_page');
				const info = obj.execSql(`PRAGMA table_info(${arg})`).rows;
				expect(info.map((r) => r.name)).toEqual(['nid', 'title']);
			}
		});

		it('drops an index, a trigger and a reindex on the packed side after a native statement', async () => {
			const { obj } = await nodeSite();
			obj.execSql('SELECT 1 FROM cfw_page');
			obj.execSql('REINDEX node_title_idx');
			obj.execSql('SELECT 1 FROM cfw_page');
			obj.execSql('DROP INDEX node_title_idx');
			obj.execSql('SELECT 1 FROM cfw_page');
			obj.execSql('DROP TRIGGER node_ins');
			expect(schemaNames(obj, 'index')).toEqual([]);
			expect(schemaNames(obj, 'trigger')).toEqual([]);
		});

		it('resolves DROP INDEX on a cold object by asking the engine', async () => {
			const { db } = await nodeSite();
			const { obj } = await packedSite(db);
			expect(obj.fragment!.stats().engineStarted).toBe(false);
			obj.execSql('DROP INDEX node_title_idx');
			expect(schemaNames(obj, 'index')).toEqual([]);
		});

		it('sends a DROP INDEX with the native prefix to the native engine', async () => {
			const { db, obj } = await nodeSite();
			obj.sql.exec('CREATE INDEX cfw_page_x ON cfw_page (x)');
			obj.execSql('DROP INDEX cfw_page_x');
			expect(
				db.prepare("SELECT name FROM sqlite_master WHERE name = 'cfw_page_x'").all()
			).toEqual([]);
			expect(schemaNames(obj, 'index')).toEqual(['node_title_idx']);
		});

		it('keeps a packed TEMP table reachable after a native statement', async () => {
			const { obj } = await nodeSite();
			obj.execSql('CREATE TEMP TABLE tmp1 (a INTEGER)');
			obj.execSql('INSERT INTO tmp1 VALUES (1)');
			obj.execSql('SELECT 1 FROM cfw_page');
			expect(obj.execSql('SELECT a FROM tmp1').rows).toEqual([{ a: 1 }]);
			obj.execSql('SELECT 1 FROM cfw_page');
			obj.execSql('DROP TABLE tmp1');
			expect(() => obj.execSql('SELECT a FROM tmp1')).toThrow(/no such table/);
		});

		it('does not persist a TEMP table in the table list', async () => {
			const { db, obj } = await nodeSite();
			obj.execSql('CREATE TEMP TABLE tmp1 (a INTEGER)');
			await settle();
			const row = db.prepare("SELECT v FROM __ddb_meta WHERE k = 'tables'").get();
			expect(JSON.parse(String(row!.v))).toEqual(['node', 'node_log']);
		});

		it('writes the table list only when permanent table or view names change', async () => {
			const { db, obj, storage } = await nodeSite();
			await settle();
			const exec = vi.spyOn(storage.sql, 'exec');
			const writes = () =>
				exec.mock.calls.filter(
					([sql, key]) => sql.startsWith('INSERT INTO __ddb_meta') && key === 'tables'
				).length;
			obj.execSql('CREATE TEMP TABLE scratch (id INTEGER)');
			await settle();
			obj.execSql('CREATE INDEX node_extra ON node (title)');
			await settle();
			expect(writes()).toBe(0);
			obj.execSql('CREATE TABLE added (id INTEGER)');
			await settle();
			expect(writes()).toBe(1);
			obj.execSql('ALTER TABLE added RENAME TO renamed');
			await settle();
			expect(writes()).toBe(2);
			const { obj: reopened } = await packedSite(db);
			expect(reopened.execSql('SELECT * FROM renamed').rows).toEqual([]);
		});

		it('runs a native statement that has a column named like a packed table', async () => {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE queue (id INTEGER PRIMARY KEY)');
			obj.execSql('CREATE TABLE cfw_jobs (queue TEXT, n INTEGER)');
			obj.sql.exec("INSERT INTO cfw_jobs (queue, n) VALUES ('a', 1)");
			expect(obj.sql.exec('SELECT queue FROM cfw_jobs').toArray()).toEqual([{ queue: 'a' }]);
			expect(obj.execSql('SELECT queue FROM cfw_jobs').rows).toEqual([{ queue: 'a' }]);
			expect(obj.execSql('SELECT count(*) AS c FROM queue').rows).toEqual([{ c: 0 }]);
		});
	});

	describe('transaction control as SQL', () => {
		it.each([
			'BEGIN',
			'COMMIT',
			'END',
			'ROLLBACK',
			'SAVEPOINT s',
			'RELEASE s',
			'ROLLBACK TO s'
		])('refuses %s on the packed side with a named error', async (sql) => {
			const { obj } = await nodeSite();
			obj.execSql('SELECT 1 FROM node');
			expect(() => obj.execSql(sql)).toThrow(PackedTransactionError);
			expect(() => obj.execSql(sql)).toThrow(/transactionSync/);
		});

		it('keeps writes after a refused BEGIN', async () => {
			const { db, obj } = await nodeSite();
			obj.execSql('SELECT 1 FROM node');
			expect(() => obj.execSql('BEGIN')).toThrow(PackedTransactionError);
			obj.execSql("INSERT INTO node (nid, title) VALUES (1, 'a')");
			await settle();

			const { obj: again } = await packedSite(db);
			expect(again.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
		});

		it('rolls a write back when COMMIT is refused inside a throwing transaction', async () => {
			const { db, obj } = await nodeSite();
			let caught: unknown;
			try {
				obj.ctx.storage.transactionSync(() => {
					obj.execSql("INSERT INTO node (nid, title) VALUES (1, 'a')");
					obj.execSql('COMMIT');
				});
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(PackedTransactionError);
			await settle();

			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
			const { obj: again } = await packedSite(db);
			expect(again.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
		});
	});

	describe('storage errors inside the engine', () => {
		async function bigSite() {
			const db = new DatabaseSync(':memory:');
			const { obj: first } = await packedSite(db);
			first.execSql('CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT)');
			// more segments than the memo holds, so the scan reaches the native log
			for (let batch = 0; batch < 6; batch++) {
				first.execSql(
					'INSERT INTO t (s) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL ' +
						"SELECT i + 1 FROM c WHERE i < 50) SELECT printf('%0100d', i) FROM c"
				);
				await settle();
			}
			return { db };
		}

		/** Throws once from the first native read of a segment's data, as a failing store would. */
		function failSegmentRead(obj: SiteDurableObject) {
			const inner = obj.sql;
			let armed = true;
			obj.sql = {
				exec: (sql: string, ...bindings: unknown[]) => {
					if (armed && /data FROM __ddb_log/.test(sql)) {
						armed = false;
						throw new Error('injected read failure');
					}
					return inner.exec(sql, ...bindings);
				}
			} as unknown as SqlStorage;
			return () => void (obj.sql = inner);
		}

		it('rethrows the original error and serves the next statement', async () => {
			const { db } = await bigSite();
			const { obj } = await packedSite(db);
			const restore = failSegmentRead(obj);
			expect(() => obj.execSql('SELECT count(*) AS c FROM t')).toThrow(
				'injected read failure'
			);
			restore();
			expect(obj.execSql('SELECT count(*) AS c FROM t').rows).toEqual([{ c: 300 }]);
		});

		it('names a corrupt segment instead of sqlite disk I/O error', async () => {
			const { db } = await bigSite();
			const row = db.prepare('SELECT slot, data FROM __ddb_log').get() as {
				slot: number;
				data: Uint8Array;
			};
			const data = new Uint8Array(row.data);
			data[0]! ^= 0xff;
			db.prepare('UPDATE __ddb_log SET data = ? WHERE slot = ?').run(data, row.slot);

			const { obj } = await packedSite(db);
			expect(() => obj.execSql('SELECT count(*) AS c FROM t')).toThrow(StoreCorruptError);
			expect(() => obj.execSql('SELECT count(*) AS c FROM t')).toThrow(StoreCorruptError);
		});

		it('reports staged writes lost to a storage error on the next packed statement', async () => {
			const { db } = await bigSite();
			const { obj } = await packedSite(db);
			obj.execSql("INSERT INTO t (s) VALUES ('late')");
			const restore = failSegmentRead(obj);
			expect(() => obj.execSql('SELECT count(*) AS c FROM t')).toThrow(
				'injected read failure'
			);
			restore();
			await settle();

			expect(() => obj.execSql('SELECT count(*) AS c FROM t')).toThrow(StoreFlushError);
			expect(obj.execSql('SELECT count(*) AS c FROM t').rows).toEqual([{ c: 300 }]);
		});
	});

	describe('flush failures', () => {
		it('reports a failed microtask flush on the next packed statement', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			await settle();
			const fault = armFlushFault(obj, 1);
			obj.execSql('INSERT INTO node (nid) VALUES (1)');
			await settle();
			fault.disarm();

			let caught: unknown;
			try {
				obj.execSql('SELECT count(*) AS c FROM node');
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(StoreFlushError);
			expect(((caught as Error).cause as Error).message).toBe('injected write failure');
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
		});

		it('wraps a failed table list write in a StoreFlushError with the cause', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			await settle();
			obj.execSql('CREATE TABLE other (a INTEGER)');
			const fault = armFlushFault(obj, 2);
			expect(() => obj.fragment!.flush()).toThrow(StoreFlushError);
			expect(fault.state.fired).toBe(true);
			fault.disarm();
		});
	});

	describe('rowsWritten', () => {
		it('counts flush rows in the figure the object reports', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
			await settle();
			// the open writes five meta keys and the mode row, the flush one segment row and the table list
			expect(obj.rowsWritten).toBe(8);

			const before = obj.rowsWritten!;
			for (let i = 1; i <= 100; i++) {
				obj.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `title ${i}`]);
			}
			await settle();
			expect(obj.rowsWritten! - before).toBe(1);
		});
	});
});

describe('packed mode fixes', () => {
	it('returns positional values for duplicate column names', async () => {
		const engine = await Engine.create(engineModule);
		const db = engine.open(':memory:');
		const result = engine.exec(db, 'SELECT 1 AS a, 2 AS a');
		expect(result.values).toEqual([[1, 2]]);
		expect(result.rows).toEqual([{ a: 2 }]);
	});

	it('raw() returns every column of a duplicate-name select', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql("INSERT INTO node (nid, title) VALUES (1, 'one'), (2, 'two')");
		expect([
			...obj.sql.exec('SELECT nid AS a, title AS a FROM node ORDER BY nid').raw()
		]).toEqual([
			[1, 'one'],
			[2, 'two']
		]);
		expect([...obj.sql.exec('SELECT nid, nid FROM node WHERE nid = 2').raw()]).toEqual([
			[2, 2]
		]);
	});

	it('reports native rowid and changes for an execSql insert into a cfw_ table', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.execSql('CREATE TABLE cfw_t (id INTEGER PRIMARY KEY, x TEXT)');
		const one = obj.execSql("INSERT INTO cfw_t (x) VALUES ('a')");
		expect([one.lastInsertRowid, one.changes]).toEqual([1, 1]);
		const two = obj.execSql("INSERT INTO cfw_t (x) VALUES ('b'), ('c')");
		expect([two.lastInsertRowid, two.changes]).toEqual([3, 2]);
		expect(db.prepare('SELECT last_insert_rowid() AS id').get()).toEqual({ id: 3 });
		expect(obj.fragment!.stats().engineStarted).toBe(false);
	});

	it('execSql insert into a packed table reports the packed rowid and changes', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		const ins = obj.execSql("INSERT INTO node (nid, title) VALUES (500, 'x')");
		expect([ins.lastInsertRowid, ins.changes]).toEqual([500, 1]);
	});

	it('reports each engine counters when native and packed inserts alternate', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.execSql('CREATE TABLE cfw_log (id INTEGER PRIMARY KEY, x INTEGER)');
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, x INTEGER)');
		for (let i = 1; i <= 3; i++) {
			const native = obj.execSql('INSERT INTO cfw_log (x) VALUES (?)', [i]);
			expect([native.lastInsertRowid, native.changes]).toEqual([i, 1]);
			const packed = obj.execSql('INSERT INTO node (nid, x) VALUES (?, ?)', [100 + i, i]);
			expect([packed.lastInsertRowid, packed.changes]).toEqual([100 + i, 1]);
		}
		const upd = obj.execSql('UPDATE node SET x = 0');
		expect(upd.changes).toBe(3);
		expect(db.prepare('SELECT count(*) AS c FROM cfw_log').get()).toEqual({ c: 3 });
	});

	it('keeps a table-less statement outside execSql on the native engine', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.execSql('INSERT INTO node (nid) VALUES (9)');
		expect(obj.sql.exec('SELECT changes() AS c').toArray()).toEqual(
			db.prepare('SELECT changes() AS c').all()
		);
	});

	it('table-less statement with nothing packed before it leaves the engine idle', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj: first } = await packedSite(db);
		first.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		await settle();

		const { obj } = await packedSite(db);
		expect(obj.execSql('SELECT 1 AS one').rows).toEqual([{ one: 1 }]);
		expect(obj.fragment!.stats().engineStarted).toBe(false);
		expect(
			obj.execSql("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node'")
				.rows
		).toEqual([{ name: 'node' }]);
		expect(obj.fragment!.stats().engineStarted).toBe(true);
	});

	it('creates __ddb_meta WITHOUT ROWID; the other tables get no secondary index', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		await settle();
		const sqlOf = (name: string) =>
			(
				db
					.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
					.get(name) as { sql: string }
			).sql;
		expect(sqlOf('__ddb_meta')).toMatch(/\)\s*WITHOUT ROWID\s*$/i);
		for (const name of ['__ddb_base', '__ddb_log']) {
			expect(sqlOf(name)).not.toMatch(/WITHOUT ROWID/i);
			expect(db.prepare(`PRAGMA index_list(${name})`).all()).toEqual([]);
		}
	});

	it('bills one native row for a flush of 100 inserts after the table exists', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		const written = counting(obj);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		await settle();
		const setup = written.rows;
		expect(setup).toBe(8);
		for (let i = 1; i <= 100; i++) {
			obj.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `title ${i}`]);
		}
		await settle();
		expect(written.rows - setup).toBe(1);
	});

	describe('conversion', () => {
		/** NativeSql that logs statements, counts written rows, and can fail the nth match. */
		class SpySql extends NativeSql {
			readonly log: string[] = [];
			written = 0;
			fault: { pattern: RegExp; nth: number; seen: number } | null = null;
			// the nth match runs, then every later statement throws: a kill with no cleanup
			kill: { pattern: RegExp; nth: number; seen: number } | null = null;
			dead = false;

			override exec(sql: string, ...bindings: unknown[]) {
				this.log.push(sql);
				if (this.dead) throw new Error('killed');
				const f = this.fault;
				if (f !== null && f.pattern.test(sql) && ++f.seen === f.nth) {
					throw new Error('injected fault');
				}
				const cursor = super.exec(sql, ...bindings);
				const k = this.kill;
				if (k !== null && k.pattern.test(sql) && ++k.seen === k.nth) this.dead = true;
				// node:sqlite reports a stale change count for DDL, so only DML counts
				if (/^\s*(insert|update|delete)\b/i.test(sql)) this.written += cursor.rowsWritten;
				return cursor;
			}
		}

		const SEED = `
CREATE TABLE kv (k TEXT NOT NULL PRIMARY KEY, v) WITHOUT ROWID;
CREATE TABLE node (nid INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, big INTEGER, blob BLOB);
CREATE INDEX node_title ON node (title);
CREATE TABLE seen (n INTEGER);
CREATE TRIGGER node_seen AFTER INSERT ON node BEGIN INSERT INTO seen (n) VALUES (new.nid); END;
CREATE TABLE big (id INTEGER PRIMARY KEY, n INTEGER, b BLOB);
CREATE VIEW titles AS SELECT title FROM node;
CREATE TABLE cfw_page (x INTEGER);
INSERT INTO kv VALUES ('a', 1), ('b', 'two'), ('c', X'00ff');
INSERT INTO node (title, big, blob) VALUES ('one', 9007199254740993, X'0102'), ('two', 2, NULL),
	('three', -9007199254740993, X''), ('gone', NULL, NULL);
DELETE FROM node WHERE nid = 4;
INSERT INTO big VALUES (1, 9007199254740993, X'0102');
INSERT INTO cfw_page VALUES (7);
`;

		// hex of the text form keeps integers beyond 2^53 exact in a dump
		const DUMPS: Array<[string, string[], string]> = [
			['kv', ['k', 'v'], 'k'],
			['node', ['nid', 'title', 'big', 'blob'], 'rowid'],
			['seen', ['n'], 'rowid'],
			['big', ['id', 'n', 'b'], 'rowid']
		];

		function dumpSql(table: string, cols: string[], order: string): string {
			const named = order === 'rowid' ? ['rowid', ...cols] : cols;
			const list = named.map((c) => `typeof("${c}") || ':' || hex("${c}") AS "${c}"`);
			return `SELECT ${list.join(', ')} FROM "${table}" ORDER BY ${order}`;
		}

		const dumpNative = (db: DatabaseSync) =>
			DUMPS.map(([t, c, o]) => db.prepare(dumpSql(t, c, o)).all());
		const dumpPacked = (obj: SiteDurableObject) =>
			DUMPS.map(([t, c, o]) => obj.sql.exec(dumpSql(t, c, o)).toArray());
		const tablesIn = (db: DatabaseSync) =>
			db
				.prepare(
					"SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name"
				)
				.all()
				.map((r) => String(r.name));
		const meta = (db: DatabaseSync, key: string) =>
			String(db.prepare('SELECT v FROM __ddb_meta WHERE k = ?').get(key)?.v);

		function seeded(): DatabaseSync {
			const db = new DatabaseSync(':memory:');
			db.exec(SEED);
			return db;
		}

		function fakeBucket(mode: 'ok' | 'throw' | 'short' = 'ok') {
			const puts: { key: string; bytes: Uint8Array }[] = [];
			return {
				puts,
				createMultipartUpload: async (key: string) => {
					if (mode === 'throw') throw new Error('r2 unavailable');
					const parts: Uint8Array[] = [];
					return {
						uploadPart: async (n: number, bytes: Uint8Array) => {
							parts[n - 1] = bytes.slice();
							return { partNumber: n, etag: `e${n}` };
						},
						complete: async () => {
							const bytes = joined(parts);
							puts.push({ key, bytes });
							return { size: mode === 'short' ? 0 : bytes.byteLength };
						},
						abort: async () => {}
					};
				}
			};
		}

		/** A site over `db` whose constructor-time conversion is captured in `converted()`. */
		function convertSite(
			db: DatabaseSync,
			env: Partial<SiteEnv> = {},
			sql: NativeSql = new NativeSql(db)
		) {
			const storage = Object.assign(new NativeStorage(db), { sql });
			const run: { pending?: Promise<unknown> } = {};
			const ctx = {
				id: { toString: () => 'obj-1' },
				storage,
				blockConcurrencyWhile: (fn: () => Promise<unknown>) => (run.pending = fn())
			};
			const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
				ASSETS: {} as Fetcher,
				...env
			});
			return { obj, converted: () => run.pending };
		}

		it('forward moves packed-side tables into the engine and leaves cfw_ native', async () => {
			const db = seeded();
			const before = dumpNative(db);
			const { obj, converted } = convertSite(db, { DURABLEDB_FRAGMENT: '1' });
			await converted();
			await obj.fragment!.ready();

			expect(tablesIn(db).filter((n) => !n.startsWith('sqlite_'))).toEqual([
				'__ddb_base',
				'__ddb_log',
				'__ddb_meta',
				'cfw_page'
			]);
			expect(db.prepare('SELECT x FROM cfw_page').get()).toEqual({ x: 7 });
			expect(meta(db, 'mode')).toBe('packed');
			expect(JSON.parse(meta(db, 'tables'))).toEqual(['big', 'kv', 'node', 'seen', 'titles']);
			expect(dumpPacked(obj)).toEqual(before);
			expect(obj.sql.exec('SELECT count(*) AS c FROM titles').toArray()).toEqual([{ c: 3 }]);
		});

		it('leaves the miniflare name table native, which wrangler dev creates in every object', async () => {
			const db = seeded();
			db.exec('CREATE TABLE __miniflare_do_name (name TEXT)');
			db.exec("INSERT INTO __miniflare_do_name VALUES ('site')");
			const { obj, converted } = convertSite(db, { DURABLEDB_FRAGMENT: '1' });
			await converted();
			await obj.fragment!.ready();

			expect(tablesIn(db)).toContain('__miniflare_do_name');
			expect(JSON.parse(meta(db, 'tables'))).not.toContain('__miniflare_do_name');
			expect(db.prepare('SELECT name FROM __miniflare_do_name').get()).toEqual({
				name: 'site'
			});
		});

		it('writes only store and meta rows during the conversion, and drops natively', async () => {
			const db = seeded();
			const spy = new SpySql(db);
			const { converted } = convertSite(db, { DURABLEDB_FRAGMENT: '1' }, spy);
			await converted();

			const writes = spy.log.filter((s) => /^\s*(insert|update|delete)\b/i.test(s));
			expect(writes.length).toBeGreaterThan(0);
			expect(writes.every((s) => s.includes('__ddb_'))).toBe(true);
			expect(spy.log.some((s) => /^DROP TABLE/.test(s))).toBe(true);
		});

		it('streams a SQL dump to R2 that restores to the same rows', async () => {
			const db = seeded();
			const before = dumpNative(db);
			const bucket = fakeBucket();
			const { converted } = convertSite(db, {
				DURABLEDB_FRAGMENT: '1',
				DURABLEDB_SNAPSHOT: bucket as unknown as R2Bucket
			});
			await converted();

			expect(bucket.puts).toHaveLength(1);
			const { key, bytes } = bucket.puts[0]!;
			expect(key).toBe('durabledb/obj-1/forward-2.sql');
			expect(meta(db, 'snapshot')).toBe(key);

			const snap = new DatabaseSync(':memory:');
			snap.exec(new TextDecoder().decode(bytes));
			expect(snap.prepare('PRAGMA integrity_check').get()).toEqual({
				integrity_check: 'ok'
			});
			expect(dumpNative(snap)).toEqual(before);
			snap.close();
		});

		it.each(['throw', 'short'] as const)(
			'a snapshot put that fails (%s) keeps the object native, then converts on retry',
			async (mode) => {
				const db = seeded();
				const before = dumpNative(db);
				const failed = convertSite(db, {
					DURABLEDB_FRAGMENT: '1',
					DURABLEDB_SNAPSHOT: fakeBucket(mode) as unknown as R2Bucket
				});
				await failed.converted();
				await failed.obj.fragment!.ready();
				expect(dumpNative(db)).toEqual(before);
				expect(tablesIn(db)).not.toContain('__ddb_meta');
				expect(failed.obj.fragment!.stats().conversionError).toMatch(
					mode === 'throw' ? 'r2 unavailable' : /snapshot/
				);
				const res = await failed.obj.fetch(new Request('http://site/__stats'));
				const body = (await res.json()) as { fragment: { conversionError: string } };
				expect(body.fragment.conversionError).toMatch(
					mode === 'throw' ? 'r2 unavailable' : /snapshot/
				);

				const retry = convertSite(db, {
					DURABLEDB_FRAGMENT: '1',
					DURABLEDB_SNAPSHOT: fakeBucket('ok') as unknown as R2Bucket
				});
				await retry.converted();
				await retry.obj.fragment!.ready();
				expect(retry.obj.fragment!.stats().conversionError).toBeNull();
				expect(dumpPacked(retry.obj)).toEqual(before);
			}
		);

		it('a failure inside the native transaction leaves native untouched, then converts on retry', async () => {
			const db = seeded();
			const before = dumpNative(db);
			const spy = new SpySql(db);
			spy.fault = { pattern: /^DROP TABLE/, nth: 1, seen: 0 };
			const failed = convertSite(db, { DURABLEDB_FRAGMENT: '1' }, spy);
			await failed.converted();
			await failed.obj.fragment!.ready();

			expect(failed.obj.fragment!.stats().conversionError).toMatch('injected fault');
			expect(dumpNative(db)).toEqual(before);
			expect(tablesIn(db)).not.toContain('__ddb_meta');
			expect(tablesIn(db)).not.toContain('__ddb_base');

			const retry = convertSite(db, { DURABLEDB_FRAGMENT: '1' });
			await retry.converted();
			await retry.obj.fragment!.ready();
			expect(dumpPacked(retry.obj)).toEqual(before);
		});

		it('reverse after forward: identical dumps and AUTOINCREMENT kept', async () => {
			const db = seeded();
			const before = dumpNative(db);
			await convertSite(db, { DURABLEDB_FRAGMENT: '1' }).converted();
			const back = convertSite(db);
			await back.converted();

			expect(back.obj.fragment).toBeUndefined();
			expect(dumpNative(db)).toEqual(before);
			expect(tablesIn(db).filter((n) => n.startsWith('__ddb_'))).toEqual([]);
			expect(
				db
					.prepare(
						'SELECT CAST(big AS TEXT) AS s, typeof(big) AS t FROM node WHERE nid = 1'
					)
					.get()
			).toEqual({ s: '9007199254740993', t: 'integer' });
			db.exec("INSERT INTO node (title) VALUES ('next')");
			expect(db.prepare('SELECT max(nid) AS m FROM node').get()).toEqual({ m: 5 });
		});

		it('a reverse that fails at batch 2 keeps the copy and cursor, then resumes to identical dumps', async () => {
			const db = seeded();
			db.exec(
				'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 45) ' +
					"INSERT INTO node (title) SELECT 'row ' || i FROM c"
			);
			const before = dumpNative(db);
			await convertSite(db, { DURABLEDB_FRAGMENT: '1' }).converted();

			// node is 48 rows, copied 20 per INSERT; the second INSERT fails after one batch
			const spy = new SpySql(db);
			spy.fault = { pattern: /^INSERT INTO "node"/, nth: 2, seen: 0 };
			const failed = convertSite(db, {}, spy);
			await failed.converted();
			await failed.obj.fragment!.ready();

			expect(failed.obj.fragment!.stats().conversionError).toMatch('injected fault');
			expect(db.prepare('SELECT count(*) AS c FROM "node"').get()).toEqual({ c: 20 });
			expect(
				db.prepare("SELECT count(*) AS c FROM __ddb_meta WHERE k = 'reverse'").get()
			).toEqual({ c: 1 });
			expect(dumpPacked(failed.obj)).toEqual(before);

			const resume = new SpySql(db);
			const resumed = convertSite(db, {}, resume);
			await resumed.converted();
			expect(resume.log.filter((s) => s.startsWith('INSERT INTO "node"'))).toHaveLength(2);
			expect(resumed.obj.fragment).toBeUndefined();
			expect(dumpNative(db)).toEqual(before);
			expect(tablesIn(db).filter((n) => n.startsWith('__ddb_'))).toEqual([]);
		});

		it('a kill inside batch 2 rolls that batch back, and a fresh object resumes to identical dumps', async () => {
			const db = seeded();
			db.exec(
				'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 45) ' +
					"INSERT INTO node (title) SELECT 'row ' || i FROM c"
			);
			const before = dumpNative(db);
			await convertSite(db, { DURABLEDB_FRAGMENT: '1' }).converted();

			// batch 2's rows go in, then every write throws, so its cursor write never lands
			const spy = new SpySql(db);
			spy.kill = { pattern: /^INSERT INTO "node"/, nth: 2, seen: 0 };
			await convertSite(db, {}, spy).converted();
			expect(spy.dead).toBe(true);
			expect(db.prepare('SELECT count(*) AS c FROM "node"').get()).toEqual({ c: 20 });

			// no in-process cleanup ran; the fresh object only sees what committed
			const resume = new SpySql(db);
			const fresh = convertSite(db, {}, resume);
			await fresh.converted();
			expect(resume.log.filter((s) => s.startsWith('INSERT INTO "node"'))).toHaveLength(2);
			expect(dumpNative(db)).toEqual(before);
			expect(tablesIn(db).filter((n) => n.startsWith('__ddb_'))).toEqual([]);
		});

		it('a packed write after a failed reverse is kept: the retry restarts from the current packed state', async () => {
			const db = seeded();
			db.exec(
				'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 45) ' +
					"INSERT INTO node (title) SELECT 'row ' || i FROM c"
			);
			await convertSite(db, { DURABLEDB_FRAGMENT: '1' }).converted();
			const spy = new SpySql(db);
			spy.fault = { pattern: /^INSERT INTO "node"/, nth: 2, seen: 0 };
			const failed = convertSite(db, {}, spy);
			await failed.converted();
			await failed.obj.fragment!.ready();

			// nid 1 was copied in batch 1, so the native copy of it is now stale
			failed.obj.sql.exec("UPDATE node SET title = 'changed' WHERE nid = 1");
			failed.obj.fragment!.flush();
			const packed = dumpPacked(failed.obj);

			const retry = new SpySql(db);
			await convertSite(db, {}, retry).converted();
			// 48 rows at 20 per INSERT: a restart copies three batches, a resume would copy two
			expect(retry.log.filter((s) => s.startsWith('INSERT INTO "node"'))).toHaveLength(3);
			expect(dumpNative(db)).toEqual(packed);
			expect(tablesIn(db).filter((n) => n.startsWith('__ddb_'))).toEqual([]);
		});

		it('copies a 40-column table two rows per INSERT, within 100 parameters', async () => {
			const db = new DatabaseSync(':memory:');
			const names = Array.from({ length: 40 }, (_, i) => `c${i + 1}`);
			db.exec(`CREATE TABLE wide40 (${names.map((n) => `${n} INTEGER`).join(', ')})`);
			db.exec('INSERT INTO wide40 (c1) VALUES (1), (2), (3), (4), (5)');
			const dump = () => db.prepare(dumpSql('wide40', names, 'rowid')).all();
			const before = dump();

			await convertSite(db, { DURABLEDB_FRAGMENT: '1' }).converted();
			const spy = new SpySql(db);
			await convertSite(db, {}, spy).converted();

			expect(dump()).toEqual(before);
			// 41 bound columns with the rowid: two rows per INSERT, then one
			const inserts = spy.log.filter((s) => s.startsWith('INSERT INTO "wide40"'));
			expect(inserts.map((s) => s.split('?').length - 1)).toEqual([82, 82, 41]);
		});

		it('round-trips an image held in several store rows, rowid and WITHOUT ROWID', async () => {
			const db = new DatabaseSync(':memory:');
			db.exec(
				'CREATE TABLE bulk (id INTEGER PRIMARY KEY, payload TEXT); ' +
					'CREATE TABLE wr (k TEXT PRIMARY KEY, v) WITHOUT ROWID;'
			);
			db.exec(
				'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 3000) ' +
					"INSERT INTO bulk (payload) SELECT printf('%0200d', i) FROM c; " +
					'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 3000) ' +
					"INSERT INTO wr SELECT printf('k%05d', i), i FROM c"
			);
			const bulk = () => db.prepare('SELECT id, payload FROM bulk ORDER BY id').all();
			const wr = () => db.prepare('SELECT k, v FROM wr ORDER BY k').all();
			const before = [bulk(), wr()];

			await convertSite(db, { DURABLEDB_FRAGMENT: '1' }).converted();
			const rows = db
				.prepare(
					'SELECT (SELECT count(*) FROM __ddb_base) + (SELECT count(*) FROM __ddb_log) AS c'
				)
				.get();
			expect(Number(rows?.c)).toBeGreaterThan(1);
			await convertSite(db).converted();
			expect([bulk(), wr()]).toEqual(before);
		});

		it('keeps an integral REAL and a wide INTEGER untyped through both passes', async () => {
			const db = new DatabaseSync(':memory:');
			db.exec(
				'CREATE TABLE untyped (r, i); ' +
					'INSERT INTO untyped VALUES (2.0, 9007199254740993), (3.5, -9007199254740993), ' +
					"(7, 1), (NULL, X'')"
			);
			const cols = ['r', 'i'];
			const before = db.prepare(dumpSql('untyped', cols, 'rowid')).all();

			const fwd = convertSite(db, { DURABLEDB_FRAGMENT: '1' });
			await fwd.converted();
			await fwd.obj.fragment!.ready();
			expect(fwd.obj.sql.exec(dumpSql('untyped', cols, 'rowid')).toArray()).toEqual(before);

			await convertSite(db).converted();
			expect(db.prepare(dumpSql('untyped', cols, 'rowid')).all()).toEqual(before);
		});
	});
});

describe('store: incremental folds', () => {
	const FRAG = 4 * PS;
	const SEEDS = Number(process.env.DURABLEDB_FUZZ_SEEDS ?? 6);
	const geometry = (ringSlots: number, foldBytes: number) => ({
		pageSize: PS,
		fragPages: 4,
		ringSlots,
		segmentCap: PS * 3,
		cacheBytes: 1024,
		foldBytes
	});
	const filled = (n: number) => new Uint8Array(PS).fill(n);
	const metaOf = (db: DatabaseSync, k: string) =>
		(db.prepare('SELECT v FROM __ddb_meta WHERE k = ?').get(k) as { v: unknown } | undefined)
			?.v;

	/** The cursor position convert.ts stamps: it must move on every flush that writes. */
	function position(db: DatabaseSync): number {
		const top = db.prepare('SELECT max(seq) AS s FROM __ddb_log').get() as { s: number | null };
		return Math.max(Number(top.s ?? 0), Number(metaOf(db, 'compacted') ?? 0));
	}

	/** Random page writes over the oracle; truncates only when `shrinks`. */
	function stage(store: PageStore, work: Image, rnd: () => number, shrinks: boolean): void {
		if (shrinks) return edit(store, work, rnd, 1 + Math.floor(rnd() * 6));
		for (let i = 1 + Math.floor(rnd() * 6); i > 0; i--) {
			const page = Math.floor(rnd() * PAGES);
			const data =
				rnd() < 0.5 ? randomPage(rnd) : work.bytes.slice(page * PS, (page + 1) * PS);
			data[Math.floor(rnd() * PS)] = Math.floor(rnd() * 256);
			store.write(page, data);
			work.bytes.set(data, page * PS);
			work.size = Math.max(work.size, (page + 1) * PS);
		}
	}

	it.each([
		['ring 8, one fragment per flush', 8, FRAG],
		['ring 16, two fragments per flush', 16, 2 * FRAG]
	])(
		'matches the oracle, reopened after every flush, with and without shrinks: %s',
		(_n, ring, fold) => {
			const o = geometry(ring, fold);
			const perFlush = fold / FRAG;
			let folded = 0;
			let moved = 0;
			for (const shrinks of [false, true]) {
				for (let seed = 1; seed <= SEEDS; seed++) {
					const rnd = prng(seed);
					const db = new DatabaseSync(':memory:');
					const sql = new NodeSql(db);
					const store = new PageStore(sql, o);
					store.open();
					let committed = empty();
					let at = 0;
					for (let f = 0; f < 25; f++) {
						const work = clone(committed);
						stage(store, work, rnd, shrinks);
						const before = store.stats();
						const res = store.flush();
						const after = store.stats();
						committed = work;
						expectImage(store, committed);
						const fresh = new PageStore(sql, o);
						fresh.open();
						expectImage(fresh, committed);

						const demand =
							after.forcedFolds -
							before.forcedFolds +
							after.fullFolds -
							before.fullFolds;
						if (demand === 0) {
							expect(
								after.fragmentsFolded - before.fragmentsFolded
							).toBeLessThanOrEqual(perFlush);
						}
						if (res.segments > 0) {
							const now = position(db);
							expect(now).toBeGreaterThan(at);
							at = now;
						}
						folded += after.fragmentsFolded - before.fragmentsFolded;
						moved += res.segments;
					}
				}
			}
			expect(moved).toBeGreaterThan(0);
			expect(folded).toBeGreaterThan(0);
		}
	);

	it('reads zeros past a truncate when the edge page is a delta against the base tail', () => {
		const o = { pageSize: PS, fragPages: 4, ringSlots: 1 };
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, o);
		store.open();
		const tailed = new Uint8Array(PS);
		tailed[100] = 0x77;
		store.write(0, filled(1));
		store.write(1, tailed);
		store.flush();
		const headed = new Uint8Array(PS);
		headed[0] = 1;
		store.write(1, headed);
		store.flush();

		store.truncate(PS + 10);
		store.flush();
		const want = new Uint8Array(PS);
		want[0] = 1;
		expect(store.read(1)).toEqual(want);
		const fresh = new PageStore(sql, o);
		fresh.open();
		expect(fresh.read(1)).toEqual(want);
	});

	it('folds a 50 MiB database with random writes within the byte budget of each flush', () => {
		const rnd = prng(5);
		const store = new PageStore(new NodeSql(new DatabaseSync(':memory:')), {
			ringSlots: 64,
			segmentCap: 262144
		});
		store.open();
		const pages = 12800;
		const fragPages = 64;
		for (let p = 0; p < pages; p += fragPages) store.write(p, new Uint8Array(4096).fill(1));
		store.flush();

		const perFlush = Math.ceil((2 << 20) / (fragPages * 4096));
		let busiest = 0;
		let rows = 0;
		for (let f = 0; f < 100; f++) {
			for (let k = 0; k < 40; k++) {
				const page = Math.floor(rnd() * pages);
				const data = store.read(page);
				data[Math.floor(rnd() * data.length)]! ^= 0xff;
				store.write(page, data);
			}
			const before = store.stats();
			rows += store.flush().rows;
			const after = store.stats();
			busiest = Math.max(busiest, after.fragmentsFolded - before.fragmentsFolded);
			expect(after.forcedFolds).toBe(0);
			expect(after.fullFolds).toBe(0);
		}
		expect(busiest).toBeGreaterThan(0);
		expect(busiest).toBeLessThanOrEqual(perFlush);
		expect(rows).toBeGreaterThan(200);
	});

	describe('a failing flush', () => {
		const o = geometry(8, FRAG);

		function history(sql: NodeSql, flushes: number) {
			const rnd = prng(21);
			const store = new PageStore(sql, o);
			store.open();
			let committed = empty();
			let last: ReturnType<PageStore['flush']> | null = null;
			for (let f = 0; f < flushes; f++) {
				const work = clone(committed);
				stage(store, work, rnd, false);
				last = store.flush();
				committed = work;
			}
			return { store, committed, rnd, last };
		}

		it('leaves the pre-flush or post-flush state at every write of a pump fold', () => {
			let first = 0;
			const probe = new NodeSql(new DatabaseSync(':memory:'));
			const dry = history(probe, 0);
			let dryWork = dry.committed;
			for (let f = 1; first === 0 && f < 100; f++) {
				const work = clone(dryWork);
				stage(dry.store, work, dry.rnd, false);
				if (dry.store.flush().compacted) first = f;
				dryWork = work;
			}
			expect(first).toBeGreaterThan(1);
			expect(dry.store.stats().forcedFolds).toBe(0);

			let failed = 0;
			for (let failAt = 1; failAt < 60; failAt++) {
				const db = new DatabaseSync(':memory:');
				const sql = new NodeSql(db);
				const { store, committed, rnd } = history(sql, first - 1);
				const work = clone(committed);
				stage(store, work, rnd, false);

				sql.failAt = failAt;
				sql.writes = 0;
				db.exec('BEGIN');
				let ok = true;
				try {
					expect(store.flush().compacted).toBe(true);
				} catch (err) {
					ok = false;
					expect(err).toBeInstanceOf(StoreFlushError);
					db.exec('ROLLBACK');
				}
				if (ok) db.exec('COMMIT');
				sql.failAt = 0;

				const reopened = new PageStore(sql, o);
				reopened.open();
				if (ok) {
					expectImage(reopened, work);
					break;
				}
				failed++;
				expectImage(reopened, committed);
				store.open();
				store.flush();
				expectImage(store, work);
				const after = new PageStore(sql, o);
				after.open();
				expectImage(after, work);
			}
			expect(failed).toBeGreaterThanOrEqual(3);
		});
	});

	describe('through the runtime', () => {
		const drain = async () => {
			await Promise.resolve();
			await Promise.resolve();
		};
		const rowId = (k: number) => 1 + ((k * 47) % 3000);
		const body = (k: number) => String(k).padEnd(100, 'v');

		async function site() {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE t (id INTEGER PRIMARY KEY, s TEXT)');
			obj.execSql(
				'INSERT INTO t (s) WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c ' +
					"WHERE i < 3000) SELECT printf('%0100d', 0) FROM c"
			);
			const update = async (k: number) => {
				obj.execSql('UPDATE t SET s = ? WHERE id = ?', [body(k), rowId(k)]);
				await drain();
			};
			return { db, obj, update };
		}

		/** The number of scattered row updates after which a flush first takes a slot that is held. */
		async function firstFold() {
			const { db, update } = await site();
			for (let k = 1; k < 500; k++) {
				await update(k);
				if (metaOf(db, 'folded') !== undefined) return k;
			}
			return 0;
		}

		async function trial(events: number, failAt: number) {
			const { db, obj, update } = await site();
			for (let k = 1; k < events; k++) await update(k);

			const inner = obj.sql;
			let writes = 0;
			let fired = false;
			obj.sql = {
				exec: (sql: string, ...bindings: unknown[]) => {
					if (
						/^\s*(insert into|update|delete from) __ddb_/i.test(sql) &&
						++writes === failAt
					) {
						fired = true;
						throw new Error('injected write failure');
					}
					return inner.exec(sql, ...bindings);
				}
			} as unknown as SqlStorage;
			await update(events);
			obj.sql = inner;

			const { obj: again } = await packedSite(db);
			const last = again.execSql('SELECT s FROM t WHERE id = ?', [rowId(events)]).rows[0]!.s;
			return {
				fired,
				last,
				integrity: again.execSql('PRAGMA integrity_check').rows,
				folded: metaOf(db, 'folded')
			};
		}

		it('leaves the pre-flush or post-flush state at every write of a flush that folds', async () => {
			const events = await firstFold();
			expect(events).toBeGreaterThan(60);

			let failed = 0;
			for (let failAt = 1; failAt <= 12; failAt++) {
				const out = await trial(events, failAt);
				expect(out.integrity).toEqual([{ integrity_check: 'ok' }]);
				if (!out.fired) {
					expect(out.last).toBe(body(events));
					break;
				}
				failed++;
				expect(out.last).toBe(String(0).padStart(100, '0'));
			}
			expect(failed).toBeGreaterThanOrEqual(3);
		});
	});

	describe('format', () => {
		const o = { pageSize: PS, fragPages: 4, ringSlots: 1 };

		/** A store whose newest segment is a delta against a folded base, marked as format 1. */
		function legacy() {
			const db = new DatabaseSync(':memory:');
			const sql = new NodeSql(db);
			const store = new PageStore(sql, o);
			store.open();
			for (let p = 0; p < 6; p++) store.write(p, filled(p + 1));
			store.flush();
			store.write(0, filled(50));
			store.write(5, filled(55));
			store.flush();
			db.exec("DELETE FROM __ddb_meta WHERE k = 'folded'");
			db.exec("UPDATE __ddb_meta SET v = 1 WHERE k IN ('format', 'compacted')");
			return { db, sql };
		}

		it('refuses a format 1 store without writing and names the format', () => {
			const { db, sql } = legacy();
			sql.log.length = 0;
			expect(() => new PageStore(sql, o).open()).toThrow(StoreCorruptError);
			expect(() => new PageStore(sql, o).open()).toThrow(/format 1/);
			expect(sql.log.some((s) => /^\s*(insert|update|delete)/i.test(s))).toBe(false);
			expect(metaOf(db, 'format')).toBe(1);
		});

		it('refuses a format it does not know and a fold mark that is not an object', () => {
			const { db, sql } = legacy();
			db.exec("UPDATE __ddb_meta SET v = 3 WHERE k = 'format'");
			expect(() => new PageStore(sql, o).open()).toThrow(StoreCorruptError);
			expect(() => new PageStore(sql, o).open()).toThrow(/format 3/);

			const fresh = legacy();
			fresh.db.exec("UPDATE __ddb_meta SET v = 2 WHERE k = 'format'");
			new PageStore(fresh.sql, o).open();
			fresh.db.exec("INSERT INTO __ddb_meta(k, v) VALUES ('folded', '[1]')");
			expect(() => new PageStore(fresh.sql, o).open()).toThrow(StoreCorruptError);
		});
	});
});

describe('shadow mode', () => {
	const plainSite = (db: DatabaseSync) =>
		new SiteDurableObject({ storage: new NativeStorage(db) } as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher
		});

	const shadowSite = (db: DatabaseSync) => packedSite(db, { DURABLEDB_FRAGMENT: 'shadow' });

	const shadowOf = (obj: SiteDurableObject) => obj.fragment!.stats().shadow!;

	const nativeTables = (db: DatabaseSync) =>
		db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all()
			.map((r) => String(r.name));

	// a site whose constructor-time conversion or reverse is awaited through `ready()`
	const convertingSite = (db: DatabaseSync, env: Partial<SiteEnv> = {}) => {
		const run: { pending?: Promise<unknown> } = {};
		const ctx = {
			id: { toString: () => 'obj-1' },
			storage: new NativeStorage(db),
			blockConcurrencyWhile: (fn: () => Promise<unknown>) => (run.pending = fn())
		};
		const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher,
			...env
		});
		const ready = async () => {
			await run.pending;
			await obj.fragment?.ready();
		};
		return { obj, ready };
	};

	// one outcome per statement: the result, or the error message, so both sides compare whole
	function drupalScript(obj: SiteDurableObject): unknown[] {
		const out: unknown[] = [];
		const run = (sql: string, params?: unknown[]) => {
			try {
				out.push(obj.execSql(sql, params));
			} catch (e) {
				out.push({ error: String((e as Error).message) });
			}
		};
		run('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT NOT NULL, created INTEGER)');
		run('CREATE INDEX node_title ON node (title)');
		run('CREATE TABLE cfw_cache (cid TEXT PRIMARY KEY, note TEXT) WITHOUT ROWID');
		for (let i = 1; i <= 50; i++) {
			run('INSERT INTO node (nid, title, created) VALUES (?, ?, ?)', [i, `t${i}`, 1000 + i]);
		}
		run('UPDATE node SET title = ? WHERE nid = ?', ['changed', 7]);
		run('DELETE FROM node WHERE nid > ?', [45]);
		run('INSERT INTO node (nid, title, created) VALUES (?, ?, ?)', [100, 'dup', 1]);
		run('INSERT INTO node (nid, title, created) VALUES (?, ?, ?)', [100, 'dup', 1]);
		run('INSERT INTO node (nope) VALUES (1)');
		for (let i = 0; i < 30; i++) run('SELECT title FROM node WHERE nid = ?', [(i % 45) + 1]);
		run('SELECT count(*) AS c FROM node');
		run('SELECT n.nid, c.cid FROM node n JOIN cfw_cache c ON c.cid = n.title');
		run('SELECT title FROM node WHERE title LIKE ? ORDER BY nid LIMIT 5', ['t%']);
		out.push(
			obj.execTxn({
				statements: [
					{ sql: 'UPDATE node SET created = created + 1 WHERE nid <= ?', params: [10] }
				],
				read: { sql: 'SELECT count(*) AS c FROM node WHERE created > 1000' },
				commit: false
			})
		);
		out.push(
			obj.execTxn({
				statements: [
					{
						sql: 'INSERT INTO node (nid, title, created) VALUES (?, ?, ?)',
						params: [200, 'tx', 2]
					}
				]
			})
		);
		return out;
	}

	it('returns the same results as the flag-off object for a Drupal-like sequence', async () => {
		const offDb = new DatabaseSync(':memory:');
		const onDb = new DatabaseSync(':memory:');
		const expected = drupalScript(plainSite(offDb));
		const { obj } = await shadowSite(onDb);
		const actual = drupalScript(obj);
		await settle();

		expect(actual).toEqual(expected);
		const shadow = shadowOf(obj);
		expect(shadow.disabled).toBeNull();
		expect(shadow.writeMismatches).toBe(0);
		expect(shadow.readMismatches).toBe(0);
		expect(shadow.reads).toBeGreaterThan(0);
		expect(shadow.mixed).toBe(1);
		expect(
			onDb.prepare("SELECT name FROM sqlite_master WHERE name LIKE '__ddb_%'").all()
		).toEqual([]);
	});

	it('does not count an unchanged table list for index creation in shadow mode', async () => {
		const { obj } = await shadowSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		await settle();
		const before = shadowOf(obj).wouldBeRows;
		obj.execSql('CREATE INDEX node_title ON node (title)');
		await settle();
		expect(shadowOf(obj).wouldBeRows - before).toBe(1);
	});

	it('counts the rows a 50-row transaction would write against the native rows', async () => {
		const { obj } = await shadowSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql('CREATE INDEX node_title ON node (title)');
		const statements = Array.from({ length: 50 }, (_, i) => ({
			sql: 'INSERT INTO node (nid, title) VALUES (?, ?)',
			params: [i + 1, `title ${i + 1}`]
		}));
		expect(obj.execTxn({ statements }).ok).toBe(true);
		await settle();

		const shadow = shadowOf(obj);
		expect(shadow.nativeRowsPackedSide).toBe(50);
		// one segment row for the flush, one for the table list
		expect(shadow.wouldBeRows).toBe(2);
		expect(shadow.events).toBe(1);
	});

	it('an injected write divergence is a write mismatch, and native still answers', async () => {
		const { obj } = await shadowSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		const real = Engine.prototype.exec;
		vi.spyOn(Engine.prototype, 'exec').mockImplementation(function (
			this: Engine,
			db: number,
			sql: string,
			params: readonly unknown[] = []
		) {
			if (/^INSERT INTO node/.test(sql)) throw new EngineError('injected divergence', 1, 1);
			return real.call(this, db, sql, params);
		});
		try {
			obj.execSql('INSERT INTO node (nid) VALUES (1)');
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
		} finally {
			vi.restoreAllMocks();
		}

		const shadow = shadowOf(obj);
		expect(shadow.writeMismatches).toBe(1);
		expect(shadow.samples[0]).toEqual({
			kind: 'write',
			sql: 'INSERT INTO node (nid) VALUES (1)',
			native: 'ok',
			mirror: 'injected divergence'
		});
		expect(shadow.disabled).toBeNull();
	});

	it('an injected read divergence is a read mismatch on the 25th packed read', async () => {
		const { obj } = await shadowSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.execSql('INSERT INTO node (nid) VALUES (1)');
		await settle();
		const real = Engine.prototype.exec;
		vi.spyOn(Engine.prototype, 'exec').mockImplementation(function (
			this: Engine,
			db: number,
			sql: string,
			params: readonly unknown[] = []
		) {
			const result = real.call(this, db, sql, params);
			if (!/^SELECT count/.test(sql)) return result;
			return { ...result, rows: [{ c: 99 }], values: [[99]] };
		});
		try {
			for (let i = 0; i < 25; i++) {
				expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
			}
		} finally {
			vi.restoreAllMocks();
		}

		const shadow = shadowOf(obj);
		expect(shadow.reads).toBe(1);
		expect(shadow.readMismatches).toBe(1);
		expect(shadow.samples.at(-1)?.kind).toBe('read');
	});

	it('a mirror that fails to start disables shadow, and native carries on', async () => {
		const { obj } = await shadowSite(new DatabaseSync(':memory:'));
		const real = Engine.prototype.exec;
		vi.spyOn(Engine.prototype, 'exec').mockImplementation(function (
			this: Engine,
			db: number,
			sql: string,
			params: readonly unknown[] = []
		) {
			if (/^PRAGMA locking_mode/.test(sql)) throw new Error('mirror down');
			return real.call(this, db, sql, params);
		});
		try {
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			obj.execSql('INSERT INTO node (nid) VALUES (1)');
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
		} finally {
			vi.restoreAllMocks();
		}

		expect(shadowOf(obj).disabled).toContain('mirror down');
		const body = await (await obj.fetch(new Request('https://do.test/__stats'))).json();
		expect(body).toMatchObject({
			fragment: { shadow: { disabled: expect.stringContaining('mirror') } }
		});
	});

	it('a native rollback rolls the mirror back too', async () => {
		const { obj } = await shadowSite(new DatabaseSync(':memory:'));
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		obj.execSql('INSERT INTO node (nid) VALUES (1)');
		await settle();
		expect(() =>
			obj.ctx.storage.transactionSync(() => {
				obj.execSql('INSERT INTO node (nid) VALUES (2)');
				throw new Error('abort');
			})
		).toThrow('abort');
		await settle();

		for (let i = 0; i < 25; i++) {
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
		}
		const shadow = shadowOf(obj);
		expect(shadow.disabled).toBeNull();
		expect(shadow.reads).toBe(1);
		expect(shadow.readMismatches).toBe(0);
		expect(shadow.writeMismatches).toBe(0);
	});

	it('counts put, delete, setAlarm and deleteAll as the storage rows they bill', async () => {
		const { obj, storage } = await shadowSite(new DatabaseSync(':memory:'));
		const calls = storage as unknown as Record<string, unknown>;
		for (const name of ['put', 'delete', 'setAlarm', 'deleteAll']) {
			calls[name] = () => Promise.resolve();
		}
		const ctx = obj.ctx.storage as unknown as {
			put(k: string, v: number): Promise<void>;
			delete(k: string): Promise<boolean>;
			setAlarm(t: number): Promise<void>;
			deleteAll(): Promise<void>;
		};
		await ctx.put('k', 1);
		await ctx.delete('k');
		await ctx.setAlarm(1);
		await ctx.deleteAll();

		const shadow = shadowOf(obj);
		expect(shadow.kvRows).toBe(3);
		expect(shadow.alarmRows).toBe(1);
	});

	it('a restart over native rows mirrors them, and a sampled read matches', async () => {
		const db = new DatabaseSync(':memory:');
		const seed = plainSite(db);
		seed.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		for (let i = 1; i <= 40; i++) {
			seed.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `t${i}`]);
		}
		const { obj } = await shadowSite(db);
		for (let i = 0; i < 25; i++) {
			expect(obj.execSql('SELECT count(*) AS c, sum(nid) AS s FROM node').rows).toEqual([
				{ c: 40, s: 820 }
			]);
		}
		obj.execSql("UPDATE node SET title = 'changed' WHERE nid = 3");
		await settle();

		const shadow = shadowOf(obj);
		expect(shadow.disabled).toBeNull();
		expect(shadow.reads).toBe(1);
		expect(shadow.readMismatches).toBe(0);
		expect(shadow.writeMismatches).toBe(0);
	});

	it('a converted site is reversed like flag-off, then mirrored, and __ddb_* never reaches native', async () => {
		const db = new DatabaseSync(':memory:');
		const seed = plainSite(db);
		seed.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		for (let i = 1; i <= 40; i++) {
			seed.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `t${i}`]);
		}
		const forward = convertingSite(db, { DURABLEDB_FRAGMENT: '1' });
		await forward.ready();
		expect(nativeTables(db)).toContain('__ddb_meta');
		expect(nativeTables(db)).not.toContain('node');

		const { obj, ready } = convertingSite(db, { DURABLEDB_FRAGMENT: 'shadow' });
		await ready();
		expect(nativeTables(db)).toContain('node');
		expect(nativeTables(db).filter((n) => n.startsWith('__ddb_'))).toEqual([]);
		for (let i = 0; i < 25; i++) {
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 40 }]);
		}
		obj.execSql("INSERT INTO node (nid, title) VALUES (41, 'new')");
		await settle();

		const shadow = shadowOf(obj);
		expect(shadow.disabled).toBeNull();
		expect(shadow.readMismatches).toBe(0);
		expect(shadow.writeMismatches).toBe(0);
		expect(shadow.wouldBeRows).toBeGreaterThan(0);
		expect(nativeTables(db).filter((n) => n.startsWith('__ddb_'))).toEqual([]);
	});

	it('counts a single key as one storage row in put and delete', async () => {
		const { obj, storage } = await shadowSite(new DatabaseSync(':memory:'));
		const calls = storage as unknown as Record<string, unknown>;
		calls.put = () => Promise.resolve();
		calls.delete = () => Promise.resolve(true);
		const ctx = obj.ctx.storage as unknown as {
			put(key: string, value: number): Promise<void>;
			delete(key: string): Promise<boolean>;
		};
		await ctx.put('k', 1);
		await ctx.delete('k');

		expect(shadowOf(obj).kvRows).toBe(2);
	});

	it('counts one storage row per key for put with an object and delete with an array', async () => {
		const { obj, storage } = await shadowSite(new DatabaseSync(':memory:'));
		const calls = storage as unknown as Record<string, unknown>;
		calls.put = () => Promise.resolve();
		calls.delete = () => Promise.resolve(2);
		const ctx = obj.ctx.storage as unknown as {
			put(entries: Record<string, number>): Promise<void>;
			delete(keys: string[]): Promise<number>;
		};
		await ctx.put({ a: 1, b: 2, c: 3 });
		await ctx.delete(['x', 'y']);

		expect(shadowOf(obj).kvRows).toBe(5);
	});

	it('no __ddb_* table is left behind', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await shadowSite(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		for (let i = 1; i <= 60; i++) obj.execSql('INSERT INTO node (nid) VALUES (?)', [i]);
		await settle();
		expect(
			db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '__ddb_%'").all()
		).toEqual([]);
	});

	describe('never changes a visible answer', () => {
		// every field a caller can read off a cursor, plus the counters after each statement
		function trace(obj: SiteDurableObject): unknown[] {
			const out: unknown[] = [];
			const run = (sql: string, ...bindings: unknown[]) => {
				try {
					const cursor = obj.sql.exec(sql, ...bindings);
					const columns = cursor.columnNames;
					const raw = [...cursor.raw()];
					out.push({
						columns,
						raw,
						rowsRead: cursor.rowsRead,
						rowsWritten: cursor.rowsWritten
					});
				} catch (e) {
					out.push({ error: String((e as Error).message) });
				}
			};
			const counters = () => run('SELECT changes(), last_insert_rowid(), total_changes()');
			run('CREATE TABLE t1 (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
			run('CREATE TABLE t2 (id INTEGER PRIMARY KEY, w TEXT)');
			run('CREATE TABLE cfw_host (id INTEGER PRIMARY KEY AUTOINCREMENT, n TEXT)');
			counters();
			run("INSERT INTO t1 (v) VALUES ('a'), ('b'), ('c')");
			counters();
			run("INSERT INTO t2 (id, w) VALUES (10, 'x')");
			run('SELECT t1.id, t2.id FROM t1, t2 WHERE t1.id = 1');
			run('SELECT t1.id, t1.id FROM t1 ORDER BY id');
			run('SELECT 1 AS a, 2 AS a, 3');
			run('SELECT t1.id, t2.id FROM t1, t2 WHERE t1.id > 99');
			run("INSERT INTO cfw_host (n) VALUES ('h1'), ('h2')");
			counters();
			run('SELECT id FROM t1 ORDER BY id');
			counters();
			run("UPDATE t1 SET v = 'z' WHERE id < 3");
			counters();
			run('DELETE FROM t1 WHERE id = 3');
			counters();
			run('DELETE FROM cfw_host');
			counters();
			run("INSERT INTO t1 (id, v) VALUES (1, 'dup')");
			counters();
			run("INSERT OR REPLACE INTO t2 (id, w) VALUES (10, 'y')");
			counters();
			run("INSERT INTO t2 (id, w) VALUES (11, 'q') RETURNING id, w");
			counters();
			run('INSERT INTO cfw_host (n) SELECT v FROM t1');
			counters();
			run("UPDATE t1 SET v = 'k' WHERE id = 999");
			counters();
			obj.ctx.storage.transactionSync(() => {
				run("INSERT INTO t1 (v) VALUES ('tx')");
				run("INSERT INTO cfw_host (n) VALUES ('tx')");
				counters();
			});
			counters();
			try {
				obj.ctx.storage.transactionSync(() => {
					run("INSERT INTO t1 (v) VALUES ('gone')");
					throw new Error('abort');
				});
			} catch {
				// the rollback is the point
			}
			counters();
			out.push(obj.execSql('SELECT t1.id, t2.id FROM t1, t2 ORDER BY t1.id, t2.id'));
			out.push(obj.execSql("INSERT INTO t1 (v) VALUES ('e')"));
			out.push(
				obj.execSql('SELECT changes() AS c, last_insert_rowid() AS r, total_changes() AS t')
			);
			out.push(obj.execSql("INSERT INTO cfw_host (n) VALUES ('f')"));
			out.push(obj.execSql('SELECT last_insert_rowid() AS r'));
			return out;
		}

		it('answers every counter and cursor field as a native-only object does', async () => {
			const control = trace(plainSite(new DatabaseSync(':memory:')));
			const { obj } = await shadowSite(new DatabaseSync(':memory:'));
			const actual = trace(obj);
			await settle();

			expect(actual).toEqual(control);
			expect(shadowOf(obj).disabled).toBeNull();
		});

		it('keeps both columns of a join that repeats a name', async () => {
			const { obj } = await shadowSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE t1 (id INTEGER PRIMARY KEY)');
			obj.sql.exec('CREATE TABLE t2 (id INTEGER PRIMARY KEY)');
			obj.sql.exec('INSERT INTO t1 (id) VALUES (1)');
			obj.sql.exec('INSERT INTO t2 (id) VALUES (2)');
			const cursor = obj.sql.exec('SELECT t1.id, t2.id FROM t1, t2');
			expect(cursor.columnNames).toEqual(['id', 'id']);
			expect([...cursor.raw()]).toEqual([[1, 2]]);
		});
	});
});

describe('conversion: lifecycle, cross-engine objects and bounded copies', () => {
	/** NativeSql that logs each statement with its bindings and counts written rows. */
	class LogSql extends NativeSql {
		readonly log: { sql: string; args: unknown[] }[] = [];
		writes = 0;
		// the first statement matching this pattern throws, once
		failOnce: RegExp | null = null;

		override exec(sql: string, ...bindings: unknown[]) {
			this.log.push({ sql, args: bindings });
			if (this.failOnce !== null && this.failOnce.test(sql)) {
				this.failOnce = null;
				throw new Error('injected fault');
			}
			const cursor = super.exec(sql, ...bindings);
			if (/^\s*(insert|update|delete)\b/i.test(sql)) this.writes += cursor.rowsWritten;
			return cursor;
		}
	}

	function converting(db: DatabaseSync, env: Partial<SiteEnv> = {}, sql = new LogSql(db)) {
		const storage = Object.assign(new NativeStorage(db), { sql });
		const run: { pending?: Promise<unknown> } = {};
		const ctx = {
			id: { toString: () => 'obj-1' },
			storage,
			blockConcurrencyWhile: (fn: () => Promise<unknown>) => (run.pending = fn())
		};
		const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher,
			...env
		});
		return { obj, sql, converted: async () => void (await run.pending) };
	}

	function snapshotBucket() {
		const puts: { key: string; bytes: Uint8Array }[] = [];
		return {
			puts,
			createMultipartUpload: async (key: string) => {
				const parts: Uint8Array[] = [];
				return {
					uploadPart: async (n: number, bytes: Uint8Array) => {
						parts[n - 1] = bytes.slice();
						return { partNumber: n, etag: `e${n}` };
					},
					complete: async () => {
						const bytes = joined(parts);
						puts.push({ key, bytes });
						return { size: bytes.byteLength };
					},
					abort: async () => {}
				};
			}
		};
	}

	const tableNames = (db: DatabaseSync) =>
		db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all()
			.map((r) => String(r.name));

	const bigTable = (db: DatabaseSync, rows: number, chars: number) => {
		db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, payload TEXT)');
		db.exec(
			'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ' +
				`${rows}) INSERT INTO big (payload) SELECT printf('%0${chars}d', i) FROM c`
		);
	};

	it('keeps packed rows through flag off, an IF NOT EXISTS recreate and flag on', async () => {
		const db = new DatabaseSync(':memory:');
		const on = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await on.obj.fragment!.ready();
		on.obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		for (let i = 1; i <= 3; i++) on.obj.execSql('INSERT INTO node VALUES (?, ?)', [i, `t${i}`]);
		on.obj.fragment!.flush();
		expect(db.prepare("SELECT v FROM __ddb_meta WHERE k = 'mode'").get()).toEqual({
			v: 'packed'
		});

		const off = converting(db, {});
		await off.converted();
		expect(off.obj.fragment).toBeUndefined();
		expect(off.obj.sql.exec('SELECT count(*) AS n FROM node').toArray()).toEqual([{ n: 3 }]);
		off.obj.sql.exec('CREATE TABLE IF NOT EXISTS node (nid INTEGER PRIMARY KEY, title TEXT)');

		const back = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await back.converted();
		await back.obj.fragment!.ready();
		expect(back.obj.sql.exec('SELECT nid, title FROM node ORDER BY nid').toArray()).toEqual([
			{ nid: 1, title: 't1' },
			{ nid: 2, title: 't2' },
			{ nid: 3, title: 't3' }
		]);
	});

	it('imports a stray packed-side table into an existing store, then drops it natively', async () => {
		const db = new DatabaseSync(':memory:');
		const first = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await first.obj.fragment!.ready();
		first.obj.execSql('CREATE TABLE kept (k INTEGER PRIMARY KEY, v TEXT)');
		first.obj.execSql("INSERT INTO kept VALUES (1, 'a')");
		first.obj.fragment!.flush();
		db.exec(
			"CREATE TABLE stray (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO stray VALUES (1, 'x'), (2, 'y')"
		);

		const next = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await next.converted();
		await next.obj.fragment!.ready();
		expect(next.obj.fragment!.stats().conversionError).toBeNull();
		expect(tableNames(db)).not.toContain('stray');
		expect(next.obj.execSql('SELECT id, v FROM stray ORDER BY id').rows).toEqual([
			{ id: 1, v: 'x' },
			{ id: 2, v: 'y' }
		]);
		expect(next.obj.execSql('SELECT k, v FROM kept').rows).toEqual([{ k: 1, v: 'a' }]);
	});

	it('refuses an import when a name exists on both sides, names it, and drops nothing', async () => {
		const db = new DatabaseSync(':memory:');
		const first = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await first.obj.fragment!.ready();
		first.obj.execSql('CREATE TABLE kept (k INTEGER PRIMARY KEY, v TEXT)');
		first.obj.execSql("INSERT INTO kept VALUES (1, 'a')");
		first.obj.fragment!.flush();
		db.exec(
			"CREATE TABLE kept (k INTEGER PRIMARY KEY, v TEXT); INSERT INTO kept VALUES (9, 'native')"
		);

		const next = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await next.converted();
		await next.obj.fragment!.ready();
		expect(next.obj.fragment!.stats().conversionError).toMatch(/kept/);
		expect(db.prepare('SELECT k, v FROM kept').all()).toEqual([{ k: 9, v: 'native' }]);
		expect(tableNames(db)).toContain('__ddb_meta');
	});

	it('blocks forward when a trigger on a packed table writes a native table, and names it', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		db.exec('CREATE TABLE cfw_mark (writes INTEGER)');
		db.exec('INSERT INTO cfw_mark VALUES (0)');
		db.exec(
			'CREATE TRIGGER node_ins AFTER INSERT ON node BEGIN UPDATE cfw_mark SET writes = writes + 1; END'
		);
		db.exec("INSERT INTO node VALUES (1, 'a')");

		const site = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await site.converted();
		await site.obj.fragment!.ready();
		expect(site.obj.fragment!.stats().conversionError).toMatch('node_ins');
		expect(tableNames(db)).toContain('node');
		// the seed insert ran the trigger once before the conversion
		site.obj.sql.exec("INSERT INTO node VALUES (2, 'b')");
		expect(db.prepare('SELECT writes FROM cfw_mark').get()).toEqual({ writes: 2 });
		expect(db.prepare('SELECT count(*) AS c FROM node').get()).toEqual({ c: 2 });
	});

	it.each([
		[
			'a trigger on a native table that writes a packed table',
			"CREATE TRIGGER q_ins AFTER INSERT ON cfw_q BEGIN INSERT INTO node (title) VALUES ('t'); END",
			'q_ins'
		],
		['a native view over a packed table', 'CREATE VIEW cfw_v AS SELECT nid FROM node', 'cfw_v']
	])('blocks forward for %s and names it', async (_, ddl, name) => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		db.exec('CREATE TABLE cfw_q (x)');
		db.exec(ddl);

		const site = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await site.converted();
		await site.obj.fragment!.ready();
		expect(site.obj.fragment!.stats().conversionError).toMatch(name);
		expect(tableNames(db)).toContain('node');
	});

	it('keeps a counting wrapper installed before a reverse completes', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		db.exec("INSERT INTO node VALUES (1, 'a')");
		const fwd = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await fwd.obj.fragment!.ready();

		const off = converting(db, {});
		const wrapper = counting(off.obj);
		await off.converted();
		expect(off.obj.fragment).toBeUndefined();
		off.obj.sql.exec("INSERT INTO node VALUES (2, 'b')");
		expect(wrapper.rows).toBe(1);
	});

	it('a reverse that cannot convert a table writes no rows on any start', async () => {
		const db = new DatabaseSync(':memory:');
		const on = converting(db, { DURABLEDB_FRAGMENT: '1' });
		await on.obj.fragment!.ready();
		on.obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		for (let i = 1; i <= 400; i++)
			on.obj.execSql('INSERT INTO node (title) VALUES (?)', [`r${i}`]);
		const cols = Array.from({ length: 120 }, (_, i) => `c${i} INTEGER`).join(', ');
		on.obj.execSql(`CREATE TABLE wide (${cols})`);
		on.obj.fragment!.flush();

		for (let start = 0; start < 2; start++) {
			const off = converting(db, {});
			await off.converted();
			expect(off.obj.fragment!.stats().conversionError).toMatch('wide');
			expect(off.sql.writes).toBe(0);
		}
		expect(tableNames(db)).not.toContain('node');
		expect(tableNames(db)).toContain('__ddb_meta');
	});

	it('copies a table to the packed side in bounded row chunks', async () => {
		const db = new DatabaseSync(':memory:');
		bigTable(db, 3000, 1000);
		const sql = new LogSql(db);
		const site = converting(db, { DURABLEDB_FRAGMENT: '1' }, sql);
		await site.converted();
		await site.obj.fragment!.ready();

		const limits = sql.log
			.filter((s) => s.sql.includes('FROM "big"') && s.sql.includes('LIMIT'))
			.map((s) => Number(s.args.at(-1)));
		expect(limits.length).toBeGreaterThanOrEqual(6);
		expect(Math.max(...limits)).toBeLessThanOrEqual(500);
		expect(site.obj.execSql('SELECT count(*) AS n FROM big').rows).toEqual([{ n: 3000 }]);
	});

	it('shrinks the chunk when rows are large', async () => {
		const db = new DatabaseSync(':memory:');
		bigTable(db, 40, 100000);
		const sql = new LogSql(db);
		const site = converting(db, { DURABLEDB_FRAGMENT: '1' }, sql);
		await site.converted();
		await site.obj.fragment!.ready();

		const limits = sql.log
			.filter((s) => s.sql.includes('FROM "big"') && s.sql.includes('LIMIT'))
			.map((s) => Number(s.args.at(-1)));
		expect(limits.length).toBeGreaterThanOrEqual(3);
		expect(limits.slice(1).every((n) => n <= 10)).toBe(true);
	});

	it('a retry after a failed native transaction dumps again into the same key', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		db.exec("INSERT INTO node VALUES (1, 'a'), (2, 'b')");
		const bucket = snapshotBucket();
		const sql = new LogSql(db);
		sql.failOnce = /^DROP TABLE/;
		const env = { DURABLEDB_FRAGMENT: '1', DURABLEDB_SNAPSHOT: bucket as unknown as R2Bucket };
		const failed = converting(db, env, sql);
		await failed.converted();
		expect(failed.obj.fragment!.stats().conversionError).toMatch('injected fault');
		expect(bucket.puts).toHaveLength(1);

		const retry = converting(db, env);
		await retry.converted();
		await retry.obj.fragment!.ready();
		expect(retry.obj.fragment!.stats().conversionError).toBeNull();
		expect(bucket.puts).toHaveLength(2);
		expect(bucket.puts[0]!.key).toBe(bucket.puts[1]!.key);
		const recorded = db.prepare("SELECT v FROM __ddb_meta WHERE k = 'snapshot'").get();
		expect(String(recorded?.v)).toBe(bucket.puts[1]!.key);
	});

	it('builds the shadow mirror in bounded row chunks', async () => {
		const db = new DatabaseSync(':memory:');
		bigTable(db, 3000, 1000);
		const sql = new LogSql(db);
		const storage = Object.assign(new NativeStorage(db), { sql });
		const ctx = { id: { toString: () => 'obj-1' }, storage };
		const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher,
			DURABLEDB_FRAGMENT: 'shadow'
		});
		await obj.fragment!.ready();
		expect(obj.sql.exec('SELECT count(*) AS n FROM big').toArray()).toEqual([{ n: 3000 }]);

		const limits = sql.log
			.filter((s) => s.sql.includes('FROM "big"') && s.sql.includes('LIMIT'))
			.map((s) => Number(s.args.at(-1)));
		expect(limits.length).toBeGreaterThanOrEqual(6);
		expect(Math.max(...limits)).toBeLessThanOrEqual(500);
	});
});

describe('copies and counters as native answers them', () => {
	const rowsOf = (obj: SiteDurableObject, sql: string) => obj.sql.exec(sql).toArray();

	// the same statements on a native-only object, for the facade to match
	async function nativeSite() {
		const storage = new NativeStorage(new DatabaseSync(':memory:'));
		const obj = new SiteDurableObject({ storage } as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher
		});
		await obj.fragment?.ready();
		return obj;
	}

	it('a copy that fails part way leaves nothing inside a frame, as native does', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE src (id INTEGER PRIMARY KEY, v TEXT)');
		obj.sql.exec('CREATE TABLE cfw_dst (id INTEGER PRIMARY KEY, v TEXT)');
		for (let i = 1; i <= 300; i++) obj.sql.exec('INSERT INTO src VALUES (?, ?)', i, `v${i}`);
		obj.sql.exec("INSERT INTO cfw_dst VALUES (300, 'x')");
		await settle();
		let threw = false;
		obj.ctx.storage.transactionSync(() => {
			try {
				obj.sql.exec('INSERT INTO cfw_dst SELECT id, v FROM src');
			} catch {
				threw = true;
			}
		});
		expect(threw).toBe(true);
		expect(rowsOf(obj, 'SELECT id FROM cfw_dst')).toEqual([{ id: 300 }]);
	});

	it('a copy into the packed side that fails part way leaves nothing inside a frame', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE cfw_src (id INTEGER PRIMARY KEY, v TEXT)');
		obj.sql.exec('CREATE TABLE dst (id INTEGER PRIMARY KEY, v TEXT)');
		for (let i = 1; i <= 300; i++)
			obj.sql.exec('INSERT INTO cfw_src VALUES (?, ?)', i, `v${i}`);
		obj.sql.exec("INSERT INTO dst VALUES (300, 'x')");
		await settle();
		let threw = false;
		obj.ctx.storage.transactionSync(() => {
			try {
				obj.sql.exec('INSERT INTO dst SELECT id, v FROM cfw_src');
			} catch {
				threw = true;
			}
		});
		expect(threw).toBe(true);
		expect(rowsOf(obj, 'SELECT id FROM dst')).toEqual([{ id: 300 }]);
	});

	it('a CREATE TABLE AS copy that fails leaves the existing table alone inside a frame', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE cfw_src (id INTEGER PRIMARY KEY, v TEXT)');
		obj.sql.exec("INSERT INTO cfw_src VALUES (1, 'a'), (2, 'b')");
		obj.sql.exec('CREATE TABLE dst (id INTEGER, v TEXT)');
		obj.sql.exec("INSERT INTO dst VALUES (9, 'keep')");
		await settle();
		let threw = false;
		obj.ctx.storage.transactionSync(() => {
			try {
				obj.sql.exec('CREATE TABLE dst AS SELECT id, v FROM cfw_src');
			} catch {
				threw = true;
			}
		});
		expect(threw).toBe(true);
		expect(rowsOf(obj, 'SELECT id, v FROM dst')).toEqual([{ id: 9, v: 'keep' }]);
	});

	it('wide integers and every storage class survive a copy in both directions', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE p (id INTEGER PRIMARY KEY, b BLOB, s TEXT, r, i)');
		obj.sql.exec("INSERT INTO p VALUES (1, x'', '', 2.0, 3)");
		obj.sql.exec("INSERT INTO p VALUES (2, x'00ff', 'a', 2.5, 9007199254740993)");
		obj.sql.exec('CREATE TABLE cfw_n (id INTEGER PRIMARY KEY, b BLOB, s TEXT, r, i)');
		obj.sql.exec('INSERT INTO cfw_n SELECT id, b, s, r, i FROM p');
		obj.sql.exec('CREATE TABLE p2 (id INTEGER PRIMARY KEY, b BLOB, s TEXT, r, i)');
		obj.sql.exec('INSERT INTO p2 SELECT id, b, s, r, i FROM cfw_n');
		const shape = (t: string) =>
			rowsOf(
				obj,
				`SELECT id, typeof(b) AS tb, length(b) AS lb, typeof(s) AS ts, typeof(r) AS tr, ` +
					`typeof(i) AS ti, CAST(i AS TEXT) AS it, CAST(r AS TEXT) AS rt FROM ${t} ORDER BY id`
			);
		expect(shape('p')[1]).toEqual({
			id: 2,
			tb: 'blob',
			lb: 2,
			ts: 'text',
			tr: 'real',
			ti: 'integer',
			it: '9007199254740993',
			rt: '2.5'
		});
		expect(shape('cfw_n')).toEqual(shape('p'));
		expect(shape('p2')).toEqual(shape('p'));
	});

	it('changes() and last_insert_rowid() match a native-only object step by step', async () => {
		const script: { sql: string; txn?: boolean }[] = [
			{ sql: 'CREATE TABLE src (id INTEGER PRIMARY KEY, v TEXT)' },
			{ sql: 'CREATE TABLE cfw_dst (id INTEGER PRIMARY KEY, v TEXT)' },
			{ sql: "INSERT INTO src VALUES (1, 'a'), (2, 'b'), (3, 'c')" },
			{ sql: 'INSERT INTO cfw_dst SELECT id, v FROM src' },
			{ sql: 'INSERT INTO cfw_dst SELECT id + 2, v FROM src' },
			{ sql: "INSERT INTO src VALUES (7, 'g')" },
			{ sql: "UPDATE cfw_dst SET v = 'z' WHERE id = 1" },
			{ sql: 'DELETE FROM src WHERE id = 99' },
			{ sql: "INSERT INTO src VALUES (1, 'dup')" },
			{ sql: "INSERT INTO cfw_dst VALUES (10, 't')", txn: true }
		];
		const native = await nativeSite();
		const packed = (await packedSite(new DatabaseSync(':memory:'))).obj;
		const reads = (obj: SiteDurableObject) => {
			const out: unknown[] = [];
			for (const step of script) {
				try {
					if (step.txn) obj.ctx.storage.transactionSync(() => obj.sql.exec(step.sql));
					else obj.sql.exec(step.sql);
					out.push('ok');
				} catch {
					// the facade's error class differs from node's; the outcome is what matters here
					out.push('threw');
				}
				out.push(rowsOf(obj, 'SELECT changes() AS c, last_insert_rowid() AS r'));
			}
			return out;
		};
		expect(reads(packed)).toEqual(reads(native));
	});
});

describe('route: pack list', () => {
	const withPack = (pack: string | undefined, packed: string[] = []): RouteContext => ({
		...ctx(packed),
		pack: parsePackList(pack)
	});

	it('leaves every host table native when the list is unset or blank', () => {
		expect(parsePackList(undefined)).toEqual({ exact: new Set(), prefixes: [] });
		expect(parsePackList('  ')).toEqual({ exact: new Set(), prefixes: [] });
		expect(route('SELECT * FROM cfw_page', withPack(undefined))).toBe('native');
	});

	it('trims entries, skips empty ones and ignores case', () => {
		const pack = withPack(' cfw_page , ,CFW_Log ');
		expect(route('SELECT * FROM cfw_page', pack)).toBe('packed');
		expect(route('SELECT * FROM cfw_log', pack)).toBe('packed');
		expect(route('SELECT * FROM cfw_cache', pack)).toBe('native');
	});

	it('packs every name under a prefix pattern and nothing that only resembles it', () => {
		const pack = withPack('cfw_fill_*');
		expect(route('SELECT * FROM cfw_fill_queue', pack)).toBe('packed');
		expect(route('SELECT * FROM cfw_fill', pack)).toBe('native');
		expect(route('SELECT * FROM cfw_fillx', pack)).toBe('native');
	});

	it('routes a native statement joining a listed host table and a Drupal table packed', () => {
		const pack = withPack('cfw_page', ['orders']);
		expect(route('SELECT o.id FROM cfw_page p JOIN orders o ON o.id = p.id', pack)).toBe(
			'packed'
		);
	});

	it('refuses a statement joining a listed host table with an unlisted host table', () => {
		const run = () =>
			route('SELECT * FROM cfw_page p JOIN cfw_cache c ON c.id = p.id', withPack('cfw_page'));
		expect(run).toThrow(MixedEngineError);
		expect(run).toThrow(/cfw_cache/);
	});

	it('creates a listed host table on the packed side', () => {
		expect(route('CREATE TABLE cfw_page (id INTEGER)', withPack('cfw_page'))).toBe('packed');
		expect(route('CREATE TABLE cfw_cache (k TEXT)', withPack('cfw_page'))).toBe('native');
	});

	it('never routes a __ddb_ table packed, whatever the list says', () => {
		expect(route('SELECT * FROM __ddb_meta', withPack('cfw_*'))).toBe('native');
		expect(sideOf('__ddb_meta', withPack('cfw_*'))).toBe('native');
	});

	it('keeps a packed host table packed until it moves back, even when the list drops it', () => {
		const unlisted = withPack(undefined, ['cfw_page']);
		expect(route('SELECT * FROM cfw_page', unlisted)).toBe('packed');
		expect(sideOf('cfw_page', unlisted)).toBe('packed');
	});

	it('reports listed names as packed and other host names as native', () => {
		const pack = withPack('cfw_page,cfw_fill_*');
		expect(sideOf('cfw_page', pack)).toBe('packed');
		expect(sideOf('cfw_fill_queue', pack)).toBe('packed');
		expect(sideOf('cfw_cache', pack)).toBe('native');
	});

	it('refuses a list that names __ddb_ tables or a pattern that would cover them', () => {
		for (const raw of ['__ddb_*', 'cfw_page,__ddb_meta', '__DDB_META', '__*', '_*']) {
			expect(() => parsePackList(raw), raw).toThrow(PackListError);
		}
	});

	it('refuses a malformed pattern', () => {
		for (const raw of ['*', 'cfw*x', 'cfw_**', 'cfw_*_x', 'cfw page', 'cfw-page']) {
			expect(() => parsePackList(raw), raw).toThrow(PackListError);
		}
	});

	it('names the refusal as a RangeError', () => {
		expect(() => parsePackList('*')).toThrow(RangeError);
	});
});

describe('bounded staging: spill, telemetry and chunked copies', () => {
	const MIB = 1 << 20;
	const BUDGET = {
		pageSize: 4096,
		fragPages: 4,
		ringSlots: 512,
		segmentCap: 16384,
		stageBytes: 16384
	};
	const pageOf = (n: number) => new Uint8Array(4096).fill(n);
	const BLOB = 'y'.repeat(65536);
	const rowsOf = (obj: SiteDurableObject, sql: string) => obj.sql.exec(sql).toArray();

	it('spills in a transaction and keeps the committed image until the flush', () => {
		let inTx = false;
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, { ...BUDGET, inTransaction: () => inTx });
		store.open();
		for (let p = 0; p < 4; p++) store.write(p, pageOf(p + 1));
		store.flush();

		inTx = true;
		for (let p = 0; p < 12; p++) store.write(p, pageOf(p + 20));
		expect(store.stats().spills).toBeGreaterThan(0);
		expect(store.stagedBytes()).toBeLessThanOrEqual(BUDGET.stageBytes + 4096);
		for (let p = 0; p < 12; p++) expect(store.read(p)).toEqual(pageOf(p + 20));

		// a reopen without the commit flush is the crash case: the pre-transaction image
		const crashed = new PageStore(sql, BUDGET);
		crashed.open();
		expect(crashed.size()).toBe(4 * 4096);
		for (let p = 0; p < 4; p++) expect(crashed.read(p)).toEqual(pageOf(p + 1));

		inTx = false;
		store.flush();
		const after = new PageStore(sql, BUDGET);
		after.open();
		for (let p = 0; p < 12; p++) expect(after.read(p)).toEqual(pageOf(p + 20));
	});

	it('a spill that the native transaction rolls back leaves the pre-transaction image', () => {
		let inTx = false;
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, { ...BUDGET, inTransaction: () => inTx });
		store.open();
		for (let p = 0; p < 4; p++) store.write(p, pageOf(p + 1));
		store.flush();

		inTx = true;
		sql.exec('BEGIN');
		for (let p = 0; p < 12; p++) store.write(p, pageOf(p + 20));
		expect(store.stats().spills).toBeGreaterThan(0);
		sql.exec('ROLLBACK');
		inTx = false;

		const fresh = new PageStore(sql, BUDGET);
		fresh.open();
		expect(fresh.size()).toBe(4 * 4096);
		for (let p = 0; p < 4; p++) expect(fresh.read(p)).toEqual(pageOf(p + 1));
		expect(fresh.read(4)).toEqual(new Uint8Array(4096));
	});

	it('keeps staged bytes within the budget plus one page through a 3 MiB write stream', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		const store = new PageStore(sql, { ...BUDGET, inTransaction: () => true });
		store.open();
		let peak = 0;
		for (let p = 0; p < 768; p++) {
			store.write(p, pageOf((p % 250) + 1));
			peak = Math.max(peak, store.stagedBytes());
		}
		const stats = store.stats();
		expect(peak).toBeLessThanOrEqual(BUDGET.stageBytes + 4096);
		expect(stats.stagedPeakBytes).toBeLessThanOrEqual(BUDGET.stageBytes + 4096);
		expect(stats.stagedPeakBytes).toBeGreaterThanOrEqual(peak);
		expect(stats.spills).toBeGreaterThan(100);
		expect(stats.flushBytesPeak).toBeGreaterThan(0);

		store.flush();
		const fresh = new PageStore(sql, BUDGET);
		fresh.open();
		for (let p = 0; p < 768; p++) expect(fresh.read(p)).toEqual(pageOf((p % 250) + 1));
	});

	it('matches an oracle over 100 seeds of spills, rollbacks and commits', () => {
		const FUZZ = {
			pageSize: PS,
			fragPages: 4,
			ringSlots: 16,
			segmentCap: 1024,
			cacheBytes: 1024,
			stageBytes: 1024
		};
		let spills = 0;
		let commits = 0;
		let rollbacks = 0;
		for (let seed = 1; seed <= 100; seed++) {
			const rnd = prng(seed);
			const sql = new NodeSql(new DatabaseSync(':memory:'));
			let inTx = false;
			const open = () => {
				const fresh = new PageStore(sql, { ...FUZZ, inTransaction: () => inTx });
				fresh.open();
				return fresh;
			};
			let store = open();
			let base = empty();
			for (let e = 0; e < 12; e++) {
				const work = clone(base);
				if (rnd() < 0.5) {
					edit(store, work, rnd, 1 + Math.floor(rnd() * 8));
					store.flush();
					base = work;
					commits++;
				} else {
					sql.exec('BEGIN');
					inTx = true;
					let ok = true;
					try {
						edit(store, work, rnd, 10 + Math.floor(rnd() * 40));
						if (rnd() < 0.3) throw new Error('abort');
						store.flush();
					} catch {
						ok = false;
					}
					inTx = false;
					spills += store.stats().spills;
					if (ok) {
						sql.exec('COMMIT');
						base = work;
						commits++;
					} else {
						sql.exec('ROLLBACK');
						rollbacks++;
						store = open();
					}
				}
				expectImage(open(), base);
			}
		}
		expect(spills).toBeGreaterThan(0);
		expect(commits).toBeGreaterThan(0);
		expect(rollbacks).toBeGreaterThan(0);
	});

	it('a transaction past the default budget commits every row across a reopen', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.sql.exec('CREATE TABLE node (id INTEGER PRIMARY KEY, body TEXT)');
		await settle();
		obj.ctx.storage.transactionSync(() => {
			for (let i = 1; i <= 80; i++) obj.sql.exec('INSERT INTO node VALUES (?, ?)', i, BLOB);
		});

		const stats = obj.fragment!.stats();
		expect(stats.spills).toBeGreaterThan(0);
		expect(stats.stagedPeakBytes).toBeLessThanOrEqual(4 * MIB + 4096);
		expect(stats.flushBytesPeak).toBeGreaterThan(0);
		expect(rowsOf(obj, 'SELECT count(*) AS n FROM node')).toEqual([{ n: 80 }]);

		const again = (await packedSite(db)).obj;
		expect(rowsOf(again, 'SELECT count(*) AS n FROM node')).toEqual([{ n: 80 }]);
		expect(rowsOf(again, 'SELECT length(body) AS l FROM node WHERE id = 80')).toEqual([
			{ l: 65536 }
		]);
	});

	it('a spilled transaction that throws leaves no rows, even after a reopen', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.sql.exec('CREATE TABLE node (id INTEGER PRIMARY KEY, body TEXT)');
		obj.sql.exec("INSERT INTO node VALUES (0, 'kept')");
		await settle();
		expect(() =>
			obj.ctx.storage.transactionSync(() => {
				for (let i = 1; i <= 80; i++) {
					obj.sql.exec('INSERT INTO node VALUES (?, ?)', i, BLOB);
				}
				throw new Error('abort');
			})
		).toThrow('abort');
		expect(rowsOf(obj, 'SELECT count(*) AS n FROM node')).toEqual([{ n: 1 }]);
		const again = (await packedSite(db)).obj;
		expect(rowsOf(again, 'SELECT count(*) AS n FROM node')).toEqual([{ n: 1 }]);
	});

	// the longest text a native statement is bound with
	function longestBinding(storage: NativeStorage): { max: number } {
		const spy = { max: 0 };
		const inner = storage.sql.exec.bind(storage.sql);
		storage.sql.exec = (sql: string, ...bindings: unknown[]) => {
			for (const b of bindings)
				if (typeof b === 'string') spy.max = Math.max(spy.max, b.length);
			return inner(sql, ...bindings);
		};
		return spy;
	}

	it('a copy with more than 1 MiB of JSON lands every row, in bounded values', async () => {
		const { obj, storage } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE src (id INTEGER PRIMARY KEY, v TEXT)');
		obj.sql.exec('CREATE TABLE cfw_dst (id INTEGER PRIMARY KEY, v TEXT)');
		const text = 'z'.repeat(1000);
		for (let i = 1; i <= 1500; i++) obj.sql.exec('INSERT INTO src VALUES (?, ?)', i, text);
		await settle();
		const spy = longestBinding(storage);
		obj.sql.exec('INSERT INTO cfw_dst SELECT id, v FROM src');
		expect(rowsOf(obj, 'SELECT count(*) AS n, sum(length(v)) AS b FROM cfw_dst')).toEqual([
			{ n: 1500, b: 1500000 }
		]);
		expect(spy.max).toBeGreaterThan(0);
		expect(spy.max).toBeLessThanOrEqual(MIB);
	});

	it('a copy that fails in its last chunk leaves the native table unchanged', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE src (id INTEGER PRIMARY KEY, v TEXT)');
		obj.sql.exec('CREATE TABLE cfw_dst (id INTEGER PRIMARY KEY, v TEXT)');
		const text = 'z'.repeat(1000);
		for (let i = 1; i <= 1500; i++) obj.sql.exec('INSERT INTO src VALUES (?, ?)', i, text);
		obj.sql.exec("INSERT INTO cfw_dst VALUES (1500, 'keep')");
		await settle();
		let threw = false;
		obj.ctx.storage.transactionSync(() => {
			try {
				obj.sql.exec('INSERT INTO cfw_dst SELECT id, v FROM src');
			} catch {
				threw = true;
			}
		});
		expect(threw).toBe(true);
		expect(rowsOf(obj, 'SELECT id FROM cfw_dst')).toEqual([{ id: 1500 }]);
	});
});

describe('pack list: wiring', () => {
	const LISTED = { DURABLEDB_PACK: 'cfw_page' };

	/** A site over `db` with the packed flag on; `converted` waits for the pass and the engine. */
	/** NativeSql that throws on the nth statement matching `pattern`, once. */
	class FailAt extends NativeSql {
		seen = 0;

		constructor(
			db: DatabaseSync,
			readonly pattern: RegExp,
			readonly nth: number
		) {
			super(db);
		}

		override exec(sql: string, ...bindings: unknown[]) {
			if (this.pattern.test(sql) && ++this.seen === this.nth)
				throw new Error('injected fault');
			return super.exec(sql, ...bindings);
		}
	}

	function packSite(db: DatabaseSync, env: Partial<SiteEnv> = {}, sql?: NativeSql) {
		const storage = new NativeStorage(db);
		if (sql !== undefined) Object.assign(storage, { sql });
		const run: { pending?: Promise<unknown> } = {};
		const ctx = {
			id: { toString: () => 'obj-1' },
			storage,
			blockConcurrencyWhile: (fn: () => Promise<unknown>) => (run.pending = fn())
		};
		const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher,
			DURABLEDB_FRAGMENT: '1',
			...env
		});
		const converted = async () => {
			await run.pending;
			await obj.fragment?.ready();
		};
		return { obj, converted };
	}

	const rowsOf = (obj: SiteDurableObject) =>
		obj.sql.exec('SELECT id, body FROM cfw_page ORDER BY id').toArray();
	const nativeHostTables = (db: DatabaseSync) =>
		db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
			.all()
			.map((r) => String(r.name))
			.filter((name) => name.startsWith('cfw_'));

	it('creates a listed table packed and reads it back after a reopen', async () => {
		const db = new DatabaseSync(':memory:');
		const first = packSite(db, LISTED);
		await first.converted();
		first.obj.sql.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		first.obj.sql.exec("INSERT INTO cfw_page (body) VALUES ('a'), ('b')");
		await settle();

		expect(nativeHostTables(db)).toEqual([]);
		const second = packSite(db, LISTED);
		await second.converted();
		expect(rowsOf(second.obj)).toEqual([
			{ id: 1, body: 'a' },
			{ id: 2, body: 'b' }
		]);
	});

	it('imports a listed table that exists natively, with its rows, index and trigger', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		db.exec("INSERT INTO cfw_page (body) VALUES ('a'), ('b')");
		db.exec('CREATE INDEX cfw_page_body ON cfw_page (body)');
		db.exec(
			'CREATE TRIGGER cfw_page_ins AFTER INSERT ON cfw_page BEGIN ' +
				'UPDATE cfw_page SET body = upper(new.body) WHERE id = new.id; END'
		);
		const { obj, converted } = packSite(db, LISTED);
		await converted();

		expect(nativeHostTables(db)).toEqual([]);
		expect(rowsOf(obj)).toEqual([
			{ id: 1, body: 'a' },
			{ id: 2, body: 'b' }
		]);
		obj.sql.exec("INSERT INTO cfw_page (body) VALUES ('c')");
		expect(rowsOf(obj).at(-1)).toEqual({ id: 3, body: 'C' });
		const objects = obj.sql
			.exec("SELECT name FROM sqlite_master WHERE type IN ('index', 'trigger')")
			.toArray()
			.map((r) => String(r.name));
		expect(objects).toEqual(expect.arrayContaining(['cfw_page_body', 'cfw_page_ins']));
	});

	it('moves an unlisted table back to native with its rows and index', async () => {
		const db = new DatabaseSync(':memory:');
		const first = packSite(db, LISTED);
		await first.converted();
		first.obj.sql.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		first.obj.sql.exec('CREATE INDEX cfw_page_body ON cfw_page (body)');
		first.obj.sql.exec("INSERT INTO cfw_page (body) VALUES ('a'), ('b')");
		const before = rowsOf(first.obj);
		await settle();

		const second = packSite(db);
		await second.converted();
		expect(second.obj.fragment?.stats().conversionError).toBeNull();
		expect(db.prepare('SELECT id, body FROM cfw_page ORDER BY id').all()).toEqual(before);
		const index =
			"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'cfw_page_body'";
		expect(db.prepare(index).all()).toHaveLength(1);
		expect(second.obj.sql.exec('SELECT count(*) AS n FROM cfw_page').toArray()).toEqual([
			{ n: 2 }
		]);

		// the store dropped its copy, so listing the table again imports it without a clash
		await settle();
		const third = packSite(db, LISTED);
		await third.converted();
		expect(third.obj.fragment!.stats().conversionError).toBeNull();
		expect(rowsOf(third.obj)).toEqual(before);
	});

	it('resumes an unlist that failed between batches, and keeps every row', async () => {
		const db = new DatabaseSync(':memory:');
		const first = packSite(db, LISTED);
		await first.converted();
		first.obj.sql.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		for (let i = 1; i <= 1200; i++) {
			first.obj.sql.exec('INSERT INTO cfw_page (body) VALUES (?)', `row ${i}`);
		}
		await settle();

		const crashed = packSite(db, {}, new FailAt(db, /^INSERT INTO "cfw_page"/, 5));
		await crashed.converted();
		expect(crashed.obj.fragment!.stats().conversionError).toContain('injected fault');
		const copied = db.prepare('SELECT count(*) AS n FROM cfw_page').get() as { n: number };
		expect(copied.n).toBeGreaterThan(0);
		expect(copied.n).toBeLessThan(1200);

		const resumed = packSite(db);
		await resumed.converted();
		expect(resumed.obj.fragment!.stats().conversionError).toBeNull();
		const want = Array.from({ length: 1200 }, (_, i) => ({ id: i + 1, body: `row ${i + 1}` }));
		expect(db.prepare('SELECT id, body FROM cfw_page ORDER BY id').all()).toEqual(want);
	});

	it('names a table that exists on both sides and moves nothing', async () => {
		const db = new DatabaseSync(':memory:');
		const first = packSite(db, LISTED);
		await first.converted();
		first.obj.sql.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		first.obj.sql.exec("INSERT INTO cfw_page (body) VALUES ('a')");
		await settle();
		db.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');

		const second = packSite(db);
		await second.converted();
		expect(second.obj.fragment!.stats().conversionError).toMatch(/cfw_page.*nothing was moved/);
		expect(db.prepare('SELECT count(*) AS n FROM cfw_page').get()).toEqual({ n: 0 });
		expect(second.obj.sql.exec('SELECT count(*) AS n FROM cfw_page').one()).toEqual({ n: 1 });
	});

	it('names a listed table that the packed store already holds and moves nothing', async () => {
		const db = new DatabaseSync(':memory:');
		const first = packSite(db, LISTED);
		await first.converted();
		first.obj.sql.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		first.obj.sql.exec("INSERT INTO cfw_page (body) VALUES ('a')");
		await settle();
		db.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		db.exec("INSERT INTO cfw_page (body) VALUES ('z')");

		const second = packSite(db, LISTED);
		await second.converted();
		expect(second.obj.fragment!.stats().conversionError).toMatch(
			/cfw_page.*already in the packed store/
		);
		expect(db.prepare('SELECT count(*) AS n FROM cfw_page').get()).toEqual({ n: 1 });
	});

	it('leaves host tables native and the engine idle when the list is unset', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE cfw_page (id INTEGER PRIMARY KEY, body TEXT)');
		db.exec("INSERT INTO cfw_page (body) VALUES ('a')");
		const { obj, converted } = packSite(db);
		await converted();

		obj.sql.exec("INSERT INTO cfw_page (body) VALUES ('b')");
		expect(obj.sql.exec('SELECT count(*) AS n FROM cfw_page').toArray()).toEqual([{ n: 2 }]);
		expect(obj.fragment!.stats().engineStarted).toBe(false);
		expect(db.prepare('SELECT count(*) AS n FROM cfw_page').get()).toEqual({ n: 2 });
	});

	it('refuses a malformed list when the site is constructed', () => {
		const db = new DatabaseSync(':memory:');
		expect(() => packSite(db, { DURABLEDB_PACK: 'cfw_page,__ddb_meta' })).toThrow(
			PackListError
		);
	});

	it('reports the effective list on /__stats', async () => {
		const { obj, converted } = packSite(new DatabaseSync(':memory:'), {
			DURABLEDB_PACK: 'cfw_page, cfw_fill_*'
		});
		await converted();
		const body = (await (await obj.fetch(new Request('https://do.test/__stats'))).json()) as {
			fragment: { pack: string[] };
		};
		expect(body.fragment.pack).toEqual(['cfw_fill_*', 'cfw_page']);
	});
});

function joined(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}

describe('snapshot dump and shadow limit', () => {
	const TYPED = `
		CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER, r REAL, s TEXT, b BLOB, z);
		CREATE TABLE w (k TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID;
		CREATE TABLE seqd (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT);
		CREATE TABLE audit (x INTEGER);
		INSERT INTO t VALUES (1, 9007199254740993, 0.1, 'it''s', X'00FF10', 0.5),
			(2, -9223372036854775808, 1e300, NULL, X'', -0.25), (3, 0, 3.0, '', NULL, 3.0);
		INSERT INTO w VALUES ('a', 1), ('b', NULL);
		INSERT INTO seqd (x) VALUES ('p'), ('q'), ('r');
		DELETE FROM seqd;
		CREATE INDEX t_s ON t (s);
		CREATE VIEW tv AS SELECT id, n FROM t;
		CREATE TRIGGER t_audit AFTER INSERT ON t BEGIN INSERT INTO audit VALUES (new.id); END;
	`;

	const dumpOf = async (db: DatabaseSync, partChars?: number) => {
		const parts: Uint8Array[] = [];
		const stats = await streamSnapshot(
			new NativeSql(db) as unknown as SqlStorage,
			'cfw_',
			parsePackList(undefined),
			async (part) => {
				parts.push(part);
			},
			partChars
		);
		return { parts, stats, text: new TextDecoder().decode(joined(parts)) };
	};

	const rowsOf = (db: DatabaseSync, table: string) => {
		const stmt = db.prepare(`SELECT * FROM "${table}"`);
		stmt.setReadBigInts(true);
		return stmt.all();
	};

	const schemaOf = (db: DatabaseSync) =>
		db
			.prepare(
				"SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
			)
			.all();

	it('restores to the same rows, exact integers and reals, sequences, and no trigger fire', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec(TYPED);
		const { parts, text } = await dumpOf(db);
		expect(parts).toHaveLength(1);

		const snap = new DatabaseSync(':memory:');
		snap.exec(text);
		for (const table of ['t', 'w', 'seqd', 'audit']) {
			expect(rowsOf(snap, table)).toEqual(rowsOf(db, table));
		}
		const storageClasses = (db: DatabaseSync) =>
			db
				.prepare(
					'SELECT typeof(n) AS n, typeof(r) AS r, typeof(b) AS b, typeof(z) AS z ' +
						'FROM t ORDER BY id'
				)
				.all();
		expect(storageClasses(snap)).toEqual(storageClasses(db));
		expect(rowsOf(snap, 'audit')).toEqual([]);
		expect(snap.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'seqd'").get()).toEqual({
			seq: 3
		});
		expect(schemaOf(snap)).toEqual(schemaOf(db));
		expect(snap.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
		snap.close();
	});

	it('hands out parts of at least partChars, buffering no more than a part and one batch', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, payload TEXT)');
		db.exec(
			'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 2000) ' +
				"INSERT INTO big (payload) SELECT printf('%0200d', i) FROM c"
		);
		const { parts, stats, text } = await dumpOf(db, 4096);
		expect(parts.length).toBeGreaterThan(1);
		for (const part of parts.slice(0, -1)) expect(part.byteLength).toBeGreaterThanOrEqual(4096);
		expect(stats.bytes).toBe(parts.reduce((n, p) => n + p.byteLength, 0));
		expect(stats.peak).toBeLessThanOrEqual(4096 + stats.largest);

		const snap = new DatabaseSync(':memory:');
		snap.exec(text);
		expect(snap.prepare('SELECT count(*) AS n FROM big').get()).toEqual({ n: 2000 });
		snap.close();
	});

	it('aborts the multipart upload when a part fails and leaves native untouched', async () => {
		const db = new DatabaseSync(':memory:');
		// 9 MiB of text per row, so each table fills a part on its own
		const nine = "replace(hex(zeroblob(4718592)), '0', 'x')";
		db.exec(
			`CREATE TABLE a (id INTEGER PRIMARY KEY, s TEXT); INSERT INTO a (s) SELECT ${nine};`
		);
		db.exec(
			`CREATE TABLE b (id INTEGER PRIMARY KEY, s TEXT); INSERT INTO b (s) SELECT ${nine};`
		);
		const aborted: string[] = [];
		const bucket = {
			createMultipartUpload: async (key: string) => ({
				uploadPart: async (n: number) => {
					if (n === 2) throw new Error('part 2 failed');
					return { partNumber: n, etag: `e${n}` };
				},
				complete: async () => {
					throw new Error('complete must not run after a failed part');
				},
				abort: async () => {
					aborted.push(key);
				}
			})
		};
		const run: { pending?: Promise<unknown> } = {};
		const ctx = {
			id: { toString: () => 'obj-1' },
			storage: new NativeStorage(db),
			blockConcurrencyWhile: (fn: () => Promise<unknown>) => (run.pending = fn())
		};
		const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher,
			DURABLEDB_FRAGMENT: '1',
			DURABLEDB_SNAPSHOT: bucket as unknown as R2Bucket
		});
		await run.pending;
		await obj.fragment!.ready();

		expect(obj.fragment!.stats().conversionError).toMatch('part 2 failed');
		expect(aborted).toHaveLength(1);
		expect(schemaOf(db).map((r) => r.name)).toEqual(['a', 'b']);
		expect(db.prepare('SELECT length(s) AS n FROM a').get()).toEqual({ n: 9437184 });
	});

	const SNAPSHOT_KEY = 'durabledb/obj-1/forward-2.sql';

	// keeps completed objects only; `failing.next` uploads fail at their first part and are aborted
	function objectStore() {
		const objects = new Map<string, Uint8Array>();
		const aborted: string[] = [];
		const failing = { next: 0 };
		return {
			objects,
			aborted,
			failing,
			createMultipartUpload: async (key: string) => {
				const fails = failing.next > 0;
				if (fails) failing.next -= 1;
				const parts: Uint8Array[] = [];
				return {
					uploadPart: async (n: number, bytes: Uint8Array) => {
						if (fails) throw new Error('part failed');
						parts[n - 1] = bytes.slice();
						return { partNumber: n, etag: `e${n}` };
					},
					complete: async () => {
						const body = joined(parts);
						objects.set(key, body);
						return { size: body.byteLength };
					},
					abort: async () => {
						aborted.push(key);
					}
				};
			}
		};
	}

	const decoded = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

	async function convertOver(db: DatabaseSync, bucket: ReturnType<typeof objectStore>) {
		const run: { pending?: Promise<unknown> } = {};
		const ctx = {
			id: { toString: () => 'obj-1' },
			storage: new NativeStorage(db),
			blockConcurrencyWhile: (fn: () => Promise<unknown>) => (run.pending = fn())
		};
		const obj = new SiteDurableObject(ctx as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher,
			DURABLEDB_FRAGMENT: '1',
			DURABLEDB_SNAPSHOT: bucket as unknown as R2Bucket
		});
		await run.pending;
		await obj.fragment!.ready();
		return obj;
	}

	it('two failed attempts then a success leave exactly one object', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec(TYPED);
		const expected = (await dumpOf(db)).text;
		const before = schemaOf(db);
		const bucket = objectStore();
		bucket.failing.next = 2;

		for (let attempt = 0; attempt < 2; attempt++) {
			const obj = await convertOver(db, bucket);
			expect(obj.fragment!.stats().conversionError).toMatch('part failed');
			expect(schemaOf(db)).toEqual(before);
		}
		expect(bucket.objects.size).toBe(0);

		const ok = await convertOver(db, bucket);
		expect(ok.fragment!.stats().conversionError).toBeNull();
		expect([...bucket.objects.keys()]).toEqual([SNAPSHOT_KEY]);
		expect(bucket.aborted).toEqual([SNAPSHOT_KEY, SNAPSHOT_KEY]);
		expect(decoded(bucket.objects.get(SNAPSHOT_KEY))).toBe(expected);
	});

	it('a later attempt that aborts leaves the object a completed attempt stored', async () => {
		const bucket = objectStore();
		const first = new DatabaseSync(':memory:');
		first.exec(TYPED);
		const firstText = (await dumpOf(first)).text;
		expect((await convertOver(first, bucket)).fragment!.stats().conversionError).toBeNull();
		expect(decoded(bucket.objects.get(SNAPSHOT_KEY))).toBe(firstText);

		const second = new DatabaseSync(':memory:');
		second.exec(TYPED);
		second.exec("INSERT INTO w VALUES ('z', 2)");
		const secondText = (await dumpOf(second)).text;
		bucket.failing.next = 1;
		const aborted = await convertOver(second, bucket);
		expect(aborted.fragment!.stats().conversionError).toMatch('part failed');
		expect(bucket.aborted).toEqual([SNAPSHOT_KEY]);
		expect(decoded(bucket.objects.get(SNAPSHOT_KEY))).toBe(firstText);

		expect((await convertOver(second, bucket)).fragment!.stats().conversionError).toBeNull();
		expect([...bucket.objects.keys()]).toEqual([SNAPSHOT_KEY]);
		expect(decoded(bucket.objects.get(SNAPSHOT_KEY))).toBe(secondText);
	});

	// a runtime over `db` in shadow mode, which the packed-side statements reach
	const shadowRuntime = (db: DatabaseSync, opts: { shadowMaxBytes?: number } = {}) =>
		new FragmentRuntime(
			new NativeSql(db) as unknown as SqlStorage,
			new NativeStorage(db) as unknown as DurableObjectStorage,
			{
				nativePrefix: 'cfw_',
				pack: parsePackList(undefined),
				id: { toString: () => 'obj-1' } as unknown as DurableObjectId,
				outer: () => new NativeSql(db),
				shadow: true,
				...opts
			}
		);

	it('disables the shadow mirror above 32 MiB and native keeps answering', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, b BLOB)');
		db.exec(
			'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 33) ' +
				'INSERT INTO big (b) SELECT zeroblob(1048576) FROM c'
		);
		const runtime = shadowRuntime(db);
		await runtime.ready();
		expect(runtime.facade.exec('SELECT count(*) AS n FROM big').toArray()).toEqual([{ n: 33 }]);
		expect(runtime.stats().engineStarted).toBe(false);
		expect(runtime.stats().shadow!.disabled).toMatch(
			/^ShadowLimitError: database 3[3-9]\.\d MiB exceeds the 32\.0 MiB shadow limit$/
		);
	});

	it('keeps the mirror at the limit and disables it one byte over', async () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, payload TEXT)');
		db.exec(
			'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100) ' +
				"INSERT INTO big (payload) SELECT printf('%0100d', i) FROM c"
		);
		const size = new NativeSql(db).databaseSize;

		const atLimit = shadowRuntime(db, { shadowMaxBytes: size });
		await atLimit.ready();
		expect(atLimit.facade.exec('SELECT count(*) AS n FROM big').toArray()).toEqual([
			{ n: 100 }
		]);
		expect(atLimit.stats().shadow!.disabled).toBeNull();
		expect(atLimit.stats().engineStarted).toBe(true);

		const overLimit = shadowRuntime(db, { shadowMaxBytes: size - 1 });
		await overLimit.ready();
		expect(overLimit.facade.exec('SELECT count(*) AS n FROM big').toArray()).toEqual([
			{ n: 100 }
		]);
		expect(overLimit.stats().shadow!.disabled).toContain(ShadowLimitError.name);
		expect(overLimit.stats().engineStarted).toBe(false);
	});
});

const ROWS = 'SELECT id, body FROM t ORDER BY id';
const packedRows = (rt: FragmentRuntime) => rt.facade.exec(ROWS).toArray();

describe('nested savepoints and overflow slots', () => {
	const pageOf = (n: number) => new Uint8Array(4096).fill(n);
	const STORE = {
		pageSize: 4096,
		fragPages: 4,
		ringSlots: 4,
		segmentCap: 16384,
		stageBytes: 16384
	};
	const RUNTIME_STORE = { fragPages: 4, ringSlots: 4, segmentCap: 16384, stageBytes: 16384 };
	const BLOB = 'y'.repeat(65536);
	const rowsOf = (obj: SiteDurableObject, sql: string) => obj.sql.exec(sql).toArray();
	const highestSlot = (sql: NodeSql) =>
		Number(sql.exec('SELECT max(slot) AS m FROM __ddb_log').toArray()[0]!.m);

	it('spills a transaction three times the ring into overflow slots', () => {
		const PAGES = 48;
		const open = (sql: NodeSql, tx: () => boolean) => {
			const store = new PageStore(sql, { ...STORE, inTransaction: tx });
			store.open();
			return store;
		};
		const seed = (store: PageStore) => {
			for (let p = 0; p < 4; p++) store.write(p, pageOf(p + 1));
			store.flush();
		};
		const writeNew = (store: PageStore) => {
			for (let p = 0; p < PAGES; p++) store.write(p, pageOf(p + 100));
		};
		const expectBase = (store: PageStore) => {
			expect(store.size()).toBe(4 * 4096);
			for (let p = 0; p < 4; p++) expect(store.read(p)).toEqual(pageOf(p + 1));
			expect(store.read(4)).toEqual(new Uint8Array(4096));
		};
		const expectNew = (store: PageStore) => {
			expect(store.size()).toBe(PAGES * 4096);
			for (let p = 0; p < PAGES; p++) expect(store.read(p)).toEqual(pageOf(p + 100));
		};

		let tx = false;
		const commit = new NodeSql(new DatabaseSync(':memory:'));
		const committed = open(commit, () => tx);
		seed(committed);
		tx = true;
		writeNew(committed);
		expect(committed.stats().spills).toBeGreaterThan(4);
		expect(highestSlot(commit)).toBeGreaterThanOrEqual(STORE.ringSlots);
		tx = false;
		committed.flush();
		expect(committed.stats().segments).toBeLessThanOrEqual(STORE.ringSlots);
		expectNew(open(commit, () => false));

		let crashTx = false;
		const crash = new NodeSql(new DatabaseSync(':memory:'));
		const crashed = open(crash, () => crashTx);
		seed(crashed);
		crashTx = true;
		writeNew(crashed);
		expect(highestSlot(crash)).toBeGreaterThanOrEqual(STORE.ringSlots);
		expectBase(open(crash, () => false));

		let rbTx = false;
		const rolled = new NodeSql(new DatabaseSync(':memory:'));
		const rollback = open(rolled, () => rbTx);
		seed(rollback);
		rolled.exec('BEGIN');
		rbTx = true;
		writeNew(rollback);
		expect(highestSlot(rolled)).toBeGreaterThanOrEqual(STORE.ringSlots);
		rolled.exec('ROLLBACK');
		rbTx = false;
		expectBase(open(rolled, () => false));
	});

	it('lets the enclosing transaction commit after a nested rollback that spilled', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		obj.sql.exec('CREATE TABLE node (id INTEGER PRIMARY KEY, body TEXT)');
		await settle();
		obj.ctx.storage.transactionSync(() => {
			for (let i = 1; i <= 10; i++)
				obj.sql.exec('INSERT INTO node VALUES (?, ?)', i, 'outer');
			try {
				obj.ctx.storage.transactionSync(() => {
					for (let i = 100; i <= 180; i++)
						obj.sql.exec('INSERT INTO node VALUES (?, ?)', i, BLOB);
					throw new Error('inner');
				});
			} catch (e) {
				if ((e as Error).message !== 'inner') throw e;
			}
			for (let i = 11; i <= 20; i++)
				obj.sql.exec('INSERT INTO node VALUES (?, ?)', i, 'outer');
		});
		expect(obj.fragment!.stats().spills).toBeGreaterThan(0);
		expect(rowsOf(obj, 'SELECT count(*) AS n, max(id) AS m FROM node')).toEqual([
			{ n: 20, m: 20 }
		]);
		const again = (await packedSite(db)).obj;
		expect(rowsOf(again, 'SELECT count(*) AS n, max(id) AS m FROM node')).toEqual([
			{ n: 20, m: 20 }
		]);
	});

	it('restores the store to its mark after a spilled frame rolls back', () => {
		let tx = false;
		const raw = new DatabaseSync(':memory:');
		const sql = new NodeSql(raw);
		const open = () => {
			const store = new PageStore(sql, { ...STORE, inTransaction: () => tx });
			store.open();
			return store;
		};
		const image = (store: PageStore) => ({
			size: store.size(),
			pages: Array.from({ length: 48 }, (_, p) => store.read(p))
		});

		const store = open();
		for (let p = 0; p < 4; p++) store.write(p, pageOf(p + 1));
		store.flush();
		raw.exec('BEGIN');
		tx = true;
		for (let p = 4; p < 12; p++) store.write(p, pageOf(p + 50));
		store.write(0, pageOf(90));
		const spilledBefore = store.stats().spills;
		expect(spilledBefore).toBeGreaterThan(0);
		expect(store.dirty()).toBeGreaterThan(0);
		const want = image(store);

		const mark = store.mark();
		raw.exec('SAVEPOINT f');
		for (let p = 0; p < 40; p++) store.write(p, pageOf(p + 150));
		expect(store.stats().spills).toBeGreaterThan(spilledBefore);
		raw.exec('ROLLBACK TO f; RELEASE f');
		store.restore(mark);
		expect(image(store)).toEqual(want);

		// the restored store keeps working: a later spill and the commit land in the image
		for (let p = 20; p < 30; p++) store.write(p, pageOf(p + 200));
		tx = false;
		store.flush();
		raw.exec('COMMIT');
		const final = image(store);
		expect(final.pages[0]).toEqual(pageOf(90));
		expect(final.pages[25]).toEqual(pageOf(225));
		expect(image(open())).toEqual(final);
	});

	it('keeps the enclosing transaction when the starting frame rolls back', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await packedSite(db);
		const create = 'CREATE TABLE node (id INTEGER PRIMARY KEY, body TEXT)';
		obj.ctx.storage.transactionSync(() => {
			try {
				obj.ctx.storage.transactionSync(() => {
					obj.sql.exec(create);
					obj.sql.exec('INSERT INTO node VALUES (1, ?)', 'inner');
					throw new Error('inner');
				});
			} catch (e) {
				if ((e as Error).message !== 'inner') throw e;
			}
			obj.sql.exec(create);
			obj.sql.exec('INSERT INTO node VALUES (2, ?)', 'outer');
		});
		expect(rowsOf(obj, 'SELECT id, body FROM node')).toEqual([{ id: 2, body: 'outer' }]);
		const again = (await packedSite(db)).obj;
		expect(rowsOf(again, 'SELECT id, body FROM node')).toEqual([{ id: 2, body: 'outer' }]);
	});

	type Step =
		| { op: 'put'; id: number; body: string }
		| { op: 'del'; id: number }
		| { op: 'frame'; fail: boolean; steps: Step[] };

	interface Event {
		commit: boolean;
		steps: Step[];
	}

	interface Tally {
		outerCommits: number;
		outerRollbacks: number;
		innerRollbacks: number;
		innerSpilledRollbacks: number;
	}

	// one side of the comparison: the packed runtime, or native SQLite run directly
	interface Target {
		exec(sql: string, ...bindings: unknown[]): unknown;
		transactionSync<T>(fn: () => T): T;
		spills(): number;
	}

	function script(rnd: () => number, depth: number): Step[] {
		const steps: Step[] = [];
		const n = 1 + Math.floor(rnd() * 4);
		for (let i = 0; i < n; i++) {
			const r = rnd();
			const id = 1 + Math.floor(rnd() * 12);
			if (r < 0.2 && depth < 2) {
				steps.push({ op: 'frame', fail: rnd() < 0.5, steps: script(rnd, depth + 1) });
			} else if (r < 0.3) {
				steps.push({ op: 'del', id });
			} else {
				// past the engine's 256 KiB page cache, so pages reach the store mid-transaction
				const tag = String.fromCharCode(97 + Math.floor(rnd() * 26));
				steps.push({ op: 'put', id, body: tag.repeat(40960 + Math.floor(rnd() * 40960)) });
			}
		}
		return steps;
	}

	function apply(t: Target, steps: Step[], tl: Tally): void {
		for (const s of steps) {
			if (s.op === 'put') {
				t.exec('INSERT OR REPLACE INTO t (id, body) VALUES (?, ?)', s.id, s.body);
			} else if (s.op === 'del') {
				t.exec('DELETE FROM t WHERE id = ?', s.id);
			} else {
				const before = t.spills();
				try {
					t.transactionSync(() => {
						apply(t, s.steps, tl);
						if (s.fail) throw new Error('inner');
					});
				} catch (e) {
					if (!s.fail || (e as Error).message !== 'inner') throw e;
					tl.innerRollbacks++;
					if (t.spills() > before) tl.innerSpilledRollbacks++;
				}
			}
		}
	}

	function run(t: Target, ev: Event, tl: Tally): void {
		try {
			t.transactionSync(() => {
				apply(t, ev.steps, tl);
				if (!ev.commit) throw new Error('outer');
			});
			tl.outerCommits++;
		} catch (e) {
			if (ev.commit || (e as Error).message !== 'outer') throw e;
			tl.outerRollbacks++;
		}
	}

	const runtimeOver = (db: DatabaseSync) => {
		const storage = new NativeStorage(db);
		return new FragmentRuntime(
			storage.sql as unknown as SqlStorage,
			storage as unknown as DurableObjectStorage,
			{
				nativePrefix: 'cfw_',
				pack: parsePackList(undefined),
				id: { toString: () => 'obj-oracle' } as unknown as DurableObjectId,
				outer: () => new NativeSql(db),
				store: RUNTIME_STORE
			}
		);
	};

	const packedTarget = (rt: FragmentRuntime): Target => ({
		exec: (sql, ...bindings) => rt.facade.exec(sql, ...bindings),
		transactionSync: (fn) => rt.transactionSync(fn),
		spills: () => rt.stats().spills
	});

	const nativeTarget = (storage: NativeStorage): Target => ({
		exec: (sql, ...bindings) => storage.sql.exec(sql, ...bindings),
		transactionSync: (fn) => storage.transactionSync(fn),
		spills: () => 0
	});

	it('matches a native-only oracle over 200 seeds of nested frames', async () => {
		const total: Tally = {
			outerCommits: 0,
			outerRollbacks: 0,
			innerRollbacks: 0,
			innerSpilledRollbacks: 0
		};
		for (let seed = 1; seed <= 200; seed++) {
			const rnd = prng(seed);
			const db = new DatabaseSync(':memory:');
			const oracleDb = new DatabaseSync(':memory:');
			const oracle = new NativeStorage(oracleDb);
			let rt = runtimeOver(db);
			await rt.ready();
			const create = 'CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)';
			packedTarget(rt).exec(create);
			nativeTarget(oracle).exec(create);
			expect(rt.stats().packedTables, `seed ${seed}`).toBe(1);

			for (let e = 0; e < 5; e++) {
				const ev: Event = { commit: rnd() < 0.6, steps: script(rnd, 0) };
				run(packedTarget(rt), ev, total);
				run(nativeTarget(oracle), ev, {
					outerCommits: 0,
					outerRollbacks: 0,
					innerRollbacks: 0,
					innerSpilledRollbacks: 0
				});
				const want = { seed, rows: oracleDb.prepare(ROWS).all() };
				expect({ seed, rows: packedRows(rt) }, `seed ${seed} event ${e}`).toEqual(want);
				rt = runtimeOver(db);
				await rt.ready();
				expect({ seed, rows: packedRows(rt) }, `seed ${seed} event ${e} reopened`).toEqual(
					want
				);
			}
		}
		expect(total.outerCommits).toBeGreaterThan(0);
		expect(total.outerRollbacks).toBeGreaterThan(0);
		expect(total.innerRollbacks).toBeGreaterThan(0);
		expect(total.innerSpilledRollbacks).toBeGreaterThan(0);
	}, 30000);
});

describe('route cache', () => {
	const all = (obj: SiteDurableObject, sql: string, ...bindings: unknown[]) =>
		obj.sql.exec(sql, ...bindings).toArray();

	it('reads a statement text once into its shape', () => {
		expect(shapeOf('UPDATE t SET a = changes()')).toMatchObject({
			user: true,
			keyword: 'update'
		});
		expect(shapeOf('UPDATE t SET a = changes()').counters).toHaveLength(1);
		expect(shapeOf('SELECT name FROM sqlite_master').masters).toHaveLength(1);
		expect(shapeOf('PRAGMA table_list').tableList).toBe(true);
		expect(shapeOf('SELECT 1').user).toBe(false);
	});

	it('routes a repeated text by the catalog as it stands now', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		expect(() => all(obj, 'SELECT id FROM late')).toThrow();
		obj.sql.exec('CREATE TABLE late (id INTEGER)');
		obj.sql.exec('INSERT INTO late VALUES (7)');
		expect(all(obj, 'SELECT id FROM late')).toEqual([{ id: 7 }]);
		expect(all(obj, 'SELECT id FROM late')).toEqual([{ id: 7 }]);
	});

	it('answers a repeated counter statement from the last write each time', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE c1 (id INTEGER PRIMARY KEY, v TEXT)');
		const probe = 'SELECT changes() AS c, last_insert_rowid() AS id';
		obj.sql.exec("INSERT INTO c1 (v) VALUES ('a'), ('b')");
		expect(all(obj, probe)).toEqual([{ c: 2, id: 2 }]);
		obj.sql.exec("INSERT INTO c1 (v) VALUES ('c')");
		expect(all(obj, probe)).toEqual([{ c: 1, id: 3 }]);
		expect(all(obj, probe)).toEqual([{ c: 1, id: 3 }]);
		obj.sql.exec('DELETE FROM c1 WHERE id < 3');
		expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: 2 }]);
		expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: 2 }]);
	});

	it('routes a pragma by its bound argument on every call', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE pk1 (alpha INTEGER)');
		obj.sql.exec('CREATE TABLE cfw_pk2 (beta INTEGER)');
		const cols = 'SELECT name FROM pragma_table_info(?)';
		expect(all(obj, cols, 'pk1')).toEqual([{ name: 'alpha' }]);
		expect(all(obj, cols, 'cfw_pk2')).toEqual([{ name: 'beta' }]);
		expect(all(obj, cols, 'pk1')).toEqual([{ name: 'alpha' }]);
	});

	it('keeps answers right after the cache fills and clears', async () => {
		const { obj } = await packedSite(new DatabaseSync(':memory:'));
		obj.sql.exec('CREATE TABLE b1 (id INTEGER)');
		obj.sql.exec('INSERT INTO b1 VALUES (1)');
		for (let i = 0; i < 600; i++) expect(all(obj, `SELECT ${i} AS n`)).toEqual([{ n: i }]);
		obj.sql.exec('INSERT INTO b1 VALUES (2)');
		expect(all(obj, 'SELECT count(*) AS c FROM b1')).toEqual([{ c: 2 }]);
	});
});

describe('store: segment memo and deflate', () => {
	const GEO = { pageSize: PS, fragPages: 4, ringSlots: 8, segmentCap: 4096, cacheBytes: 0 };
	const solid = (n: number) => new Uint8Array(PS).fill(n);
	const noisy = (seed: number) => randomPage(prng(seed));
	const logSelects = (sql: NodeSql) =>
		sql.log.filter((s) => /^\s*select\b.*__ddb_log/is.test(s)).length;

	/** The top bit of a segment's count word, read from the stored index row. */
	function deflatedAt(db: DatabaseSync, slot: number): boolean {
		const row = db.prepare('SELECT idx FROM __ddb_log WHERE slot = ?').get(slot) as {
			idx: Uint8Array;
		};
		const word = new DataView(row.idx.buffer, row.idx.byteOffset).getUint32(0, true);
		return (word & 0x80000000) !== 0;
	}

	function storedLength(db: DatabaseSync, slot: number): number {
		const row = db.prepare('SELECT data FROM __ddb_log WHERE slot = ?').get(slot) as {
			data: Uint8Array;
		};
		return row.data.length;
	}

	/** Runs `fn` with node:zlib unreachable, as a worker without nodejs_compat sees it. */
	function withoutZlib<T>(fn: () => T): T {
		const host = process as unknown as { getBuiltinModule?: (id: string) => unknown };
		const real = host.getBuiltinModule;
		host.getBuiltinModule = (id: string) =>
			id === 'node:zlib' ? undefined : real?.call(process, id);
		try {
			return fn();
		} finally {
			host.getBuiltinModule = real;
		}
	}

	it('deflates a segment while zlib is reachable and writes it raw when it is not', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql, GEO);
		store.open();
		for (let p = 0; p < 8; p++) store.write(p, solid(p + 1));
		store.flush();
		expect(deflatedAt(db, 1)).toBe(true);
		expect(storedLength(db, 1)).toBeLessThan(8 * PS);
		expect(store.stats().compressed).toBe(true);
		expect(store.stats().bytesSaved).toBe(8 * PS - storedLength(db, 1));

		withoutZlib(() => {
			expect(store.stats().compressed).toBe(false);
			store.write(8, noisy(3));
			store.write(9, noisy(4));
			store.flush();
		});
		expect(deflatedAt(db, 2)).toBe(false);
		expect(storedLength(db, 2)).toBe(2 * PS);
	});

	it('serves the second page of a segment from the memo without a native segment read', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql, GEO);
		store.open();
		for (let p = 0; p < 8; p++) store.write(p, noisy(p + 1));
		store.flush();

		const reopened = new PageStore(sql, GEO);
		reopened.open();
		sql.log.length = 0;
		expect(reopened.read(0)).toEqual(noisy(1));
		expect(logSelects(sql)).toBe(1);
		expect(reopened.read(1)).toEqual(noisy(2));
		expect(logSelects(sql)).toBe(1);
	});

	it('never serves an overwritten slot from the memo', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const opts = { ...GEO, ringSlots: 2 };
		const store = new PageStore(sql, opts);
		store.open();
		const want = new Map<number, Uint8Array>();
		const put = (p: number, page: Uint8Array) => {
			store.write(p, page);
			want.set(p, page);
		};
		const check = (s: PageStore) => {
			for (const [p, page] of want) expect(s.read(p)).toEqual(page);
		};
		for (let p = 0; p < 4; p++) put(p, noisy(p + 1));
		store.flush();
		check(store);
		put(4, noisy(5));
		put(5, noisy(6));
		store.flush();
		check(store);
		// seq 3 reuses slot 1 while seq 1 still has live pages; the store folds seq 1 before that
		put(0, noisy(7));
		store.flush();
		check(store);
		const fresh = new PageStore(sql, opts);
		fresh.open();
		check(fresh);
	});

	it('refuses a deflated segment without zlib, naming it, and reads it once zlib is back', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql, GEO);
		store.open();
		for (let p = 0; p < 4; p++) store.write(p, solid(p + 1));
		store.flush();

		withoutZlib(() => {
			const cold = new PageStore(sql, GEO);
			expect(cold.open()).toBe(false);
			expect(() => cold.read(0)).toThrow(StoreCorruptError);
			expect(() => cold.read(0)).toThrow(/zlib is required/);
			cold.write(0, solid(9));
			let failure: unknown;
			try {
				cold.flush();
			} catch (e) {
				failure = e;
			}
			expect(failure).toBeInstanceOf(StoreFlushError);
			expect((failure as Error).cause).toBeInstanceOf(StoreCorruptError);
		});

		const warm = new PageStore(sql, GEO);
		warm.open();
		expect(warm.read(0)).toEqual(solid(1));
	});

	it('reads a log that mixes deflated and raw segments in either zlib state', () => {
		const db = new DatabaseSync(':memory:');
		const sql = new NodeSql(db);
		const store = new PageStore(sql, GEO);
		store.open();
		for (let p = 0; p < 4; p++) store.write(p, solid(p + 1));
		store.flush();
		withoutZlib(() => {
			store.write(5, noisy(20));
			store.write(6, noisy(21));
			store.flush();
		});
		expect(deflatedAt(db, 1)).toBe(true);
		expect(deflatedAt(db, 2)).toBe(false);

		const warm = new PageStore(sql, GEO);
		warm.open();
		for (let p = 0; p < 4; p++) expect(warm.read(p)).toEqual(solid(p + 1));
		expect(warm.read(5)).toEqual(noisy(20));
		expect(warm.read(6)).toEqual(noisy(21));

		withoutZlib(() => {
			const cold = new PageStore(sql, GEO);
			cold.open();
			expect(cold.read(6)).toEqual(noisy(21));
			expect(() => cold.read(0)).toThrow(/zlib is required/);
		});
	});

	it('round-trips 100 seeds with compression, folds and shrinks, reopened after every flush', () => {
		const FRAG = 4 * PS;
		const opts = { ...GEO, ringSlots: 4, segmentCap: 1024, foldBytes: FRAG };
		let saved = 0;
		for (let seed = 1; seed <= 100; seed++) {
			const rnd = prng(seed);
			const db = new DatabaseSync(':memory:');
			const sql = new NodeSql(db);
			const store = new PageStore(sql, opts);
			store.open();
			let committed = empty();
			for (let f = 0; f < 4; f++) {
				const work = clone(committed);
				for (let i = 1 + Math.floor(rnd() * 8); i > 0; i--) {
					if (rnd() < 0.5) {
						edit(store, work, rnd, 1);
						continue;
					}
					// a solid page deflates and a random one does not, so both reach a segment
					const page = Math.floor(rnd() * PAGES);
					const data = rnd() < 0.5 ? solid(1 + Math.floor(rnd() * 255)) : randomPage(rnd);
					store.write(page, data);
					work.bytes.set(data, page * PS);
					work.size = Math.max(work.size, (page + 1) * PS);
				}
				store.flush();
				committed = work;
				expectImage(store, committed);
				const fresh = new PageStore(sql, opts);
				fresh.open();
				expectImage(fresh, committed);
			}
			saved += store.stats().bytesSaved;
		}
		expect(saved).toBeGreaterThan(0);
	});
});

type Model = Map<number, string>;

describe('model fuzz of the packed runtime', () => {
	it('matches a JS model over seeds of commits, throws, nested frames and reopens', async () => {
		const fails: string[] = [];
		for (let seed = 1; seed <= 12; seed++) {
			const rnd = prng(seed);
			const db = new DatabaseSync(':memory:');
			let { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
			obj.execSql('CREATE INDEX t_v ON t (v)');
			obj.sql.exec('CREATE TABLE cfw_log (n INTEGER)');
			await settle();

			let model: Model = new Map();
			let nativeLog = 0;
			const rv = () =>
				'x'.repeat(Math.floor(rnd() * (rnd() < 0.2 ? 1500 : 40))) + Math.floor(rnd() * 1e6);
			const apply = (m: Model, op: number) => {
				const id = Math.floor(rnd() * 60);
				if (op === 0) {
					const v = rv();
					m.set(id, v);
					obj.execSql('INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)', [id, v]);
				} else if (op === 1) {
					obj.execSql('DELETE FROM t WHERE id = ?', [id]);
					m.delete(id);
				} else {
					const v = rv();
					obj.execSql('UPDATE t SET v = ? WHERE id = ?', [v, id]);
					if (m.has(id)) m.set(id, v);
				}
			};
			// the store restore runs only after a page write; small rows never make one
			const bulk = (m: Model) => {
				for (let i = 0; i < 35; i++) {
					const id = 300 + i;
					const v = 'z'.repeat(65536) + i;
					obj.execSql('INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)', [id, v]);
					m.set(id, v);
				}
			};
			const compare = (label: string) => {
				const rows = obj.execSql('SELECT id, v FROM t ORDER BY id').rows;
				const got = new Map(rows.map((r): [number, string] => [Number(r.id), String(r.v)]));
				if (got.size !== model.size || [...model].some(([k, v]) => got.get(k) !== v)) {
					fails.push(
						`seed ${seed} ${label}: packed rows ${got.size} vs model ${model.size}`
					);
					return false;
				}
				const n = Number(db.prepare('SELECT count(*) AS c FROM cfw_log').get()!.c);
				if (n !== nativeLog) {
					fails.push(`seed ${seed} ${label}: native log ${n} vs ${nativeLog}`);
					return false;
				}
				return true;
			};

			for (let step = 0; step < 60; step++) {
				const kind = rnd();
				try {
					if (kind < 0.3) {
						apply(model, Math.floor(rnd() * 3));
					} else if (kind < 0.5) {
						// a wrapped transaction that commits or throws, with native writes inside
						const copy = new Map(model);
						const doThrow = rnd() < 0.5;
						const nlog = nativeLog;
						try {
							obj.ctx.storage.transactionSync(() => {
								const n = 1 + Math.floor(rnd() * 25);
								for (let i = 0; i < n; i++) apply(copy, Math.floor(rnd() * 3));
								obj.sql.exec('INSERT INTO cfw_log (n) VALUES (1)');
								nativeLog++;
								if (rnd() < 0.5) {
									const inner = new Map(copy);
									try {
										obj.ctx.storage.transactionSync(() => {
											for (let i = 0; i < 5; i++)
												apply(inner, Math.floor(rnd() * 3));
											obj.sql.exec('INSERT INTO cfw_log (n) VALUES (2)');
											if (rnd() < 0.15) bulk(inner);
											if (rnd() < 0.5) throw new Error('inner');
											copy.clear();
											inner.forEach((v, k) => copy.set(k, v));
											nativeLog++;
										});
									} catch {
										// the inner frame rolled back, so copy keeps its rows
									}
								}
								if (doThrow) throw new Error('abort');
							});
							model = copy;
						} catch (e) {
							if ((e as Error).message !== 'abort') throw e;
							nativeLog = nlog;
						}
					} else if (kind < 0.62) {
						// speculative replay: the read is rolled back with the statements
						const stmts = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => ({
							sql: 'INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)',
							params: [Math.floor(rnd() * 60), rv()]
						}));
						obj.execTxn({
							statements: stmts,
							commit: false,
							read: { sql: 'SELECT count(*) AS c FROM t' }
						});
					} else if (kind < 0.72) {
						// committing replay that may end in a failing statement
						const copy = new Map(model);
						const stmts: { sql: string; params: unknown[] }[] = [];
						const n = 1 + Math.floor(rnd() * 6);
						for (let i = 0; i < n; i++) {
							const id = Math.floor(rnd() * 60);
							const v = rv();
							stmts.push({
								sql: 'INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)',
								params: [id, v]
							});
							copy.set(id, v);
						}
						const bad = rnd() < 0.4;
						if (bad) stmts.push({ sql: 'INSERT INTO nosuch VALUES (1)', params: [] });
						const out = obj.execTxn({ statements: stmts });
						if (out.ok) model = copy;
					} else if (kind < 0.8) {
						// a larger transaction, committed or rolled back
						const copy = new Map(model);
						const doThrow = rnd() < 0.6;
						try {
							obj.ctx.storage.transactionSync(() => {
								for (let i = 0; i < 150; i++) {
									const id = 100 + i;
									const v = 'y'.repeat(900) + i;
									obj.execSql('INSERT OR REPLACE INTO t (id, v) VALUES (?, ?)', [
										id,
										v
									]);
									copy.set(id, v);
								}
								if (doThrow) throw new Error('abort');
							});
							model = copy;
						} catch (e) {
							if ((e as Error).message !== 'abort') throw e;
						}
					} else if (kind < 0.86) {
						await settle();
					} else if (kind < 0.93) {
						obj.sql.exec('INSERT INTO cfw_log (n) VALUES (3)');
						nativeLog++;
					} else {
						await settle();
						// cold reopen over the same native rows
						({ obj } = await packedSite(db));
					}
				} catch (e) {
					fails.push(
						`seed ${seed} step ${step} threw ${(e as Error).name}: ${(e as Error).message}`
					);
					break;
				}
				if (!compare(`step ${step} kind ${kind.toFixed(2)}`)) break;
			}
			await settle();
			({ obj } = await packedSite(db));
			compare('final reopen');
		}
		expect(fails).toEqual([]);
	}, 30000);
});

describe('packed facade against a native-only object', () => {
	type Stmt = { sql: string; params: unknown[] };

	const SCHEMA = [
		'CREATE TABLE a (id INTEGER PRIMARY KEY, v TEXT, n INTEGER)',
		'CREATE TABLE b (id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT UNIQUE, n REAL)',
		'CREATE INDEX a_v ON a (v)',
		'CREATE TABLE cfw_c (id INTEGER PRIMARY KEY, v TEXT, n INTEGER)'
	];

	// the statements' answers and the table dumps, compared as strings
	const run = (o: SiteDurableObject, s: Stmt): string => {
		const write = !/^\s*select/i.test(s.sql);
		const plainInsert = /^\s*insert[^]*values/i.test(s.sql);
		try {
			const r = o.execSql(s.sql, s.params);
			return JSON.stringify([
				r.rows,
				write && !/insert[^]*select/i.test(s.sql) ? r.changes : null,
				plainInsert && r.changes > 0 ? r.lastInsertRowid : null
			]);
		} catch (e) {
			return `ERR ${(e as Error).message}`;
		}
	};
	const dump = (o: SiteDurableObject) =>
		JSON.stringify(
			['a', 'b', 'cfw_c'].map((t) => o.execSql(`SELECT * FROM ${t} ORDER BY id`).rows)
		);

	// the same statements on a native-only object, which the facade must match
	async function nativeSite() {
		const storage = new NativeStorage(new DatabaseSync(':memory:'));
		const obj = new SiteDurableObject({ storage } as unknown as DurableObjectState, {
			ASSETS: {} as Fetcher
		});
		await obj.fragment?.ready();
		return obj;
	}

	it('answers every statement and dumps every table as a native-only object does', async () => {
		const diverged: string[] = [];
		let statements = 0;
		for (let seed = 1; seed <= 30; seed++) {
			const rnd = prng(seed);
			const plain = await nativeSite();
			const { obj: packed } = await packedSite(new DatabaseSync(':memory:'));
			for (const s of SCHEMA) {
				plain.execSql(s);
				packed.execSql(s);
			}
			const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!;
			const id = () => 1 + Math.floor(rnd() * 25);
			const stmt = (sql: string, params: unknown[] = []): Stmt => ({ sql, params });
			const mk = (): Stmt => {
				const r = rnd();
				const t = pick(['a', 'cfw_c']);
				if (r < 0.16) {
					const v = id();
					return stmt(`INSERT INTO ${t} (id, v, n) VALUES (?, ?, ?)`, [
						v,
						`v${id()}`,
						id()
					]);
				}
				if (r < 0.26)
					return stmt(`INSERT OR REPLACE INTO ${t} (id, v, n) VALUES (?, ?, ?)`, [
						id(),
						'r',
						id()
					]);
				if (r < 0.34)
					return stmt(`UPDATE ${t} SET n = n + ?, v = v || 'u' WHERE id <= ?`, [1, id()]);
				if (r < 0.4)
					return stmt(`DELETE FROM ${t} WHERE id % ? = 0`, [2 + Math.floor(rnd() * 4)]);
				if (r < 0.46)
					return stmt('INSERT INTO b (k, n) VALUES (?, ?)', [`k${id()}`, rnd() * 3]);
				if (r < 0.52)
					return stmt('INSERT OR IGNORE INTO b (k, n) VALUES (?, ?)', [`k${id()}`, 1.5]);
				if (r < 0.6) {
					const after = id() % 10;
					return stmt(`SELECT id, v, n FROM ${t} WHERE id > ? ORDER BY id DESC LIMIT ?`, [
						after,
						1 + Math.floor(rnd() * 8)
					]);
				}
				if (r < 0.64) return stmt('SELECT id, k, n FROM b ORDER BY id');
				if (r < 0.7) return stmt('SELECT count(*) AS c FROM b');
				if (r < 0.76) {
					return stmt(
						'INSERT OR REPLACE INTO cfw_c (id, v, n) SELECT id, v, n FROM a WHERE id > ?',
						[id()]
					);
				}
				if (r < 0.82) {
					return stmt(
						'INSERT OR IGNORE INTO a (id, v, n) SELECT id, v, n FROM cfw_c WHERE n < ?',
						[id()]
					);
				}
				if (r < 0.86)
					return stmt('INSERT INTO a (id, v, n) SELECT id + 100, v, n FROM cfw_c');
				if (r < 0.9)
					return stmt('INSERT INTO cfw_c (id, v, n) SELECT id + 200, v, n FROM a');
				if (r < 0.94)
					return stmt('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name', [
						'table'
					]);
				return stmt(
					'SELECT (SELECT count(*) FROM a) AS na, (SELECT count(*) FROM b) AS nb'
				);
			};

			for (let step = 0; step < 80; step++) {
				const r = rnd();
				const scripts = Array.from({ length: 1 + Math.floor(rnd() * 3) }, mk);
				const outPlain: string[] = [];
				const outPacked: string[] = [];
				if (r < 0.7) {
					for (const s of scripts) {
						outPlain.push(run(plain, s));
						outPacked.push(run(packed, s));
					}
				} else {
					// a transaction that commits, or throws after its statements
					const doThrow = r > 0.85;
					const txn = (o: SiteDurableObject, out: string[]) => {
						try {
							o.ctx.storage.transactionSync(() => {
								for (const s of scripts) out.push(run(o, s));
								if (doThrow) throw new Error('abort');
							});
						} catch (e) {
							out.push(`TXN ${(e as Error).message}`);
						}
					};
					txn(plain, outPlain);
					txn(packed, outPacked);
				}
				statements += scripts.length;
				if (rnd() < 0.3) await settle();
				if (outPlain.join('|') !== outPacked.join('|') || dump(plain) !== dump(packed)) {
					diverged.push(`seed ${seed} step ${step}`);
					break;
				}
			}
		}
		expect(diverged).toEqual([]);
		expect(statements).toBeGreaterThan(0);
	}, 30000);
});

describe('one database for every caller', () => {
	const names = (rows: Record<string, unknown>[]) => rows.map((r) => String(r.name));
	const all = (obj: SiteDurableObject, sql: string, ...bindings: unknown[]) =>
		obj.sql.exec(sql, ...bindings).toArray();

	describe('counters follow the last caller write', () => {
		it('answers a host read after a host insert into a packed table', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE p1 (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
			obj.sql.exec("INSERT INTO p1 (v) VALUES ('a'), ('b')");
			expect(all(obj, 'SELECT last_insert_rowid() AS id, changes() AS c')).toEqual([
				{ id: 2, c: 2 }
			]);

			obj.sql.exec('CREATE TABLE cfw_p1 (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
			obj.sql.exec("INSERT INTO cfw_p1 (v) VALUES ('a'), ('b')");
			expect(all(obj, 'SELECT last_insert_rowid() AS id, changes() AS c')).toEqual([
				{ id: 2, c: 2 }
			]);
		});

		it('keeps the choice across native reads, flushes and the other engine', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE m1 (id INTEGER PRIMARY KEY, v TEXT)');
			obj.sql.exec('CREATE TABLE cfw_snap (a INTEGER)');
			obj.sql.exec('INSERT INTO cfw_snap VALUES (1)');
			obj.execSql("INSERT INTO m1 VALUES (4, 'd')");
			obj.sql.exec('SELECT * FROM cfw_snap').toArray();
			expect(obj.execSql('SELECT changes() AS c, last_insert_rowid() AS id').rows).toEqual([
				{ c: 1, id: 4 }
			]);
			await settle();
			expect(obj.execSql('SELECT changes() AS c, last_insert_rowid() AS id').rows).toEqual([
				{ c: 1, id: 4 }
			]);

			obj.sql.exec('INSERT INTO cfw_snap VALUES (2), (3)');
			expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: 2 }]);
			obj.execSql('SELECT id FROM m1').rows;
			expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: 2 }]);
		});

		it('reports the rows a packed DELETE removed to a host read, as cron does', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE cache (cid INTEGER PRIMARY KEY, v TEXT)');
			const rows = Array.from({ length: 662 }, (_, i) => `(${i}, 'x')`).join(', ');
			obj.execSql(`INSERT INTO cache (cid, v) VALUES ${rows}`);
			await settle();
			obj.sql.exec('DELETE FROM cache WHERE cid >= 0');
			expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: 662 }]);
			await settle();
			expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: 662 }]);
		});

		it('sums total_changes() over both engines without the store flush writes', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			obj.sql.exec('CREATE TABLE cfw_log (x INTEGER)');
			await settle();
			const total = () => Number(all(obj, 'SELECT total_changes() AS t')[0]!.t);

			const before = total();
			obj.execSql('INSERT INTO node (nid) VALUES (1), (2), (3)');
			expect(total() - before).toBe(3);
			await settle();
			expect(total() - before).toBe(3);
			obj.sql.exec('INSERT INTO cfw_log VALUES (1), (2)');
			expect(total() - before).toBe(5);
			expect(obj.sql.exec('SELECT total_changes()').columnNames).toEqual(['total_changes()']);
		});
	});

	describe('triggers', () => {
		const markTrigger = (table: string) =>
			`CREATE TRIGGER IF NOT EXISTS cfw_wt_${table}_i AFTER INSERT ON ${table} BEGIN ` +
			'UPDATE cfw_mark SET writes = writes + 1; ' +
			`INSERT INTO cfw_wj (w, tbl, pk) SELECT writes, '${table}', NEW.nid FROM cfw_mark ` +
			'WHERE writes <= cap; END';
		const triggers = (db: DatabaseSync) =>
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all();

		it('refuses a trigger on a packed table that writes a native one, and creates nothing', async () => {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, uuid TEXT)');
			obj.sql.exec(
				'CREATE TABLE cfw_mark (id INTEGER PRIMARY KEY, writes INTEGER, cap INTEGER)'
			);
			obj.sql.exec(
				'CREATE TABLE cfw_wj (id INTEGER PRIMARY KEY, w INTEGER, tbl TEXT, pk TEXT)'
			);

			expect(() => obj.sql.exec(markTrigger('node'))).toThrow(CrossEngineTriggerError);
			obj.execSql("INSERT INTO node (uuid) VALUES ('a')");
			await settle();
			expect(triggers(db)).toEqual([]);
			expect(all(obj, 'SELECT count(*) AS c FROM cfw_wj')).toEqual([{ c: 0 }]);
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 1 }]);
		});

		it('rolls back the whole start when the trigger is refused inside a transaction', async () => {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, uuid TEXT)');
			await settle();
			expect(() =>
				obj.ctx.storage.transactionSync(() => {
					obj.sql.exec(
						'CREATE TABLE cfw_mark (id INTEGER PRIMARY KEY, writes INTEGER, cap INTEGER)'
					);
					obj.sql.exec(
						'CREATE TABLE cfw_wj (id INTEGER PRIMARY KEY, w INTEGER, tbl TEXT, pk TEXT)'
					);
					obj.sql.exec(markTrigger('node'));
				})
			).toThrow('packed mode does not support triggers that cross engines');
			expect(
				all(obj, "SELECT name FROM sqlite_master WHERE name LIKE 'cfw\\_%' ESCAPE '\\'")
			).toEqual([]);
		});

		it('still runs a trigger whose body stays on the packed side', async () => {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, uuid TEXT)');
			obj.execSql('CREATE TABLE audit (n INTEGER)');
			obj.execSql(
				'CREATE TRIGGER node_i AFTER INSERT ON node BEGIN INSERT INTO audit VALUES (NEW.nid); END'
			);
			obj.execSql("INSERT INTO node (uuid) VALUES ('a'), ('b')");
			expect(obj.execSql('SELECT n FROM audit ORDER BY n').rows).toEqual([
				{ n: 1 },
				{ n: 2 }
			]);
		});
	});

	describe('the catalog', () => {
		async function mixedSite(db = new DatabaseSync(':memory:')) {
			const site = await packedSite(db);
			site.obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, uuid TEXT)');
			site.obj.sql.exec('CREATE TABLE p1 (id INTEGER PRIMARY KEY, v TEXT)');
			site.obj.sql.exec('CREATE TABLE cfw_mine (a INTEGER)');
			return site;
		}
		const listing = "SELECT name FROM sqlite_master WHERE type = 'table'";

		it('lists packed and native tables to both origins and never a __ddb_ one', async () => {
			const { obj } = await mixedSite();
			const want = ['cfw_mine', 'node', 'p1'];
			expect(names(all(obj, listing)).sort()).toEqual(want);
			expect(names(obj.execSql(listing).rows).sort()).toEqual(want);
			expect(
				names(all(obj, 'SELECT name FROM sqlite_master WHERE name LIKE ?', '\\_\\_ddb%'))
			).toEqual([]);
			expect(all(obj, "SELECT name FROM sqlite_master WHERE tbl_name LIKE '%ddb%'")).toEqual(
				[]
			);
		});

		it('answers the lookups a host and Drupal make, with bound parameters and a count', async () => {
			const { obj } = await mixedSite();
			const has = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?";
			for (const name of ['node', 'p1', 'cfw_mine'])
				expect(all(obj, has, name)).toEqual([{ name }]);
			expect(all(obj, has, '__ddb_meta')).toEqual([]);
			expect(all(obj, has, 'missing')).toEqual([]);
			expect(
				obj.execSql('SELECT name FROM sqlite_master WHERE name LIKE ?', ['node']).rows
			).toEqual([{ name: 'node' }]);
			expect(
				all(obj, "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table'")
			).toEqual([{ c: 3 }]);
			expect(all(obj, 'SELECT sql FROM sqlite_schema WHERE name = ?', 'p1')).toHaveLength(1);
			expect(
				all(obj, "SELECT m.name FROM main.sqlite_master AS m WHERE m.name = 'node'")
			).toEqual([{ name: 'node' }]);
			expect(
				all(
					obj,
					"SELECT sqlite_master.name FROM sqlite_master WHERE type = 'table' ORDER BY 1"
				)
			).toHaveLength(3);
		});

		it('orders a listing by rowid and keeps SELECT * at five columns', async () => {
			const { obj } = await mixedSite();
			const ordered = names(
				all(obj, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY rowid")
			);
			expect(ordered.sort()).toEqual(['cfw_mine', 'node', 'p1']);
			const star = obj.sql.exec("SELECT * FROM sqlite_master WHERE name = 'node'");
			expect(star.columnNames).toEqual(['type', 'name', 'tbl_name', 'rootpage', 'sql']);
		});

		it('reads the native catalog alone without starting the engine', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE cfw_a (x INTEGER)');
			expect(names(all(obj, listing))).toEqual(['cfw_a']);
			expect(obj.fragment!.stats().engineStarted).toBe(false);
		});

		it('lists packed tables after a cold reopen', async () => {
			const db = new DatabaseSync(':memory:');
			await mixedSite(db);
			await settle();
			const { obj } = await packedSite(db);
			expect(names(all(obj, listing)).sort()).toEqual(['cfw_mine', 'node', 'p1']);
		});

		it('routes pragma_table_info by its argument, literal or bound', async () => {
			const { obj } = await mixedSite();
			const cols = (sql: string, ...b: unknown[]) => names(all(obj, sql, ...b));
			expect(cols("SELECT name FROM pragma_table_info('p1')")).toEqual(['id', 'v']);
			expect(cols('SELECT name FROM pragma_table_info(?)', 'p1')).toEqual(['id', 'v']);
			expect(cols("SELECT name FROM pragma_table_info('cfw_mine')")).toEqual(['a']);
			expect(cols("SELECT name FROM pragma_table_info('node')")).toEqual(['nid', 'uuid']);
			expect(cols('PRAGMA table_info(p1)')).toEqual(['id', 'v']);
		});

		it('hides __ddb_ tables from PRAGMA table_list', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			obj.sql.exec('CREATE TABLE cfw_a (x INTEGER)');
			await settle();
			expect(
				all(obj, 'SELECT name FROM sqlite_master WHERE name LIKE ?', 'cfw%')
			).toHaveLength(1);
			const listed = names(all(obj, 'PRAGMA table_list'));
			expect(listed).toContain('cfw_a');
			expect(listed.filter((n) => n.startsWith('__ddb_'))).toEqual([]);
		});

		it('copies every listed table of one site into another, packed ones included', async () => {
			const source = await mixedSite();
			source.obj.execSql("INSERT INTO node (nid, uuid) VALUES (1, 'a'), (2, 'b')");
			source.obj.sql.exec('INSERT INTO cfw_mine VALUES (7)');
			await settle();

			const target = await packedSite(new DatabaseSync(':memory:'));
			const listed = names(all(source.obj, listing));
			expect(listed.filter((n) => n.startsWith('__ddb_'))).toEqual([]);
			for (const table of listed) {
				const ddl = all(
					source.obj,
					'SELECT sql FROM sqlite_master WHERE name = ?',
					table
				)[0]!;
				target.obj.sql.exec(String(ddl.sql));
				for (const row of all(source.obj, `SELECT * FROM "${table}"`)) {
					const keys = Object.keys(row);
					const marks = keys.map(() => '?').join(', ');
					target.obj.sql.exec(
						`INSERT INTO "${table}" (${keys.join(', ')}) VALUES (${marks})`,
						...Object.values(row)
					);
				}
			}
			expect(all(target.obj, 'SELECT nid, uuid FROM node ORDER BY nid')).toEqual([
				{ nid: 1, uuid: 'a' },
				{ nid: 2, uuid: 'b' }
			]);
			expect(all(target.obj, 'SELECT a FROM cfw_mine')).toEqual([{ a: 7 }]);
		});
	});

	describe('the ctx proxies keep a patch local', () => {
		it('lets a test wrap transactionSync and still reaches the bracket once', async () => {
			const { obj, storage } = await packedSite(new DatabaseSync(':memory:'));
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			obj.sql.exec('CREATE TABLE cfw_log (x INTEGER)');
			const raw = vi.spyOn(storage, 'transactionSync');
			const proxied = obj.ctx.storage;
			const real = proxied.transactionSync.bind(proxied);
			let calls = 0;
			proxied.transactionSync = <T>(fn: () => T): T => {
				calls++;
				return real(fn);
			};

			expect(proxied.transactionSync(() => 1)).toBe(1);
			expect([calls, raw.mock.calls.length]).toEqual([1, 1]);
			expect(() =>
				proxied.transactionSync(() => {
					obj.execSql('INSERT INTO node (nid) VALUES (1)');
					obj.sql.exec('INSERT INTO cfw_log VALUES (1)');
					throw new Error('abort');
				})
			).toThrow('abort');
			expect(calls).toBe(2);
			expect(obj.execSql('SELECT count(*) AS c FROM node').rows).toEqual([{ c: 0 }]);
			expect(all(obj, 'SELECT count(*) AS c FROM cfw_log')).toEqual([{ c: 0 }]);
			expect(Object.getOwnPropertyDescriptor(proxied, 'transactionSync')?.value).toBeTypeOf(
				'function'
			);
		});

		it('lets a spy on sync call the original, which flushes once', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			const proxied = obj.ctx.storage;
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			const real = proxied.sync.bind(proxied);
			let calls = 0;
			const spy = vi.spyOn(proxied, 'sync').mockImplementation(() => {
				calls++;
				return real();
			});

			await proxied.sync();
			expect([calls, obj.fragment!.stats().flushes]).toEqual([1, 1]);
			spy.mockRestore();
			await proxied.sync();
			expect(calls).toBe(1);
		});

		it('patches the ctx proxy locally too', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			const ctx = obj.ctx as unknown as Record<string, unknown>;
			ctx.waitUntil = 'mine';
			expect(ctx.waitUntil).toBe('mine');
			delete ctx.waitUntil;
			expect(ctx.waitUntil).toBeUndefined();
			expect('waitUntil' in ctx).toBe(false);
		});
	});

	describe('copies across engines', () => {
		const ROWS = 60;
		async function snapshotSite() {
			const db = new DatabaseSync(':memory:');
			const { obj } = await packedSite(db);
			obj.execSql(
				'CREATE TABLE key_value (name TEXT PRIMARY KEY, value BLOB, big INTEGER, note TEXT)'
			);
			const rows = Array.from({ length: ROWS }, (_, i) => {
				const big = i === 3 ? '9007199254740993' : String(i);
				return `('n${i}', X'0${i % 10}ff', ${big}, 'note ${i}')`;
			}).join(', ');
			obj.execSql(`INSERT INTO key_value (name, value, big, note) VALUES ${rows}`);
			return { db, obj };
		}

		it('copies a packed table into a native one by CREATE TABLE AS, in chunks', async () => {
			const { db, obj } = await snapshotSite();
			const cursor = obj.sql.exec(
				'CREATE TABLE cfw_updb_snap_key_value AS SELECT * FROM key_value'
			);
			expect(cursor.rowsWritten).toBeGreaterThanOrEqual(ROWS);
			expect(db.prepare('SELECT count(*) AS c FROM cfw_updb_snap_key_value').get()).toEqual({
				c: ROWS
			});
			expect(
				db
					.prepare(
						"SELECT CAST(big AS TEXT) AS big, hex(value) AS value FROM cfw_updb_snap_key_value WHERE name = 'n3'"
					)
					.get()
			).toEqual({ big: '9007199254740993', value: '03FF' });
			expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: ROWS }]);
		});

		it('copies a native table into a packed one with INSERT INTO SELECT', async () => {
			const { obj } = await snapshotSite();
			obj.sql.exec('CREATE TABLE cfw_updb_snap_key_value AS SELECT * FROM key_value');
			obj.sql.exec('DELETE FROM key_value');
			expect(all(obj, 'SELECT count(*) AS c FROM key_value')).toEqual([{ c: 0 }]);

			obj.sql.exec('INSERT INTO key_value SELECT * FROM cfw_updb_snap_key_value');
			expect(all(obj, 'SELECT changes() AS c')).toEqual([{ c: ROWS }]);
			expect(all(obj, 'SELECT count(*) AS c FROM key_value')).toEqual([{ c: ROWS }]);
			const [row] = all(obj, "SELECT value, note FROM key_value WHERE name = 'n7'");
			expect([...new Uint8Array(row!.value as ArrayBuffer)]).toEqual([7, 255]);
			expect(row!.note).toBe('note 7');

			obj.sql.exec('DELETE FROM key_value');
			obj.execSql(
				'INSERT OR REPLACE INTO key_value (name, note) SELECT name, note FROM cfw_updb_snap_key_value WHERE name < ?',
				['n2']
			);
			expect(all(obj, 'SELECT count(*) AS c FROM key_value')).toEqual([{ c: 12 }]);
		});

		it('rolls a failed copy back whole', async () => {
			const { db, obj } = await snapshotSite();
			obj.sql.exec('CREATE TABLE cfw_unique (name TEXT UNIQUE, value, big, note)');
			obj.sql.exec("INSERT INTO cfw_unique VALUES ('n55', NULL, 0, '')");
			expect(() => obj.sql.exec('INSERT INTO cfw_unique SELECT * FROM key_value')).toThrow(
				/UNIQUE/
			);
			expect(db.prepare('SELECT count(*) AS c FROM cfw_unique').get()).toEqual({ c: 1 });
		});

		it('still refuses every other statement that names both engines', async () => {
			const { obj } = await snapshotSite();
			obj.sql.exec('CREATE TABLE cfw_x (name TEXT, value, big, note)');
			for (const sql of [
				'INSERT INTO cfw_x SELECT * FROM key_value JOIN cfw_x ON 1',
				'INSERT INTO cfw_x SELECT * FROM key_value ON CONFLICT DO NOTHING',
				'INSERT INTO cfw_x SELECT * FROM key_value RETURNING name',
				'UPDATE cfw_x SET name = (SELECT name FROM key_value LIMIT 1)',
				'SELECT * FROM key_value, cfw_x'
			]) {
				expect(() => obj.sql.exec(sql), sql).toThrow(MixedEngineError);
			}
		});
	});

	describe('the store bootstrap', () => {
		it('survives a hook that reads sqlite_master after every schema change', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			const inner = obj.sql;
			let reads = 0;
			obj.sql = {
				exec: (sql: string, ...bindings: unknown[]) => {
					const cursor = inner.exec(sql, ...bindings);
					if (/^\s*(create|drop|alter)/i.test(sql)) {
						reads++;
						inner.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray();
					}
					return cursor;
				}
			} as unknown as SqlStorage;

			expect(() =>
				obj.execSql('CREATE TABLE r1 (id INTEGER PRIMARY KEY, v TEXT)')
			).not.toThrow();
			expect(reads).toBeGreaterThan(1);
			expect(obj.execSql("SELECT name FROM sqlite_master WHERE type = 'table'").rows).toEqual(
				[{ name: 'r1' }]
			);
		});

		it('reads and writes sqlite_sequence of a packed AUTOINCREMENT table through the facade', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE node (nid INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT)');
			obj.sql.exec("INSERT INTO node (title) VALUES ('a')");
			obj.sql.exec("INSERT INTO node (title) VALUES ('b')");
			obj.sql.exec('DELETE FROM node WHERE nid = 2');
			expect(obj.sql.exec('SELECT name, seq FROM sqlite_sequence').toArray()).toEqual([
				{ name: 'node', seq: 2 }
			]);
			obj.sql.exec("UPDATE sqlite_sequence SET seq = 9 WHERE name = 'node'");
			obj.sql.exec("INSERT INTO node (title) VALUES ('c')");
			expect(obj.sql.exec("SELECT nid FROM node WHERE title = 'c'").toArray()).toEqual([
				{ nid: 10 }
			]);
		});

		it('keeps sqlite_sequence of a native AUTOINCREMENT table on the native engine', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE cfw_seq (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
			obj.sql.exec("INSERT INTO cfw_seq (v) VALUES ('a')");
			expect(obj.sql.exec('SELECT name, seq FROM sqlite_sequence').toArray()).toEqual([
				{ name: 'cfw_seq', seq: 1 }
			]);
			expect(obj.fragment!.stats().engineStarted).toBe(false);
		});

		it('picks the sqlite_sequence of the table a statement names when both engines have one', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE cfw_seq (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)');
			obj.sql.exec("INSERT INTO cfw_seq (v) VALUES ('a')");
			obj.sql.exec('CREATE TABLE node (nid INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT)');
			obj.sql.exec("INSERT INTO node (title) VALUES ('a')");
			obj.sql.exec("INSERT INTO node (title) VALUES ('b')");
			const seq = (name: string) =>
				obj.sql.exec('SELECT seq FROM sqlite_sequence WHERE name = ?', name).toArray();
			expect(seq('node')).toEqual([{ seq: 2 }]);
			expect(seq('cfw_seq')).toEqual([{ seq: 1 }]);
			obj.sql.exec("UPDATE sqlite_sequence SET seq = 9 WHERE name = 'cfw_seq'");
			expect(seq('cfw_seq')).toEqual([{ seq: 9 }]);
			expect(seq('node')).toEqual([{ seq: 2 }]);
		});

		it('reports the columns of an implicit unique index on a packed table', async () => {
			const { obj } = await packedSite(new DatabaseSync(':memory:'));
			obj.sql.exec('CREATE TABLE ui (path TEXT UNIQUE, owner TEXT)');
			obj.sql.exec('CREATE TABLE pair (a TEXT, b TEXT, UNIQUE (a, b))');
			expect(obj.sql.exec('PRAGMA index_info("sqlite_autoindex_ui_1")').toArray()).toEqual([
				{ seqno: 0, cid: 0, name: 'path' }
			]);
			const native = new DatabaseSync(':memory:');
			native.exec('CREATE TABLE pair (a TEXT, b TEXT, UNIQUE (a, b))');
			expect(obj.sql.exec('PRAGMA index_xinfo("sqlite_autoindex_pair_1")').toArray()).toEqual(
				native.prepare('PRAGMA index_xinfo("sqlite_autoindex_pair_1")').all()
			);
		});
	});
});
