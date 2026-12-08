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

| Field                                                        | Meaning                                                                                  |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `mode`, `pack`, `engineStarted`, `packedTables`              | Flag value, pack list as entries, engine state                                           |
| `flushes`, `segments`, `faults`, `heapBytes`                 | Counts from the store; any of them can be `null`                                         |
| `conversionError`                                            | The last conversion failure, or `null`                                                   |
| `stagedBytes`, `stagedPeakBytes`, `spills`, `flushBytesPeak` | Staged pages and spills within transactions                                              |
| `compressed`, `bytesSaved`                                   | Whether zlib is available, and bytes deflate removed                                     |
| `shadow`                                                     | `disabled`, `events`, `reads`, `readMismatches`, `writeMismatches`, and related counters |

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
