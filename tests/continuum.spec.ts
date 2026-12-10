/// <reference types="node" />
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { decodeDelta, encodeDelta } from '../src/continuum/delta.js';
import { buildDir, parseDir } from '../src/continuum/format.js';
import { openStore, parseStoreKind, readTables, StoreKindError } from '../src/continuum/open.js';
import { CapsuleStore } from '../src/continuum/store.js';
import { SiteDurableObject, type SiteEnv } from '../src/do-sqlite.js';
import { PageStore, StoreCorruptError, type SqlLike } from '../src/fragment/store.js';

/** SqlLike over node:sqlite: writes report `changes`, reads the rows returned. */
class NodeSql implements SqlLike {
	writes = 0;
	constructor(readonly db: DatabaseSync) {}
	exec(sql: string, ...bindings: unknown[]) {
		const stmt = this.db.prepare(sql);
		const args = bindings as SQLInputValue[];
		if (/^\s*select/i.test(sql)) {
			const rows = stmt.all(...args) as Record<string, unknown>[];
			return { toArray: () => rows, rowsWritten: 0, rowsRead: rows.length };
		}
		const info = stmt.run(...args);
		this.writes += Number(info.changes);
		return { toArray: () => [], rowsWritten: Number(info.changes), rowsRead: 0 };
	}
}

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

const PS = 512;
const SMALL = {
	pageSize: PS,
	capsuleBytes: 16384,
	frameBytes: 2048,
	cacheBytes: 1024,
	frameCacheBytes: 4096,
	cleanSlack: 1
};

function page(seed: number, size = PS): Uint8Array {
	const r = prng(seed);
	return Uint8Array.from({ length: size }, () => (r() < 0.5 ? 0 : Math.floor(r() * 256)));
}

function fresh(opts = SMALL) {
	const db = new DatabaseSync(':memory:');
	const sql = new NodeSql(db);
	const store = new CapsuleStore(sql, opts);
	store.open();
	return {
		db,
		sql,
		store,
		reopen: () => {
			const again = new CapsuleStore(sql, opts);
			again.open();
			return again;
		}
	};
}

describe('continuum delta', () => {
	it('round-trips an in-place change and a relocated one', () => {
		const anchor = page(1, 4096);
		const inPlace = anchor.slice();
		inPlace[100]! ^= 7;
		inPlace[3000]! ^= 9;
		const moved = new Uint8Array(4096);
		moved.set(anchor.subarray(0, 3000), 96);
		for (const img of [inPlace, moved]) {
			const d = encodeDelta(img, anchor, 2048);
			expect(d).not.toBe(null);
			expect(decodeDelta(d!, anchor, 4096)).toEqual(img);
		}
		expect(encodeDelta(inPlace, anchor, 2048)!.length).toBeLessThan(64);
	});

	it('refuses a delta that is not shorter than its limit', () => {
		expect(encodeDelta(page(2, 4096), page(3, 4096), 64)).toBe(null);
	});

	it('names a corrupt delta instead of returning a wrong page', () => {
		expect(() => decodeDelta(Uint8Array.from([0x0a, 1]), page(1), PS)).toThrow(
			StoreCorruptError
		);
	});
});

describe('continuum directory', () => {
	it('round-trips and refuses a flipped byte', () => {
		const dir = buildDir({
			seq: 9,
			domains: [{ domain: 0, pageSize: PS, size: 4 * PS }],
			tombs: [{ domain: 1, from: 0, at: 7 }],
			meta: [['tables', '["node"]']],
			frames: [{ raw: 100, stored: 40, at: 0, codec: 1, sum: 5 }],
			entries: [
				{
					domain: 0,
					page: 3,
					version: 8,
					kind: 2,
					frame: 0,
					offset: 0,
					length: 20,
					anchor: 4
				}
			]
		});
		expect(parseDir(dir).entries[0]).toEqual({
			domain: 0,
			page: 3,
			version: 8,
			kind: 2,
			frame: 0,
			offset: 0,
			length: 20,
			anchor: 4
		});
		const bad = dir.slice();
		bad[bad.length - 1]! ^= 1;
		expect(() => parseDir(bad)).toThrow(StoreCorruptError);
	});
});

