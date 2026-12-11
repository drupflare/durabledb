/// <reference types="node" />
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { decodeDelta, encodeDelta } from '../src/continuum/delta.js';
import { buildDir, parseDir } from '../src/continuum/format.js';
import {
	openStore,
	parseCodec,
	parseStoreKind,
	readTables,
	StoreCodecError,
	StoreKindError
} from '../src/continuum/open.js';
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

/** 300 seeded (img, anchor) pairs over six mutation kinds, pages of 4096 or 16384 bytes. */
function deltaCorpus(): { img: Uint8Array; anchor: Uint8Array }[] {
	const rng = prng(0x5eed);
	const byte = () => Math.floor(rng() * 256);
	const pairs: { img: Uint8Array; anchor: Uint8Array }[] = [];
	for (let i = 0; i < 300; i++) {
		const size = rng() < 0.5 ? 4096 : 16384;
		const anchor = Uint8Array.from({ length: size }, () => (rng() < 0.5 ? 0 : byte()));
		let img: Uint8Array;
		switch (i % 6) {
			case 0:
				img = anchor.slice();
				break;
			case 1:
				img = new Uint8Array(size);
				break;
			case 2:
				img = anchor.slice();
				for (let k = 1 + Math.floor(rng() * 4); k > 0; k--)
					img[Math.floor(rng() * size)]! ^= 1 + Math.floor(rng() * 255);
				break;
			case 3: {
				img = anchor.slice();
				const from = 64 + Math.floor(rng() * (size - 512));
				const len = 64 + Math.floor(rng() * 256);
				const off = (rng() < 0.5 ? -1 : 1) * (1 + Math.floor(rng() * 32));
				img.set(anchor.subarray(from, from + len), from + off);
				break;
			}
			case 4:
				img = anchor.slice();
				for (let k = 0; k < size; k++) if (rng() < 0.1) img[k] = byte();
				break;
			default:
				img = Uint8Array.from({ length: size }, byte);
		}
		pairs.push({ img, anchor });
	}
	return pairs;
}

