import type { Engine } from './engine.js';
import type { PackedStore as PageStore } from './store.js';

export class PageVfsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'PageVfsError';
	}
}

const OK = 0;
const CANTOPEN = 14;
const NOTFOUND = 12;
const IOERR_READ = 266;
const IOERR_WRITE = 778;
const IOERR_SHORT_READ = 522;
const IOERR_TRUNCATE = 1546;
const IOERR_FSTAT = 1802;
const IOERR_DELETE = 2570;

const OPEN_MAIN_DB = 0x100;
const OPEN_DELETEONCLOSE = 0x8;
const IOCAP_SAFE_APPEND_SEQUENTIAL_POWERSAFE = 0x200 | 0x400 | 0x1000;
const SECTOR_SIZE = 512;
const MAX_PATHNAME = 512;
// julian day 0 in unix milliseconds
const JULIAN_EPOCH_MS = 210866760000000;

class MemFile {
	bytes = new Uint8Array(0);
	size = 0;

	read(at: number, out: Uint8Array): number {
		const n = Math.max(0, Math.min(out.length, this.size - at));
		out.set(this.bytes.subarray(at, at + n));
		return n;
	}

	write(at: number, src: Uint8Array): void {
		this.grow(at + src.length);
		this.bytes.set(src, at);
		this.size = Math.max(this.size, at + src.length);
	}

	truncate(size: number): void {
		if (size < this.size) this.bytes.fill(0, size, this.size);
		else this.grow(size);
		this.size = size;
	}

	private grow(cap: number): void {
		if (cap <= this.bytes.length) return;
		const next = new Uint8Array(Math.max(cap, this.bytes.length * 2));
		next.set(this.bytes);
		this.bytes = next;
	}
}

// the first error a store-backed callback hit, per store; a throw across wasm would corrupt sqlite
const failures = new WeakMap<PageStore, unknown>();

/** The error that made a VFS callback return IOERR for this store, cleared by the read. */
export function takeVfsError(store: PageStore): unknown {
	const error = failures.get(store);
	failures.delete(store);
	return error;
}

interface Handle {
	// null is the main database, served from the PageStore
	file: MemFile | null;
	name: string | null;
	deleteOnClose: boolean;
}

/**
 * A synchronous wa-sqlite VFS over a PageStore. Method names and pointer arguments follow
 * the libvfs.js contract; the heap is read through a getter because memory growth detaches it.
 */
export class PageVfs {
	readonly mxPathname = MAX_PATHNAME;
	readonly #store: PageStore;
	readonly #heap: () => Uint8Array;
	readonly #handles = new Map<number, Handle>();
	readonly #named = new Map<string, MemFile>();
	readonly #encoder = new TextEncoder();
	readonly #decoder = new TextDecoder();
	#mainName: string | null = null;

	constructor(
		readonly name: string,
		store: PageStore,
		heap: () => Uint8Array
	) {
		this.#store = store;
		this.#heap = heap;
	}

	hasAsyncMethod(): boolean {
		return false;
	}

