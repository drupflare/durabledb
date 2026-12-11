/**
 * The capsule directory: a self-describing header for one `__ddb_capsule` row. It carries every
 * domain's size, the live range tombstones, the host metadata, the frame table and the entries.
 * Every capsule carries the full metadata, sizes and tombstones, so the newest capsule alone states them.
 */
import { StoreCorruptError } from '../fragment/store.js';

export const MAGIC = 0x33434444;
export const DOMAIN_SPAN = 2 ** 32;
export const KIND_ZERO = 0;
export const KIND_FULL = 1;
export const KIND_DELTA = 2;
export const CODEC_RAW = 0;
export const CODEC_DEFLATE = 1;
export const CODEC_ZSTD = 2;

export interface FrameRec {
	raw: number;
	stored: number;
	at: number;
	codec: number;
	sum: number;
}

export interface Tomb {
	domain: number;
	from: number;
	at: number;
}

export interface DirEntry {
	domain: number;
	page: number;
	version: number;
	kind: number;
	frame: number;
	offset: number;
	length: number;
	anchor: number;
}

export interface Dir {
	seq: number;
	domains: { domain: number; pageSize: number; size: number }[];
	tombs: Tomb[];
	meta: [string, string][];
	frames: FrameRec[];
	entries: DirEntry[];
}

export function fnv1a(bytes: Uint8Array): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i]!, 0x01000193);
	return h >>> 0;
}

export function toBytes(v: unknown): Uint8Array {
	if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	throw new StoreCorruptError('CapsuleStore: BLOB column expected');
}

export function concat(parts: readonly Uint8Array[], length: number): Uint8Array {
	const out = new Uint8Array(length);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

export interface Zlib {
	deflateRawSync(data: Uint8Array, opts: { level: number }): Uint8Array;
	inflateRawSync(data: Uint8Array): Uint8Array;
	zstdCompressSync?(data: Uint8Array, opts: { params: Record<number, number> }): Uint8Array;
	zstdDecompressSync?(data: Uint8Array): Uint8Array;
	constants?: Record<string, number>;
}

interface Host {
	process?: { getBuiltinModule?: (id: string) => unknown };
}

// a static node:zlib import stops the worker starting without nodejs_compat
export function zlib(): Zlib | null {
	const host = (globalThis as unknown as Host).process;
	const mod = host?.getBuiltinModule?.('node:zlib') as Partial<Zlib> | undefined;
	return typeof mod?.deflateRawSync === 'function' && typeof mod.inflateRawSync === 'function'
		? (mod as Zlib)
		: null;
}

class Writer {
	readonly b: number[] = [];
	v(n: number): void {
		if (!Number.isSafeInteger(n) || n < 0)
			throw new RangeError(`CapsuleStore: bad directory value ${n}`);
		while (n >= 0x80) {
			this.b.push((n % 0x80) | 0x80);
			n = Math.floor(n / 0x80);
		}
		this.b.push(n);
	}
	s(x: string): void {
		const e = new TextEncoder().encode(x);
		this.v(e.length);
		for (const c of e) this.b.push(c);
	}
	u32(n: number): void {
		this.b.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255);
	}
}

class Reader {
	pos = 0;
	constructor(readonly b: Uint8Array) {}
	v(): number {
		let v = 0;
		let scale = 1;
		for (;;) {
			if (this.pos >= this.b.length)
				throw new StoreCorruptError('CapsuleStore: directory is truncated');
			const c = this.b[this.pos++]!;
			v += (c & 0x7f) * scale;
			if (c < 0x80) return v;
			scale *= 0x80;
		}
	}
	s(): string {
		const n = this.v();
		if (this.pos + n > this.b.length)
			throw new StoreCorruptError('CapsuleStore: directory string is truncated');
		const out = new TextDecoder().decode(this.b.subarray(this.pos, this.pos + n));
		this.pos += n;
		return out;
	}
	u32(): number {
		if (this.pos + 4 > this.b.length)
			throw new StoreCorruptError('CapsuleStore: directory is truncated');
		const b = this.b;
		const p = this.pos;
		this.pos += 4;
		return (b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24)) >>> 0;
	}
}

