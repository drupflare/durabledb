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

export function addressSpace(
	store: CapsuleStore,
	domain: number,
	pageSize: number,
	touched: () => void
): AddressSpace {
	store.declare(domain, pageSize);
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
