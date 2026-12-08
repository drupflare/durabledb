# durabledb

A host for Cloudflare Durable Object SQLite that enforces the platform's real limits, plus the codec
that keeps values intact across the PHP boundary. It backs the Drupal 11 driver in `drupflare/worker`,
and nothing in this repo is Drupal-specific.

Evidence for every limit and every packed-mode figure is in `TECHNICAL_REPORT.md`. Design history is in
`~/.claude/plans/durabledb-v1-*.md`. Do not copy numbers from either into code comments or tests.

## Commands

```sh
bun run build:engine # bash build/engine.sh; needs emcc 6.0.9 and tclsh on PATH
bun run typecheck
bun run test
bun run test:coverage
```

Typecheck, tests and typedoc all need the engine built first. Run the gate, and do not quote counts in
docs or commit messages. They go stale.

## Layout

- `src/index.ts`: re-exports `codec` and `do-sqlite`.
- `src/codec.ts`: `encode`, `decode`, `codecGuard`, `PHP_CODEC`. Imports nothing.
- `src/do-sqlite.ts`: `SiteDurableObject`, `toPositional`, `bindable`, `execSql`, `execTxn`.
- `src/sql-scan.ts`: tokenizer shared by `toPositional` and the packed-mode router.
- `src/fragment/engine.ts`: synchronous binding over the wa-sqlite build in `engine/`.
- `src/fragment/engine-glue.d.ts`: types for the emscripten glue.
- `src/fragment/wasm.ts`: imports `engine/wa-sqlite.wasm`.
- `src/fragment/store.ts`: `PageStore`. Base fragments, log ring, folds, spills, segment deflate and memo.
- `src/fragment/vfs.ts`: `PageVfs`. The JavaScript VFS the engine opens over the store.
- `src/fragment/route.ts`: pack-list parsing, identifier routing, `MixedEngineError`, `CrossEngineTriggerError`.
- `src/fragment/runtime.ts`: `FragmentRuntime`. The facade, the ctx proxy, transaction brackets, flush points, route cache, `/__stats` fields.
- `src/fragment/convert.ts`: forward, reverse and unlist passes; the R2 snapshot stream.
- `src/fragment/shadow.ts`: shadow mirror and its comparison.

Tests: `tests/codec.spec.ts`, `tests/do-sqlite.spec.ts`, `tests/exports.spec.ts` (pins the `exports`, `files`
and `sideEffects` map and the cartridge range), `tests/fragment.spec.ts` (the packed-mode domain, one file).

## Hard Rules

- **Never widen a limit because a test passes.** Limits were measured on a deployed object. To challenge one,
  re-measure on a deployed worker and report it. Do not relax the guard.
- **The codec round-trips.** A value `decode` can produce must be one `encode` can produce.
- **Fail with a named refusal, never a silent truncation.** Refusals use named error classes.
- **`./codec` imports nothing.** It is a subpath so a consumer can take the codec without cartridge. The
  first import added to `src/codec.ts` breaks that silently, since nothing here resolves the map.
- **Cartridge: only the `/gate` and `/mask` subpaths.** Never the root entry, which pulls `fflate` through
  `lazy-fs.ts`, and `fflate` is not a dependency here.
- **No alias for cartridge.** `tsconfig.json` has no `paths` and `vitest.config.ts` has no `resolve.alias`.
  An alias silently wins over `node_modules`, and CI would then disagree with local runs. Renovate bumps
  the `^1.0.0` range, and the gate runs against the new version.
- **Never route a publish at another registry with `--registry` alone.** Give each registry host its own
  `setup-node` step. Never wrap a publish in `||`. `release.yml` follows this for npm and GitHub Packages.
- **Two copies with no sync check.** `src/codec.ts` and `src/do-sqlite.ts` also exist in `drupflare/worker`.
  Decide which copy is the source before editing either.

## Packed-Mode Invariants

Do not break these when changing `src/fragment/*`.

- **Committed position and pending spill.** Segments at or above the `pending` marker belong to an uncommitted
  transaction. `open()` ignores them. `#promote()` (store.ts:524) clears the marker when the spilled segments
  join the image at the next flush.
- **Folds stop below the pending position.** `store.ts` sets `#folded` to `pendingFrom - 1`. A fold never
  touches pending segments. A spill that needs a slot still held by a pending segment throws `StoreSpillError`.
- **`__ddb_*` is always native.** Routing, pack-list parsing and conversion all enforce it. `DURABLEDB_PACK`
  cannot list a `__ddb_` name.
- **The mode row is written at store creation.** Forward conversion reads `mode` and `format` from `__ddb_meta`
  to decide whether a store exists.
- **Route cache invalidation.** The 512-entry cache in `runtime.ts` is cleared in `#drop()` and
  `#refreshSchema()`. Any change to the catalog must reach one of those.
- **Nested frames restore, they do not drop.** A nested rollback after store writes calls `PageStore.restore(mark)`
  after the native rollback, not before it. Flush the engine's dirty pages (`cacheflush`) before the nested
  savepoint opens. The outermost frame and shadow mode still drop the packed side.
- **Shadow mode answers from native.** The mirror observes and compares. It never returns a result to the caller.

## Engine Build

- emsdk is pinned to 6.0.9 in every workflow. The flags in `build/engine.sh` were checked on that version only.
  A version bump needs a rebuild and a check of the exports and the init path. The cache key carries the emsdk version.
- `WASM_ASYNC_COMPILATION=0` breaks the factory on 6.0.9. It returns a Promise, so a call before the await throws.
- `USE_ES6_IMPORT_META=0` is rejected by 6.0.9. Do not add it.
- Initial memory is 1 MiB. At 512 KiB, `wasm-ld` fails to link.
- `PRAGMA locking_mode=EXCLUSIVE` is required for speed. The store opens with `journal_mode=MEMORY`.
- `engine/` and `build/.cache/` are gitignored. CI builds the engine before typecheck, tests, coverage and typedoc.
  `prepack` builds it before every publish.

## Conventions

- `bunx`, never `npx`.
- Imports use a `.js` specifier even for `.ts` files.
- Comments are lowercase, one line, no trailing period, and only where the reason is not obvious.
- Tests are deterministic and fast. No hardcoded performance thresholds.
- Specs that need node APIs start with `/// <reference types="node" />`.
- Every new convenience gets a test and a doc.

## Measurement

- An absolute CPU figure on Cloudflare comes only from `cpuTime` in `wrangler tail` on a deployed worker.
- `Date.now()` returns 0 inside the isolate on the edge. Deployed timers do not advance during synchronous code,
  so per-op figures are bulk loops, `(time for n - time for 0) / n`.
- `wrangler tail` omits `durableObject` events unless asked, so an empty tail proves nothing.
- Local (workerd or Node) figures understate deployed ones. Say which environment a figure came from.