describe('continuum delta', () => {
	it('keeps the encoded bytes of the seeded corpus unchanged', () => {
		const hash = createHash('sha256');
		for (const { img, anchor } of deltaCorpus()) {
			for (const limit of [img.length >> 2, img.length]) {
				const out = encodeDelta(img, anchor, limit);
				if (out === null) {
					hash.update(Uint8Array.of(0xff));
				} else {
					const len = Buffer.alloc(4);
					len.writeUInt32BE(out.length);
					hash.update(len);
					hash.update(out);
				}
			}
		}
		expect(hash.digest('hex')).toBe(
			'fdabeff9749017c4e433bbde9d352651d4669bc6430d7fb53c26332627599c26'
		);
	});

	it('decodes every corpus delta back to its image', () => {
		for (const { img, anchor } of deltaCorpus()) {
			const out = encodeDelta(img, anchor, img.length);
			if (out !== null) expect(decodeDelta(out, anchor, img.length)).toEqual(img);
		}
	});

	it('leaves an earlier delta intact after a later call', () => {
		const pairs = deltaCorpus();
		const a = pairs[2]!;
		const b = pairs[3]!;
		const first = encodeDelta(a.img, a.anchor, a.img.length)!;
		const snapshot = first.slice();
		const second = encodeDelta(b.img, b.anchor, b.img.length)!;
		expect(first).toEqual(snapshot);
		expect(decodeDelta(second, b.anchor, b.img.length)).toEqual(b.img);
	});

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

	describe('shadow slots', () => {
		const KB = { ...SMALL, frameBytes: 4096 };
		const img = (seed: number) => page(seed, 1024);
		const noise = (seed: number) => {
			const r = prng(seed);
			return Uint8Array.from({ length: 1024 }, () => Math.floor(r() * 256));
		};

		it.each([false, true])(
			'keeps every committed slot readable when pending-slot writes spill and the store reopens unflushed (shadow %s)',
			(shadow) => {
				const { store: first, reopen } = fresh(KB);
				let store = first;
				store.declare(1, 1024, { shadow });
				type Written = { slot: number; seed: number; zero: boolean };
				const bytesOf = (w: Written) => (w.zero ? new Uint8Array(1024) : img(w.seed));
				const slotOf = new Map<number, Written>();
				const r = prng(7);
				let seed = 1;
				for (let chain = 0; chain < 60; chain++) {
					const dirty = new Map<number, Written>();
					for (let n = Math.floor(r() * 25) + 1; n > 0; n--) {
						const p = Math.floor(r() * 40);
						const slot = 1 - (slotOf.get(p)?.slot ?? 1);
						const entry = { slot, seed: seed++, zero: r() < 0.2 };
						store.write(2 * p + slot, bytesOf(entry), 1);
						dirty.set(p, entry);
					}
					if (r() < 0.5) {
						store.flush();
						for (const [p, entry] of dirty) slotOf.set(p, entry);
					} else if (r() < 0.5) {
						store = reopen();
						store.declare(1, 1024, { shadow });
					}
					for (const [p, entry] of slotOf)
						expect(store.read(2 * p + entry.slot, 1)).toEqual(bytesOf(entry));
				}
				const again = reopen();
				again.declare(1, 1024, { shadow });
				for (const [p, entry] of slotOf)
					expect(again.read(2 * p + entry.slot, 1)).toEqual(bytesOf(entry));
			}
		);

		it('writes a pending slot as a full page, never a delta against the committed slot', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024);
			const base = img(5);
			store.write(0, base, 1);
			store.flush();
			const near = base.slice();
			near[10] = near[10]! ^ 1;
			store.write(1, near, 1);
			store.flush();
			expect(store.stats().deltaEntries).toBe(0);
			const again = near.slice();
			again[20] = again[20]! ^ 1;
			store.write(1, again, 1);
			store.flush();
			expect(store.stats().deltaEntries).toBe(1);
		});

		it('reads a page written beyond the committed size before the flush, after it, and after a reopen', () => {
			for (const delta of [true, false]) {
				const { store, reopen } = fresh({ ...KB, delta } as typeof KB);
				store.declare(1, 1024);
				store.write(47, img(3), 1);
				expect(store.read(47, 1)).toEqual(img(3));
				expect(store.read(46, 1)).toEqual(new Uint8Array(1024));
				store.flush();
				expect(store.read(47, 1)).toEqual(img(3));
				const again = reopen();
				again.declare(1, 1024);
				expect(again.read(47, 1)).toEqual(img(3));
				again.write(47, img(4), 1);
				expect(again.read(47, 1)).toEqual(img(4));
				again.flush();
				expect(reopen().read(47, 1)).toEqual(img(4));
			}
		});

		it('reads a page written after a retire in the same transaction before the flush', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024);
			for (let p = 0; p < 10; p++) store.write(p, img(p + 1), 1);
			store.flush();
			store.retire(1);
			store.write(3, img(77), 1);
			expect(store.read(3, 1)).toEqual(img(77));
			expect(store.read(5, 1)).toEqual(new Uint8Array(1024));
		});

		it('stores rewritten pages whole in a domain declared with delta off', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024, { delta: false });
			store.declare(2, 1024);
			for (const domain of [1, 2]) {
				const base = img(5);
				store.write(0, base, domain);
				store.flush();
				base[10] = base[10]! ^ 1;
				store.write(0, base, domain);
				store.flush();
			}
			expect(store.stats().deltaEntries).toBe(1);
			expect(store.stats().fullEntries).toBe(3);
			const flipped = img(5);
			flipped[10] = flipped[10]! ^ 1;
			expect(store.read(0, 1)).toEqual(flipped);
			expect(store.read(0, 2)).toEqual(flipped);
		});

		it('reads an unwritten page as zeros and leaves no entry for a zero write', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024);
			expect(store.read(9, 1)).toEqual(new Uint8Array(1024));
			store.write(9, new Uint8Array(1024), 1);
			store.flush();
			expect(store.stats().fullEntries).toBe(0);
			expect(reopen().read(9, 1)).toEqual(new Uint8Array(1024));
		});

		it('retires a domain and rewrites it in the same transaction and in a later one', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024);
			for (let p = 0; p < 10; p++) store.write(p, img(p + 1), 1);
			store.flush();
			store.retire(1);
			store.write(3, img(77), 1);
			store.flush();
			const same = reopen();
			expect(same.size(1)).toBe(4 * 1024);
			expect(same.read(3, 1)).toEqual(img(77));
			expect(same.read(5, 1)).toEqual(new Uint8Array(1024));
			same.retire(1);
			same.flush();
			same.write(0, img(88), 1);
			same.flush();
			const later = reopen();
			expect(later.read(0, 1)).toEqual(img(88));
			expect(later.read(3, 1)).toEqual(new Uint8Array(1024));
		});

		it('counts encoded bytes at each binary write and stored bytes at each capsule row', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024);
			const start = store.stats();
			store.write(0, img(1), 1);
			const one = store.stats();
			store.write(1, img(2), 1);
			const two = store.stats();
			expect(one.encodedBytes).toBeGreaterThan(start.encodedBytes);
			expect(two.encodedBytes).toBeGreaterThan(one.encodedBytes);
			expect(two.openBytes).toBeGreaterThan(start.openBytes);
			expect(two.storedBytes).toBe(start.storedBytes);
			store.flush();
			expect(store.stats().storedBytes).toBeGreaterThan(start.storedBytes);
		});

		it('writes a transaction larger than many capsules and reads it all back after a reopen', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024);
			for (let p = 0; p < 400; p++) store.write(p, img(p + 1), 1);
			expect(store.stats().capsuleRows).toBeGreaterThan(8);
			store.flush();
			const again = reopen();
			for (let p = 0; p < 400; p += 7) expect(again.read(p, 1)).toEqual(img(p + 1));
		});

		it('aliases the partner slot on a first write and stores the bytes once', () => {
			const plain = fresh(KB);
			plain.store.declare(1, 1024);
			const shadow = fresh(KB);
			shadow.store.declare(1, 1024, { shadow: true });
			for (const { store } of [plain, shadow]) {
				store.write(0, img(5), 1);
				store.flush();
			}
			expect(shadow.store.read(1, 1)).toEqual(img(5));
			expect(shadow.store.stats().storedBytes).toBeLessThanOrEqual(
				plain.store.stats().storedBytes + 64
			);
		});

		it('stores a rewrite of the partner slot as a delta on the aliased bytes', () => {
			const base = noise(5);
			const changed = base.slice();
			for (let i = 100; i < 116; i++) changed[i] = changed[i]! ^ 0x55;
			const grow = (shadow: boolean) => {
				const { store } = fresh(KB);
				store.declare(1, 1024, { shadow });
				store.write(0, base, 1);
				store.flush();
				const before = store.stats().storedBytes;
				store.write(1, changed, 1);
				store.flush();
				expect(store.read(1, 1)).toEqual(changed);
				expect(store.read(0, 1)).toEqual(base);
				return store.stats().storedBytes - before;
			};
			expect(grow(true)).toBeLessThan(1024 / 4);
			expect(grow(false)).toBeGreaterThan(1024 / 2);
		});

		it('reads both slots after a reopen and after a compaction', () => {
			const { store: first, reopen } = fresh(KB);
			first.declare(1, 1024, { shadow: true });
			const base = noise(5);
			const changed = base.slice();
			for (let i = 100; i < 116; i++) changed[i] = changed[i]! ^ 0x55;
			first.write(0, base, 1);
			first.write(1, changed, 1);
			first.flush();
			const check = (s: CapsuleStore) => {
				expect(s.read(0, 1)).toEqual(base);
				expect(s.read(1, 1)).toEqual(changed);
			};
			const again = reopen();
			again.declare(1, 1024, { shadow: true });
			check(again);
			const model = new Map<number, Uint8Array>();
			for (let round = 0; round < 12; round++) {
				const p = 2 + (round % 6);
				const next = (model.get(p) ?? noise(p)).slice();
				next[round] = next[round]! ^ 0xff;
				again.write(p, next, 1);
				again.flush();
				model.set(p, next);
			}
			expect(again.stats().carried).toBeGreaterThan(0);
			const compacted = reopen();
			compacted.declare(1, 1024, { shadow: true });
			check(compacted);
			for (const [p, bytes] of model) expect(compacted.read(p, 1)).toEqual(bytes);
			const last = reopen();
			last.declare(1, 1024, { shadow: true });
			check(last);
		});

		it('carries an aliased pair once when compaction moves it', () => {
			const build = (shadow: boolean) => {
				const { store } = fresh(KB);
				store.declare(1, 1024, { shadow });
				for (let p = 0; p < 40; p++) {
					store.write(2 * p, noise(p + 1), 1);
					store.flush();
				}
				return store;
			};
			const plain = build(false);
			const shadow = build(true);
			expect(plain.stats().carried).toBeGreaterThan(0);
			expect(shadow.stats().carried).toBeGreaterThan(0);
			expect(shadow.stats().storedBytes).toBeLessThanOrEqual(
				plain.stats().storedBytes * 1.25
			);
		});

		it('counts an aliased frame once when it picks a sparse capsule to carry', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			const sealed = () => store.stats().capsuleRows;
			for (let p = 0; p < 10; p++) store.write(2 * p, noise(p + 1), 1);
			store.flush();
			expect(sealed()).toBeGreaterThan(0);
			// the first capsule holds ten pages twice over; killing six of them leaves 40% live
			for (let round = 0; round < 3; round++) {
				for (let p = 0; p < 6; p++) {
					store.write(2 * p, noise(100 * (round + 1) + p), 1);
					store.write(2 * p + 1, noise(1000 * (round + 1) + p), 1);
				}
				store.flush();
			}
			expect(store.stats().carriedBytes).toBeGreaterThan(0);
			for (let p = 0; p < 6; p++) {
				expect(store.read(2 * p, 1)).toEqual(noise(300 + p));
				expect(store.read(2 * p + 1, 1)).toEqual(noise(3000 + p));
			}
			for (let p = 6; p < 10; p++) {
				expect(store.read(2 * p, 1)).toEqual(noise(p + 1));
				expect(store.read(2 * p + 1, 1)).toEqual(noise(p + 1));
			}
		});

		it('reads both slots of every aliased pair after compaction and after a reopen', () => {
			const { store: first, reopen } = fresh(KB);
			first.declare(1, 1024, { shadow: true });
			for (let p = 0; p < 40; p++) {
				first.write(2 * p, noise(p + 1), 1);
				first.flush();
			}
			expect(first.stats().carried).toBeGreaterThan(0);
			const check = (s: CapsuleStore) => {
				for (let p = 0; p < 40; p++) {
					expect(s.read(2 * p, 1)).toEqual(noise(p + 1));
					expect(s.read(2 * p + 1, 1)).toEqual(noise(p + 1));
				}
			};
			check(first);
			const again = reopen();
			again.declare(1, 1024, { shadow: true });
			check(again);
		});

		it('stores a rewrite of a partner moved by compaction as a delta and reads it back after a reopen', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			for (let p = 0; p < 40; p++) {
				store.write(2 * p, noise(p + 1), 1);
				store.flush();
			}
			expect(store.stats().carried).toBeGreaterThan(0);
			const changed = new Map<number, Uint8Array>();
			for (let p = 0; p < 5; p++) {
				const before = store.stats();
				const next = noise(p + 1);
				next[100 + p] = next[100 + p]! ^ 0x55;
				store.write(2 * p + 1, next, 1);
				store.flush();
				const after = store.stats();
				expect(after.deltaEntries - before.deltaEntries).toBe(1);
				expect(after.storedBytes - before.storedBytes).toBeLessThan(1024 / 4);
				changed.set(2 * p + 1, next);
			}
			const verify = (s: CapsuleStore) => {
				for (let p = 0; p < 40; p++) {
					expect(s.read(2 * p, 1)).toEqual(noise(p + 1));
					expect(s.read(2 * p + 1, 1)).toEqual(changed.get(2 * p + 1) ?? noise(p + 1));
				}
			};
			verify(store);
			const again = reopen();
			again.declare(1, 1024, { shadow: true });
			verify(again);
		});

		it('places no alias when the domain is declared with delta off', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024, { shadow: true, delta: false });
			store.write(0, img(5), 1);
			expect(store.read(1, 1)).toEqual(new Uint8Array(1024));
			store.flush();
			expect(store.read(1, 1)).toEqual(new Uint8Array(1024));
		});

		it('places no alias for a zero page or a delta, and keeps a partner written first', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			store.write(4, new Uint8Array(1024), 1);
			store.flush();
			expect(store.read(5, 1)).toEqual(new Uint8Array(1024));
			store.write(7, img(3), 1);
			store.flush();
			store.write(6, img(5), 1);
			store.flush();
			expect(store.read(6, 1)).toEqual(img(5));
			expect(store.read(7, 1)).toEqual(img(3));
			store.write(2, img(5), 1);
			store.flush();
			const changed = img(5);
			changed[10] = changed[10]! ^ 1;
			store.write(2, changed, 1);
			store.flush();
			expect(store.read(2, 1)).toEqual(changed);
			expect(store.read(3, 1)).toEqual(img(5));
		});

		it('drops the aliased pages of a shadow space written in a transaction that throws', async () => {
			for (const env of [CONTINUUM, { ...CONTINUUM, DURABLEDB_COALESCE: '0' }]) {
				const db = new DatabaseSync(':memory:');
				const { obj } = await site(db, env);
				obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
				await settle();
				const space = obj.fragment!.space(7, 65536, { shadow: true });
				expect(() =>
					obj.ctx.storage.transactionSync(() => {
						space.write(0, page(9, 65536));
						obj.execSql('INSERT INTO node (nid) VALUES (1)');
						throw new Error('boom');
					})
				).toThrow('boom');
				await settle();
				const { obj: again } = await site(db, env);
				const reopened = again.fragment!.space(7, 65536);
				expect(reopened.read(0)).toEqual(new Uint8Array(65536));
				expect(reopened.read(1)).toEqual(new Uint8Array(65536));
				expect(again.sql.exec('SELECT count(*) AS c FROM node').toArray()).toEqual([
					{ c: 0 }
				]);
			}
		});

		it.each([0, 1])(
			'keeps a committed zero page zero when its partner is first written full (zero page %i)',
			(zero) => {
				const full = 1 - zero;
				const { store, reopen } = fresh(KB);
				store.declare(1, 1024, { shadow: true });
				store.write(zero, new Uint8Array(1024), 1);
				store.flush();
				store.write(full, img(5), 1);
				store.flush();
				expect(store.read(zero, 1)).toEqual(new Uint8Array(1024));
				expect(store.read(full, 1)).toEqual(img(5));
				const again = reopen();
				again.declare(1, 1024, { shadow: true });
				expect(again.read(zero, 1)).toEqual(new Uint8Array(1024));
				expect(again.read(full, 1)).toEqual(img(5));
			}
		);

		it('keeps a zero page zero when its partner is first written full in the same transaction', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			store.write(0, new Uint8Array(1024), 1);
			store.write(1, img(5), 1);
			expect(store.read(0, 1)).toEqual(new Uint8Array(1024));
			expect(store.read(1, 1)).toEqual(img(5));
			store.flush();
			expect(store.read(0, 1)).toEqual(new Uint8Array(1024));
			expect(store.read(1, 1)).toEqual(img(5));
		});

		it('keeps a committed zero page zero when the partner flush is durable but its root is never published', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			store.write(0, new Uint8Array(1024), 1);
			store.flush();
			store.write(1, img(5), 1);
			store.flush();
			// the slice's root is dropped here; reopen reads the rows it left behind
			const after = reopen();
			after.declare(1, 1024, { shadow: true });
			expect(after.read(0, 1)).toEqual(new Uint8Array(1024));
		});

		it('records no zero entry for a zero page in a domain without shadow slots', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024);
			store.write(0, new Uint8Array(1024), 1);
			store.flush();
			expect(store.stats().zeroEntries).toBe(0);
			expect(store.stats().fullEntries).toBe(0);
		});

		it('rewrites a zero page written to an absent key after a reopen, and keeps its partner', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			store.write(4, new Uint8Array(1024), 1);
			store.flush();
			store.write(5, img(5), 1);
			store.flush();
			expect(store.read(4, 1)).toEqual(new Uint8Array(1024));
			expect(store.read(5, 1)).toEqual(img(5));
			const again = reopen();
			again.declare(1, 1024, { shadow: true });
			expect(again.read(4, 1)).toEqual(new Uint8Array(1024));
			again.write(4, img(6), 1);
			again.flush();
			const last = reopen();
			last.declare(1, 1024, { shadow: true });
			expect(last.read(4, 1)).toEqual(img(6));
			expect(last.read(5, 1)).toEqual(img(5));
		});

		it('keeps both pages when the first write fills the capsule so the alias does not fit', () => {
			// 5160 bytes fits the first entry and no room is left for its partner
			const { store, reopen } = fresh({ ...KB, capsuleBytes: 5160, frameBytes: 1024 });
			store.declare(1, 1024, { shadow: true });
			store.write(0, img(5), 1);
			expect(store.read(1, 1)).toEqual(new Uint8Array(1024));
			store.flush();
			const changed = img(5);
			changed[10] = changed[10]! ^ 1;
			store.write(0, changed, 1);
			store.flush();
			store.write(1, img(6), 1);
			store.flush();
			expect(store.read(0, 1)).toEqual(changed);
			expect(store.read(1, 1)).toEqual(img(6));
			const again = reopen();
			again.declare(1, 1024, { shadow: true });
			expect(again.read(0, 1)).toEqual(changed);
			expect(again.read(1, 1)).toEqual(img(6));
		});

		it('reads zeros after a reopen when the newest entry of a page is zero and its old bytes are in a live capsule', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024);
			store.write(3, img(3), 1);
			store.write(2, img(2), 1);
			store.flush();
			store.write(2, new Uint8Array(1024), 1);
			store.flush();
			store.write(1, img(1), 1);
			store.flush();
			const again = reopen();
			again.declare(1, 1024);
			expect(again.read(2, 1)).toEqual(new Uint8Array(1024));
		});

		it('reads zeros after a reopen when the newest entry of a shadow page is zero and its old bytes are in a live capsule', () => {
			const { store, reopen } = fresh(KB);
			store.declare(1, 1024, { shadow: true });
			store.write(2, img(2), 1);
			store.flush();
			store.write(2, new Uint8Array(1024), 1);
			store.flush();
			store.write(1, new Uint8Array(1024), 1);
			store.flush();
			const again = reopen();
			again.declare(1, 1024, { shadow: true });
			expect(again.read(2, 1)).toEqual(new Uint8Array(1024));
		});

		it('keeps the capsule of a zero entry live across the next flush', () => {
			const { store } = fresh(KB);
			store.declare(1, 1024);
			store.write(3, img(3), 1);
			store.write(2, img(2), 1);
			store.flush();
			store.write(2, new Uint8Array(1024), 1);
			store.flush();
			expect(store.stats().segments).toBe(2);
			store.write(1, img(1), 1);
			store.flush();
			expect(store.stats().segments).toBe(3);
		});

		it('keeps zero entries through compaction and across two reopens', () => {
			const { store: first, reopen } = fresh(KB);
			first.declare(1, 1024);
			for (let p = 0; p < 40; p++) {
				first.write(p, noise(p + 1), 1);
				first.flush();
			}
			for (let p = 0; p < 5; p++) {
				first.write(p, new Uint8Array(1024), 1);
				first.flush();
			}
			expect(first.stats().carried).toBeGreaterThan(0);
			const check = (s: CapsuleStore) => {
				for (let p = 0; p < 40; p++)
					expect(s.read(p, 1)).toEqual(p < 5 ? new Uint8Array(1024) : noise(p + 1));
			};
			check(first);
			const once = reopen();
			once.declare(1, 1024);
			check(once);
			const twice = reopen();
			twice.declare(1, 1024);
			check(twice);
		});
	});

	it('bounds the page cache by the real bytes of each page', () => {
		const { store, reopen } = fresh({
			...SMALL,
			capsuleBytes: 1 << 20,
			frameBytes: 65536,
			cacheBytes: 262144
		});
		store.declare(1, 65536);
		for (let p = 0; p < 20; p++) store.write(p, page(p + 1, 65536), 1);
		store.flush();
		const again = reopen();
		expect(again.stats().cacheBytes).toBe(0);
		for (let p = 0; p < 20; p++) {
			again.read(p, 1);
			expect(again.stats().cacheBytes).toBeLessThanOrEqual(262144);
		}
		expect(again.stats().cacheBytes).toBe(4 * 65536);
	});

	it('keeps the page cache within its bound when two page sizes share it', () => {
		const { store, reopen } = fresh({
			...SMALL,
			pageSize: 4096,
			capsuleBytes: 1 << 20,
			frameBytes: 65536,
			cacheBytes: 262144
		});
		store.declare(1, 65536);
		for (let p = 0; p < 20; p++) store.write(p, page(p + 1, 65536), 1);
		for (let p = 0; p < 100; p++) store.write(p, page(p + 100, 4096));
		store.flush();
		const again = reopen();
		expect(again.stats().cacheBytes).toBe(0);
		for (let p = 0; p < 100; p++) {
			again.read(p);
			expect(again.stats().cacheBytes).toBeLessThanOrEqual(262144);
		}
		for (let p = 0; p < 20; p++) {
			again.read(p, 1);
			expect(again.stats().cacheBytes).toBeLessThanOrEqual(262144);
		}
	});
});

