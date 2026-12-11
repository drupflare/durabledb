/**
 * Which store a native table set holds, and the packed table list wherever it lives. A store keeps
 * its format for life: `DURABLEDB_STORE` decides only what a new store is created as.
 */
import { PageStore, type PackedStore, type SqlLike, type StoreOptions } from '../fragment/store.js';
import { CAPSULE_FORMAT, CapsuleStore, type CapsuleOptions } from './store.js';

/**
 * The format used when creating a packed store. Existing stores retain their format.
 *
 * @since 1.1.0
 */
export type StoreKind = 'pages' | 'capsules';

/**
 * An invalid `DURABLEDB_STORE` value was supplied at object construction.
 *
 * @since 1.1.0
 */
export class StoreKindError extends Error {
	constructor(value: string) {
		super(`DURABLEDB_STORE must be 'pages' or 'capsules', not '${value}'`);
		this.name = 'StoreKindError';
	}
}

/** The kind a `DURABLEDB_STORE` value names; unset is pages. A value outside the two throws. */
export function parseStoreKind(value: string | undefined): StoreKind {
	if (value === undefined || value === '' || value === 'pages') return 'pages';
	if (value === 'capsules') return 'capsules';
	throw new StoreKindError(value);
}

/**
 * An invalid `DURABLEDB_CODEC` value was supplied at object construction.
 *
 * @since 1.1.0
 */
export class StoreCodecError extends Error {
	constructor(value: string) {
		super(
			`DURABLEDB_CODEC must be 'deflate', 'deflate:1'..'deflate:9', 'zstd:1'..'zstd:19' or 'raw', not '${value}'`
		);
		this.name = 'StoreCodecError';
	}
}

/** The frame codec options a `DURABLEDB_CODEC` value names; unset is deflate level 1. */
export function parseCodec(
	value: string | undefined
): Pick<CapsuleOptions, 'deflateLevel' | 'zstdLevel' | 'raw'> {
	if (value === undefined || value === '' || value === 'deflate') return {};
	if (value === 'raw') return { raw: true };
	const m = /^(deflate|zstd):(\d{1,2})$/.exec(value);
	const level = m === null ? 0 : Number(m[2]);
	if (m?.[1] === 'deflate' && level >= 1 && level <= 9) return { deflateLevel: level };
	if (m?.[1] === 'zstd' && level >= 1 && level <= 19) return { zstdLevel: level };
	throw new StoreCodecError(value);
}

function hasTable(sql: SqlLike, name: string): boolean {
	return (
		sql
			.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name)
			.toArray().length > 0
	);
}

/** The format number in `__ddb_meta`, or null when no store exists. */
export function storeFormat(sql: SqlLike): number | null {
	if (!hasTable(sql, '__ddb_meta')) return null;
	const row = sql.exec("SELECT v FROM __ddb_meta WHERE k = 'format'").toArray()[0];
	return row === undefined ? null : Number(row.v);
}

/** A store over `sql` in the format it already holds, or `kind` when none exists. Not yet opened. */
export function openStore(
	sql: SqlLike,
	opts: StoreOptions & CapsuleOptions,
	kind: StoreKind
): PackedStore {
	const format = storeFormat(sql);
	const capsules = format === null ? kind === 'capsules' : format === CAPSULE_FORMAT;
	if (!capsules) return new PageStore(sql, opts);
	return new CapsuleStore(sql, { ...opts, sqliteHeader: true });
}

/** The packed table list: a capsule store carries it in its newest capsule, else `__ddb_meta` has it. */
export function readTables(sql: SqlLike): string[] | null {
	if (storeFormat(sql) === CAPSULE_FORMAT) {
		const v = CapsuleStore.peekMeta(sql, 'tables');
		if (v !== undefined) return JSON.parse(v) as string[];
	}
	if (!hasTable(sql, '__ddb_meta')) return null;
	const row = sql.exec("SELECT v FROM __ddb_meta WHERE k = 'tables'").toArray()[0];
	return row === undefined ? null : (JSON.parse(String(row.v)) as string[]);
}

/** The store's packed position: the newest seq it has committed. */
export function packedPosition(sql: SqlLike): number {
	if (hasTable(sql, '__ddb_capsule')) return CapsuleStore.position(sql);
	if (!hasTable(sql, '__ddb_log')) return 0;
	const top = sql.exec('SELECT max(seq) AS s FROM __ddb_log').toArray()[0];
	const compacted = sql.exec("SELECT v FROM __ddb_meta WHERE k = 'compacted'").toArray()[0];
	return Math.max(Number(top?.s ?? 0), Number(compacted?.v ?? 0));
}

/** The native tables a store of either format keeps. */
export const STORE_TABLES = ['__ddb_base', '__ddb_log', '__ddb_capsule', '__ddb_meta'];