	xOpen(_pVfs: number, zName: number, pFile: number, flags: number, pOutFlags: number): number {
		const name = zName === 0 ? null : this.#cstr(zName);
		if (flags & OPEN_MAIN_DB) {
			this.#mainName = name;
			this.#handles.set(pFile, { file: null, name, deleteOnClose: false });
		} else {
			let file = name === null ? undefined : this.#named.get(name);
			if (name !== null && !file) {
				file = new MemFile();
				this.#named.set(name, file);
			}
			this.#handles.set(pFile, {
				file: file ?? new MemFile(),
				name,
				deleteOnClose: (flags & OPEN_DELETEONCLOSE) !== 0
			});
		}
		if (pOutFlags !== 0) this.#view().setInt32(pOutFlags, flags, true);
		return OK;
	}

	xDelete(_pVfs: number, zName: number): number {
		const name = this.#cstr(zName);
		if (name === this.#mainName) return IOERR_DELETE;
		this.#named.delete(name);
		return OK;
	}

	xAccess(_pVfs: number, zName: number, _flags: number, pResOut: number): number {
		const name = this.#cstr(zName);
		const exists = name === this.#mainName || this.#named.has(name);
		this.#view().setInt32(pResOut, exists ? 1 : 0, true);
		return OK;
	}

	xFullPathname(_pVfs: number, zName: number, nOut: number, zOut: number): number {
		const bytes = this.#encoder.encode(this.#cstr(zName));
		if (bytes.length + 1 > nOut) return CANTOPEN;
		const heap = this.#heap();
		heap.set(bytes, zOut);
		heap[zOut + bytes.length] = 0;
		return OK;
	}

	xGetLastError(): number {
		return OK;
	}

	xRandomness(_pVfs: number, nBuf: number, zBuf: number): number {
		crypto.getRandomValues(this.#heap().subarray(zBuf, zBuf + nBuf));
		return nBuf;
	}

	xSleep(): number {
		return 0;
	}

	xCurrentTime(_pVfs: number, pJulianDay: number): number {
		this.#view().setFloat64(pJulianDay, Date.now() / 86400000 + 2440587.5, true);
		return OK;
	}

	xCurrentTimeInt64(_pVfs: number, pTime: number): number {
		this.#view().setBigInt64(pTime, BigInt(Date.now() + JULIAN_EPOCH_MS), true);
		return OK;
	}

	xClose(pFile: number): number {
		const handle = this.#handles.get(pFile);
		this.#handles.delete(pFile);
		if (handle?.deleteOnClose && handle.name !== null) this.#named.delete(handle.name);
		return OK;
	}

	xRead(pFile: number, pData: number, iAmt: number, lo: number, hi: number): number {
		return this.#guard(IOERR_READ, () => {
			const handle = this.#handle(pFile);
			const out = this.#heap().subarray(pData, pData + iAmt);
			const at = offsetOf(lo, hi);
			const got = handle.file ? handle.file.read(at, out) : this.#readMain(at, out);
			out.fill(0, got);
			return got === iAmt ? OK : IOERR_SHORT_READ;
		});
	}

	xWrite(pFile: number, pData: number, iAmt: number, lo: number, hi: number): number {
		return this.#guard(IOERR_WRITE, () => {
			const handle = this.#handle(pFile);
			const src = this.#heap().subarray(pData, pData + iAmt);
			const at = offsetOf(lo, hi);
			if (handle.file) {
				handle.file.write(at, src);
				return OK;
			}
			const ps = this.#store.pageSize;
			if (iAmt !== ps || at % ps !== 0) {
				throw new PageVfsError(
					`main file write of ${iAmt} bytes at ${at}; page size is ${ps}`
				);
			}
			this.#store.write(at / ps, src);
			return OK;
		});
	}

	xTruncate(pFile: number, lo: number, hi: number): number {
		return this.#guard(IOERR_TRUNCATE, () => {
			const handle = this.#handle(pFile);
			const size = offsetOf(lo, hi);
			if (handle.file) handle.file.truncate(size);
			else this.#store.truncate(size);
			return OK;
		});
	}

	xSync(): number {
		return OK;
	}

	xFileSize(pFile: number, pSize: number): number {
		return this.#guard(IOERR_FSTAT, () => {
			const handle = this.#handle(pFile);
			const size = handle.file ? handle.file.size : this.#store.size();
			this.#view().setBigInt64(pSize, BigInt(size), true);
			return OK;
		});
	}

	xLock(): number {
		return OK;
	}

	xUnlock(): number {
		return OK;
	}

	xCheckReservedLock(_pFile: number, pResOut: number): number {
		this.#view().setInt32(pResOut, 0, true);
		return OK;
	}

	// a null method pointer makes sqlite3_open_v2 trap, so every slot the build may call needs a body
	xFileControl(): number {
		return NOTFOUND;
	}

	xSectorSize(): number {
		return SECTOR_SIZE;
	}

	xDeviceCharacteristics(): number {
		return IOCAP_SAFE_APPEND_SEQUENTIAL_POWERSAFE;
	}

	#guard(code: number, fn: () => number): number {
		try {
			return fn();
		} catch (error) {
			if (!failures.has(this.#store)) failures.set(this.#store, error);
			return code;
		}
	}

	#handle(pFile: number): Handle {
		const handle = this.#handles.get(pFile);
		if (!handle) throw new PageVfsError(`no open file at ${pFile}`);
		return handle;
	}

	#readMain(at: number, out: Uint8Array): number {
		const size = this.#store.size();
		const n = Math.max(0, Math.min(out.length, size - at));
		const ps = this.#store.pageSize;
		for (let done = 0; done < n;) {
			const pos = at + done;
			const page = Math.floor(pos / ps);
			const within = pos - page * ps;
			const take = Math.min(ps - within, n - done);
			out.set(this.#store.read(page).subarray(within, within + take), done);
			done += take;
		}
		return n;
	}

	#cstr(ptr: number): string {
		const heap = this.#heap();
		let end = ptr;
		while (heap[end] !== 0) end++;
		return this.#decoder.decode(heap.subarray(ptr, end));
	}

	#view(): DataView {
		const heap = this.#heap();
		return new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
	}
}

// Emscripten passes int64 arguments as two int32 halves.
function offsetOf(lo: number, hi: number): number {
	return hi * 2 ** 32 + (lo >>> 0);
}

const registered = new WeakMap<Engine, Set<string>>();

/**
 * Registers a PageVfs named `name` on the engine, opens the main file on it and applies the
 * pragmas the packed path depends on. The store must already be open.
 */
export function openPacked(engine: Engine, store: PageStore, name: string): number {
	const names = registered.get(engine) ?? new Set<string>();
	registered.set(engine, names);
	if (names.has(name)) throw new PageVfsError(`vfs ${name} is already registered on this engine`);
	names.add(name);

	// engine exposes no heap accessor, and the vfs needs the live HEAPU8 after memory growth
	engine.registerVfs(new PageVfs(name, store, () => engine.heap()));
	const db = engine.open(name, name);
	engine.exec(
		db,
		'PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=MEMORY; ' +
			`PRAGMA page_size=${store.pageSize}; PRAGMA cache_size=-256; ` +
			'PRAGMA temp_store=MEMORY; PRAGMA synchronous=OFF'
	);
	return db;
}
