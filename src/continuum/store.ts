/**
 * Continuum store: transactional capsules over one native table.
 *
 * A capsule is one `__ddb_capsule` row: a directory and a run of frames, each frame at most
 * `frameBytes` raw and deflated on its own. An entry is a versioned image of one page of one domain:
 * ZERO, FULL, or a copy/add DELTA against an anchor version of the same page, never more than one
 * level deep. Domain 0 is the SQLite file. Other domains are binary address spaces a host declares.
 *
 * Invariants:
 * - Every byte at or past a domain's size reads as zero, committed or staged.
 * - An entry's version is the seq of the capsule that first wrote it; a carried copy keeps it.
 * - A shrink or a retire is a range tombstone `{domain, from, at}`: entries of that domain at or past
 *   `from` with a version below `at` are dead. It is carried in every capsule until no capsule older
 *   than `at` is left in a slot.
 * - Host metadata, domain sizes and tombstones ride in every capsule; the newest capsule states them.
 * - A capsule's slot is overwritten in place once nothing live points into it, since a delete is billed.
 * - Pages of binary domains are encoded when written and held as encoded bytes in the open capsule,
 *   so a spill writes full capsules rather than raw pages.
 */
import {
	type PackedStore,
	type SqlLike,
	StoreCorruptError,
	StoreFlushError,
	type StoreStats
} from '../fragment/store.js';
import { decodeDelta, encodeDelta } from './delta.js';
import {
	buildDir,
	CODEC_DEFLATE,
	CODEC_RAW,
	concat,
	type Dir,
	DOMAIN_SPAN,
	fnv1a,
	type FrameRec,
	KIND_DELTA,
	KIND_FULL,
	KIND_ZERO,
	parseDir,
	toBytes,
	type Tomb,
	zlib
} from './format.js';

export const CAPSULE_FORMAT = 3;
// the platform allows 2,199,995 bytes per record; a capsule keeps the same margin v1 keeps
const MAX_RECORD_BYTES = 2097152;
// bytes a directory needs per entry and per frame, counted before the directory is built
const ENTRY_BYTES = 24;
const FIXED_BYTES = 4096;
const UPSERT =
	'INSERT INTO __ddb_capsule(slot, seq, dir, data) VALUES (?, ?, ?, ?) ' +
	'ON CONFLICT(slot) DO UPDATE SET seq = excluded.seq, dir = excluded.dir, data = excluded.data';

export interface CapsuleOptions {
	/** Page size of domain 0, the SQLite file. */
	pageSize?: number;
	/** Stored bytes of one capsule row, directory included. */
	capsuleBytes?: number;
	/** Raw bytes of one frame; a read inflates one frame. */
	frameBytes?: number;
	cacheBytes?: number;
	/** Decoded frames kept for reads. */
	frameCacheBytes?: number;
	/** Staged SQLite bytes allowed in a transaction before a write spills them. */
	stageBytes?: number;
	/** Live bytes one commit may carry out of old capsules into its own slack. */
	cleanBytes?: number;
	/** Small capsules kept before a commit merges them; a merge starts at twice this many. */
	cleanSlack?: number;
	/** Copy/add deltas against a page's anchor version. */
	delta?: boolean;
	/** Domain 0 is a SQLite file: a commit whose only page-1 change is the change counter is held in memory. */
	sqliteHeader?: boolean;
	inTransaction?: () => boolean;
}

export interface CapsuleStats extends StoreStats {
	capsules: number;
	liveCapsules: number;
	slots: number;
	capsuleRows: number;
	compactionRows: number;
	zeroEntries: number;
	fullEntries: number;
	deltaEntries: number;
	elided: number;
	carried: number;
	carriedBytes: number;
	rawBytes: number;
	encodedBytes: number;
	storedBytes: number;
	tombstones: number;
	openBytes: number;
}

interface Loc {
	seq: number;
	frame: number;
	offset: number;
	length: number;
}

interface Cur {
	version: number;
	kind: number;
	loc: Loc | null;
	anchor: number;
}

interface Entry {
	key: number;
	kind: number;
	version: number;
	anchor: number;
	carried: boolean;
	// the anchor image's location when the entry was encoded; a delta decodes against it
	anchorLoc: Loc | null;
}

interface Capsule {
	slot: number;
	seq: number;
	frames: FrameRec[];
	live: number;
	liveBytes: number;
	rawBytes: number;
	stored: number;
}

/** The capsule a store is filling. Closed frames are deflated; the open frame is raw. */
interface Builder {
	seq: number;
	frames: { data: Uint8Array; raw: number; codec: number }[];
	open: Uint8Array[];
	openLen: number;
	stored: number;
	entries: Entry[];
	locs: Loc[];
	// the newest entry per key; an older one for the same key is dropped when the capsule is written
	latest: Map<number, number>;
	dead: Set<number>;
}

export interface CapsuleMark {
	staged: Map<number, Uint8Array | null>;
	sizes: Map<number, number>;
	shrinks: Map<number, number>;
	meta: Map<string, string>;
	metaDirty: boolean;
	transient: Map<number, Uint8Array>;
	nextSeq: number;
	builder: Builder;
}

