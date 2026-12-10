/**
 * Copy/add deltas of one page against an anchor image of the same page.
 *
 * Wire form: a varint `h`. An even `h` is an ADD of `h >> 1` literal bytes that follow. An odd `h` is
 * a COPY of `(h >> 1) + MIN_COPY` bytes from `anchor[out + zigzag(varint)]`. A copy names any source
 * offset, so a b-tree cell that moved inside the page costs a copy and not a literal.
 */
import { StoreCorruptError } from '../fragment/store.js';

const MIN_COPY = 5;
const HASH_BITS = 12;
// equal bytes shorter than this between two differing runs are carried inside one add
const GAP = MIN_COPY + 3;

const table = new Int32Array(1 << HASH_BITS);

function key4(b: Uint8Array, i: number): number {
	return (
		Math.imul(b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24), 0x9e3779b1) >>>
		(32 - HASH_BITS)
	);
}

function put(out: number[], v: number): void {
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v >>>= 7;
	}
	out.push(v);
}

function get(buf: Uint8Array, cur: { pos: number }): number {
	let v = 0;
	let shift = 0;
	for (;;) {
		if (cur.pos >= buf.length || shift > 28)
			throw new StoreCorruptError('CapsuleStore: truncated delta varint');
		const b = buf[cur.pos++]!;
		v |= (b & 0x7f) << shift;
		if (b < 0x80) return v >>> 0;
		shift += 7;
	}
}

// changes that left every cell in place: equal runs copy at offset zero, no hash table is built
function encodeInPlace(img: Uint8Array, anchor: Uint8Array, limit: number): Uint8Array | null {
	const n = img.length;
	if (anchor.length !== n) return null;
	const out: number[] = [];
	let j = 0;
	while (j < n) {
		let eq = j;
		while (eq < n && img[eq] === anchor[eq]) eq++;
		if (eq - j >= MIN_COPY) {
			put(out, ((eq - j - MIN_COPY) << 1) | 1);
			put(out, 0);
			j = eq;
		}
		if (j === n) break;
		if (eq === n) {
			put(out, (n - j) << 1);
			for (let k = j; k < n; k++) out.push(img[k]!);
			break;
		}
		let end = Math.max(j, eq);
		for (;;) {
			while (end < n && img[end] !== anchor[end]) end++;
			let gap = end;
			while (gap < n && img[gap] === anchor[gap] && gap - end < GAP) gap++;
			if (gap < n && gap - end < GAP) end = gap;
			else break;
		}
		put(out, (end - j) << 1);
		for (let k = j; k < end; k++) out.push(img[k]!);
		j = end;
		if (out.length >= limit) return null;
	}
	return out.length >= limit ? null : Uint8Array.from(out);
}

/** The copy/add form of `img` against `anchor`, or null when it is not shorter than `limit`. */
export function encodeDelta(img: Uint8Array, anchor: Uint8Array, limit: number): Uint8Array | null {
	const fast = encodeInPlace(img, anchor, limit >> 1);
	if (fast) return fast;
	const n = img.length;
	const m = anchor.length;
	table.fill(-1);
	for (let i = 0; i + 4 <= m; i++) table[key4(anchor, i)] = i;
	const out: number[] = [];
	let lit = 0;
	let j = 0;
	let shift = 0;
	const literal = (end: number) => {
		if (end <= lit) return;
		put(out, (end - lit) << 1);
		for (let k = lit; k < end; k++) out.push(img[k]!);
	};
	while (j < n) {
		let best = 0;
		let src = -1;
		const s = j + shift;
		if (s >= 0 && s < m) {
			let l = 0;
			while (j + l < n && s + l < m && img[j + l] === anchor[s + l]) l++;
			if (l >= MIN_COPY) {
				best = l;
				src = s;
			}
		}
		if (best < 64 && j + 4 <= n) {
			const c = table[key4(img, j)]!;
			if (c >= 0 && c !== s) {
				let l = 0;
				while (j + l < n && c + l < m && img[j + l] === anchor[c + l]) l++;
				if (l > best) {
					best = l;
					src = c;
				}
			}
		}
		if (best >= MIN_COPY) {
			while (j > lit && src > 0 && img[j - 1] === anchor[src - 1]) {
				j--;
				src--;
				best++;
			}
			literal(j);
			const rel = src - j;
			put(out, ((best - MIN_COPY) << 1) | 1);
			put(out, rel >= 0 ? rel * 2 : -rel * 2 - 1);
			shift = rel;
			j += best;
			lit = j;
			if (out.length >= limit) return null;
		} else j++;
	}
	literal(n);
	return out.length >= limit ? null : Uint8Array.from(out);
}

export function decodeDelta(enc: Uint8Array, anchor: Uint8Array, length: number): Uint8Array {
	const out = new Uint8Array(length);
	const cur = { pos: 0 };
	let j = 0;
	while (cur.pos < enc.length) {
		const h = get(enc, cur);
		if ((h & 1) === 0) {
			const len = h >>> 1;
			if (j + len > length || cur.pos + len > enc.length)
				throw new StoreCorruptError('CapsuleStore: delta add overruns its page');
			out.set(enc.subarray(cur.pos, cur.pos + len), j);
			cur.pos += len;
			j += len;
		} else {
			const len = (h >>> 1) + MIN_COPY;
			const z = get(enc, cur);
			const src = j + ((z & 1) === 0 ? z >>> 1 : -((z + 1) >>> 1));
			if (src < 0 || src + len > anchor.length || j + len > length)
				throw new StoreCorruptError('CapsuleStore: delta copy overruns its anchor');
			out.set(anchor.subarray(src, src + len), j);
			j += len;
		}
	}
	if (j !== length) throw new StoreCorruptError('CapsuleStore: delta does not cover its page');
	return out;
}