describe('frame codec', () => {
	const KB = { ...SMALL, frameBytes: 4096 };
	const host = process as unknown as { getBuiltinModule(id: string): Record<string, unknown> };
	const z = host.getBuiltinModule('node:zlib');
	const hasZstd = typeof z['zstdCompressSync'] === 'function';
	const img = (seed: number) => page(seed, 1024);

	function fill(opts: Record<string, unknown>) {
		const { db, store, reopen } = fresh({ ...KB, ...opts } as typeof KB);
		store.declare(1, 1024);
		for (let p = 0; p < 60; p++) store.write(p, img(p + 1), 1);
		store.flush();
		return { db, store, reopen };
	}

	function codecs(db: DatabaseSync): Set<number> {
		const out = new Set<number>();
		for (const row of db.prepare('SELECT dir FROM __ddb_capsule').all() as {
			dir: Uint8Array;
		}[])
			for (const f of parseDir(row.dir).frames) out.add(f.codec);
		return out;
	}

	it('stores no more bytes at a higher deflate level and reads every page back', () => {
		const low = fill({});
		const high = fill({ deflateLevel: 9 });
		expect(high.store.stats().storedBytes).toBeLessThanOrEqual(low.store.stats().storedBytes);
		const again = high.reopen();
		for (let p = 0; p < 60; p++) expect(again.read(p, 1)).toEqual(img(p + 1));
	});

	it.skipIf(!hasZstd)('writes zstd frames and a store with another codec reads them', () => {
		const { db, reopen } = fill({ zstdLevel: 3 });
		expect(codecs(db).has(2)).toBe(true);
		const again = reopen();
		for (let p = 0; p < 60; p++) expect(again.read(p, 1)).toEqual(img(p + 1));
	});

	it.skipIf(!hasZstd)('falls back to deflate for a frame the runtime refuses to compress', () => {
		const spy = vi.spyOn(z as { zstdCompressSync: () => never }, 'zstdCompressSync');
		spy.mockImplementation(() => {
			throw new Error('Unexpected end of file');
		});
		try {
			const { db, reopen } = fill({ zstdLevel: 3 });
			expect(codecs(db).has(2)).toBe(false);
			expect(codecs(db).has(1)).toBe(true);
			const again = reopen();
			for (let p = 0; p < 60; p++) expect(again.read(p, 1)).toEqual(img(p + 1));
		} finally {
			spy.mockRestore();
		}
	});

	it('stores raw frames without compressing and a store with another codec reads them', () => {
		const raw = fill({ raw: true });
		expect([...codecs(raw.db)]).toEqual([0]);
		expect(raw.store.stats().deflateInBytes).toBe(0);
		expect(raw.store.stats().storedBytes).toBeGreaterThan(fill({}).store.stats().storedBytes);
		const again = raw.reopen();
		for (let p = 0; p < 60; p++) expect(again.read(p, 1)).toEqual(img(p + 1));
	});

	it('reads frames a deflate store wrote through a raw store', () => {
		const { db } = fill({});
		expect(codecs(db).has(1)).toBe(true);
		const rawStore = new CapsuleStore(new NodeSql(db), { ...KB, raw: true } as typeof KB);
		rawStore.open();
		rawStore.declare(1, 1024);
		for (let p = 0; p < 60; p++) expect(rawStore.read(p, 1)).toEqual(img(p + 1));
	});

	it('refuses a level outside the codec ranges', () => {
		for (const bad of [{ deflateLevel: 0 }, { deflateLevel: 10 }, { zstdLevel: 20 }])
			expect(() => fresh({ ...KB, ...bad } as typeof KB)).toThrow(RangeError);
	});

	it('parses DURABLEDB_CODEC and refuses anything else', () => {
		expect(parseCodec(undefined)).toEqual({});
		expect(parseCodec('')).toEqual({});
		expect(parseCodec('deflate')).toEqual({});
		expect(parseCodec('deflate:6')).toEqual({ deflateLevel: 6 });
		expect(parseCodec('zstd:3')).toEqual({ zstdLevel: 3 });
		expect(parseCodec('raw')).toEqual({ raw: true });
		for (const bad of ['deflate:0', 'deflate:10', 'zstd:0', 'zstd:20', 'lz4', 'zstd', 'zstd:x'])
			expect(() => parseCodec(bad)).toThrow(StoreCodecError);
	});

	it('refuses a bad DURABLEDB_CODEC at construction', () => {
		const storage = new NativeStorage(new DatabaseSync(':memory:'));
		expect(
			() =>
				new SiteDurableObject(
					{ storage } as unknown as DurableObjectState,
					{
						ASSETS: {} as Fetcher,
						DURABLEDB_FRAGMENT: '1',
						DURABLEDB_CODEC: 'lz4'
					} as SiteEnv
				)
		).toThrow(StoreCodecError);
	});
});