describe('continuum store', () => {
	it('commits a flush as one row and reads it back after a reopen', () => {
		const { sql, store, reopen } = fresh();
		const before = sql.writes;
		for (let p = 0; p < 6; p++) store.write(p, page(p));
		expect(store.flush().rows).toBe(1);
		expect(sql.writes - before).toBe(1);
		const again = reopen();
		for (let p = 0; p < 6; p++) expect(again.read(p)).toEqual(page(p));
		expect(again.size()).toBe(6 * PS);
	});

	it('writes nothing for a flush with no change', () => {
		const { sql, store } = fresh();
		store.write(0, page(1));
		store.flush();
		const before = sql.writes;
		store.write(0, page(1));
		expect(store.flush().rows).toBe(0);
		expect(sql.writes).toBe(before);
	});

	it('stores a rewritten page as a delta on its anchor and reads it exactly', () => {
		const { store, reopen } = fresh();
		const img = page(4);
		store.write(1, img);
		store.flush();
		const next = img.slice();
		next[10]! ^= 1;
		store.write(1, next);
		store.flush();
		expect(store.stats().deltaEntries).toBe(1);
		expect(reopen().read(1)).toEqual(next);
	});

	it('shrinks with a tombstone and reads zero where it regrows', () => {
		const { sql, store, reopen } = fresh();
		for (let p = 0; p < 8; p++) store.write(p, page(p + 10));
		store.flush();
		store.truncate(3 * PS);
		const before = sql.writes;
		store.flush();
		expect(sql.writes - before).toBe(1);
		store.write(7, page(99));
		store.flush();
		const again = reopen();
		expect(again.read(5)).toEqual(new Uint8Array(PS));
		expect(again.read(2)).toEqual(page(12));
		expect(again.read(7)).toEqual(page(99));
	});

	it('keeps host metadata in the newest capsule, readable before a store opens', () => {
		const { sql, store, reopen } = fresh();
		store.setMeta('tables', '["node"]');
		store.write(0, page(1));
		store.flush();
		expect(CapsuleStore.peekMeta(sql, 'tables')).toBe('["node"]');
		expect(readTables(sql)).toEqual(['node']);
		expect(reopen().getMeta('tables')).toBe('["node"]');
	});

	it('holds a change-counter-only page 1 in memory and writes no row for it', () => {
		const { sql, store, reopen } = fresh({ ...SMALL, sqliteHeader: true } as typeof SMALL);
		const img = page(5);
		store.write(0, img);
		store.flush();
		const bumped = img.slice();
		bumped[27]! ^= 1;
		bumped[95]! ^= 1;
		store.write(0, bumped);
		const before = sql.writes;
		expect(store.flush().rows).toBe(0);
		expect(sql.writes).toBe(before);
		expect(store.read(0)).toEqual(bumped);
		expect(reopen().read(0)).toEqual(img);
	});

	it('restores a mark after the native rollback of a frame that spilled', () => {
		const { db, store } = fresh();
		store.write(0, page(1));
		store.flush();
		db.exec('BEGIN');
		store.write(1, page(2));
		const mark = store.mark();
		db.exec('SAVEPOINT f');
		store.write(0, page(3));
		store.spill();
		db.exec('ROLLBACK TO f');
		db.exec('RELEASE f');
		store.restore(mark);
		expect(store.read(0)).toEqual(page(1));
		expect(store.read(1)).toEqual(page(2));
		store.flush();
		db.exec('COMMIT');
	});

	it('retires a binary domain with one tombstone and deletes no row', () => {
		const { db, sql, store, reopen } = fresh({ ...SMALL, frameBytes: 4096 });
		store.declare(1, 1024);
		for (let p = 0; p < 20; p++) store.write(p, page(p, 1024), 1);
		store.write(0, page(1));
		store.flush();
		const rows = Number(
			(db.prepare('SELECT count(*) AS n FROM __ddb_capsule').get() as { n: number }).n
		);
		store.retire(1);
		const before = sql.writes;
		store.flush();
		expect(sql.writes - before).toBe(1);
		expect(
			Number((db.prepare('SELECT count(*) AS n FROM __ddb_capsule').get() as { n: number }).n)
		).toBeLessThanOrEqual(rows + 1);
		const again = reopen();
		expect(again.size(1)).toBe(0);
		expect(again.read(0)).toEqual(page(1));
	});

	it('fills capsules with encoded binary pages before it writes them', () => {
		const { store } = fresh({ ...SMALL, frameBytes: 4096 });
		store.declare(1, 1024);
		const zeros = new Uint8Array(1024);
		for (let p = 0; p < 200; p++) {
			const img = zeros.slice();
			img[p % 1024] = 1;
			store.write(p, img, 1);
		}
		store.flush();
		expect(store.stats().capsuleRows).toBeLessThan(4);
	});

	it('reads every page exactly across a random history with compaction and reopens', () => {
		const { store: first, reopen } = fresh();
		let store = first;
		const model = new Map<number, Uint8Array>();
		let size = 0;
		let flushes = 0;
		const r = prng(42);
		for (let step = 0; step < 300; step++) {
			const roll = r();
			if (roll < 0.75) {
				const p = Math.floor(r() * 40);
				const base = model.get(p) ?? page(p);
				const img = base.slice();
				img[Math.floor(r() * PS)] = Math.floor(r() * 256);
				if (r() < 0.2) img.set(page(step), 0);
				store.write(p, img);
				model.set(p, img);
				size = Math.max(size, (p + 1) * PS);
			} else if (roll < 0.8) {
				const to = Math.floor(r() * 40) * PS;
				if (to < size) {
					store.truncate(to);
					for (const k of [...model.keys()]) if (k * PS >= to) model.delete(k);
					size = to;
				}
			} else {
				if (store.flush().rows > 0) flushes++;
				if (r() < 0.3) store = reopen();
			}
		}
		store.flush();
		const again = reopen();
		expect(again.size()).toBe(size);
		for (let p = 0; p * PS < size; p++)
			expect(again.read(p)).toEqual(model.get(p) ?? new Uint8Array(PS));
		// compaction overwrites dead slots, so the table holds far fewer capsules than commits made
		expect(again.stats().slots).toBeLessThan(flushes / 2);
	});
});