export function buildDir(d: Dir): Uint8Array {
	const w = new Writer();
	w.v(d.seq);
	w.v(d.domains.length);
	for (const x of d.domains) {
		w.v(x.domain);
		w.v(x.pageSize);
		w.v(x.size);
	}
	w.v(d.tombs.length);
	for (const t of d.tombs) {
		w.v(t.domain);
		w.v(t.from);
		w.v(t.at);
	}
	w.v(d.meta.length);
	for (const [k, v] of d.meta) {
		w.s(k);
		w.s(v);
	}
	w.v(d.frames.length);
	for (const f of d.frames) {
		w.v(f.raw);
		w.v(f.stored);
		w.v(f.at);
		w.v(f.codec);
		w.u32(f.sum);
	}
	w.v(d.entries.length);
	let prev = 0;
	for (const e of d.entries) {
		const key = e.domain * DOMAIN_SPAN + e.page;
		w.v(key >= prev ? (key - prev) * 2 : key * 2 + 1);
		prev = key;
		w.v(e.kind);
		w.v(d.seq - e.version);
		if (e.kind !== KIND_ZERO) {
			w.v(e.frame);
			w.v(e.offset);
			w.v(e.length);
		}
		if (e.kind === KIND_DELTA) w.v(e.version - e.anchor);
	}
	const body = Uint8Array.from(w.b);
	const z = zlib();
	const packed =
		z !== null && body.length > 256 ? toBytes(z.deflateRawSync(body, { level: 1 })) : null;
	const deflated = packed !== null && packed.length < body.length;
	const payload = deflated ? packed : body;
	const out = new Uint8Array(9 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, MAGIC, true);
	out[4] = deflated ? 1 : 0;
	view.setUint32(5, fnv1a(payload), true);
	out.set(payload, 9);
	return out;
}

export function parseDir(raw: Uint8Array): Dir {
	if (raw.length < 9) throw new StoreCorruptError('CapsuleStore: short directory');
	const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
	if (view.getUint32(0, true) !== MAGIC)
		throw new StoreCorruptError('CapsuleStore: directory has a bad magic');
	const payload = raw.subarray(9);
	if (fnv1a(payload) !== view.getUint32(5, true))
		throw new StoreCorruptError('CapsuleStore: directory fails its checksum');
	let body = payload;
	if (raw[4] === 1) {
		const z = zlib();
		if (z === null)
			throw new StoreCorruptError('CapsuleStore: directory is deflated; zlib is required');
		try {
			body = toBytes(z.inflateRawSync(payload));
		} catch (cause) {
			throw new StoreCorruptError('CapsuleStore: directory does not inflate', { cause });
		}
	} else if (raw[4] !== 0)
		throw new StoreCorruptError('CapsuleStore: unknown directory encoding');
	const r = new Reader(body);
	const seq = r.v();
	const domains = Array.from({ length: r.v() }, () => ({
		domain: r.v(),
		pageSize: r.v(),
		size: r.v()
	}));
	const tombs = Array.from({ length: r.v() }, () => ({ domain: r.v(), from: r.v(), at: r.v() }));
	const meta = Array.from({ length: r.v() }, () => [r.s(), r.s()] as [string, string]);
	const frames = Array.from({ length: r.v() }, () => ({
		raw: r.v(),
		stored: r.v(),
		at: r.v(),
		codec: r.v(),
		sum: r.u32()
	}));
	for (const f of frames) {
		if (f.codec !== CODEC_RAW && f.codec !== CODEC_DEFLATE && f.codec !== CODEC_ZSTD)
			throw new StoreCorruptError('CapsuleStore: unknown frame codec');
	}
	const n = r.v();
	const entries: DirEntry[] = [];
	let prev = 0;
	for (let i = 0; i < n; i++) {
		const kz = r.v();
		const key = kz % 2 === 0 ? prev + kz / 2 : (kz - 1) / 2;
		prev = key;
		const kind = r.v();
		if (kind > KIND_DELTA) throw new StoreCorruptError('CapsuleStore: unknown entry kind');
		const version = seq - r.v();
		let frame = 0;
		let offset = 0;
		let length = 0;
		if (kind !== KIND_ZERO) {
			frame = r.v();
			offset = r.v();
			length = r.v();
			if (frame >= frames.length || offset + length > frames[frame]!.raw) {
				throw new StoreCorruptError('CapsuleStore: entry runs past its frame');
			}
		}
		const anchor = kind === KIND_DELTA ? version - r.v() : 0;
		entries.push({
			domain: Math.floor(key / DOMAIN_SPAN),
			page: key % DOMAIN_SPAN,
			version,
			kind,
			frame,
			offset,
			length,
			anchor
		});
	}
	return { seq, domains, tombs, meta, frames, entries };
}