describe('columnar capsule rows', () => {
	const BIG = { ...SMALL, capsuleBytes: 2097152, frameBytes: 4096 };
	const img = (seed: number) => page(seed, 1024);

	function wide() {
		const made = fresh(BIG);
		made.store.declare(1, 1024);
		for (let p = 0; p < 2400; p++) made.store.write(p, img(p + 1), 1);
		made.store.flush();
		return made;
	}

	it('reads every frame back when a capsule spans many columns and frames cross a column edge', () => {
		const { db, reopen } = wide();
		const row = db.prepare('SELECT * FROM __ddb_capsule ORDER BY seq').all() as Record<
			string,
			unknown
		>[];
		const filled = Object.keys(row[0]!).filter((k) => /^c\d+$/.test(k) && row[0]![k] !== null);
		expect(filled.length).toBeGreaterThan(3);
		const again = reopen();
		again.declare(1, 1024);
		for (let p = 0; p < 2400; p += 3) expect(again.read(p, 1)).toEqual(img(p + 1));
	});

	it('writes one row per capsule however many columns it fills', () => {
		const { sql, store } = fresh(BIG);
		store.declare(1, 1024);
		for (let p = 0; p < 2400; p++) store.write(p, img(p + 1), 1);
		const before = sql.writes;
		store.flush();
		expect(sql.writes - before).toBeLessThanOrEqual(store.stats().capsuleRows);
		expect(store.stats().capsuleRows).toBeGreaterThanOrEqual(1);
	});

	it('reads at most a frame’s own columns, not the capsule', () => {
		const { store, reopen } = wide();
		const stored = store.stats().storedBytes;
		const again = reopen();
		again.declare(1, 1024);
		again.read(1200, 1);
		const stats = again.stats();
		expect(stats.frameReadBytes).toBeGreaterThan(0);
		expect(stats.frameReadBytes).toBeLessThanOrEqual(2 * 131072);
		expect(stats.frameReadBytes).toBeLessThan(stored / 2);
		expect(stats.inflateOutBytes).toBeGreaterThan(0);
	});

	it('counts the bytes handed to the compressor', () => {
		const { store } = wide();
		expect(store.stats().deflateInBytes).toBeGreaterThanOrEqual(2400 * 1024 * 0.5);
	});

	it('refuses a capsule table in the single-column layout', () => {
		const db = new DatabaseSync(':memory:');
		db.exec(
			'CREATE TABLE __ddb_capsule(slot INTEGER PRIMARY KEY, seq INTEGER NOT NULL, dir BLOB NOT NULL, data BLOB NOT NULL)'
		);
		const store = new CapsuleStore(new NodeSql(db), SMALL);
		expect(() => store.open()).toThrow(StoreCorruptError);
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
		const space = obj.fragment!.space(7, 65536, { delta: false });
		const before = storage.sql.written;
		obj.ctx.storage.transactionSync(() => {
			obj.execSql('INSERT INTO node (nid) VALUES (1)');
			space.write(3, page(8, 65536));
		});
		await settle();
		expect(storage.sql.written - before).toBe(1);
		expect(obj.fragment!.stats().storedBytes).toBeGreaterThan(0);
		expect(obj.fragment!.stats().openBytes).toBe(0);
		expect(obj.fragment!.stats().deflateInBytes).toBeGreaterThan(0);
		const { obj: again } = await site(db);
		expect(again.fragment!.space(7, 65536).read(3)).toEqual(page(8, 65536));
		expect(again.fragment!.stats().frameReadBytes).toBeGreaterThan(0);
		again.fragment!.space(7, 65536).retire();
		await settle();
		const { obj: third } = await site(db);
		expect(third.fragment!.space(7, 65536).size()).toBe(0);
	});

	it('reports whether a transaction is open', async () => {
		const { obj } = await site(new DatabaseSync(':memory:'));
		const fragment = obj.fragment!;
		expect(fragment.inTransaction()).toBe(false);
		obj.ctx.storage.transactionSync(() => {
			expect(fragment.inTransaction()).toBe(true);
		});
		expect(fragment.inTransaction()).toBe(false);
	});

	it('drops the pages of a space written in a transaction that throws', async () => {
		for (const env of [CONTINUUM, { ...CONTINUUM, DURABLEDB_COALESCE: '0' }]) {
			const db = new DatabaseSync(':memory:');
			const { obj } = await site(db, env);
			obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
			await settle();
			const space = obj.fragment!.space(7, 65536);
			expect(() =>
				obj.ctx.storage.transactionSync(() => {
					space.write(2, page(9, 65536));
					obj.execSql('INSERT INTO node (nid) VALUES (1)');
					throw new Error('boom');
				})
			).toThrow('boom');
			await settle();
			const { obj: again } = await site(db, env);
			expect(again.fragment!.space(7, 65536).read(2)).toEqual(new Uint8Array(65536));
			expect(again.sql.exec('SELECT count(*) AS c FROM node').toArray()).toEqual([{ c: 0 }]);
		}
	});

	it('refuses an address space on a page store', async () => {
		const { obj } = await site(new DatabaseSync(':memory:'), { DURABLEDB_FRAGMENT: '1' });
		obj.execSql('CREATE TABLE node (nid INTEGER PRIMARY KEY)');
		expect(() => obj.fragment!.space(7, 65536)).toThrow('capsule store');
	});
});
