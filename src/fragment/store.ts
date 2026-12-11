/**
 * Packed page store over a native SQLite table set. Imports nothing from the repo.
 *
 * Invariant: every byte at offset >= size reads as zero, committed or staged.
 */

export interface SqlLike {
	exec(
		sql: string,
		...bindings: unknown[]
	): {
		toArray(): Record<string, unknown>[];
		readonly rowsWritten: number;
		readonly rowsRead: number;
	};
}

export interface StoreOptions {
	pageSize?: number;
	fragPages?: number;
	ringSlots?: number;
	segmentCap?: number;
	cacheBytes?: number;
	/** Base bytes one flush may fold ahead of the ring; a slot that is needed now ignores it. */
	foldBytes?: number;
	/** Staged bytes allowed before a write spills them; the default is 4 MiB. */
	stageBytes?: number;
	/** True while the engine runs a transaction, so a spill is rolled back with it. */
	inTransaction?: () => boolean;
}

export interface StoreMark {
	staged: Map<number, Uint8Array | null>;
	stagedSize: number | null;
	zeroFrom: number;
	nextSeq: number;
	slotSeq: Map<number, number>;
}

/** Counters every packed store reports; `/__stats` and the runtime's totals read these. */
export interface StoreStats {
	segments: number;
	flushes: number;
	faults: number;
	cacheBytes: number;
	compactions: number;
	fullFolds: number;
	forcedFolds: number;
	fragmentsFolded: number;
	spills: number;
	writes: number;
	stagedBytes: number;
	stagedPeakBytes: number;
	flushBytesPeak: number;
	compressed: boolean;
	bytesSaved: number;
	checksumEntries: number;
	verifiedSegments: number;
}

/**
 * The surface the VFS, the runtime and the conversion passes use. `PageStore` (format 2) and
 * `CapsuleStore` (format 3, `src/continuum/store.ts`) implement it. A mark is opaque to callers.
 */
export interface PackedStore {
	readonly pageSize: number;
	open(): boolean;
	size(): number;
	read(pageNo: number): Uint8Array;
	write(pageNo: number, data: Uint8Array): void;
	truncate(bytes: number): void;
	spill(): number;
	stagedBytes(): number;
	dirty(): number;
	hasShrink(): boolean;
	pending(): boolean;
	flush(): { rows: number; segments: number; compacted: boolean };
	discard(): void;
	mark(): object;
	restore(mark: object): void;
	faults(): number;
	stats(): StoreStats;
}

export class StoreCorruptError extends Error {}
export class StoreFlushError extends Error {}

const FORMAT = 2;
// the platform allows 2,199,995 bytes per record; keep a margin under it
const MAX_RECORD_BYTES = 2097152;
const EMPTY_FOLDED = '{}';
const HEADER_BYTES = 16;
const ENTRY_BYTES = 13;
const KIND_FULL = 0;
const KIND_DELTA = 1;
// top bit of a segment's count word: data is deflate-raw. FORMAT stays 2 because old stores
// never set it; an old reader meets a header length mismatch on a deflated segment.
const DEFLATED = 0x80000000;
const DEFLATE_LEVEL = 1;
const MEMO_SEGMENTS = 4;

interface Entry {
	offset: number;
	length: number;
	kind: number;
}

interface Location {
	slot: number;
	seq: number;
	entry: Entry;
}

interface Segment {
	checksum: number;
	dbSize: number;
	deflated: boolean;
	pages: { page: number; entry: Entry }[];
}

interface Planned {
	taken: number;
	data: Uint8Array;
	idx: Uint8Array;
	pages: { page: number; entry: Entry }[];
	checksum: number;
	deflated: boolean;
	saved: number;
}

export class PageStore implements PackedStore {
	readonly pageSize: number;
	readonly #fragPages: number;
	readonly #ringSlots: number;
	readonly #segmentCap: number;
	readonly #cacheBytes: number;
	readonly #foldBytes: number;
	readonly #stageBytes: number;
	readonly #inTransaction: () => boolean;
	readonly #sql: SqlLike;
	// null is a staged zero page, kept without allocating 4 KiB per page
	readonly #staged = new Map<number, Uint8Array | null>();
	readonly #index = new Map<number, Location>();
	// index entries per segment seq; a segment with none is dead and its slot is free
	readonly #liveCount = new Map<number, number>();
	// per base fragment, the log seq up to which its pages are folded into the base row
	readonly #folded = new Map<number, number>();
	readonly #slotSeq = new Map<number, number>();
	// data checksum per live segment; the data itself is verified on its first read
	readonly #sums = new Map<number, number>();
	readonly #verified = new Set<number>();
	readonly #cache = new Map<number, Uint8Array>();
	// decoded segments by seq; a seq's bytes never change, so the key needs no slot
	readonly #memo = new Map<number, Uint8Array>();
	readonly #deflated = new Set<number>();
	#state: 'closed' | 'open' | 'failed' = 'closed';
	#stagedSize: number | null = null;
	// committed bytes at or past this offset read as zero; a staged shrink lowers it
	#zeroFrom = Infinity;
	#size = 0;
	#compacted = 0;
	#nextSeq = 1;
	#savedFolded = EMPTY_FOLDED;
	#faults = 0;
	#flushes = 0;
	#compactions = 0;
	#fullFolds = 0;
	#forcedFolds = 0;
	#fragmentsFolded = 0;
	#base: { frag: number; bytes: Uint8Array } | null = null;
	// first seq of the spilled segments not yet committed; null when every segment is committed
	#pendingFrom: number | null = null;
	// committed rows that spills leave alone; set at the transaction's first spill, cleared at commit
	#pinned: Set<number> | null = null;
	// the meta row that marks #pendingFrom in the table exists
	#marked = false;
	#spills = 0;
	#writes = 0;
	#stagedPeak = 0;
	#flushBytesPeak = 0;
	#bytesSaved = 0;

