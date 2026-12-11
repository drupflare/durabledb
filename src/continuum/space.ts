import type { CapsuleStore } from './store.js';

/**
 * A binary page domain in a capsule store, obtained from `fragment.space()`.
 * Changes share the packed store's flush with SQL and other domains. Domain 0 is reserved for SQLite.
 *
 * @since 1.1.0
 */
export interface AddressSpace {
	/**
	 * The domain identifier assigned when the space was opened.
	 * @since 1.1.0
	 */
	readonly domain: number;
	/**
	 * The fixed size, in bytes, of each page in this domain.
	 * @since 1.1.0
	 */
	readonly pageSize: number;
	/**
	 * Returns the logical size in bytes, including any staged changes.
	 * @since 1.1.0
	 */
	size(): number;
	/**
	 * Returns a copy of a page; pages beyond the logical size read as zero.
	 * @since 1.1.0
	 */
	read(page: number): Uint8Array;
	/**
	 * Stages a whole page and extends the logical size when needed.
	 * `bytes` must have exactly `pageSize` bytes.
	 * @since 1.1.0
	 */
	write(page: number, bytes: Uint8Array): void;
	/**
	 * Changes the logical size in bytes; a shrink discards data beyond the new end.
	 * @since 1.1.0
	 */
	truncate(bytes: number): void;
	/**
	 * Stages a tombstone for the domain's pages without deleting capsule rows.
	 * @since 1.1.0
	 */
	retire(): void;
}

/**
 * Options for `fragment.space()`.
 *
 * @since 1.1.0
 */
export interface SpaceOptions {
	/**
	 * Whether a rewritten page may be stored as a delta against its previous version. Defaults to
	 * `true`. Turn it off for a domain whose writes are mostly wholesale, to skip the anchor decode.
	 * It applies to this run only; a delta already stored still reads.
	 * @since 1.1.0
	 */
	delta?: boolean;
	/**
	 * Whether the first write of a page also writes its partner slot (page `p` pairs with `p ^ 1`, so
	 * pages 0 and 1, 2 and 3, and so on). The partner reads the same bytes as its first write, so its
	 * first rewrite is a delta and not a whole page. Defaults to `false`. Reading a partner that was never
	 * written returns the first write's bytes instead of zeros, so a caller must track which slot is
	 * committed. The size covers both slots of the last pair. It applies to this run only.
	 * @since 1.1.0
	 */
	shadow?: boolean;
}

export function addressSpace(
	store: CapsuleStore,
	domain: number,
	pageSize: number,
	touched: () => void,
	opts: SpaceOptions = {}
): AddressSpace {
	store.declare(domain, pageSize, opts);
	return {
		domain,
		pageSize,
		size: () => store.size(domain),
		read: (page) => store.read(page, domain),
		write: (page, bytes) => {
			store.write(page, bytes, domain);
			touched();
		},
		truncate: (bytes) => {
			store.truncate(bytes, domain);
			touched();
		},
		retire: () => {
			store.retire(domain);
			touched();
		}
	};
}
