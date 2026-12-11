# Advanced Usage

Packed mode in full: turning it on, choosing tables, reverting, restoring a snapshot, running shadow
mode, reading the statistics, and writing a guard that survives the differences from native. The
[README](README.md) covers the basics. The measurements behind these behaviors are in
[TECHNICAL_REPORT.md](TECHNICAL_REPORT.md).

## Turn Packed Mode On

Set the flag and the compression flag on the Worker:

```jsonc
{
  "compatibility_flags": ["nodejs_compat"],
  "vars": {
    "DURABLEDB_FRAGMENT": "1"
  }
}
```

The next construction of each Durable Object converts its native tables into the packed store, before
the first statement runs. Conversion is inside `blockConcurrencyWhile`. A large database takes longer
to convert. The report has the local timings and the deployed time that is still unmeasured.

A site created with the flag on starts packed. Its store writes a `mode` row when the store is created,
so turning the flag off later reverts the site instead of hiding its tables.

Each construction runs one conversion pass. A forward pass runs first. A pending reverse pass waits for
the next construction when a forward pass is also due.

## Choose a Store Format

Set `DURABLEDB_STORE=capsules` alongside `DURABLEDB_FRAGMENT=1` to create a format 3 capsule store.
The default, `pages`, creates a format 2 page store. The setting does not change an existing store:
to change formats, revert to native, then enable packed mode again with the new setting. An invalid
store value throws `StoreKindError` at construction.

`DURABLEDB_COALESCE=1` defers capsule flushes across native writes and outer transaction boundaries.
It applies only to capsule stores and is off by default. Its implicit transaction assumptions have
been tested in local workerd, but not on a deployed object. See the report before enabling it.

`DURABLEDB_CODEC` picks how a capsule store compresses frames: `deflate:N` (default `deflate:1`),
`zstd:N`, or `raw`, which writes every frame uncompressed and costs more stored bytes. A frame that
zstd cannot compress, or that the runtime refuses, is deflated instead, and a store reads any codec
whatever the setting says. A store holding zstd frames needs a runtime with zstd to read them.
Stored bytes depend on the zlib build: the same Keel pages stored 14.2 MB under Node's zlib and
17.0 MB under Bun's, so compare figures from one runtime only. Keep the default. Zstandard saves
about 5% over deflate level 1, and raw frames cost more CPU on a deployed object, not less.

`fragment.hold()` returns a release function that delays scheduled packed flushes until all holds are
released. Release it in a `finally` block. A native write or `storage.sync()` flushes held writes first.
Do not acknowledge work whose durability depends on a hold before release.

`fragment.inTransaction()` is true while a transaction frame or a packed SQL transaction is open.
Inside one, `flush()` does nothing, and the transaction's own commit writes the staged pages in the
same native callback, so they roll back with it.

`fragment.space(domain, pageSize)` opens a binary address space on a capsule store. Domain 0 belongs
to SQLite. `read(page)` returns a page, `write(page, bytes)` stages a whole page, `truncate(bytes)`
changes its size, and `retire()` stages a tombstone for the domain. These changes share the store's
flush with packed SQL. The page size cannot exceed the store's frame size. Pass `{ delta: false }` as
a third argument to store every rewritten page whole, which skips decoding the previous version on
each write; it applies to that run only, and deltas already stored still read. Pass `{ shadow: true }`
to also write a page's partner slot (`p` pairs with `p ^ 1`) on its first write, so the partner's
first rewrite is a delta. A partner that was never written then reads the first write's bytes, not
zeros, so track which slot is committed. The size covers both slots of the last pair. In a shadow
space, writing zeros to a page that was never written records an explicit zero entry of a few
directory bytes. That entry is what keeps a later first write of the partner from filling a slot
that was committed as zeros.

A read of a page returns one 128 KiB column of its capsule and keeps only the frame, so a slice
that faults many pages reads many columns. On a deployed Keel chain that was 674 to 930 faults and
100 to 145 MB of column reads a slice, and it is where the slice's extra CPU follows. A column is
not cached, so two faults in the same column read it twice. The report has the figures.

## Choose Which Host Tables Pack

`DURABLEDB_NATIVE_PREFIX` (default `cfw_`) keeps every table with that prefix native. Every other table
is packed. `DURABLEDB_PACK` overrides the prefix rule for host tables. It takes a comma list of exact
names or `prefix*` patterns:

```jsonc
{
  "vars": {
    "DURABLEDB_FRAGMENT": "1",
    "DURABLEDB_PACK": "cache_*,sessions"
  }
}
```

Rules for the list:

- A malformed list throws at construction, whether the flag is on or off.
- `__ddb_*` cannot be listed. The store's own tables stay native, and listing one throws `PackListError`.
- Listing a table that starts with the native prefix moves it into the packed store on the next
  construction.
- Until a move back completes, a table that is no longer listed still routes packed.
- Removing a name from the list moves that table back to native on the next construction. The move copies
  in batches and records its cursor in the store, so it resumes after a restart. One restart is tested.
- A forward move of a listed table has no test for an interrupted copy.

## Revert to Native

Unset `DURABLEDB_FRAGMENT`, or set it to `0`. The next construction moves every packed table back to
native rows. Each reverse batch is atomic.

