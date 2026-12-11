# Technical Report: Packed Storage for Durable Object SQLite

What `drupflare/durabledb` does, what the packed mode measured, and what it did not. Written for maintainers. Every figure carries its method and says whether it came from a deployed Durable Object, local workerd or Node. Where a lane result file does not record a date, this report does not give one.

## Contents

- [Executive Summary](#executive-summary)
- [Billing Model](#billing-model)
- [Architecture](#architecture)
- [What Was Measured](#what-was-measured)
- [What Was Tried and Refuted](#what-was-tried-and-refuted)
- [Continuum (Format 3)](#continuum-format-3)
- [Deployed Keel Slices](#deployed-keel-slices)
- [Platform Limits](#platform-limits)
- [Instrument Rules](#instrument-rules)
- [Limits](#limits)

## Executive Summary

Packed mode moves a table into a SQLite engine that runs inside the Worker, and stores that engine's pages as BLOB rows. The platform bills rows written, so a change that touches many index entries costs one row per BLOB row instead of one per index entry. The measured gain is real on the two fixtures run deployed, and the sample is small.

Findings, in order of how much they should change a decision:

1. **The billed-row reduction is about 5x and 8.5x on two deployed fixtures.** `lagoon_cachebackend` (free plan) billed a mean of 9,039.5 rows flag off and 1,797.0 flag on, 5.03x. `simple_oauth_21` (paid plan) billed 23,945.5 off and 2,824.5 on, 8.48x. Each arm had two runs. The spread inside one arm reached 53%, so these ratios are a direction, not a precise figure.
2. **Store geometry matters as much as the engine.** In an offline sweep of 500 events across four fixtures, a 128-slot ring with 512 KiB segments billed 7,601 rows against 9,497 for the 64-slot, 256 KiB control (-20%). Flushes over 1 MiB fell from 66 to 19. That sweep was one seed on Node and the billing rule was not checked on a deployed object.
3. **Packing costs little per statement.** Deployed, a read through the custom engine took 2.89 us against 9.03 us for native `sql.exec` in the same run. Updates took 5.33 us against 7.65 us. Local Node overhead of the facade on a point read is within 0.3 us of raw SQLite after the route cache. An upsert costs about 1.8 to 2.0 us more.
4. **Commit latency follows bytes, not rows.** Deployed commit latency held near 19 to 21 ms from 4 to 1,200 rows and up to a 256 KiB BLOB. It rose to 31 ms at 1 MiB and 58 ms at 2 MiB.
5. **Keel's tables stay native.** Keel's epoch rows were about one third of a 72,674-row meter reading, not the bulk of it. Its rows are already full-size, so packing them as they are saves little. Keel is covered by the native default, and the rule that keeps `cfw_` tables native stays in place.
6. **Keel's checkpoint pages on `space()` write about 11x fewer rows and cost about 1 s more CPU a slice, deployed.** One deployed chain per arm enabled five core modules in 108 slices: 1,957 rows against 22,708 for the epoch store, with a warm-slice CPU median of 2,448 ms against 1,453 ms. A second pass found the extra CPU is not frame compression and tracks the fault count. Net cost is lower in dollars, and slices stay a few seconds long. See [Deployed Keel Slices](#deployed-keel-slices).
7. **Packed mode is opt-in and not reviewed since its last fixes.** Two independent reviews (Q1, Q2) found critical defects before the fixes in lanes X1 to X12c. Those fixes have tests. No review has run on the final tree. The open items are in [Limits](#limits).

## Billing Model

The billing unit was measured with `cursor.rowsWritten` on local workerd (2026-12-06, fragmentation plan, Billing Unit table):

| Statement                                        |        Rows billed |
| ------------------------------------------------ | -----------------: |
| INSERT of a 64 KiB, 2 MB or 8 MB BLOB            |             1 each |
| UPDATE or upsert of a 2 MB BLOB                  |                  1 |
| INSERT into a table with 3 indexes               |                  4 |
| DELETE from that table                           |                  1 |
| 10 INSERTs in a `transactionSync` that throws    | 40 counted, 0 kept |
| `SELECT last_insert_rowid()`, `SELECT changes()` |                  0 |

Writes inside a `transactionSync` that throws are still counted.

The fixtures billed on deployed objects (F1, below) were read from each site's own `rowsToday` meter, from `/serve-stats` before and after each lane. The account-wide counter that `live-deploy` prints is not usable for this, because it mixes every object on the account. The local rule was not checked against deployed billing beyond those meter reads.

The revision 2 plan states that index entries carried 77 to 86 percent of the native charge on its fixtures. No lane result in the record re-measures that share, so this report does not rely on it.

For the certification workload, the worker's count was about 1.75 billed rows per fill on the fill side alone (`free-envelope.ts:725`). V2 counted 4 native rows per refilled page: a purge DELETE, a queue INSERT, a fill upsert and a queue DELETE. Packing the page and queue tables, with one flush per event, would bring that down. This is arithmetic on the worker's counts, not a measured result.

## Architecture

### Routing

- A table is native if its name starts with the native prefix (default `cfw_`) and is not listed in `DURABLEDB_PACK`. Every other table is packed. `__ddb_*` is always native.
- A statement naming tables on both sides throws `MixedEngineError` before it runs. A trigger across engines throws `CrossEngineTriggerError` (X5, option b).
- `runtime.ts` holds a route cache of 512 entries keyed by SQL text. It is cleared in `#drop()` and `#refreshSchema()` (X14). A catalog change therefore invalidates it.

### Facade and Transaction Bracket

`runtime.ts` (`FragmentRuntime`) supplies a facade with the `SqlStorage` shape and a `ctx` proxy. `transactionSync` wraps the caller's callback in an engine savepoint, so a throw rolls back both sides. A nested frame that rolls back after store writes restores the store to its mark after the native rollback (X12c). Each restore re-reads the log index. The 200-seed nested fuzz had 239 inner rollbacks after a spill, and per-frame cost on packed-insert frames was +1.2 us in Node.

Flush points: a microtask queued on the first dirty page; the end of a wrapped `transactionSync`; and before a native write when no engine transaction is open. The third point bills more than it needs to. Every non-SELECT native statement flushes staged pages first, so interleaved native and packed writes cost one flush each (Q2 item 7). X8 kept this rule pending a platform fact about whether one synchronous block commits as a unit.

### Store

`store.ts` (`PageStore`) keeps the engine's pages as rows:

- `__ddb_base`: one row per fragment of 64 pages (256 KiB at the 4 KiB page size).
- `__ddb_log`: a ring of 128 segment slots, each capped at 512 KiB. Slots are overwritten, not deleted, because a delete is billed.
- `__ddb_meta`: mode, format, compacted position, packed table list, and a `pending` marker for uncommitted spills.

Compaction folds the ring into the base fragments as it fills. Folds run incrementally in a pump bounded by `foldBytes` (2 MiB), which cut the worst flush from 203 rows and +50 MiB to 10 rows and +1 MiB (X2). A transaction whose staged pages exceed 4 MiB spills them to uncommitted segments (X10). A spilled segment holds its ring slot until commit, so a transaction whose spilled segments exceed the ring (about 64 MB at the defaults) fails with `StoreSpillError`.

Segments are deflated with `deflateRawSync` at level 1 through `process.getBuiltinModule('node:zlib')`. A static import of `node:zlib` stops the Worker from starting without `nodejs_compat` (E4), so the store never uses one. A decoded-segment memo of four entries keyed by sequence number cut log reads from 12,971 to 582 at 101.9 MiB (D2), and cut forward time by 28 to 39 percent.

### Engine

`build/engine.sh` builds SQLite 3.53.0 through a pinned wa-sqlite commit with emcc 6.0.9. The flags are `INITIAL_MEMORY=1MB` and `DYNAMIC_EXECUTION=0`. At 512 KiB initial memory, `wasm-ld` fails, asking for 594,032 bytes. The output is `engine/wa-sqlite.mjs` and `engine/wa-sqlite.wasm` (609,245 bytes of wasm).

`PRAGMA locking_mode=EXCLUSIVE` is required. Locally, the wasm read took 0.7 us with it and 5.7 us without (A1). The factory stays asynchronous under emcc 6, because `WASM_ASYNC_COMPILATION=0` breaks it. The engine starts in the constructor without blocking, and a packed statement before readiness throws `EngineNotReadyError`.

The official `@sqlite.org/sqlite-wasm` was not used. It compiles wasm at runtime to install callbacks, which workerd refuses, and a rebuild would have needed a trampoline patch over roughly 25 uncovered signatures (A2). Its local select was 2.8 to 3.6 us against 1.3 to 1.5 us for wa-sqlite.

`vfs.ts` (`PageVfs`) is a JavaScript VFS over the store. The journal mode is `MEMORY`. The store's oracle test reopens the store after every event.

### Conversion

`convert.ts` holds forward, reverse and unlist passes. Conversion runs in the constructor, inside `blockConcurrencyWhile`. Forward writes a `mode` row at store creation, so a site created with the flag on keeps its mode across a flag change (X7 item 1). A failed conversion is reported as `conversionError`, and the next construction retries it.

With `DURABLEDB_SNAPSHOT` bound, forward first streams a SQL dump of the native tables to R2 in 8 MiB multipart parts. The key is `durabledb/<id>/forward-2.sql`. A restore with the `sqlite3` 3.45.1 CLI matched the source `.dump` byte for byte (X13). Whether R2's multipart `complete` is atomic is assumed, not measured.

### Shadow

`shadow.ts` keeps a mirror of the packed side in memory and compares reads and writes with native. The mirror holds the whole packed database, so memory grows with it (1.0x the packed bytes, D2). Shadow turns itself off above 32 MiB of native `databaseSize`, which counts host tables, so it errs toward disabling.

## What Was Measured

Each subsection names its environment. The lane file is in parentheses.

### Deployed Billed Rows per Fixture (F1, deployed)

Two pairs per arm, flag off and flag 1, read from the site meter.

| Fixture               | Plan | Off, rows      | On, rows     | Ratio of means |
| --------------------- | ---- | -------------- | ------------ | -------------: |
| `lagoon_cachebackend` | free | 7,130; 10,949  | 1,866; 1,728 |           5.03 |
| `simple_oauth_21`     | paid | 22,669; 25,222 | 3,508; 2,141 |           8.48 |

The two fixtures ran on different plans, so compare the arms within a fixture only. The pairwise ratios ranged from 3.82 to 6.34 for lagoon and from 6.46 to 11.78 for simple_oauth. Lane latency was one sample per run, so no percentile is reported.

### Deployed Per-Statement and Commit Latency (R1; fragmentation plan, deployed)

| Measure                        | Native | Packed | Method                             |
| ------------------------------ | -----: | -----: | ---------------------------------- |
| Read, us (R1, same run)        |   9.03 |   2.89 | 100k reads, 7 reps, n=0 subtracted |
| Update, us (R1, same run)      |   7.65 |   5.33 | 30k updates, 5 reps                |
| Read, us (plan, earlier run)   |   4.95 |   4.07 | same method, 2026-12-06            |
| Update, us (plan, earlier run) |   6.12 |   4.19 | same method, 2026-12-06            |

The two runs differ by up to about 2x for the same arm. Packed was faster than native in both runs, and the R1 margin was wider.

Cold init, measured in R1 as `winit` minus `nread` on six fresh ids, had a median of -2.08 ms and a range of -155 to +108 ms. That range is noise, so cold init cost is not resolved. The revision 2 plan estimated 50 to 100 ms from an earlier run (n=6, overlapping ranges). R1 does not reproduce that estimate.

Commit latency (`await storage.sync()`, n=5, deployed, 2026-12-06):

| Write                               |       Rows |          Median ms |
| ----------------------------------- | ---------: | -----------------: |
| 1, 10, 40, 100, 300 indexed rows    | 4 to 1,200 | 19, 19, 19, 20, 19 |
| One BLOB of 16 KiB, 64 KiB, 256 KiB |          1 |         21, 20, 22 |
| One BLOB of 1 MiB, 2 MiB            |          1 |             31, 58 |

### Offline Rows per Event and Geometry (E0, E3; Node, billing rule unverified)

Each sweep ran four fixtures and four workloads (k1, k10, k100 and cachetags), 500 events per run, seed 42. The billing rule is an estimate of one row per BLOB row, and was not checked against a deployed object.

| Cell (E3)                            | Billed rows | vs control | Flushes over 1 MiB | Largest flush |
| ------------------------------------ | ----------: | ---------: | -----------------: | ------------: |
| Control: 64 slots, 256 KiB segments  |       9,497 |         0% |                 66 |   2,956.6 KiB |
| 128 slots, 512 KiB segments (chosen) |       7,601 |     -20.0% |                 19 |   1,392.4 KiB |

E0 ran an earlier store with a wider sweep: its control billed 9,532 rows and the combined 128-slot, 512 KiB, 128-page cell billed 7,314 (-23.3%). The 128-page cell raised the largest flush, so the 64-page fragment stayed. E0 recorded 160 runs with 0 differential mismatches. E3 recorded 0 mismatches in rows, counts and `total_changes`.

### Compression (E2, E4, X6; Node and local workerd)

Per flush, mean over 200 events across eight fixture and workload cells (E2, Node, paisley):

| Variant                        | Billed KiB | p95 KiB | Flushes over 256 KiB (of 1,600) | Flush ms vs control |
| ------------------------------ | ---------: | ------: | ------------------------------: | ------------------: |
| Control: base XOR and zero-run |      296.9 |   664.6 |                             477 |                  0% |
| Whole segment, deflate level 1 |      137.6 |   122.4 |                              30 |               +9.6% |
| Whole segment, deflate level 6 |      124.0 |    79.8 |                              30 |              +12.7% |

Level 6 saved 15.4 KiB more per flush than level 1 and cost 0.69 ms more CPU. The store kept level 1 (X6).

Sync deflate inside workerd works under `nodejs_compat` on local workerd (E4, with 5 reps, n=200 subtracted from n=0). Per 256 KiB: deflate level 1 took 291.5 us, level 6 981.8 us, and inflate 83.1 us. Deployed workerd was not checked.

### Facade Overhead on Keel's Statements (K3, X14; Node, node:sqlite adapter with a statement cache)

Per statement at n=100k, raw against flag 1:

| Statement  | Raw, us (before / after) | Flag 1, us (before) | Flag 1, us (after) |
| ---------- | -----------------------: | ------------------: | -----------------: |
| Point read |              5.54 / 5.56 |               29.71 |               5.56 |
| Scan read  |              5.54 / 5.62 |               38.51 |               5.61 |
| Upsert     |              6.13 / 6.04 |               76.04 |               7.81 |

X14's profile attributed about 80% of the pre-fix overhead to re-tokenising each SQL text on every call. The shape cache and the 512-entry route cache removed it. Flag off adds nothing, because no facade object exists on that path.

Cold open with flag 1, Node (K3): `ready()` took 0.6 ms, and the first Drupal statement took 12 to 20 ms.

### Memory and Conversion Time (D2, Node; isolate meter is `heapUsed` plus `arrayBuffers`)

Forward conversion, no snapshot, the file-backed double:

| Database  |       Time, ms | Isolate peak, MiB | Isolate live after GC, MiB |
| --------- | -------------: | ----------------: | -------------------------: |
| 16.4 MiB  | 1,330 to 1,465 |          68 to 76 |                         18 |
| 101.9 MiB | 6,342 to 7,073 |          89 to 91 |                         24 |

Time per MiB was 59 to 89 ms across sizes, from the lane file. The progress log quotes 49 to 69 ms per MiB for the same D2 run. This report uses the lane file's figures.

The live set is flat. The 101.9 MiB database converted under a 28 MiB V8 old-space cap, and a 20 MiB cap failed at both sizes. D2 attributes the RSS growth seen in earlier runs (X7 and Q2) to the in-memory `node:sqlite` test double, which adds about 1.0x the database, and to V8 GC slack from re-reading segments.

The snapshot path held 2.4x the database in memory before X11 streamed it. It has not been re-measured since. The shadow mirror's first build stalled 5.6 s at 101.9 MiB (D2).

### Keel's Storage Profile (K2, read-only; K2 cites the worker tree)

Trace J's meter read 72,674 rows. Of those, 23,993 were epoch rows over 21 paged commits. The rest, about 48,700 rows, belong to non-keel tables. Epoch rows were about 24% full, at about 1.9 of 8 pages each. K2 concludes that "about 72,700 rows, mostly keel" is not supported by the files.

Keel's stores stay native. K2's estimate for a per-event packed segment is 2,025 rows against 23,993 on stored bytes (11.8x), or 5,769 on raw bytes (4.2x). That is arithmetic on observed counts, not a measured result, and packing was not built for keel.

Of 43 `cfw_` tables, C2 classed 20 as safe to pack with a gain, 19 as safe with no gain, and 4 as unsafe. The four unsafe tables are the write journal under an active mark and the outbound claim queues, which need claim-before-send proven first. The proposal kept `cfw_` native by default with an explicit `DURABLEDB_PACK` list. Per-table row shares were not measured, because the worker's tally clears when a module enables (F2).

### Shadow Certification (B1; deployed, lagoon only)

Lagoon ran flag off and shadow, one pair. Shadow recorded 0 mismatches and never disabled. Billed rows were 7,202 off and 8,486 on, a difference of 1,284 on the site meter. One pair cannot say whether shadow adds native rows. B1 found that the shadow counters are per instance, so `nativeRowsPackedSide` undercounts across evictions.

The simple_oauth lane did not run, because the drangler module was missing on paisley. The localgov lane refused core `^10`. Neither has a workload comparison.

## What Was Tried and Refuted

- **The official `@sqlite.org/sqlite-wasm` in workerd.** Its glue compiles wasm at runtime to install callbacks, and workerd refuses it. A rebuild needed a trampoline patch and about 25 signatures uncovered (A2). The prebuilt memory floors were 8 MiB for the official build and 16 MiB for wa-sqlite (G0). The custom build starts at 1 MiB of initial memory.
- **The "wasm is 3x slower" claim.** That came from the official build's high-level API in Node. Deployed, the raw synchronous binding beat native (plan revision 2).
- **XOR deltas on re-inserted pages.** A delete and re-insert shifts cell content inside a page, so the XOR is dense. Full pages were 60 to 70% of billed bytes on k10. Prev-image XOR gave the same full-page count (E2). Whole-segment deflate replaced the delta design.
- **Deflate level 6 as the default.** It saved 15.4 KiB more per flush for 0.69 ms more CPU (X6).
- **Packing keel's epoch tables as they are.** Keel rows are already 512 KiB. Packing them at the same size changes nothing (K2).
- **A separate Durable Object for the store.** DO-to-DO calls are asynchronous RPC. The PHP bridge and keel's page faults need synchronous SQL (progress log, 00:25 decision).
- **Deferred durability for fills.** Gregory set a goal of fewer than 1.0 billed row per fill. V2's arithmetic, which is not measured, suggests that packing the page and queue tables gets below one row per page with full durability. A lazy flush was not built.
- **A counter snapshot as the main upsert cost.** K3 guessed it was most of the cost. X14's profile put it at about 2 us of 70 us, so the guess was refuted.
- **A static `node:zlib` import without `nodejs_compat`.** The Worker fails to start (E4, local workerd). The store uses `process.getBuiltinModule` instead.
- **Forward conversion holding the whole database.** Q2 measured +342 MiB RSS at 16.4 MiB, and an OOM under a 128 MiB heap cap. That was before X7. D2, after X7, found the isolate live set flat (see Memory and Conversion Time).

## Continuum (Format 3)

`DURABLEDB_STORE=capsules` replaces base fragments and the segment ring with capsules: one `__ddb_capsule(slot, seq, dir, c0 ... c15)` row per commit, with the frame stream split across sixteen 128 KiB BLOB columns so a frame read returns one or two columns instead of the whole record. Every figure below names its environment. Only the [deployed slice runs](#deployed-keel-slices) were read on a deployed object. The lab harness and its raw results are outside this repository; the lane names (E0 to E12) are the brief's.

### Platform Facts It Rests On (local workerd 2026-12-08)

| Probe                                                                                                                          | Result                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| E0: one BLOB of 1 KiB to 2,100 KiB, an overwrite of 2 MiB, one row with two BLOB columns                                       | 1 row each                                                                        |
| E0: INSERT / UPDATE / DELETE                                                                                                   | 1 + indexes / 1 + indexes on a SET column (an unchanged value counts) / 1 per row |
| E0b: rowid table with a TEXT, composite or UNIQUE key                                                                          | 2 rows per insert: the autoindex bills                                            |
| E9: a write, then a second in the same turn, a microtask, or after `await Promise.resolve()`, then the process killed mid-turn | neither write on disk                                                             |
| E9: the same with a real `setTimeout` between the writes                                                                       | only the first on disk                                                            |
| E11: read and inflate one 64 KiB frame from a capsule row, against a raw 64 KiB BLOB                                           | 84 us against 31 us                                                               |
| A frame read by `substr()` of one 2 MiB BLOB, against reading a 128 KiB column (deployed; local workerd; Node)                 | 1,105 us against 176 us; 468 against 95 us; 75 to 83 against 11 us                |
| `nodejs_compat` zlib                                                                                                           | `deflateRawSync` with a preset dictionary, and zstd, are present                  |

E0b disagrees with the worker's own index audit, which reads one charged row per insert into a cache bin. The bins the worker ships are `WITHOUT ROWID`, which accounts for it; the probe's table was a rowid table.

E9 is what `DURABLEDB_COALESCE` rests on, and it is local only.

### Rows (store-level driver and full runtime, Node; full runtime, local workerd)

Same traces on every arm. State was digest-equal across arms on every workload. Host rows (`cfw_journal`, `cfw_meter`, `cfw_page`) are in the trace. Continuum arms run with `DURABLEDB_COALESCE=1` and `DURABLEDB_PACK=cfw_*`.

| Workload (local workerd, E12, n=2, zero spread) |         Native |  v1 | Continuum |
| ----------------------------------------------- | -------------: | --: | --------: |
| module enable, five slices                      |          6,312 | 108 |         5 |
| 15 content saves                                |          1,052 | 135 |        15 |
| 30 cold page fills                              |          1,710 |  60 |        30 |
| 30 warm authenticated views                     |             90 |  60 |        30 |
| 60 fills, warmth mix                            |            264 |  83 |        60 |
| 20 fills in one invocation under `hold()`       | not applicable |  34 |         1 |

The Node billing estimator matched the workerd counter to one row on the module enable.

E5 drew 40 random schemas (rowid, TEXT-key, composite and `WITHOUT ROWID` tables, 0 to 5 indexes, five write mixes, autocommit and transaction events). Pooled, 107,347 native rows became 1,466 on v1 and 1,227 on Continuum, with no state mismatch (Node). Per seed, native over Continuum ranged from 1.4 to 321, median 48.7. The low end is seeds of one or two statements per event, where one row per event is already near native.

Ablation on the module enable (Node, E3):

| Arm                                             | Rows |
| ----------------------------------------------- | ---: |
| v1                                              |  108 |
| v1 with host tables packed                      |   14 |
| capsules                                        |   10 |
| capsules, coalesced, outermost frame deferred   |    6 |
| the same without deltas, or at 512 KiB capsules |    6 |
| the same under a group commit of ten events     |    1 |

Where host rows follow each authoritative write, as triggers would issue them, v1 bills 3,365 rows on the module enable because every journal row forces a flush. Coalescing alone gives 2,973, since the journal rows still bill natively. Packing the host tables gives 9 (E2, Node).

### Bytes and Encoders (E4, Node)

| Pages                                  | v1 XOR | full pages, frame deflate | copy/add, frame deflate | per-page deflate with the parent as dictionary |
| -------------------------------------- | -----: | ------------------------: | ----------------------: | ---------------------------------------------: |
| module enable, 856 pages               |  1.90x |                     3.99x |                   3.91x |                                          4.11x |
| delete and reinsert churn, 1,922 pages |  5.04x |                     3.03x |                  17.77x |                                         14.31x |

The router rebuild rewrites its pages wholesale, so a delta buys nothing there. That is why a delta is kept only below a quarter page.

The same router slice as a logical changeset deflated to about half the page-level bytes. That matters only to a commit over one record (E10).

### Anchors Under Shadow Slots (W1, Node, real Keel pages)

Pages from the T1 dumps of three successive Keel cuts, deflate level 1. Cut 3, 277 pages present in all three cuts and rewritten:

| Anchor                    |     Bytes |
| ------------------------- | --------: |
| none                      | 6,282,175 |
| the previous cut (n-1)    |   558,112 |
| the cut before that (n-2) | 1,129,096 |

Cut 2, 324 rewritten pages: 7,352,477 bytes with no anchor and 818,934 with one.

A shadow slot that has never been written has no anchor, so the first rewrite of every page is stored whole. `shadow: true` closes that gap: the first full write of a page also records its partner slot as a second directory entry on the same frame bytes, and the partner's first rewrite deltas against it. It costs no frame bytes and no rows, and compaction keeps the pair's frame shared. A page rewritten in consecutive cuts keeps the anchor of its own slot, which is the n-2 figure above, because an entry can only name frames of its own capsule. Re-pointing the free slot at each cut would need a reference across capsules and is not built.

zstd at level 1 on the same dumps, in workerd: `zlib.zstdCompressSync` threw on 13 of 659 pages in cut 1 and on 2 pages in cuts 2 and 3, the same pages on every rep. The store falls back to deflate for those frames, and every page read back byte-identical after a flush and after a reopen. Stored size was 27.6 MB against 29.2 MB for deflate level 1, about 5% smaller.

### Where a Commit Spends CPU (W1, Node, loaded host)

The 350 pages of cut 2, 21.9 MiB, on Node 26 with the host's one-minute load near 8.8. Figures are `process.cpuUsage()` medians of three reps.

| Phase                       | ms per MiB |
| --------------------------- | ---------: |
| `encodeDelta`               |        1.4 |
| deflate level 1             |        5.2 |
| deflate level 6             |       13.6 |
| zstd level 1                |        2.0 |
| inflate (per MiB out)       |        1.6 |
| `decodeDelta` (per MiB out) |        0.3 |

One whole commit of the 350 pages through `space()` and `flush()` took 134.7 ms of CPU into slot 1, which has no anchor and stores every page whole, with deflate level 1 alone costing 114.4 ms of it. The same pages into slot 0 with the cut 1 anchors took 120.0 ms and stored 1,221,827 bytes against 7,771,172. So the shadow option cuts stored bytes by 84% and CPU by 11%: the platform write, not the CPU, is where it pays. `encodeDelta` is about a fifth of the encode and deflate time. An allocation-free rewrite of it gained 14% on cell-shifted pages and nothing on in-place edits, so it was not kept.

### Keel Slices on `space()` (paired chains, local workerd on a loaded Linux host)

Eight five-cut chains of the loop workload through the worker in a pinned workerd under vitest, host load 4.5 to 4.7: Keel's native epoch tables (E, n = 3), the same pages through `space()` (S, n = 3), and two more E chains as a control. Replies were identical in every chain.

| Slice | Rows E | Rows S | Bytes stored E | Bytes stored S | Faults |
| ----- | -----: | -----: | -------------: | -------------: | -----: |
| 1     |     46 |      8 |      7,798,784 |      2,493,445 |      1 |
| 2     |     17 |      3 |      1,114,112 |        290,862 |     28 |
| 3     |     15 |      3 |        983,040 |          3,521 |     28 |
| 4     |     15 |      3 |        917,504 |          1,347 |     28 |
| 5     |     15 |      3 |        983,040 |          3,988 |     28 |

With `shadow: true` slice 2 stored 3,638 bytes (one chain) and the chain total fell from 2.79 MB to 2.51 MB. After the first slice, wall time was 150 to 190 ms in both arms, almost all of it boot and PHP, and the commit read 1 to 31 ms in arm S and 5 to 63 ms in arm E on the trace clock. The two arms are not separable by time: the E-against-E control pair differed by 48 ms of wall and 140 ms of CPU, more than the gap between the arms. The trace clock moves only across an await and the loop's PHP runs synchronously, so these are local, not deployed, figures. The deployed `cpuTime` of a slice is in [Deployed Keel Slices](#deployed-keel-slices), and it does not agree with these.

### Keel-Shaped Paging (E6, Node, synthetic heap)

A synthetic Zend-shaped heap of 64 KiB pages ran 4 cuts at 512 frames: 107 MiB of heap, 15,564 dirty evictions and 32,239 faults. It deflates 2.6x per page, below the 3.2x to 4.5x Folio read on real PHP heaps, so it is conservative.

| Store                                                 |   Rows |
| ----------------------------------------------------- | -----: |
| `tiered` model, one row per page out of an 8 MiB pool | 33,664 |
| `packed` model, eight-page groups, 3.41 pages per row |  4,559 |
| capsules, pages encoded at eviction                   |     68 |

Retiring the job's pages wrote one tombstone. The `packed` model's 3.41 pages per row sits inside the 2.9 to 4.7 the worker measured.

The cost is CPU. In Node through the lab harness, which prepares every statement, a dirty eviction took 1.2 ms and a fault 0.7 ms. E11's local workerd fault is 84 us. The per-page delta encode is about 100 us warmed.

### Long Horizon (E8, Node)

600 mixed events (fills, saves, invalidations, config imports) wrote one row each, 600 in all against 27,387 native, with equal state.

| Measure                  | Value     |
| ------------------------ | --------- |
| compaction-only capsules | 1         |
| slots at the end         | 36        |
| stored                   | 9.3 MiB   |
| reopen                   | 32 ms     |
| raw bytes carried        | 121.6 MiB |

Two earlier carry policies lost on this run. A count target left 127 slots. Least-occupied-first churned 438 MiB. Tiered merging replaced both.

### Latency (local workerd, E12, client wall clock per request)

p50 per request, n=2 runs, milliseconds:

| Workload                |         Native |   v1 | Continuum |
| ----------------------- | -------------: | ---: | --------: |
| module enable slice     |            5.0 | 51.8 |      41.5 |
| content save            |            1.5 |  7.5 |       5.4 |
| cold page fill          |            1.5 |  6.8 |       6.0 |
| warm view               |           0.86 |  1.5 |       1.8 |
| one fill                |           0.91 | 0.96 |      2.29 |
| 20 fills under one hold | not applicable |   55 |        15 |

Local workerd commits to a local disk, so native's figures here leave out the commit latency a deployed object pays. That was read at 19 to 21 ms across 4 to 1,200 rows, and it rises with bytes (see Deployed Per-Statement and Commit Latency). A single fill is slower on Continuum because `cfw_page` moves into the capsule path, and its 12 KB page is deflated in JavaScript.

### Correctness Evidence (Node)

- A fresh store opened over the same rows after every event read the same database as the live engine. That covered the Drupal mix and six random schemas at 256 KiB capsules forcing hundreds of carries.
- A page zeroed and flushed once read its old bytes after a reopen, because the zero entry held no frame and its capsule could be reused. A zero entry now carries a zero-length location, so its capsule stays live. A shadow space also records an explicit zero entry when a never-written page is first written as zeros, so the partner slot can never be filled over a slot committed as zeros. Both have tests that fail on the old code.
- A real-store fuzz of 60 slices through the worker's `SpacePageStore`, with commit, throw, kill and lost-root endings, passed with shadow slots, without them, and with zero pages written through. Swapping the slot choice made it fail at slice 4.
- Compaction carries an alias pair's frame once, and `#recount` counts its bytes once. Before the fix, a capsule whose pages were mostly rewritten read as twice as live as it was and was carried late.
- `tests/continuum.spec.ts` passes, run through a vitest stand-in in the sandbox.
- With the Continuum wiring in place, the existing `fragment.spec.ts`, `do-sqlite.spec.ts` and `codec.spec.ts` pass in default mode through the same stand-in.

The repository's `bun run test` gate uses Vitest's Node environment; it does not exercise a Workers
pool. Deployed durability and latency remain unmeasured for format 3.

### Open Items

1. **E9 deployed.** Coalescing needs the implicit-transaction boundary read on a deployed object before `DURABLEDB_COALESCE` is on anywhere that matters.
2. **E0b against the shipped schema.** Rows per write must be read on the worker's `WITHOUT ROWID` bins.
3. **Capsule commit latency deployed.** A capsule near the 2 MiB record carries the 58 ms commit the 2 MiB BLOB read.
4. **CPU.** `#freeSlot` and `#recount` walk the index on every capsule write, and compaction, `open()` and a rollback walk it too. Measured on Bun with in-memory SQL on a busy laptop (load about 6), 4 KiB pages, a 400-page rewrite, medians of five: a commit took 1.0, 3.5 and 12.8 ms at 2,000, 20,000 and 100,000 stored pages, a rollback 1.8, 6.6 and 17.8 ms, and `open()` 2.1, 3.9 and 16.2 ms. An empty flush took 0.0 ms at every size. The walks are left as they are. `#recount` counts the frame bytes two alias partners share once, so the sparse-capsule test no longer reads an aliased capsule as twice as live as it is. The set it keeps adds about 1.1 ms per recount over 200,000 synthetic entries on Bun, all of them distinct, which is the worst case. Keel's eviction path decodes an anchor frame per page.
5. **A codec per domain.** `{ delta: false }` is per space, but `DURABLEDB_CODEC` applies to the whole store, so a domain that compresses badly still pays for a deflate attempt on every frame.
6. **Conversion between formats.** A format 2 store stays format 2. Reverse, then forward with `DURABLEDB_STORE=capsules`, is the only path.
7. **Shadow mode** compares a page store only.
8. **The read path of `space()` on a deployed object.** A deployed slice faults 674 to 930 pages and reads 100 to 145 MB of columns, and its CPU tracks that count. Total CPU per fault is about 3 ms deployed against 0.1 ms locally, an upper bound since it includes the PHP run, and what makes up the gap is not identified. A column cache, or smaller columns (a format change), is the lead. See [Deployed Keel Slices](#deployed-keel-slices).
9. **A reference across capsules.** It would let the free slot anchor on the committed slot's content after every cut, so a page rewritten in consecutive cuts deltas against the previous cut and not the one before it (a 2x gap on cut 3). It needs a format change and new liveness rules for the frames it names.

## Deployed Keel Slices

Two passes on throwaway workers, each a fresh site on a paid account. The chain enables five core modules (`language`, `contact`, `comment`, `datetime_range`, `responsive_image`) at a fixed nominal poll budget, so every arm runs the same slices. Common settings: `KEEL_CUT=stream`, `DURABLEDB_FRAGMENT=1`, `DURABLEDB_STORE=capsules`, `DURABLEDB_COALESCE` unset. CPU is `cpuTime` from Workers Observability. `wrangler tail` has no flag for Durable Object events, so there is no tail figure. The total spend on both passes was under $0.05.

### Pass One: Three Arms

One chain per arm, 108 cut slices each (21, 21, 28, 16 and 22 per module), the same final module list in every arm. The arms were not concurrent: `space()` ran 02:41 to 02:50Z, the epoch store 02:52 to 02:58Z, and the shadow arm overlapped both.

| Arm                                             | Rows written over the chain | Warm CPU median, ms (p10 to p90) | `commitSyncMs` median |
| ----------------------------------------------- | --------------------------: | -------------------------------: | --------------------: |
| Epoch store (`cfw_pg_epoch`)                    |                      22,708 |             1,453 (942 to 2,616) |                   425 |
| `space()` (`KEEL_SPACE=1`)                      |                       1,957 |           2,448 (1,608 to 5,338) |                 2,318 |
| `space()` with `shadow` (`KEEL_SPACE_SHADOW=1`) |                       1,444 |           3,849 (2,721 to 8,172) |                 3,621 |

Warm means slice 2 and up. Each arm has 103 warm slices with a single matching invocation, and 9 to 15 slices per arm had none and are left out. `commitSyncMs` is the `last-commit` trace field, which moves only across I/O, so it is a rank, not a CPU figure. The `space()` p10 sits above the epoch median, so the gap is not one slow tail. With one chain per arm and no concurrency, chain-to-chain spread is unknown.

Rows fall 11.6x and 15.7x. At $1.00 per million rows and $0.02 per million CPU ms, the extra CPU is about $0.002 a chain and the rows saved are about $0.02.

### Pass Two: Delta and Codec

Two `space()` cells in one window, 42 slices each (`language` then `contact`), with the whole `fragment` object saved after every slice. One cell ran with `KEEL_SPACE_DELTA=0`, the other with `DURABLEDB_CODEC=raw`, which stores frames uncompressed. CPU is the sum of every Durable Object invocation, fetch or alarm, between consecutive fragment reads, so there is no per-slice join. Per-slice Observability matches were ambiguous here because the driver's own stats read adds a second short invocation to most windows.

| Cell       | CPU per interval, median ms | Faults per slice | Column bytes read per slice | `deflateInBytes` per slice |
| ---------- | --------------------------: | ---------------: | --------------------------: | -------------------------: |
| delta off  |                       2,199 |              674 |                      101 MB |                    14.6 MB |
| raw frames |                       3,666 |              745 |                      117 MB |                          0 |

### What the Two Passes Support

- **Frame compression is not the CPU cost.** Raw frames do no deflate and no inflate and cost 1.67x more than the compressed cell.
- **Delta is at most a fifth of it.** Delta off read 1,920 ms against 2,448 ms in pass one on the longest-wall join, but those are different windows, so this is a bound, not a difference.
- **The CPU tracks the faults.** A slice faults 674 to 930 pages, and each fault reads one 128 KiB column (about 150 KB) and keeps one frame, so neighbouring frames in the same column are read again. Within a cell, CPU correlates 0.49 to 0.73 with faults and with bytes read. A regression across both cells is not reported, because the counters are collinear.
- **A deployed fault costs far more than a local one.** The same read pattern on Bun with in-memory SQLite (700 random faults of 64 KiB pages) reproduces the counters, 133 KB read and 46 MB inflated, at 108 us a fault. Deployed CPU per fault is about 3 ms, but that divides the whole interval by the faults and so includes the slice's PHP run, which makes it an upper bound on the fault cost. How much of the gap is the read path is not identified.
- **The epoch store reads 8 pages per row,** so one row read serves eight neighbours. `space()` reads a column per frame. That difference is the lead, and it is a read-path change, not a codec change.

Not measured: a deployed cell with the epoch store in the second pass, chain-to-chain spread, and deflate time on a deployed isolate in isolation. The pass-two result rests on the cells above and on pass one's epoch figure from a different window.

## Platform Limits

Each limit was measured on a deployed Durable Object. What each one broke:

| Limit                          | Value              | What it broke                                                             |
| ------------------------------ | ------------------ | ------------------------------------------------------------------------- |
| Bound parameters per statement | 100                | The cache write path. A cold `cache_discovery` set needed 574.            |
| LIKE / GLOB pattern length     | 50 bytes           | Plain `LIKE` as well as `GLOB`, so the failure was invisible to a caller. |
| Bytes per record               | 2,199,995          | A heap snapshot row.                                                      |
| Statement text                 | 100,000 characters | A chunked DDL replay.                                                     |
| Integer reads                  | lossy above 2^53   | A write of 9007199254740993 read back as 9007199254740992.                |
| Named parameters               | none               | Every Drupal query. `toPositional()` converts them.                       |

A value above the record cap can still be written. Three 520 KB rows each overran the cap, and SQLite built each value across statements with `col = col || ?`. The earlier belief that a row is the smallest unit was wrong.

## Instrument Rules

- **Deployed timers do not advance during synchronous code.** A per-op figure is `(time for n operations - time for n = 0) / n` over a bulk loop, with interleaved repetitions. Per-op values are not read from a single call.
- **Local figures understate deployed ones.** Local workerd reads ran 2.3 us native and 1.4 us wasm, against 4.95 us and 4.07 us deployed (plan). Use the deployed figure for any decision that depends on absolute cost.
- **Node is not workerd.** K3, X14, D2, E0, E2 and E3 ran on Node with `node:sqlite` or a wa-sqlite build. Node memory is RSS and V8 heap, and the isolate meter is `heapUsed` plus `arrayBuffers`. Workerd ran for E4 (sync deflate), for R1's local smoke and for the fragmentation plan's billing table.
- **Sum CPU over an interval before joining it to a slice.** A request window often holds two Durable Object invocations, the slice and a short stats read. Summing every invocation between two counter reads needs no join, and it includes alarm-driven slices.
- **Billed rows come from the site meter.** Read `rowsToday` from `/serve-stats` before and after each lane, and do not poll during it. The account-wide total printed by `live-deploy` mixes every object.
- **Quota gates change which runs happen.** The free-plan preflight refused several lagoon and simple_oauth runs (F1, F2). A refused run has no figure. Plan differences between fixtures make cross-fixture ratios meaningless.
- **Sample sizes are small.** E0, E2 and E3 used one seed. F1 used two pairs per arm and B1 one pair. Bytes and rows are deterministic in the sweeps, so they have no run-to-run spread. E2's timers came from two reps per cell.
- **Lane files are not from one tree.** Gates ran on different tree states, so their test counts form no single series. Rerun the gate before quoting one.
- **Dates.** Some lane files record no date. Where this report gives none, the record has none.

## Limits

Open at the time of writing. The gate and the lane files are the source for each item.

1. **F2's unexplained restart.** On the pre-spill tree, one flag-on install was lost to "the site restarted" during a 114-blob upload. No tail was captured, and the flag-off pair was not matched. It has not recurred in the recorded runs.
2. **F1's cache-rebuild 503.** On simple_oauth pair 2, a flag-on cache rebuild answered 503 and rolled back. The lane note and `lane-stats.json` disagree about whether a growth refusal occurred. F2 reproduced the state in 0 of 2 runs. The progress log's inference, that staged dirty pages consume growth-cap headroom, is unverified.
3. **Counter residuals.** After a failed copy, `last_insert_rowid()` can differ from native in 24 of 150 seeds (X8), and 23 of 150 in the counter fuzz (X10). The counters are not gated, and the residual is documented.
4. **The flush-before-native-write rule.** Interleaved writes cost one flush per native statement. Q2 measured 10 rows where 6 would do. The rule stays until a platform fact settles whether one synchronous block commits as a unit (X8 item 4, NEEDS_DECISION).
5. **Shadow memory.** The mirror holds the whole packed database. X7 measured 279 MiB at 200,000 rows. Shadow turns itself off above 32 MiB of native database size.
6. **Reviews predate the fixes.** Q1 and Q2 each found a critical defect (a zeroed page across a mid-flush ring wrap, and a forward conversion that overwrote a live store). Lanes X1, X7 and X8 record fixes and tests for them. No independent review has run since, and the record holds no review of the final tree.
7. **Fold observability.** `/__stats` has no fold counter, so folds cannot be read from a deployed object.
8. **Ring configuration.** `ringSlots` is not stored in meta. Shrinking the ring on an existing store is unsupported. Only the defaults are supported.
9. **Catalog unions.** `PRAGMA table_list` and `sqlite_sequence` are not unioned across engines (X4).
10. **Codec comment.** The codec still wraps integers at 2^31. The PHP comment at `src/codec.ts:190` is stale, according to the progress log. Whether to change the threshold or the comment is open.
11. **Deployed items not measured:**
    - workerd memory with the packed engine;
    - deflate inside a deployed workerd, in isolation (the raw-frame cell shows it is not the dominant slice cost);
    - forward conversion time at 50 and 100 MiB against the 30 s `blockConcurrencyWhile` limit;
    - nested native transactions with a 2 MB row;
    - the streamed R2 snapshot from a Durable Object;
    - `cfw_page` packing latency;
    - profile fixtures.
12. **Single-seed billing.** The billing rule behind the offline sweeps has not been checked against a deployed object. The deployed figures above are the only billed-row measurements.
13. **Worker-side items outside this package.** The worker's `rowsWritten` guard should use a `total_changes()` delta before the flag is on in production (G4b). The `__ddb_` classifier needs a local ephemeral rule (G3b). Write and mark triggers need a redesign for flag 1 (G7). The worker's `/__writemark` should map `CrossEngineTriggerError` to a 4xx.
14. **Flaky gate test.** One vitest run in ten failed a single test, and the name was not captured (F2). No failure has been tied to a specific spec.