	constructor(sql: SqlLike, opts: StoreOptions = {}) {
		this.#sql = sql;
		this.pageSize = opts.pageSize ?? 4096;
		this.#fragPages = opts.fragPages ?? 64;
		this.#ringSlots = opts.ringSlots ?? 128;
		this.#segmentCap = opts.segmentCap ?? 524288;
		this.#cacheBytes = opts.cacheBytes ?? 1 << 20;
		this.#foldBytes = opts.foldBytes ?? 2 << 20;
		this.#stageBytes = opts.stageBytes ?? 4 << 20;
		this.#inTransaction = opts.inTransaction ?? (() => false);
		const counts = [
			this.pageSize,
			this.#fragPages,
			this.#ringSlots,
			this.#segmentCap,
			this.#foldBytes,
			this.#stageBytes
		];
		if (
			!counts.every((n) => Number.isInteger(n) && n > 0) ||
			this.#segmentCap < this.pageSize ||
			this.#segmentCap > MAX_RECORD_BYTES ||
			this.#fragPages * this.pageSize > MAX_RECORD_BYTES
		) {
			throw new RangeError('PageStore: invalid options');
		}
	}

	/** True when this call created the store and wrote its bootstrap rows. */
	open(): boolean {
		return this.#load(Infinity);
	}

	/**
	 * The store as it stood when `mark` was taken: spills made before it stay in the image and
	 * the staged pages come back. Call it after the native rollback of the frame: a spill in the
	 * frame may have reused the slot of a segment that was live at the mark.
	 */
	restore(mark: object): void {
		this.#restore(mark as StoreMark);
	}