A failed reverse is retried on every construction. Q2 measured one case before the lane fixes: a packed
write between two attempts made the retry copy the whole database again. That case was not re-measured
after the fixes. Test a revert on a copy of a large site first.

Setting `DURABLEDB_FRAGMENT=shadow` on a converted object also reverses it, then keeps the mirror running.

## Restore a Snapshot

Bind an R2 bucket as `DURABLEDB_SNAPSHOT`. Before each forward conversion, the object streams a SQL dump
of its native tables to R2 as a multipart upload, at this key:

```text
durabledb/<id>/forward-2.sql
```

Each Durable Object id keeps one object. A completed upload replaces the previous one, and a failed
upload leaves it in place. The dump is the native state before conversion. Restore it into a new SQLite
file with the `sqlite3` CLI:

```sh
sqlite3 restored.db < forward-2.sql
```

The restore was checked with the `sqlite3` 3.45.1 CLI, and the restored `.dump` matched the source. That
check ran on a local file. Whether R2's multipart `complete` is atomic is assumed, not measured.

## Run Shadow Mode

`DURABLEDB_FRAGMENT=shadow` answers every statement from the native tables. The packed engine replays the
same writes against an in-memory mirror and compares its reads and writes with native. The statistics
count the differences in `shadow.readMismatches` and `shadow.writeMismatches`.

Use shadow mode on a staging Worker before the flag is `1`. Run representative traffic, and check that
both mismatch counts stay at zero.

Shadow mode has three costs:

- The mirror holds the whole packed database in memory, about as large as the packed bytes.
- The first packed statement builds the mirror. A 101.9 MiB database stalled about 5.6 s on that build.
- Shadow mode turns itself off when the native database exceeds 32 MiB, host tables included. The reason
  appears in `shadow.disabled` as a `ShadowLimitError` message, and native keeps answering.

## Read the Statistics

The object serves its statistics at `/__stats`, on its fetch handler. The `fragment` block has these
fields:

| Field                                                        | Meaning                                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `mode`, `pack`, `engineStarted`, `packedTables`              | Flag value, pack list as entries, engine state                                                 |
| `flushes`, `segments`, `faults`, `heapBytes`                 | Counts from the store; any of them can be `null`                                               |
| `conversionError`                                            | The last conversion failure, or `null`                                                         |
| `stagedBytes`, `stagedPeakBytes`, `spills`, `flushBytesPeak` | Staged pages and spills within transactions                                                    |
| `compressed`, `bytesSaved`                                   | Whether zlib is available, and bytes deflate removed                                           |
| `store`, `held`                                              | Open store format, and whether a hold is active                                                |
| `capsuleRows`, `compactionRows`                              | Capsule writes and compaction-only capsule writes                                              |
| `encodedBytes`, `carriedBytes`, `elided`                     | Page bytes encoded, live bytes carried, and page-1 counter-only commits elided                 |
| `frameReadBytes`, `deflateInBytes`, `inflateOutBytes`        | Bytes of BLOB columns read for frame reads, bytes compressed, and bytes decompressed for reads |
| `storedBytes`, `openBytes`                                   | Capsule row bytes written, and bytes in the capsule still being filled                         |
| `shadow`                                                     | `disabled`, `events`, `reads`, `readMismatches`, `writeMismatches`, and related counters       |

Two gaps matter when you read these:

- The store has no fold counter, so folds cannot be read from a deployed object.
- `queryCount` counts native statements only. Packed statements do not increase it. In the F1 runs, a
  flag-on object reported `queryCount` 0 after its lane. Use the flush counters and `fragment.packedTables`
  to judge packed activity.

## Differences From Native

| Behavior                           | Native                       | Packed                                      |
| ---------------------------------- | ---------------------------- | ------------------------------------------- |
| `rowsWritten` on a statement       | the rows the statement wrote | 0; billed rows count at the flush           |
| Integers above 2^53                | read lossy                   | read exactly                                |
| `CREATE TRIGGER` across engines    | allowed                      | throws `CrossEngineTriggerError`            |
| `INSERT ... SELECT` across engines | one statement                | atomic, split into one statement per engine |
| Catalog reads (`sqlite_master`)    | the native tables            | both engines, with `__ddb_*` hidden         |
| `changes()`, `last_insert_rowid()` | the last write               | the last write, on whichever engine ran it  |

A statement that names tables on both engines throws `MixedEngineError` before it runs.

## Write a Guard That Survives Packed Mode

Code that checks `rowsWritten` to detect a write sees 0 on a packed statement. Compare `total_changes()`
before and after the write instead:

```ts
function changesOf(site: SiteDurableObject): number {
  return Number(site.execSql('SELECT total_changes() AS n').rows[0]?.n);
}

function changedBy(site: SiteDurableObject, write: () => void): number {
  const before = changesOf(site);
  write();
  return changesOf(site) - before;
}
```

Limits of this guard:

- `total_changes()` answers for the engine that ran the last write. If the wrapped write touches tables on
  both engines, the difference covers only one of them. Keep the wrapped write on one engine, or test the
  guard against your own schema before relying on it.
- After a failed cross-engine copy in the same call, the counters can diverge from a native-only object.
  Treat the result as advisory in that case. The report's Limits section records the residual.

Test the guard on a packed table and on a native table in the same object. Confirm that a write of zero rows
returns 0 and a write of one row returns 1.