export class CapsuleStore implements PackedStore {
	readonly pageSize: number;
	readonly format = CAPSULE_FORMAT;
	readonly #sql: SqlLike;
	readonly #capsuleBytes: number;
	readonly #frameBytes: number;
	readonly #cacheBytes: number;
	readonly #frameCacheBytes: number;
	readonly #stageBytes: number;
	readonly #cleanBytes: number;
	readonly #cleanSlack: number;
	readonly #delta: boolean;
	readonly #sqliteHeader: boolean;
	readonly #inTransaction: () => boolean;
	#state: 'closed' | 'open' | 'failed' = 'closed';
	// domain 0 pages wait raw until a commit; null is a staged zero page
	#staged = new Map<number, Uint8Array | null>();
	#stagedBytes = 0;
	#sizes = new Map<number, number>();
	#shrinks = new Map<number, number>();
	// a page-1 image whose only change is the change counter: read back, never written alone
	#transient = new Map<number, Uint8Array>();
	#domains = new Map<number, { pageSize: number; size: number }>();
	#tombs: Tomb[] = [];
	#meta = new Map<string, string>();
	#metaDirty = false;
	#index = new Map<number, Cur>();
	#anchors = new Map<number, { version: number; loc: Loc }>();
	#capsules = new Map<number, Capsule>();
	#slots = new Map<number, number>();
	#nextSeq = 1;
	#builder: Builder;
	#cache = new Map<number, Uint8Array>();
	#frames = new Map<string, Uint8Array>();
	#frameBytesHeld = 0;
	#verified = new Set<string>();
	#c = {
		flushes: 0,
		faults: 0,
		spills: 0,
		writes: 0,
		capsuleRows: 0,
		compactionRows: 0,
		zero: 0,
		full: 0,
		delta: 0,
		elided: 0,
		carried: 0,
		carriedBytes: 0,
		rawBytes: 0,
		encodedBytes: 0,
		storedBytes: 0,
		stagedPeak: 0,
		flushBytesPeak: 0
	};

	constructor(sql: SqlLike, opts: CapsuleOptions = {}) {
		this.#sql = sql;
		this.pageSize = opts.pageSize ?? 4096;
		this.#capsuleBytes = opts.capsuleBytes ?? MAX_RECORD_BYTES;
		this.#frameBytes = opts.frameBytes ?? 65536;
		this.#cacheBytes = opts.cacheBytes ?? 1 << 20;
		this.#frameCacheBytes = opts.frameCacheBytes ?? 2 << 20;
		this.#stageBytes = opts.stageBytes ?? 4 << 20;
		this.#cleanBytes = opts.cleanBytes ?? 1 << 20;
		this.#cleanSlack = opts.cleanSlack ?? 8;
		this.#delta = opts.delta ?? true;
		this.#sqliteHeader = opts.sqliteHeader ?? false;
		this.#inTransaction = opts.inTransaction ?? (() => false);
		const counts = [this.pageSize, this.#capsuleBytes, this.#frameBytes, this.#stageBytes];
		if (
			!counts.every((n) => Number.isInteger(n) && n > 0) ||
			this.#capsuleBytes > MAX_RECORD_BYTES ||
			this.#frameBytes < this.pageSize ||
			this.#frameBytes * 4 > this.#capsuleBytes
		) {
			throw new RangeError('CapsuleStore: invalid options');
		}
		this.#builder = this.#newBuilder(1);
	}

	/** The newest capsule's metadata value for `key`, read without opening a store. */
	static peekMeta(sql: SqlLike, key: string): string | undefined {
		const has = sql
			.exec(
				"SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '__ddb_capsule'"
			)
			.toArray();
		if (has.length === 0) return undefined;
		const row = sql
			.exec('SELECT dir FROM __ddb_capsule ORDER BY seq DESC LIMIT 1')
			.toArray()[0];
		if (row === undefined) return undefined;
		return new Map(parseDir(toBytes(row.dir)).meta).get(key);
	}

	/** The highest capsule seq, the store's packed position. */
	static position(sql: SqlLike): number {
		return Number(sql.exec('SELECT max(seq) AS s FROM __ddb_capsule').toArray()[0]?.s ?? 0);
	}

	/** True when this call created the store and wrote its bootstrap rows. */
	open(): boolean {
		this.#run(
			'CREATE TABLE IF NOT EXISTS __ddb_capsule(slot INTEGER PRIMARY KEY, seq INTEGER NOT NULL, dir BLOB NOT NULL, data BLOB NOT NULL)'
		);
		this.#run('CREATE TABLE IF NOT EXISTS __ddb_meta(k TEXT PRIMARY KEY, v) WITHOUT ROWID');
		const meta = new Map(
			this.#select('SELECT k, v FROM __ddb_meta').map((r) => [String(r.k), r.v] as const)
		);
		const created = !meta.has('format');
		if (created) {
			if (this.#select('SELECT 1 AS x FROM __ddb_capsule LIMIT 1').length > 0) {
				throw new StoreCorruptError('CapsuleStore: capsule rows without meta');
			}
			this.#run('INSERT INTO __ddb_meta(k, v) VALUES (?, ?)', 'format', CAPSULE_FORMAT);
			this.#run('INSERT INTO __ddb_meta(k, v) VALUES (?, ?)', 'pageSize', this.pageSize);
		} else if (Number(meta.get('format')) !== CAPSULE_FORMAT) {
			throw new StoreCorruptError(
				`CapsuleStore: unsupported store format ${meta.get('format')}, expected ${CAPSULE_FORMAT}`
			);
		} else if (Number(meta.get('pageSize')) !== this.pageSize) {
			throw new StoreCorruptError('CapsuleStore: store geometry differs from options');
		}
		this.#load();
		return created;
	}

	#load(): void {
		this.#index.clear();
		this.#anchors.clear();
		this.#capsules.clear();
		this.#slots.clear();
		this.#cache.clear();
		this.#frames.clear();
		this.#frameBytesHeld = 0;
		this.#verified.clear();
		this.#domains.clear();
		this.#meta.clear();
		this.#tombs = [];
		this.#domains.set(0, { pageSize: this.pageSize, size: 0 });
		const dirs: { slot: number; dir: Dir }[] = [];
		let top = 0;
		for (const row of this.#select('SELECT slot, seq, dir FROM __ddb_capsule')) {
			const dir = parseDir(toBytes(row.dir));
			if (dir.seq !== Number(row.seq)) {
				throw new StoreCorruptError(
					`CapsuleStore: capsule ${String(row.seq)} names seq ${dir.seq}`
				);
			}
			dirs.push({ slot: Number(row.slot), dir });
			this.#slots.set(Number(row.slot), dir.seq);
			top = Math.max(top, dir.seq);
		}
		dirs.sort((a, b) => a.dir.seq - b.dir.seq);
		const newest = dirs.at(-1)?.dir;
		if (newest !== undefined) {
			for (const d of newest.domains)
				this.#domains.set(d.domain, { pageSize: d.pageSize, size: d.size });
			this.#tombs = newest.tombs.slice();
			for (const [k, v] of newest.meta) this.#meta.set(k, v);
		}
		for (const { slot, dir } of dirs) {
			const raw = dir.frames.reduce((n, f) => n + f.raw, 0);
			const stored = dir.frames.reduce((n, f) => n + f.stored, 0);
			this.#capsules.set(dir.seq, {
				slot,
				seq: dir.seq,
				frames: dir.frames,
				live: 0,
				liveBytes: 0,
				rawBytes: raw,
				stored
			});
			for (const e of dir.entries) {
				if (this.#dead(e.domain, e.page, e.version)) continue;
				const key = e.domain * DOMAIN_SPAN + e.page;
				const loc =
					e.kind === KIND_ZERO
						? null
						: { seq: dir.seq, frame: e.frame, offset: e.offset, length: e.length };
				const cur = this.#index.get(key);
				if (cur === undefined || e.version > cur.version) {
					if (
						e.kind === KIND_DELTA &&
						cur !== undefined &&
						cur.version === e.anchor &&
						cur.loc !== null
					) {
						this.#anchors.set(key, { version: e.anchor, loc: cur.loc });
					} else if (
						e.kind !== KIND_DELTA ||
						this.#anchors.get(key)?.version !== e.anchor
					) {
						this.#anchors.delete(key);
					}
					this.#index.set(key, {
						version: e.version,
						kind: e.kind,
						loc,
						anchor: e.anchor
					});
				} else if (e.version === cur.version) {
					cur.loc = loc;
				} else if (cur.kind === KIND_DELTA && e.version === cur.anchor && loc !== null) {
					this.#anchors.set(key, { version: e.version, loc });
				}
			}
		}
		for (const [key, cur] of this.#index) {
			if (cur.kind === KIND_DELTA && this.#anchors.get(key)?.version !== cur.anchor) {
				throw new StoreCorruptError(
					`CapsuleStore: page ${key % DOMAIN_SPAN} of domain ${Math.floor(key / DOMAIN_SPAN)} has no anchor ${cur.anchor}`
				);
			}
		}
		this.#recount();
		this.#nextSeq = top + 1;
		this.#builder = this.#newBuilder(this.#nextSeq);
		this.#state = 'open';
	}

	// ---- domains and pages

	/** Declares a binary domain; its page size is fixed once declared. Domain 0 is the SQLite file. */
	declare(domain: number, pageSize: number): void {
		this.#need();
		if (!Number.isInteger(domain) || domain < 1 || domain >= 1 << 20)
			throw new RangeError('CapsuleStore: bad domain');
		if (!Number.isInteger(pageSize) || pageSize < 512 || pageSize > this.#frameBytes) {
			throw new RangeError('CapsuleStore: bad domain page size');
		}
		const d = this.#domains.get(domain);
		if (d !== undefined && d.pageSize !== pageSize) {
			throw new RangeError(`CapsuleStore: domain ${domain} has page size ${d.pageSize}`);
		}
		if (d === undefined) this.#domains.set(domain, { pageSize, size: 0 });
	}

	domains(): number[] {
		return [...this.#domains.keys()].filter((d) => d !== 0).sort((a, b) => a - b);
	}

	pageSizeOf(domain: number): number {
		const d = this.#domains.get(domain);
		if (d === undefined) throw new RangeError(`CapsuleStore: domain ${domain} is not declared`);
		return d.pageSize;
	}

	size(domain = 0): number {
		this.#need();
		return this.#sizes.get(domain) ?? this.#domains.get(domain)?.size ?? 0;
	}

	read(page: number, domain = 0): Uint8Array {
		this.#need();
		this.#checkPage(page);
		const ps = this.pageSizeOf(domain);
		const key = domain * DOMAIN_SPAN + page;
		if (this.#staged.has(key)) return this.#staged.get(key)?.slice() ?? new Uint8Array(ps);
		if (page * ps >= this.size(domain) || page * ps >= this.#committedVisible(domain))
			return new Uint8Array(ps);
		const open = this.#builder.latest.get(key);
		if (open !== undefined) return this.#builderImage(this.#builder, open, ps);
		const t = this.#transient.get(key);
		if (t !== undefined) return t.slice();
		const hit = this.#cache.get(key);
		if (hit !== undefined) {
			this.#cache.delete(key);
			this.#cache.set(key, hit);
			return hit.slice();
		}
		const img = this.#committed(key, ps);
		if (this.#cacheBytes >= ps) {
			this.#cache.set(key, img);
			let held = this.#cache.size * this.pageSize;
			while (held > this.#cacheBytes && this.#cache.size > 0) {
				this.#cache.delete(this.#cache.keys().next().value!);
				held -= this.pageSize;
			}
		}
		return img.slice();
	}

	write(page: number, data: Uint8Array, domain = 0): void {
		this.#need();
		this.#checkPage(page);
		const ps = this.pageSizeOf(domain);
		if (data.length !== ps) throw new RangeError(`CapsuleStore: page must be ${ps} bytes`);
		const key = domain * DOMAIN_SPAN + page;
		this.#sizes.set(domain, Math.max(this.size(domain), (page + 1) * ps));
		if (domain === 0) {
			if (!this.#staged.has(key)) this.#stagedBytes += ps;
			this.#staged.set(key, data.slice());
			this.#c.stagedPeak = Math.max(this.#c.stagedPeak, this.#stagedBytes);
			if (this.#stagedBytes > this.#stageBytes && this.#inTransaction()) this.spill();
			return;
		}
		// a binary page leaves the caller's memory now, as its encoded form in the open capsule
		this.#cache.delete(key);
		const committed =
			page * ps < this.#committedVisible(domain) ? this.#committed(key, ps) : null;
		const prior = this.#builder.latest.get(key);
		if (prior === undefined && committed !== null && same(data, committed)) return;
		if (
			prior === undefined &&
			committed === null &&
			isZero(data) &&
			this.#index.get(key) === undefined
		)
			return;
		this.#place(this.#encode(key, data, ps, committed), true);
	}

	truncate(bytes: number, domain = 0): void {
		this.#need();
		if (!Number.isInteger(bytes) || bytes < 0) throw new RangeError('CapsuleStore: bad size');
		const ps = this.pageSizeOf(domain);
		const old = this.size(domain);
		if (bytes < old) {
			const tail = bytes % ps;
			const edge = Math.floor(bytes / ps);
			const from = tail === 0 ? edge : edge + 1;
			if (tail !== 0) {
				const img = this.read(edge, domain);
				img.fill(0, tail);
				if (domain === 0) {
					if (!this.#staged.has(domain * DOMAIN_SPAN + edge)) this.#stagedBytes += ps;
					this.#staged.set(domain * DOMAIN_SPAN + edge, img);
				}
			}
			for (const k of [...this.#staged.keys()]) {
				if (Math.floor(k / DOMAIN_SPAN) === domain && k % DOMAIN_SPAN >= from) {
					this.#staged.delete(k);
					this.#stagedBytes -= ps;
				}
			}
			for (const k of [...this.#cache.keys()]) {
				if (Math.floor(k / DOMAIN_SPAN) === domain && k % DOMAIN_SPAN >= edge)
					this.#cache.delete(k);
			}
			const b = this.#builder;
			for (const [k, i] of [...b.latest]) {
				if (Math.floor(k / DOMAIN_SPAN) === domain && k % DOMAIN_SPAN >= from) {
					b.latest.delete(k);
					b.dead.add(i);
				}
			}
			this.#shrinks.set(domain, Math.min(this.#shrinks.get(domain) ?? Infinity, from));
			this.#sizes.set(domain, bytes);
			if (tail !== 0 && domain !== 0) {
				const img = this.read(edge, domain);
				img.fill(0, tail);
				this.#place(
					this.#encode(
						domain * DOMAIN_SPAN + edge,
						img,
						ps,
						this.#committed(domain * DOMAIN_SPAN + edge, ps)
					),
					true
				);
			}
			return;
		}
		this.#sizes.set(domain, bytes);
	}

	/** Every page of `domain` goes at the next commit: one tombstone in the capsule, no row deleted. */
	retire(domain: number): void {
		this.truncate(0, domain);
	}

	getMeta(key: string): string | undefined {
		return this.#meta.get(key);
	}

	/** Host metadata committed with the next capsule; the newest capsule's map is the store's. */
	setMeta(key: string, value: string): void {
		this.#need();
		if (this.#meta.get(key) === value) return;
		this.#meta.set(key, value);
		this.#metaDirty = true;
	}

	deleteMeta(key: string): void {
		this.#need();
		if (this.#meta.delete(key)) this.#metaDirty = true;
	}

	stagedBytes(): number {
		return this.#stagedBytes;
	}

	dirty(): number {
		return this.#staged.size + this.#builder.latest.size;
	}

	hasShrink(): boolean {
		return this.#shrinks.size > 0;
	}

	pending(): boolean {
		return (
			this.#staged.size > 0 ||
			this.#sizes.size > 0 ||
			this.#metaDirty ||
			this.#builder.entries.length > 0
		);
	}

	discard(): void {
		this.#staged.clear();
		this.#stagedBytes = 0;
		this.#sizes.clear();
		this.#shrinks.clear();
		this.#builder = this.#newBuilder(this.#nextSeq);
	}

	/** What a frame needs to undo the store's writes; the open capsule is copied, its frames shared. */
	mark(): CapsuleMark {
		const b = this.#builder;
		return {
			staged: new Map(this.#staged),
			sizes: new Map(this.#sizes),
			shrinks: new Map(this.#shrinks),
			meta: new Map(this.#meta),
			metaDirty: this.#metaDirty,
			transient: new Map(this.#transient),
			nextSeq: this.#nextSeq,
			builder: {
				...b,
				frames: b.frames.slice(),
				open: b.open.slice(),
				entries: b.entries.slice(),
				locs: b.locs.map((l) => ({ ...l })),
				latest: new Map(b.latest),
				dead: new Set(b.dead)
			}
		};
	}

	/**
	 * The store as it stood at `mark`. Call it after the native rollback of the frame: the rows are back
	 * as they were, so the store reloads them and puts the staged pages and the open capsule back.
	 */
	restore(mark: CapsuleMark): void {
		this.#load();
		this.#staged = new Map(mark.staged);
		this.#stagedBytes = 0;
		for (const k of this.#staged.keys())
			this.#stagedBytes += this.pageSizeOf(Math.floor(k / DOMAIN_SPAN));
		this.#sizes = new Map(mark.sizes);
		this.#shrinks = new Map(mark.shrinks);
		this.#meta = new Map(mark.meta);
		this.#metaDirty = mark.metaDirty;
		this.#transient = new Map(mark.transient);
		if (mark.nextSeq !== this.#nextSeq) {
			throw new StoreCorruptError(
				'CapsuleStore: restore found capsules the rollback should have removed'
			);
		}
		const b = mark.builder;
		this.#builder = {
			...b,
			frames: b.frames.slice(),
			open: b.open.slice(),
			entries: b.entries.slice(),
			locs: b.locs.map((l) => ({ ...l })),
			latest: new Map(b.latest),
			dead: new Set(b.dead)
		};
	}

	/** Writes staged pages and the open capsule as capsules inside the caller's transaction. */
	spill(): number {
		this.#need();
		const r = this.#commit(false);
		if (r.rows > 0) {
			this.#c.spills++;
			this.#c.writes++;
		}
		return r.bytes;
	}

	flush(): { rows: number; segments: number; compacted: boolean } {
		this.#need();
		try {
			const r = this.#commit(true);
			if (r.rows > 0) {
				this.#c.flushes++;
				this.#c.writes++;
			}
			return { rows: r.rows, segments: r.capsules, compacted: r.carried > 0 };
		} catch (cause) {
			this.#state = 'failed';
			throw new StoreFlushError(
				'CapsuleStore: flush failed; staging kept, call open() to retry',
				{ cause }
			);
		}
	}

	stats(): CapsuleStats {
		let stored = 0;
		let live = 0;
		for (const c of this.#capsules.values()) {
			stored += c.stored;
			if (c.live > 0) live++;
		}
		return {
			segments: this.#capsules.size,
			flushes: this.#c.flushes,
			faults: this.#c.faults,
			cacheBytes: this.#cache.size * this.pageSize,
			compactions: this.#c.carried > 0 ? 1 : 0,
			fullFolds: 0,
			forcedFolds: 0,
			fragmentsFolded: 0,
			spills: this.#c.spills,
			writes: this.#c.writes,
			stagedBytes: this.#stagedBytes,
			stagedPeakBytes: this.#c.stagedPeak,
			flushBytesPeak: this.#c.flushBytesPeak,
			compressed: zlib() !== null,
			bytesSaved: Math.max(0, this.#c.rawBytes - this.#c.storedBytes),
			checksumEntries: this.#capsules.size,
			verifiedSegments: this.#verified.size,
			capsules: this.#capsules.size,
			liveCapsules: live,
			slots: this.#slots.size,
			capsuleRows: this.#c.capsuleRows,
			compactionRows: this.#c.compactionRows,
			zeroEntries: this.#c.zero,
			fullEntries: this.#c.full,
			deltaEntries: this.#c.delta,
			elided: this.#c.elided,
			carried: this.#c.carried,
			carriedBytes: this.#c.carriedBytes,
			rawBytes: this.#c.rawBytes,
			encodedBytes: this.#c.encodedBytes,
			storedBytes: stored,
			tombstones: this.#tombs.length,
			openBytes: this.#builder.stored + this.#builder.openLen
		};
	}

	// ---- encoding

	#encode(
		key: number,
		img: Uint8Array,
		ps: number,
		committed: Uint8Array | null
	): Entry & { bytes: Uint8Array | null } {
		this.#c.rawBytes += ps;
		if (isZero(img)) {
			this.#c.zero++;
			return {
				key,
				kind: KIND_ZERO,
				version: 0,
				anchor: 0,
				carried: false,
				anchorLoc: null,
				bytes: null
			};
		}
		const cur = this.#index.get(key);
		if (
			this.#delta &&
			committed !== null &&
			cur !== undefined &&
			cur.kind !== KIND_ZERO &&
			cur.loc !== null
		) {
			const anchor =
				cur.kind === KIND_FULL
					? { version: cur.version, loc: cur.loc }
					: this.#anchors.get(key);
			if (anchor !== undefined) {
				const anchorImg = cur.kind === KIND_FULL ? committed : this.#image(anchor.loc, ps);
				// a delta past a quarter page deflates worse than the page it would replace
				const d = encodeDelta(img, anchorImg, ps >> 2);
				if (d !== null) {
					this.#c.delta++;
					this.#c.encodedBytes += d.length;
					return {
						key,
						kind: KIND_DELTA,
						version: 0,
						anchor: anchor.version,
						carried: false,
						anchorLoc: anchor.loc,
						bytes: d
					};
				}
			}
		}
		this.#c.full++;
		this.#c.encodedBytes += ps;
		return {
			key,
			kind: KIND_FULL,
			version: 0,
			anchor: 0,
			carried: false,
			anchorLoc: null,
			bytes: img.slice()
		};
	}

	#newBuilder(seq: number): Builder {
		return {
			seq,
			frames: [],
			open: [],
			openLen: 0,
			stored: 0,
			entries: [],
			locs: [],
			latest: new Map(),
			dead: new Set()
		};
	}

	#closeFrame(b: Builder): void {
		if (b.openLen === 0) return;
		const raw = concat(b.open, b.openLen);
		const z = zlib();
		const packed = z === null ? null : toBytes(z.deflateRawSync(raw, { level: 1 }));
		const deflated = packed !== null && packed.length < raw.length;
		const data = deflated ? packed : raw;
		b.frames.push({ data, raw: b.openLen, codec: deflated ? CODEC_DEFLATE : CODEC_RAW });
		b.stored += data.length;
		b.open = [];
		b.openLen = 0;
	}

	#room(b: Builder): number {
		const metaBytes = [...this.#meta].reduce(
			(n, [k, v]) => n + k.length * 3 + v.length * 3 + 8,
			0
		);
		return (
			this.#capsuleBytes -
			FIXED_BYTES -
			metaBytes -
			(this.#tombs.length + this.#shrinks.size) * 32 -
			(b.entries.length + 1) * ENTRY_BYTES -
			b.frames.length * 16 -
			b.stored -
			b.openLen
		);
	}

	/**
	 * Appends an entry to the open capsule. A capsule that cannot take it is written first when
	 * `write` is set, so a spill is always a full capsule; otherwise the entry is refused.
	 */
	#place(e: Entry & { bytes: Uint8Array | null }, write: boolean): boolean {
		let b = this.#builder;
		const len = e.bytes?.length ?? 0;
		if (len > 0 && b.openLen + len > this.#frameBytes) this.#closeFrame(b);
		if (this.#room(b) < len) {
			if (!write) return false;
			if (b.entries.length > 0) this.#writeBuilder();
			b = this.#builder;
			if (this.#room(b) < len)
				throw new StoreFlushError('CapsuleStore: an entry does not fit an empty capsule');
		}
		if (!e.carried) e.version = b.seq;
		const prior = b.latest.get(e.key);
		if (prior !== undefined && !e.carried) b.dead.add(prior);
		b.locs.push({ seq: b.seq, frame: b.frames.length, offset: b.openLen, length: len });
		b.entries.push({
			key: e.key,
			kind: e.kind,
			version: e.version,
			anchor: e.anchor,
			carried: e.carried,
			anchorLoc: e.anchorLoc
		});
		if (!e.carried) b.latest.set(e.key, b.entries.length - 1);
		if (e.bytes !== null && len > 0) {
			b.open.push(e.bytes);
			b.openLen += len;
		}
		return true;
	}

	#builderImage(b: Builder, i: number, ps: number): Uint8Array {
		const e = b.entries[i]!;
		const loc = b.locs[i]!;
		if (e.kind === KIND_ZERO) return new Uint8Array(ps);
		let frame: Uint8Array;
		if (loc.frame < b.frames.length) {
			const f = b.frames[loc.frame]!;
			frame = f.codec === CODEC_RAW ? f.data : inflate(f.data, f.raw, `open:${loc.frame}`);
		} else frame = concat(b.open, b.openLen);
		const bytes = frame.subarray(loc.offset, loc.offset + loc.length);
		if (e.kind === KIND_FULL) return bytes.slice();
		return decodeDelta(bytes, this.#image(e.anchorLoc!, ps), ps);
	}

	// ---- the commit

	#changed(): number[] {
		const out: number[] = [];
		for (const [key, img] of this.#staged) {
			const ps = this.pageSize;
			const page = key % DOMAIN_SPAN;
			const committed =
				page * ps >= this.#committedVisible(0)
					? new Uint8Array(ps)
					: this.#committed(key, ps);
			if (img === null ? isZero(committed) : same(img, committed)) {
				this.#transient.delete(key);
				continue;
			}
			// sqlite bumps the change counter in every write transaction; with the exclusive lock the
			// engine holds, nothing reads the stored copy back, so a counter-only change stays in memory
			if (key === 0 && img !== null && this.#sqliteHeader && counterOnly(img, committed)) {
				this.#transient.set(key, img);
				this.#c.elided++;
				continue;
			}
			out.push(key);
		}
		return out.sort((a, b) => a - b);
	}

	#commit(final: boolean): { rows: number; capsules: number; carried: number; bytes: number } {
		const before = this.#c.capsuleRows;
		const written0 = this.#c.storedBytes;
		const capsules0 = this.#capsules.size;
		for (const key of this.#changed()) {
			const img = this.#staged.get(key) ?? null;
			const committed =
				(key % DOMAIN_SPAN) * this.pageSize >= this.#committedVisible(0)
					? null
					: this.#committed(key, this.pageSize);
			this.#place(
				this.#encode(key, img ?? new Uint8Array(this.pageSize), this.pageSize, committed),
				true
			);
		}
		this.#staged.clear();
		this.#stagedBytes = 0;
		let carried = 0;
		const sizeChange = [...this.#sizes].some(
			([d, s]) => s !== (this.#domains.get(d)?.size ?? 0)
		);
		const owed =
			this.#builder.entries.length > this.#builder.dead.size ||
			sizeChange ||
			this.#metaDirty ||
			this.#shrinks.size > 0;
		if (final && owed) carried = this.#carry();
		if (owed || this.#builder.entries.length > 0) this.#writeBuilder();
		else this.#sizes.clear();
		if (final) this.#transient.forEach((_v, k) => this.#cache.delete(k));
		const rows = this.#c.capsuleRows - before;
		void capsules0;
		return { rows, capsules: rows, carried, bytes: this.#c.storedBytes - written0 };
	}

	/**
	 * Zero-row compaction: live entries of victim capsules move whole into the slack of the capsule
	 * this commit writes anyway, so freeing a slot never bills a row of its own.
	 */
	#carry(): number {
		// tiers, as an lsm merges: small capsules merge in a batch once there are twice the slack of
		// them, and a large one moves only once most of it is dead, so a byte is rewritten few times
		const small = this.#capsuleBytes / 8;
		const live = [...this.#capsules.values()].filter(
			(c) => c.live > 0 && c.seq !== this.#builder.seq
		);
		const smalls = live
			.filter((c) => c.stored < small)
			.sort((x, y) => x.liveBytes - y.liveBytes || x.seq - y.seq);
		const sparse = live
			.filter((c) => c.stored >= small && c.liveBytes < c.rawBytes / 2)
			.sort((x, y) => x.liveBytes - y.liveBytes || x.seq - y.seq);
		const victims: Capsule[] = [];
		if (smalls.length > this.#cleanSlack * 2)
			victims.push(...smalls.slice(0, smalls.length - this.#cleanSlack));
		victims.push(...sparse);
		if (victims.length === 0) return 0;
		let moved = 0;
		let bytes = 0;
		for (const victim of victims) {
			// a victim larger than what is left of the budget waits; a smaller one may still fit
			if (bytes + victim.liveBytes > this.#cleanBytes) continue;
			// room is counted in stored bytes, and carried frames compress about as the victim's did
			const need = ((victim.liveBytes * victim.stored) / Math.max(1, victim.rawBytes)) * 1.25;
			if (this.#room(this.#builder) < need + victim.live * ENTRY_BYTES + this.#frameBytes)
				continue;
			const moving: (Entry & { bytes: Uint8Array | null })[] = [];
			for (const [key, cur] of this.#index) {
				if (cur.loc?.seq !== victim.seq || this.#cut(key, cur.version)) continue;
				moving.push({
					key,
					kind: cur.kind,
					version: cur.version,
					anchor: cur.anchor,
					carried: true,
					anchorLoc: null,
					bytes: this.#raw(cur.loc).slice()
				});
			}
			for (const [key, a] of this.#anchors) {
				if (a.loc.seq !== victim.seq || this.#cut(key, a.version)) continue;
				moving.push({
					key,
					kind: KIND_FULL,
					version: a.version,
					anchor: 0,
					carried: true,
					anchorLoc: null,
					bytes: this.#raw(a.loc).slice()
				});
			}
			// a victim that does not fit whole stays where it is for what did not move; nothing is lost
			let placed = 0;
			for (const m of moving) {
				if (!this.#place(m, false)) break;
				placed++;
			}
			bytes += victim.liveBytes;
			this.#c.carried += placed;
			if (placed < moving.length) break;
			moved++;
		}
		this.#c.carriedBytes += bytes;
		return moved;
	}

	// a page that a staged shrink cuts is not carried
	#cut(key: number, version: number): boolean {
		const from = this.#shrinks.get(Math.floor(key / DOMAIN_SPAN));
		return from !== undefined && key % DOMAIN_SPAN >= from && version < this.#builder.seq;
	}

	#writeBuilder(): void {
		const b = this.#builder;
		this.#closeFrame(b);
		const tombs = this.#tombs.slice();
		for (const [domain, from] of this.#shrinks) tombs.push({ domain, from, at: b.seq });
		const frames: FrameRec[] = [];
		let at = 0;
		for (const f of b.frames) {
			frames.push({
				raw: f.raw,
				stored: f.data.length,
				at,
				codec: f.codec,
				sum: fnv1a(f.data)
			});
			at += f.data.length;
		}
		const data = concat(
			b.frames.map((f) => f.data),
			at
		);
		const keep: number[] = [];
		for (let i = 0; i < b.entries.length; i++) if (!b.dead.has(i)) keep.push(i);
		const domains = [...this.#domains].map(([domain, d]) => ({
			domain,
			pageSize: d.pageSize,
			size: this.#sizes.get(domain) ?? d.size
		}));
		const dir = buildDir({
			seq: b.seq,
			domains,
			tombs,
			meta: [...this.#meta],
			frames,
			entries: keep.map((i) => {
				const e = b.entries[i]!;
				const l = b.locs[i]!;
				return {
					domain: Math.floor(e.key / DOMAIN_SPAN),
					page: e.key % DOMAIN_SPAN,
					version: e.version,
					kind: e.kind,
					frame: l.frame,
					offset: l.offset,
					length: l.length,
					anchor: e.anchor
				};
			})
		});
		if (dir.length + data.length > MAX_RECORD_BYTES) {
			throw new StoreFlushError(`CapsuleStore: capsule ${b.seq} is over the record cap`);
		}
		const slot = this.#freeSlot(b);
		const rows = this.#run(UPSERT, slot, b.seq, dir, data);
		this.#c.capsuleRows += rows;
		if (keep.every((i) => b.entries[i]!.carried)) this.#c.compactionRows += rows;
		this.#c.storedBytes += dir.length + data.length;
		this.#c.flushBytesPeak = Math.max(this.#c.flushBytesPeak, dir.length + data.length);

		// the row is down; the in-memory state follows it
		const old = this.#slots.get(slot);
		if (old !== undefined) this.#forgetCapsule(old);
		this.#slots.set(slot, b.seq);
		const raw = frames.reduce((n, f) => n + f.raw, 0);
		this.#capsules.set(b.seq, {
			slot,
			seq: b.seq,
			frames,
			live: 0,
			liveBytes: 0,
			rawBytes: raw,
			stored: data.length
		});
		for (const [domain, from] of this.#shrinks) {
			for (const [key, cur] of [...this.#index]) {
				if (
					Math.floor(key / DOMAIN_SPAN) === domain &&
					key % DOMAIN_SPAN >= from &&
					cur.version < b.seq
				) {
					this.#index.delete(key);
					this.#anchors.delete(key);
					this.#cache.delete(key);
				}
			}
		}
		for (const i of keep) {
			const e = b.entries[i]!;
			const loc = e.kind === KIND_ZERO ? null : b.locs[i]!;
			if (e.carried) {
				const cur = this.#index.get(e.key);
				if (cur !== undefined && cur.version === e.version) cur.loc = loc;
				else {
					const a = this.#anchors.get(e.key);
					if (a !== undefined && a.version === e.version && loc !== null) a.loc = loc;
				}
				continue;
			}
			const cur = this.#index.get(e.key);
			if (e.kind === KIND_DELTA) {
				if (
					cur !== undefined &&
					cur.kind === KIND_FULL &&
					cur.version === e.anchor &&
					cur.loc !== null
				) {
					this.#anchors.set(e.key, { version: e.anchor, loc: cur.loc });
				}
			} else this.#anchors.delete(e.key);
			this.#index.set(e.key, { version: e.version, kind: e.kind, loc, anchor: e.anchor });
			this.#cache.delete(e.key);
			this.#transient.delete(e.key);
		}
		for (const d of domains)
			this.#domains.set(d.domain, { pageSize: d.pageSize, size: d.size });
		let oldest = Infinity;
		for (const seq of this.#slots.values()) oldest = Math.min(oldest, seq);
		this.#tombs = tombs.filter((t) => t.at > oldest);
		this.#shrinks.clear();
		this.#sizes.clear();
		this.#metaDirty = false;
		this.#nextSeq = b.seq + 1;
		this.#builder = this.#newBuilder(this.#nextSeq);
		this.#recount();
	}

	// a slot whose capsule holds nothing live once this capsule is down is overwritten in place; the
	// capsule being written may take the slot of a capsule it carries from, since one row replaces the other
	#freeSlot(b: Builder): number {
		const carried = new Set<string>();
		b.entries.forEach((e, i) => {
			if (e.carried && !b.dead.has(i)) carried.add(`${e.key}:${e.version}`);
		});
		const after = new Map<number, number>();
		const live = (loc: Loc | null) => {
			if (loc !== null) after.set(loc.seq, (after.get(loc.seq) ?? 0) + 1);
		};
		for (const [key, cur] of this.#index) {
			const anchor = this.#anchors.get(key);
			const i = b.latest.get(key);
			if (i === undefined) {
				if (!carried.has(`${key}:${cur.version}`)) live(cur.loc);
				if (anchor !== undefined && !carried.has(`${key}:${anchor.version}`))
					live(anchor.loc);
				continue;
			}
			// the new entry replaces the page; a delta keeps its anchor's capsule live
			const e = b.entries[i]!;
			if (e.kind === KIND_DELTA) live(e.anchorLoc);
		}
		let best: number | null = null;
		for (const [slot, seq] of this.#slots) {
			if ((after.get(seq) ?? 0) === 0 && (best === null || slot < best)) best = slot;
		}
		if (best !== null) return best;
		let s = 0;
		while (this.#slots.has(s)) s++;
		return s;
	}

	#forgetCapsule(seq: number): void {
		this.#capsules.delete(seq);
		for (const [id, v] of [...this.#frames]) {
			if (id.startsWith(`${seq}:`)) {
				this.#frames.delete(id);
				this.#frameBytesHeld -= v.length;
				this.#verified.delete(id);
			}
		}
	}

	#recount(): void {
		for (const c of this.#capsules.values()) {
			c.live = 0;
			c.liveBytes = 0;
		}
		const add = (loc: Loc | null) => {
			if (loc === null) return;
			const c = this.#capsules.get(loc.seq);
			if (c === undefined)
				throw new StoreCorruptError(
					`CapsuleStore: an entry names missing capsule ${loc.seq}`
				);
			c.live++;
			c.liveBytes += loc.length;
		};
		for (const cur of this.#index.values()) add(cur.loc);
		for (const a of this.#anchors.values()) add(a.loc);
	}

	// ---- committed reads

	#dead(domain: number, page: number, version: number): boolean {
		for (const t of this.#tombs)
			if (t.domain === domain && page >= t.from && version < t.at) return true;
		return false;
	}

	#committedVisible(domain: number): number {
		const d = this.#domains.get(domain);
		const size = d?.size ?? 0;
		const from = this.#shrinks.get(domain);
		return from === undefined ? size : Math.min(size, from * (d?.pageSize ?? this.pageSize));
	}

	#committed(key: number, ps: number): Uint8Array {
		const cur = this.#index.get(key);
		if (cur === undefined || cur.kind === KIND_ZERO || cur.loc === null)
			return new Uint8Array(ps);
		if (cur.kind === KIND_FULL) return this.#image(cur.loc, ps).slice();
		const anchor = this.#anchors.get(key);
		if (anchor === undefined)
			throw new StoreCorruptError(
				`CapsuleStore: delta without its anchor at page ${key % DOMAIN_SPAN}`
			);
		return decodeDelta(this.#raw(cur.loc), this.#image(anchor.loc, ps), ps);
	}

	#image(loc: Loc, ps: number): Uint8Array {
		const b = this.#raw(loc);
		if (b.length !== ps)
			throw new StoreCorruptError('CapsuleStore: an anchor is not a full page');
		return b;
	}

	#raw(loc: Loc): Uint8Array {
		const frame = this.#frame(loc.seq, loc.frame);
		if (loc.offset + loc.length > frame.length)
			throw new StoreCorruptError('CapsuleStore: entry runs past its frame');
		return frame.subarray(loc.offset, loc.offset + loc.length);
	}

	#frame(seq: number, idx: number): Uint8Array {
		const id = `${seq}:${idx}`;
		const hit = this.#frames.get(id);
		if (hit !== undefined) {
			this.#frames.delete(id);
			this.#frames.set(id, hit);
			return hit;
		}
		const c = this.#capsules.get(seq);
		const f = c?.frames[idx];
		if (c === undefined || f === undefined)
			throw new StoreCorruptError(`CapsuleStore: frame ${id} is missing`);
		// one row read returns only this frame's bytes, not the whole capsule
		const row = this.#select(
			'SELECT seq, substr(data, ?, ?) AS d FROM __ddb_capsule WHERE slot = ?',
			f.at + 1,
			f.stored,
			c.slot
		)[0];
		if (row === undefined || Number(row.seq) !== seq) {
			throw new StoreCorruptError(
				`CapsuleStore: capsule ${seq} is missing from slot ${c.slot}`
			);
		}
		const stored = toBytes(row.d);
		if (!this.#verified.has(id)) {
			if (stored.length !== f.stored || fnv1a(stored) !== f.sum)
				throw new StoreCorruptError(`CapsuleStore: frame ${id} fails its checksum`);
			this.#verified.add(id);
		}
		const data = f.codec === CODEC_RAW ? stored.slice() : inflate(stored, f.raw, id);
		this.#frames.set(id, data);
		this.#frameBytesHeld += data.length;
		while (this.#frameBytesHeld > this.#frameCacheBytes && this.#frames.size > 1) {
			const [k, v] = this.#frames.entries().next().value as [string, Uint8Array];
			this.#frames.delete(k);
			this.#frameBytesHeld -= v.length;
		}
		return data;
	}

	#checkPage(page: number): void {
		if (!Number.isInteger(page) || page < 0 || page >= DOMAIN_SPAN)
			throw new RangeError('CapsuleStore: bad page');
	}

	#need(): void {
		if (this.#state === 'open') return;
		if (this.#state === 'failed')
			throw new StoreFlushError('CapsuleStore: a flush failed; call open() to reload');
		throw new Error('CapsuleStore: call open() first');
	}

	#select(sql: string, ...bindings: unknown[]): Record<string, unknown>[] {
		const rows = this.#sql.exec(sql, ...bindings).toArray();
		this.#c.faults += rows.length;
		return rows;
	}

	#run(sql: string, ...bindings: unknown[]): number {
		const cursor = this.#sql.exec(sql, ...bindings);
		cursor.toArray();
		return cursor.rowsWritten;
	}
}

function inflate(stored: Uint8Array, raw: number, id: string): Uint8Array {
	const z = zlib();
	if (z === null)
		throw new StoreCorruptError(`CapsuleStore: frame ${id} is deflated; zlib is required`);
	let out: Uint8Array;
	try {
		out = toBytes(z.inflateRawSync(stored));
	} catch (cause) {
		throw new StoreCorruptError(`CapsuleStore: frame ${id} does not inflate`, { cause });
	}
	if (out.length !== raw)
		throw new StoreCorruptError(`CapsuleStore: frame ${id} inflates to the wrong length`);
	return out;
}

// the file change counter (24) and the version-valid-for number (92) move together on every commit
function counterOnly(img: Uint8Array, committed: Uint8Array): boolean {
	for (let i = 0; i < img.length; i++) {
		if (img[i] !== committed[i] && !((i >= 24 && i < 28) || (i >= 92 && i < 96))) return false;
	}
	return true;
}

function same(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function isZero(a: Uint8Array): boolean {
	for (let i = 0; i < a.length; i++) if (a[i] !== 0) return false;
	return true;
}