describe('store selection', () => {
	it('parses DURABLEDB_STORE and refuses anything else by name', () => {
		expect(parseStoreKind(undefined)).toBe('pages');
		expect(parseStoreKind('capsules')).toBe('capsules');
		expect(() => parseStoreKind('capsule')).toThrow(StoreKindError);
	});

	it('keeps an existing page store in its own format', () => {
		const sql = new NodeSql(new DatabaseSync(':memory:'));
		new PageStore(sql, {}).open();
		expect(openStore(sql, {}, 'capsules')).toBeInstanceOf(PageStore);
	});
});

class NativeSql {
	written = 0;
	constructor(readonly db: DatabaseSync) {}
	exec(sql: string, ...bindings: unknown[]) {
		const stmt = this.db.prepare(sql);
		const args = bindings.map((b) =>
			b instanceof ArrayBuffer ? new Uint8Array(b) : b
		) as SQLInputValue[];
		const names = stmt.columns().map((c) => c.name);
		if (names.length > 0) {
			stmt.setReadBigInts(true);
			const rows = (stmt.all(...args) as Record<string, unknown>[]).map((row) =>
				Object.fromEntries(
					Object.entries(row).map(([k, v]) => [
						k,
						typeof v === 'bigint'
							? Number(v)
							: v instanceof Uint8Array
								? v.slice().buffer
								: v
					])
				)
			);
			const raw = rows.map((r) => Object.values(r));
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
		this.written += Number(info.changes);
		return {
			toArray: () => [],
			raw: () => ({ toArray: () => [], [Symbol.iterator]: () => [][Symbol.iterator]() }),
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
}

const CONTINUUM: Partial<SiteEnv> = {
	DURABLEDB_FRAGMENT: '1',
	DURABLEDB_STORE: 'capsules',
	DURABLEDB_COALESCE: '1'
};

async function site(db: DatabaseSync, env: Partial<SiteEnv> = CONTINUUM) {
	const storage = new NativeStorage(db);
	const obj = new SiteDurableObject(
		{ storage } as unknown as DurableObjectState,
		{ ASSETS: {} as Fetcher, ...env } as SiteEnv
	);
	await obj.fragment!.ready();
	return { storage, obj };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('continuum runtime', () => {
	it('refuses a bad DURABLEDB_STORE at construction', () => {
		const storage = new NativeStorage(new DatabaseSync(':memory:'));
		expect(
			() =>
				new SiteDurableObject(
					{ storage } as unknown as DurableObjectState,
					{
						ASSETS: {} as Fetcher,
						DURABLEDB_FRAGMENT: '1',
						DURABLEDB_STORE: 'pagez'
					} as SiteEnv
				)
		).toThrow(StoreKindError);
	});

	it('commits 100 inserts and the table list as one capsule row', async () => {
		const db = new DatabaseSync(':memory:');
		const { storage, obj } = await site(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		await settle();
		const before = storage.sql.written;
		for (let i = 1; i <= 100; i++)
			obj.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, `title ${i}`]);
		await settle();
		expect(storage.sql.written - before).toBe(1);
		expect(obj.fragment!.stats().store).toBe('capsules');
		const { obj: again } = await site(db);
		expect(again.sql.exec('SELECT count(*) AS c FROM node').toArray()).toEqual([{ c: 100 }]);
		expect(readTables(storage.sql as unknown as SqlLike)).toEqual(['node']);
	});

	it('lets a native write ride the same turn without a flush of its own', async () => {
		const db = new DatabaseSync(':memory:');
		const { storage, obj } = await site(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.sql.exec('CREATE TABLE cfw_log (id INTEGER PRIMARY KEY, v TEXT)');
		await settle();
		const before = storage.sql.written;
		for (let i = 1; i <= 10; i++) {
			obj.execSql('INSERT INTO node (nid, title) VALUES (?, ?)', [i, 'x']);
			obj.sql.exec('INSERT INTO cfw_log (v) VALUES (?)', 'y');
		}
		await settle();
		expect(storage.sql.written - before).toBe(11);
	});

	it('keeps staged pages when an outermost transaction rolls back', async () => {
		const db = new DatabaseSync(':memory:');
		const { obj } = await site(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY, title TEXT)');
		obj.execSql('INSERT INTO node (nid, title) VALUES (1, ?)', ['kept']);
		expect(() =>
			obj.ctx.storage.transactionSync(() => {
				obj.execSql('INSERT INTO node (nid, title) VALUES (2, ?)', ['gone']);
				throw new Error('boom');
			})
		).toThrow('boom');
		await settle();
		const { obj: again } = await site(db);
		expect(again.sql.exec('SELECT nid, title FROM node').toArray()).toEqual([
			{ nid: 1, title: 'kept' }
		]);
	});

	it('commits the writes of several turns as one capsule under a hold', async () => {
		const db = new DatabaseSync(':memory:');
		const { storage, obj } = await site(db);
		obj.execSql('CREATE TABLE cache_page (cid TEXT PRIMARY KEY, data BLOB)');
		await settle();
		const before = storage.sql.written;
		const release = obj.fragment!.hold();
		for (let i = 0; i < 5; i++) {
			obj.execSql('INSERT INTO cache_page (cid, data) VALUES (?, ?)', [`p${i}`, 'html']);
			await settle();
		}
		expect(storage.sql.written - before).toBe(0);
		expect(obj.fragment!.stats().held).toBe(true);
		release();
		expect(storage.sql.written - before).toBe(1);
	});

	it('commits an address space with the SQL beside it and retires it with no delete', async () => {
		const db = new DatabaseSync(':memory:');
		const { storage, obj } = await site(db);
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		await settle();
		const space = obj.fragment!.space(7, 65536);
		const before = storage.sql.written;
		obj.ctx.storage.transactionSync(() => {
			obj.execSql('INSERT INTO node (nid) VALUES (1)');
			space.write(3, page(8, 65536));
		});
		await settle();
		expect(storage.sql.written - before).toBe(1);
		const { obj: again } = await site(db);
		expect(again.fragment!.space(7, 65536).read(3)).toEqual(page(8, 65536));
		again.fragment!.space(7, 65536).retire();
		await settle();
		const { obj: third } = await site(db);
		expect(third.fragment!.space(7, 65536).size()).toBe(0);
	});

	it('refuses an address space on a page store', async () => {
		const { obj } = await site(new DatabaseSync(':memory:'), { DURABLEDB_FRAGMENT: '1' });
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		expect(() => obj.fragment!.space(7, 65536)).toThrow('capsule store');
	});
});