	#restore(mark: StoreMark): void {
		this.#load(mark.nextSeq);
		// a frame's spill may have overwritten a dead row; the rollback puts its old seq back
		this.#slotSeq.clear();
		for (const [slot, seq] of mark.slotSeq) this.#slotSeq.set(slot, seq);
		this.#nextSeq = mark.nextSeq;
		this.#staged.clear();
		for (const [page, img] of mark.staged) this.#staged.set(page, img);
		this.#stagedSize = mark.stagedSize;
		this.#zeroFrom = mark.zeroFrom;
	}

	/** What a nested frame needs to undo the store's writes; staged images are never mutated. */
	mark(): StoreMark {
		return {
			staged: new Map(this.#staged),
			stagedSize: this.#stagedSize,
			zeroFrom: this.#zeroFrom,
			nextSeq: this.#nextSeq,
			slotSeq: new Map(this.#slotSeq)
		};
	}

	#load(until: number): boolean {
		this.#run('CREATE TABLE IF NOT EXISTS __ddb_base(frag INTEGER PRIMARY KEY, data BLOB)');
		this.#run(
			'CREATE TABLE IF NOT EXISTS __ddb_log(' +
				'slot INTEGER PRIMARY KEY, seq INTEGER, idx BLOB, isum INTEGER, data BLOB)'
		);
		this.#run('CREATE TABLE IF NOT EXISTS __ddb_meta(k TEXT PRIMARY KEY, v) WITHOUT ROWID');
		const meta = new Map(
			this.#select('SELECT k, v FROM __ddb_meta').map((r) => [String(r.k), r.v] as const)
		);
		const num = (k: string): number | undefined =>
			meta.has(k) ? Number(meta.get(k)) : undefined;
		const logRows = this.#select('SELECT slot, seq, idx, isum FROM __ddb_log');
		const created = !meta.has('format');
		if (created) {
			if (logRows.length > 0) throw new StoreCorruptError('PageStore: log rows without meta');
			this.#putMeta({
				format: FORMAT,
				pageSize: this.pageSize,
				fragPages: this.#fragPages,
				compacted: 0,
				size: 0
			});
		} else {
			if (num('format') !== FORMAT) {
				throw new StoreCorruptError(
					`PageStore: unsupported store format ${num('format')}, expected ${FORMAT}`
				);
			}
			if (num('pageSize') !== this.pageSize || num('fragPages') !== this.#fragPages) {
				throw new StoreCorruptError('PageStore: store geometry differs from options');
			}
		}

		const folded = parseFolded(meta.get('folded'));
		// a marker written at or after `until` belongs to the frame being undone
		const resuming = until !== Infinity;
		const marker = num('pending');
		const pendingFrom = marker !== undefined && marker < until ? marker : undefined;
		this.#pendingFrom = resuming ? (pendingFrom ?? null) : null;
		this.#pinned = null;
		this.#marked = pendingFrom !== undefined;
		this.#compacted = num('compacted') ?? 0;
		this.#size = num('size') ?? 0;
		this.#index.clear();
		this.#liveCount.clear();
		this.#folded.clear();
		for (const [frag, seq] of folded) this.#folded.set(frag, seq);
		this.#savedFolded = serializeFolded(folded);
		this.#slotSeq.clear();
		this.#sums.clear();
		this.#verified.clear();
		this.#cache.clear();
		this.#memo.clear();
		this.#deflated.clear();
		this.#base = null;

		let maxSeq = this.#compacted;
		const live: { slot: number; seq: number; segment: Segment }[] = [];
		for (const row of logRows) {
			const slot = Number(row.slot);
			const seq = Number(row.seq);
			this.#slotSeq.set(slot, seq);
			maxSeq = Math.max(maxSeq, seq);
			// segments from a spill that never committed are not part of the image
			if (seq > this.#compacted && seq < (resuming ? until : (pendingFrom ?? Infinity))) {
				const idx = toBytes(row.idx);
				if (fnv1a(idx) !== Number(row.isum)) {
					throw new StoreCorruptError(
						`PageStore: index of segment ${seq} fails its checksum`
					);
				}
				live.push({ slot, seq, segment: parseIdx(idx) });
			}
		}
		live.sort((a, b) => a.seq - b.seq);

		for (const { slot, seq, segment } of live) {
			for (const { page, entry } of segment.pages) {
				if (entry.kind === KIND_FULL && entry.length !== this.pageSize) {
					throw new StoreCorruptError(`PageStore: segment ${seq} entry out of bounds`);
				}
				if (seq <= (folded.get(this.#fragOf(page)) ?? 0)) continue;
				this.#place(page, { slot, seq, entry });
			}
			this.#sums.set(seq, segment.checksum);
			if (segment.deflated) this.#deflated.add(seq);
			this.#size = segment.dbSize;
		}

		this.#nextSeq = maxSeq + 1;
		this.#state = 'open';
		return created;
	}

	size(): number {
		this.#need();
		return this.#stagedSize ?? this.#size;
	}

	read(pageNo: number): Uint8Array {
		this.#need();
		this.#checkPage(pageNo);
		if (this.#staged.has(pageNo)) {
			return this.#staged.get(pageNo)?.slice() ?? new Uint8Array(this.pageSize);
		}
		if (pageNo * this.pageSize >= this.#visibleLimit()) return new Uint8Array(this.pageSize);
		const hit = this.#cache.get(pageNo);
		if (hit) {
			this.#cache.delete(pageNo);
			this.#cache.set(pageNo, hit);
			return hit.slice();
		}
		const img = this.#committedPage(pageNo, new Map());
		this.#remember(pageNo, img);
		return img.slice();
	}

	write(pageNo: number, data: Uint8Array): void {
		this.#need();
		this.#checkPage(pageNo);
		if (data.length !== this.pageSize) {
			throw new RangeError(`PageStore: page must be ${this.pageSize} bytes`);
		}
		this.#staged.set(pageNo, data.slice());
		this.#stagedSize = Math.max(this.size(), (pageNo + 1) * this.pageSize);
		this.#stagedPeak = Math.max(this.#stagedPeak, this.stagedBytes());
		if (this.stagedBytes() > this.#stageBytes && this.#inTransaction()) this.spill();
	}

	stagedBytes(): number {
		return this.#staged.size * this.pageSize;
	}

	/** A staged truncate that lowers the size; a spill does not carry it. */
	hasShrink(): boolean {
		return this.#zeroFrom !== Infinity;
	}

	/**
	 * Writes the changed staged pages as uncommitted full-page segments and drops them from memory.
	 * They join the image at the next flush; a reopen before then reads the committed image.
	 */
	spill(): number {
		this.#need();
		if (this.#zeroFrom !== Infinity) return 0;
		const changed = this.#changed();
		const keep = new Set(changed);
		for (const page of [...this.#staged.keys()]) {
			if (!keep.has(page)) this.#staged.delete(page);
		}
		if (changed.length === 0) return 0;

		const target = this.size();
		const from = (this.#pendingFrom ??= this.#nextSeq);
		if (!this.#marked) {
			this.#putMeta({ pending: from });
			this.#marked = true;
		}
		let bytes = 0;
		let todo = changed;
		const pinned = (this.#pinned ??= this.#committedSeqs(from));
		for (;;) {
			const seg = this.#plan(todo, target, true);
			const seq = this.#nextSeq;
			this.#writeSegment(this.#spillSlot(pinned), seq, seg, target);
			bytes += seg.data.length;
			todo = todo.slice(seg.taken);
			if (todo.length === 0) break;
		}

		for (const page of changed) this.#cache.delete(page);
		this.#staged.clear();
		this.#stagedSize = null;
		this.#base = null;
		this.#spills++;
		this.#writes++;
		this.#flushBytesPeak = Math.max(this.#flushBytesPeak, bytes);
		return bytes;
	}

	truncate(bytes: number): void {
		this.#need();
		if (!Number.isInteger(bytes) || bytes < 0) throw new RangeError('PageStore: bad size');
		const old = this.size();
		if (bytes < old) {
			const tail = bytes % this.pageSize;
			if (tail !== 0) {
				const edge = (bytes - tail) / this.pageSize;
				const img = this.read(edge);
				img.fill(0, tail);
				this.#staged.set(edge, img);
			}
			for (const p of this.#staged.keys()) {
				if (p * this.pageSize >= bytes) this.#staged.delete(p);
			}
			this.#zeroFrom = Math.min(this.#zeroFrom, bytes);
		}
		this.#stagedSize = bytes;
	}

	dirty(): number {
		return this.#staged.size;
	}

	/** True when a flush has something to settle, which includes a truncate that staged no page. */
	pending(): boolean {
		return this.#staged.size > 0 || this.#stagedSize !== null || this.#marked;
	}

	flush(): { rows: number; segments: number; compacted: boolean } {
		this.#need();
		try {
			const { bytes, ...result } = this.#flush();
			if (result.rows > 0) this.#writes++;
			this.#flushBytesPeak = Math.max(this.#flushBytesPeak, bytes);
			return result;
		} catch (cause) {
			this.#state = 'failed';
			this.#base = null;
			throw new StoreFlushError(
				'PageStore: flush failed; staging kept, call open() to retry',
				{
					cause
				}
			);
		}
	}

	discard(): void {
		if (this.#pendingFrom !== null) throw new Error('PageStore: discard with spilled pages');
		this.#staged.clear();
		this.#stagedSize = null;
		this.#zeroFrom = Infinity;
	}

	faults(): number {
		return this.#faults;
	}

	stats(): StoreStats {
		return {
			segments: this.#liveCount.size,
			flushes: this.#flushes,
			faults: this.#faults,
			cacheBytes: this.#cache.size * this.pageSize,
			compactions: this.#compactions,
			fullFolds: this.#fullFolds,
			forcedFolds: this.#forcedFolds,
			fragmentsFolded: this.#fragmentsFolded,
			spills: this.#spills,
			writes: this.#writes,
			stagedBytes: this.stagedBytes(),
			stagedPeakBytes: this.#stagedPeak,
			flushBytesPeak: this.#flushBytesPeak,
			compressed: zlib() !== null,
			bytesSaved: this.#bytesSaved,
			checksumEntries: this.#sums.size,
			verifiedSegments: this.#verified.size
		};
	}

	#flush(): { rows: number; segments: number; compacted: boolean; bytes: number } {
		const result = { rows: this.#promote(), segments: 0, compacted: false, bytes: 0 };
		const overflow = this.#foldOverflow();
		result.rows += overflow;
		if (overflow > 0) result.compacted = true;
		const target = this.size();
		const shrink = this.#zeroFrom < this.#size;
		const pages = this.#changed();
		if (pages.length === 0 && target === this.#size && !shrink) {
			this.#forget();
			return result;
		}

		this.#base = null;
		// a shrink is folded into the base first, so the new segment never needs to void pages
		// ponytail: each shrink folds the base; a size floor in the segment header avoids it
		if (shrink) {
			result.rows += this.#fullFold();
			result.compacted = true;
		}
		// the shrink is folded in; a later fold here must keep this flush's pages
		this.#zeroFrom = Infinity;
		const pumped = this.#pump();
		if (pumped > 0) {
			result.rows += pumped;
			result.compacted = true;
		}
		let todo = pages;
		for (;;) {
			const seg = this.#plan(todo, target);
			const seq = this.#nextSeq;
			const slot = seq % this.#ringSlots;
			const held = this.#slotSeq.get(slot);
			if (held !== undefined && this.#liveCount.has(held)) {
				result.rows += this.#foldSegment(held);
				result.compacted = true;
				this.#forcedFolds++;
				continue;
			}

			result.rows += this.#writeSegment(slot, seq, seg, target);
			result.bytes += seg.data.length;
			result.segments++;

			todo = todo.slice(seg.taken);
			if (todo.length === 0) break;
		}

		this.#forget();
		this.#flushes++;
		return result;
	}

	/** The spilled segments join the image: the next flush commits them with its own rows. */
	#promote(): number {
		this.#pendingFrom = null;
		this.#pinned = null;
		return this.#clearMarker();
	}

	#clearMarker(): number {
		if (!this.#marked) return 0;
		this.#marked = false;
		return this.#run("DELETE FROM __ddb_meta WHERE k = 'pending'");
	}

	// rows a transaction's spills must not overwrite: live at its first spill, plus the newest
	#committedSeqs(from: number): Set<number> {
		const pinned = new Set(this.#liveCount.keys());
		let top = -1;
		for (const seq of this.#slotSeq.values()) if (seq < from && seq > top) top = seq;
		pinned.add(top);
		return pinned;
	}

	// a spill takes a free ring slot, else the first free overflow slot; pinned rows are kept
	#spillSlot(pinned: Set<number>): number {
		const free = (slot: number) => {
			const held = this.#slotSeq.get(slot);
			return held === undefined || (!this.#liveCount.has(held) && !pinned.has(held));
		};
		const ring = this.#nextSeq % this.#ringSlots;
		if (free(ring)) return ring;
		for (let slot = this.#ringSlots; ; slot++) if (free(slot)) return slot;
	}

	// a commit folds every overflow segment, so their slots hold no live data and are reused
	#foldOverflow(): number {
		let rows = 0;
		for (const [slot, seq] of [...this.#slotSeq]) {
			if (slot >= this.#ringSlots && this.#liveCount.has(seq)) rows += this.#foldSegment(seq);
		}
		return rows;
	}

	// folds cover committed segments only; a spilled segment is newer than every fold mark
	#committedEnd(): number {
		return this.#pendingFrom ?? Infinity;
	}

	#writeSegment(slot: number, seq: number, seg: Planned, target: number): number {
		const rows = this.#run(
			'INSERT INTO __ddb_log(slot, seq, idx, isum, data) VALUES (?, ?, ?, ?, ?) ' +
				'ON CONFLICT(slot) DO UPDATE SET ' +
				'seq = excluded.seq, idx = excluded.idx, isum = excluded.isum, data = excluded.data',
			slot,
			seq,
			seg.idx,
			fnv1a(seg.idx),
			seg.data
		);
		const overwritten = this.#slotSeq.get(slot);
		if (overwritten !== undefined) {
			this.#memo.delete(overwritten);
			this.#deflated.delete(overwritten);
			this.#sums.delete(overwritten);
			this.#verified.delete(overwritten);
		}
		this.#slotSeq.set(slot, seq);
		this.#sums.set(seq, seg.checksum);
		if (seg.deflated) this.#deflated.add(seq);
		this.#bytesSaved += seg.saved;
		this.#nextSeq++;
		for (const { page, entry } of seg.pages) this.#place(page, { slot, seq, entry });
		this.#size = target;
		return rows;
	}

	/** Pages whose staged image differs from the committed one, in page order. */
	#changed(): number[] {
		const order = [...this.#staged.keys()].sort(
			(a, b) => (this.#index.get(a)?.seq ?? 0) - (this.#index.get(b)?.seq ?? 0)
		);
		const segs = new Map<number, Uint8Array>();
		const changed: number[] = [];
		for (const page of order) {
			const loc = this.#index.get(page);
			if (loc && !segs.has(loc.seq)) segs.clear();
			const img = this.#staged.get(page) ?? null;
			if (!sameImage(img, this.#committedPage(page, segs))) changed.push(page);
		}
		return changed.sort((a, b) => a - b);
	}

	#forget(): void {
		for (const p of this.#staged.keys()) this.#cache.delete(p);
		this.#staged.clear();
		this.#stagedSize = null;
		this.#zeroFrom = Infinity;
		this.#base = null;
	}

	/**
	 * Encodes the longest prefix of `todo` that fits one segment against the current base. A spill
	 * encodes full pages: a fold may move the base under a delta before the spill commits.
	 */
	#plan(todo: number[], target: number, full = false): Planned {
		const parts: Uint8Array[] = [];
		const pages: { page: number; entry: Entry }[] = [];
		let bytes = 0;
		for (const page of todo) {
			const img = this.#staged.get(page) ?? null;
			const delta = full ? null : encodeDelta(img, this.#baseImage(page), this.pageSize);
			const part = delta ?? img ?? new Uint8Array(this.pageSize);
			const rowBytes = bytes + part.length + HEADER_BYTES + (pages.length + 1) * ENTRY_BYTES;
			if (rowBytes > this.#segmentCap && pages.length > 0) break;
			const kind = delta ? KIND_DELTA : KIND_FULL;
			pages.push({ page, entry: { offset: bytes, length: part.length, kind } });
			parts.push(part);
			bytes += part.length;
		}

		const raw = new Uint8Array(bytes);
		let at = 0;
		for (const part of parts) {
			raw.set(part, at);
			at += part.length;
		}
		// the cap bounds the raw bytes, so the stored row is never over segmentCap
		const packed = deflate(raw);
		const data = packed ?? raw;
		const checksum = fnv1a(data);
		const idx = buildIdx(pages, checksum, target, packed !== null);
		return {
			taken: pages.length,
			data,
			idx,
			pages,
			checksum,
			deflated: packed !== null,
			saved: raw.length - data.length
		};
	}

	/**
	 * Folds ahead of the ring, at most `foldBytes` per flush, once the fragments that must
	 * be clear before a slot comes round again no longer fit the budget of the flushes left.
	 */
	#pump(): number {
		const perFlush = Math.ceil(this.#foldBytes / (this.#fragPages * this.pageSize));
		let rows = 0;
		for (let done = 0; done < perFlush; done++) {
			const frag = this.#dueFrag(perFlush);
			if (frag === undefined) break;
			rows += this.#foldFrag(frag);
		}
		return rows > 0 ? rows + this.#foldDone() : 0;
	}

	/** A fragment of the oldest live segment when the fragments up to some segment are over budget. */
	#dueFrag(perFlush: number): number | undefined {
		const bySeq = new Map<number, Set<number>>();
		for (const [page, loc] of this.#index) {
			if (loc.seq >= this.#committedEnd()) continue;
			const frags = bySeq.get(loc.seq) ?? new Set<number>();
			frags.add(this.#fragOf(page));
			bySeq.set(loc.seq, frags);
		}
		const owed = new Set<number>();
		let oldest: number | undefined;
		for (const seq of [...bySeq.keys()].sort((a, b) => a - b)) {
			const frags = bySeq.get(seq)!;
			oldest ??= Math.min(...frags);
			for (const frag of frags) owed.add(frag);
			// this flush and the ones before the slot of `seq` comes round again
			if (owed.size > perFlush * (seq + this.#ringSlots - this.#nextSeq)) return oldest;
		}
		return undefined;
	}

	/** Folds every fragment that segment `seq` still has live pages in; the slot is needed now. */
	#foldSegment(seq: number): number {
		let rows = 0;
		for (const frag of this.#fragsOf(seq)) rows += this.#foldFrag(frag);
		return rows + this.#foldDone();
	}

	/**
	 * Folds every live page into its base fragment, one fragment at a time, and drops every
	 * page at or past the visible size. Shortens base fragments that still hold bytes past it.
	 */
	#fullFold(): number {
		const keep = this.#visibleLimit();
		const fragLen = this.#fragPages * this.pageSize;
		let rows = 0;
		for (const page of [...this.#index.keys()]) {
			if (page * this.pageSize >= keep) this.#unplace(page);
		}

		for (const frag of this.#fragsOf()) rows += this.#foldFrag(frag);
		// after the folds: deltas are read against the unshortened base, whose tail they were made on
		if (keep < this.#size) {
			rows += this.#run(SHORTEN_BASE, keep, fragLen, fragLen, keep);
			this.#cache.clear();
		}

		const compacted = this.#nextSeq - 1;
		rows += this.#putMeta({ compacted, size: keep });
		this.#size = keep;
		this.#compacted = compacted;
		this.#folded.clear();
		rows += this.#foldDone();
		this.#fullFolds++;
		this.#sums.clear();
		this.#verified.clear();
		return rows;
	}

	/** Base fragments holding live pages, ascending; of one segment when `seq` is given. */
	#fragsOf(seq?: number): number[] {
		const frags = new Set<number>();
		for (const [page, loc] of this.#index) {
			if (loc.seq < this.#committedEnd() && (seq === undefined || loc.seq === seq)) {
				frags.add(this.#fragOf(page));
			}
		}
		return [...frags].sort((a, b) => a - b);
	}

	/** Writes one base fragment with its live pages applied; the segments' copies go dead. */
	#foldFrag(frag: number): number {
		const bytes = this.#fragBytes(frag);
		const pages: [number, Location][] = [];
		for (const [page, loc] of this.#index) {
			if (this.#fragOf(page) === frag && loc.seq < this.#committedEnd()) {
				pages.push([page, loc]);
			}
		}
		pages.sort(([, a], [, b]) => a.seq - b.seq);
		// pages sorted by segment: one decoded segment is live at a time
		const segs = new Map<number, Uint8Array>();
		for (const [page, loc] of pages) {
			if (!segs.has(loc.seq)) segs.clear();
			const at = (page - frag * this.#fragPages) * this.pageSize;
			bytes.set(this.#decodeLocation(loc, bytes.subarray(at, at + this.pageSize), segs), at);
		}
		const rows = this.#run(
			'INSERT INTO __ddb_base(frag, data) VALUES (?, ?) ' +
				'ON CONFLICT(frag) DO UPDATE SET data = excluded.data',
			frag,
			bytes
		);
		for (const [page] of pages) this.#unplace(page);
		this.#folded.set(frag, (this.#pendingFrom ?? this.#nextSeq) - 1);
		this.#fragmentsFolded++;
		return rows;
	}

	/** Persists the fold marks once per fold event; marks older than every live segment drop. */
	#foldDone(): number {
		let oldest = Infinity;
		for (const seq of this.#slotSeq.values()) {
			if (seq > this.#compacted) oldest = Math.min(oldest, seq);
		}
		for (const [frag, seq] of this.#folded) {
			if (seq < oldest) this.#folded.delete(frag);
		}
		this.#compactions++;
		this.#base = null;
		const text = serializeFolded(this.#folded);
		if (text === this.#savedFolded) return 0;
		const rows = this.#putMeta({ folded: text });
		this.#savedFolded = text;
		return rows;
	}

	#fragOf(page: number): number {
		return Math.floor(page / this.#fragPages);
	}

	#place(page: number, loc: Location): void {
		this.#unplace(page);
		this.#index.set(page, loc);
		this.#liveCount.set(loc.seq, (this.#liveCount.get(loc.seq) ?? 0) + 1);
	}

	#unplace(page: number): void {
		const old = this.#index.get(page);
		if (!old) return;
		this.#index.delete(page);
		const left = (this.#liveCount.get(old.seq) ?? 1) - 1;
		if (left > 0) {
			this.#liveCount.set(old.seq, left);
		} else {
			this.#liveCount.delete(old.seq);
			this.#memo.delete(old.seq);
		}
	}

	/** The committed image of a page, ignoring staging. */
	#committedPage(page: number, segs: Map<number, Uint8Array>): Uint8Array {
		if (page * this.pageSize >= this.#visibleLimit()) return new Uint8Array(this.pageSize);
		const base = this.#baseImage(page);
		const loc = this.#index.get(page);
		return loc ? this.#decodeLocation(loc, base, segs) : base.slice();
	}

	/** Committed bytes at or past this offset read as zero. */
	#visibleLimit(): number {
		return Math.min(this.#size, this.#zeroFrom);
	}

	#decodeLocation(loc: Location, base: Uint8Array, segs: Map<number, Uint8Array>): Uint8Array {
		let data = segs.get(loc.seq);
		if (!data) {
			data = this.#segmentBytes(loc.slot, loc.seq);
			segs.set(loc.seq, data);
		}
		return this.#decodeEntry(loc.entry, data, base);
	}

	#decodeEntry(entry: Entry, data: Uint8Array, base: Uint8Array): Uint8Array {
		const { offset, length, kind } = entry;
		if (offset + length > data.length) {
			throw new StoreCorruptError('PageStore: entry runs past its segment');
		}
		const enc = data.subarray(offset, offset + length);
		return kind === KIND_FULL ? enc.slice() : decodeDelta(enc, base);
	}

	/** The base page as of the last compaction, from a one-fragment memo that flush reuses. */
	#baseImage(page: number): Uint8Array {
		const frag = Math.floor(page / this.#fragPages);
		let base = this.#base;
		if (base?.frag !== frag) {
			base = { frag, bytes: this.#fragBytes(frag) };
			this.#base = base;
		}
		const at = (page - frag * this.#fragPages) * this.pageSize;
		return base.bytes.subarray(at, at + this.pageSize);
	}

	#fragBytes(frag: number): Uint8Array {
		const out = new Uint8Array(this.#fragPages * this.pageSize);
		const row = this.#select('SELECT data FROM __ddb_base WHERE frag = ?', frag)[0];
		if (row) out.set(toBytes(row.data).subarray(0, out.length));
		return out;
	}

	#segmentBytes(slot: number, seq: number): Uint8Array {
		const hit = this.#memo.get(seq);
		if (hit) {
			this.#memo.delete(seq);
			this.#memo.set(seq, hit);
			return hit;
		}
		const row = this.#select('SELECT seq, data FROM __ddb_log WHERE slot = ?', slot)[0];
		if (!row || Number(row.seq) !== seq) {
			throw new StoreCorruptError(`PageStore: segment ${seq} missing from slot ${slot}`);
		}
		const stored = toBytes(row.data);
		if (!this.#verified.has(seq)) {
			if (fnv1a(stored) !== this.#sums.get(seq)) {
				throw new StoreCorruptError(`PageStore: segment ${seq} fails its checksum`);
			}
			this.#verified.add(seq);
		}
		const data = this.#deflated.has(seq) ? inflate(stored, seq) : stored;
		this.#memo.set(seq, data);
		if (this.#memo.size > MEMO_SEGMENTS) this.#memo.delete(this.#memo.keys().next().value!);
		return data;
	}

	#putMeta(entries: Record<string, number | string>): number {
		let rows = 0;
		for (const [k, v] of Object.entries(entries)) {
			rows += this.#run(
				'INSERT INTO __ddb_meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
				k,
				v
			);
		}
		return rows;
	}

	#remember(page: number, img: Uint8Array): void {
		if (this.#cacheBytes < this.pageSize) return;
		this.#cache.set(page, img);
		while (this.#cache.size * this.pageSize > this.#cacheBytes) {
			this.#cache.delete(this.#cache.keys().next().value!);
		}
	}

	#checkPage(pageNo: number): void {
		if (!Number.isInteger(pageNo) || pageNo < 0) throw new RangeError('PageStore: bad page');
	}

	#need(): void {
		if (this.#state === 'open') return;
		if (this.#state === 'failed') {
			throw new StoreFlushError('PageStore: a flush failed; call open() to reload');
		}
		throw new Error('PageStore: call open() first');
	}

	#select(sql: string, ...bindings: unknown[]): Record<string, unknown>[] {
		const rows = this.#sql.exec(sql, ...bindings).toArray();
		this.#faults += rows.length;
		return rows;
	}

	#run(sql: string, ...bindings: unknown[]): number {
		const cursor = this.#sql.exec(sql, ...bindings);
		cursor.toArray();
		return cursor.rowsWritten;
	}
}

// bindings: keep, fragLen, fragLen, keep. substr() yields NULL for an emptied blob, hence coalesce.
const SHORTEN_BASE =
	"UPDATE __ddb_base SET data = coalesce(substr(data, 1, max(0, ? - frag * ?)), X'') " +
	'WHERE (frag + 1) * ? > ?';

function serializeFolded(folded: Map<number, number>): string {
	return JSON.stringify(Object.fromEntries([...folded].sort(([a], [b]) => a - b)));
}

function parseFolded(v: unknown): Map<number, number> {
	const out = new Map<number, number>();
	if (v === undefined) return out;
	let parsed: unknown;
	try {
		parsed = JSON.parse(String(v));
	} catch {
		throw new StoreCorruptError('PageStore: fold marks are not JSON');
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new StoreCorruptError('PageStore: fold marks are not an object');
	}
	for (const [k, seq] of Object.entries(parsed)) {
		const frag = Number(k);
		if (!Number.isInteger(frag) || frag < 0 || !Number.isInteger(seq) || seq < 0) {
			throw new StoreCorruptError('PageStore: bad fold mark');
		}
		out.set(frag, seq as number);
	}
	return out;
}

function sameImage(img: Uint8Array | null, committed: Uint8Array): boolean {
	if (img === null) return committed.every((b) => b === 0);
	return img.every((b, i) => b === committed[i]);
}

function toBytes(v: unknown): Uint8Array {
	if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	throw new StoreCorruptError('PageStore: BLOB column expected');
}

function fnv1a(bytes: Uint8Array): number {
	let h = 0x811c9dc5;
	for (const b of bytes) h = Math.imul(h ^ b, 0x01000193);
	return h >>> 0;
}

function buildIdx(
	pages: { page: number; entry: Entry }[],
	checksum: number,
	dbSize: number,
	deflated: boolean
) {
	const idx = new Uint8Array(HEADER_BYTES + pages.length * ENTRY_BYTES);
	const view = new DataView(idx.buffer);
	view.setUint32(0, pages.length | (deflated ? DEFLATED : 0), true);
	view.setUint32(4, checksum, true);
	view.setFloat64(8, dbSize, true);
	pages.forEach(({ page, entry }, i) => {
		const at = HEADER_BYTES + i * ENTRY_BYTES;
		view.setUint32(at, page, true);
		view.setUint32(at + 4, entry.offset, true);
		view.setUint32(at + 8, entry.length, true);
		view.setUint8(at + 12, entry.kind);
	});
	return idx;
}

function parseIdx(idx: Uint8Array): Segment {
	if (idx.byteLength < HEADER_BYTES)
		throw new StoreCorruptError('PageStore: short segment header');
	const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
	const word = view.getUint32(0, true);
	const count = word & ~DEFLATED;
	if (idx.byteLength !== HEADER_BYTES + count * ENTRY_BYTES) {
		throw new StoreCorruptError('PageStore: segment header length mismatch');
	}
	const pages: Segment['pages'] = [];
	for (let i = 0; i < count; i++) {
		const at = HEADER_BYTES + i * ENTRY_BYTES;
		const kind = view.getUint8(at + 12);
		if (kind !== KIND_FULL && kind !== KIND_DELTA) {
			throw new StoreCorruptError('PageStore: unknown entry kind');
		}
		const entry = {
			offset: view.getUint32(at + 4, true),
			length: view.getUint32(at + 8, true),
			kind
		};
		pages.push({ page: view.getUint32(at, true), entry });
	}
	return {
		checksum: view.getUint32(4, true),
		dbSize: view.getFloat64(8, true),
		deflated: (word & DEFLATED) !== 0,
		pages
	};
}

interface Zlib {
	deflateRawSync(data: Uint8Array, opts: { level: number }): Uint8Array;
	inflateRawSync(data: Uint8Array): Uint8Array;
}

interface Host {
	process?: { getBuiltinModule?: (id: string) => unknown };
}

// a static node:zlib import stops the worker starting without nodejs_compat
function zlib(): Zlib | null {
	const host = (globalThis as unknown as Host).process;
	const mod = host?.getBuiltinModule?.('node:zlib') as Partial<Zlib> | undefined;
	return typeof mod?.deflateRawSync === 'function' && typeof mod.inflateRawSync === 'function'
		? (mod as Zlib)
		: null;
}

/** The deflate-raw form of a segment, or null when zlib is absent or does not make it smaller. */
function deflate(raw: Uint8Array): Uint8Array | null {
	const z = zlib();
	if (z === null) return null;
	const packed = toBytes(z.deflateRawSync(raw, { level: DEFLATE_LEVEL }));
	return packed.length < raw.length ? packed : null;
}

function inflate(stored: Uint8Array, seq: number): Uint8Array {
	const z = zlib();
	if (z === null) {
		throw new StoreCorruptError(`PageStore: segment ${seq} is deflated; zlib is required`);
	}
	try {
		return toBytes(z.inflateRawSync(stored));
	} catch (cause) {
		throw new StoreCorruptError(`PageStore: segment ${seq} does not inflate`, { cause });
	}
}

function putVarint(out: number[], value: number): void {
	let v = value;
	while (v >= 0x80) {
		out.push((v % 0x80) | 0x80);
		v = Math.floor(v / 0x80);
	}
	out.push(v);
}

function getVarint(buf: Uint8Array, cur: { pos: number }): number {
	let v = 0;
	let scale = 1;
	for (;;) {
		if (cur.pos >= buf.length) throw new StoreCorruptError('PageStore: truncated varint');
		const b = buf[cur.pos++]!;
		v += (b & 0x7f) * scale;
		if (b < 0x80) return v;
		scale *= 0x80;
	}
}

/** XOR against the base, then (zeroRun, literalLen, literal) runs; null if not under `limit`. */
function encodeDelta(img: Uint8Array | null, base: Uint8Array, limit: number): Uint8Array | null {
	const x = img ? base.map((b, i) => b ^ img[i]!) : base.slice();
	const out: number[] = [];
	let i = 0;
	while (i < x.length) {
		let zeros = 0;
		while (i + zeros < x.length && x[i + zeros] === 0) zeros++;
		i += zeros;
		let lit = 0;
		while (i + lit < x.length && x[i + lit] !== 0) lit++;
		putVarint(out, zeros);
		putVarint(out, lit);
		for (let k = 0; k < lit; k++) out.push(x[i + k]!);
		i += lit;
		if (out.length >= limit) return null;
	}
	return Uint8Array.from(out);
}

function decodeDelta(enc: Uint8Array, base: Uint8Array): Uint8Array {
	const x = new Uint8Array(base.length);
	const cur = { pos: 0 };
	let i = 0;
	while (cur.pos < enc.length) {
		i += getVarint(enc, cur);
		const lit = getVarint(enc, cur);
		if (i + lit > x.length || cur.pos + lit > enc.length) {
			throw new StoreCorruptError('PageStore: delta overruns page');
		}
		x.set(enc.subarray(cur.pos, cur.pos + lit), i);
		cur.pos += lit;
		i += lit;
	}
	if (i !== x.length) throw new StoreCorruptError('PageStore: delta does not cover page');
	for (let k = 0; k < x.length; k++) x[k]! ^= base[k]!;
	return x;
}
