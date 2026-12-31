# 🗄️ durabledb

> The real limits of Cloudflare Durable Object SQLite, encoded rather than documented

[![Build](https://github.com/drupflare/durabledb/actions/workflows/build.yml/badge.svg)](https://github.com/drupflare/durabledb/actions/workflows/build.yml)
[![Prettier](https://github.com/drupflare/durabledb/actions/workflows/prettier.yml/badge.svg)](https://github.com/drupflare/durabledb/actions/workflows/prettier.yml)
[![codecov](https://codecov.io/gh/drupflare/durabledb/branch/master/graph/badge.svg)](https://codecov.io/gh/drupflare/durabledb)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**A `ctx.storage.sql` host and a value codec for Cloudflare Durable Object SQLite.** The platform
refuses some statements that SQLite accepts, and it returns some wide integers wrong without an
error. durabledb turns each of those cases into a named refusal and gives you a codec that keeps
values intact across the PHP boundary. An opt-in packed mode also reduces the number of billed rows.
The measurements behind each figure are in [TECHNICAL_REPORT.md](TECHNICAL_REPORT.md), and the
packed mode recipes are in [ADVANCED_USAGE.md](ADVANCED_USAGE.md).

---

## 📋 Table of Contents

- [Why](#-why)
- [Install](#-install)
- [Quick Start](#-quick-start)
- [Limits](#-limits)
- [Codec](#-codec)
- [Bridge Contract](#-bridge-contract)
- [Packed Mode](#-packed-mode)
- [API](#-api)
- [Testing](#-testing)
- [Related Repositories](#-related-repositories)
- [License](#-license)

---

## 🎯 Why

A Durable Object's SQLite database is strongly consistent, lives in the same isolate as your code,
and reads synchronously. It also refuses some things that SQLite accepts. The refusals are not
listed in one place and cannot be tuned. They also fail in different ways: a thrown error for a
bound-parameter count, and a wrong number for a wide integer. A wrong value looks like a correct one
until much later.

durabledb keeps each limit in code as a named constant or a named refusal, with a test for it. A
local SQLite accepts every case in the [Limits](#-limits) table, so a local test suite cannot find
these failures on its own.

---

## 📥 Install

```sh
bun add @drupflare/durabledb
```

| Import                           | Exports                                         | Imports `@drupflare/cartridge` |
| -------------------------------- | ----------------------------------------------- | ------------------------------ |
| `@drupflare/durabledb`           | everything below                                | yes                            |
| `@drupflare/durabledb/codec`     | `encode`, `decode`, `codecGuard`, `PHP_CODEC`   | no                             |
| `@drupflare/durabledb/do-sqlite` | `SiteDurableObject`, `toPositional`, `bindable` | yes                            |

The codec entry does not import `@drupflare/cartridge`, so a bundle that uses only the codec does
not include it. The `exports` map is the whole public surface. Deep imports such as
`@drupflare/durabledb/src/codec.ts` do not resolve.

---

## 🚀 Quick Start

### Subclass the Durable Object

`SiteDurableObject` is the Durable Object base class. Subclass it, export the class from your Worker
entry point, and bind it in `wrangler.jsonc`:

```ts
import { SiteDurableObject } from '@drupflare/durabledb/do-sqlite';

export class Site extends SiteDurableObject {
  nodeTitle(id: number): string | undefined {
    const { rows } = this.execSql('SELECT title FROM node WHERE id = :id', { id });
    return rows[0]?.title as string | undefined;
  }
}
```

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "SITE", "class_name": "Site" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Site"] }]
}
```

`execSql` is synchronous, as the platform SQL API is. It accepts named parameters (`:id` with a
`{ id }` map) or a positional array.

### Run a Transaction

`execTxn` replays a list of statements inside one `transactionSync` and optionally runs one read
inside the same transaction:

```ts
addNode(title: string) {
	const result = this.execTxn({
		statements: [
			{ sql: 'INSERT INTO node (title) VALUES (:title)', params: { title } },
			{ sql: 'UPDATE site SET node_count = node_count + 1 WHERE id = 1' }
		],
		read: { sql: 'SELECT COUNT(*) AS n FROM node' }
	});
	if (!result.ok) throw new Error(result.error);
	return result.readResult;
}
```

### Convert Named Parameters

Use `toPositional` when a caller needs the positional form itself:

```ts
import { toPositional } from '@drupflare/durabledb/do-sqlite';

const { text, values } = toPositional('SELECT * FROM node WHERE id = :id AND title = :title', {
  id: 7,
  title: 'About'
});
// text: 'SELECT * FROM node WHERE id = ? AND title = ?'
// values: [7, 'About']
```

### Encode Values

`encode` produces a JSON-safe value. `decode` reverses it exactly:

```ts
import { decode, encode } from '@drupflare/durabledb/codec';

const wire = encode({ id: 1780000000000, seen: new Date(0) });
const original = decode(wire);
```

---

## 🧱 Limits

Each value below is measured on a deployed Durable Object. The method is in
[TECHNICAL_REPORT.md](TECHNICAL_REPORT.md).

| Limit                          | Value                | What it means for a caller                                                                                  |
| ------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------- |
| bound parameters per statement | **100**              | A statement with more bindings fails. Split large batches.                                                  |
| `LIKE` / `GLOB` pattern length | **50 bytes**         | Longer patterns fail, for plain `LIKE` as well as `GLOB`.                                                   |
| bytes per record               | **2,199,995**        | A larger record fails. A large value can still be written in pieces with `col = col \|\| ?`.                |
| statement text                 | **100,000 chars**    | A longer statement fails. Split long DDL into several statements.                                           |
| integer reads                  | **lossy above 2^53** | Reads round above 2^53. Store wide integers as TEXT, or read them with `CAST(col AS TEXT)`.                 |
| named parameters               | **none**             | The platform takes positional parameters only. `execSql` and `toPositional()` convert `:name` placeholders. |

> [!WARNING]
> Do not widen a limit because a local test passes. A local SQLite accepts every case above. If a
> limit looks wrong, measure it on a deployed object first.

`bindable()` refuses a `BigInt` outside the safe integer range and throws `UnreadableIntegerError`.
A JavaScript `number` above 2^53 has already lost precision before any database call sees it.

---

## 🔁 Codec

`encode` and `decode` are exact inverses. A value that both sides represent exactly crosses without
a wrapper. Any other value crosses in a tagged envelope:

| Envelope                         | Carries                                                   |
| -------------------------------- | --------------------------------------------------------- |
| `{__t: 'i', v: '1780000000000'}` | integer outside 32-bit range, and a PHP integer past 2^53 |
| `{__t: 'n', v: '1.5e300'}`       | non-finite or precision-risky float                       |
| `{__t: 'd', v: '1780000000000'}` | `Date`                                                    |
| `{__t: 'b', v: '<base64>'}`      | bytes, and PHP strings that are not UTF-8                 |
| `{__t: 'u'}`                     | `undefined`, which PHP has no word for                    |

The PHP side runs the `long64` build: 64-bit `zend_long` on 32-bit pointers, so `PHP_INT_SIZE` is 8.
The codec still wraps integers at the 32-bit boundary. An integer between 2^31 and 2^53 therefore
crosses in an envelope that `long64` does not need. This costs a few bytes and keeps a 32-bit build
working.

---

## 🔗 Bridge Contract

```ts
execSql(sql: string, params?: SqlBindings): ExecSqlResult
execTxn(req: TxnRequest): ExecTxnResult
```

`execSql` returns `{ rows, rowsRead, rowsWritten, lastInsertRowid, changes }`.

`execTxn` runs its statements inside one `ctx.storage.transactionSync()`. With `commit: false`, it
runs the statements, evaluates the read in the same transaction, and rolls back. It still returns
the results, so a caller can read a speculative row count or insert id.

`ExecTxnResult` is a discriminated union. A failed replay has already rolled back, so it carries an
`error` and no results.

---

## 📦 Packed Mode

Packed mode runs tables in a bundled SQLite engine (wa-sqlite, SQLite 3.53.0). The engine stores its
pages as BLOB rows in the object's own storage. A write to a packed table bills one row per BLOB row
it writes, whatever the BLOB's size. Logical rows and index entries inside the engine do not add to
the bill.

On the two fixtures measured on deployed objects, packed mode billed about 5 and 8.5 times fewer rows
than native. Each fixture had two runs per arm. See [TECHNICAL_REPORT.md](TECHNICAL_REPORT.md).

Packed mode is off by default in the library: an unset `DURABLEDB_FRAGMENT` runs native. The Worker turns it on by default, and `DURABLEDB_FRAGMENT=0` is its kill switch. Its open items are listed in [TECHNICAL_REPORT.md](TECHNICAL_REPORT.md).
Setup and operation are in [ADVANCED_USAGE.md](ADVANCED_USAGE.md).

### Environment

| Variable                  | Values                                         | Effect                                                                                                                                                                                          |
| ------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DURABLEDB_FRAGMENT`      | unset, `0`, `shadow`, `1`                      | `1` runs packed tables in the engine. Unset and `0` run native, and a packed object converts back on its next construction. `shadow` answers from native and checks the packed side.            |
| `DURABLEDB_NATIVE_PREFIX` | default `cfw_`                                 | Tables with this prefix stay native. `__ddb_*`, `_cf_*`, `__miniflare*` and `sqlite_*` are always native.                                                                                       |
| `DURABLEDB_PACK`          | comma list, default empty                      | Host tables to run packed. Entries are exact names or `prefix*` patterns. A malformed list throws at construction, whatever the flag.                                                           |
| `DURABLEDB_SNAPSHOT`      | optional R2 binding                            | Receives a SQL dump of the native tables before a forward conversion. See [ADVANCED_USAGE.md](ADVANCED_USAGE.md#restore-a-snapshot).                                                            |
| `DURABLEDB_STORE`         | unset, `pages`, `capsules`                     | What a new store is created as. `capsules` is the Continuum format (format 3). An existing store keeps its own format. Any other value throws `StoreKindError` at construction.                 |
| `DURABLEDB_COALESCE`      | unset, `1`                                     | On a capsule store, packed pages ride the turn's implicit transaction with the native writes beside them, so native writes and transaction boundaries no longer flush.                          |
| `DURABLEDB_CODEC`         | unset, `deflate:1`..`9`, `zstd:1`..`19`, `raw` | Frame codec of a capsule store; default deflate level 1. Zstandard falls back to deflate per frame. `raw` stores frames uncompressed. Any other value throws `StoreCodecError` at construction. |

Set the flag in `wrangler.jsonc`, with the `nodejs_compat` flag that segment compression needs:

```jsonc
{
  "compatibility_flags": ["nodejs_compat"],
  "vars": {
    "DURABLEDB_FRAGMENT": "1"
  }
}
```

### Continuum

`DURABLEDB_STORE=capsules` stores the packed engine's pages in capsule rows, holding
the commit's pages as zero, full or copy/add delta entries in deflated frames, the packed table list and the
store's own metadata. A commit bills one row while its encoded bytes fit one record, whatever it changed.
Shrinking the database is a tombstone in the next capsule rather than a fold, and compaction moves live
entries into the slack of a capsule a commit writes anyway, so it bills no row of its own.

With `DURABLEDB_COALESCE=1` as well, a request that writes packed and native tables bills its native rows
plus capsule rows. Packing the host tables can reduce the request to one row when its encoded changes
fit in one capsule.

Two host APIs come with it:

| Call                                      | What it does                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fragment.hold()`                         | returns a release; delays scheduled packed flushes until all holds are released                                                                                                                              |
| `fragment.space(domain, pageSize, opts?)` | an `AddressSpace` whose pages commit in the same capsule as the SQL beside them; `{ delta: false }` stores rewritten pages whole; `{ shadow: true }` also writes each page's partner slot on its first write |

Keel, the worker's paged interpreter, keeps each new streaming checkpoint in a `space()` whenever the
object has a capsule store (`KEEL_SPACE=0` turns it off, and an open chain keeps the mode it began
with). On a deployed site enabling five core modules (108 slices), that wrote 1,957 rows against
22,708 for Keel's own epoch tables, and a warm slice took a median 2.4 s of CPU against 1.5 s. Rows
fall about 11x, and the extra CPU costs about a tenth of the rows it saves. The read path is the
cost: each page fault reads a whole 128 KiB column. See [TECHNICAL_REPORT.md](TECHNICAL_REPORT.md#deployed-keel-slices).

Held writes are not guaranteed durable until release. Native writes and `storage.sync()` flush them early.
Use a hold on lanes where no response waits on the held writes, such as a batch of fills one alarm drains.
`space().retire()` drops a whole domain as one tombstone.

The figures, the environment each came from and what is still unmeasured on a deployed object are in
[TECHNICAL_REPORT.md](TECHNICAL_REPORT.md#continuum-format-3).

### Operating Packed Mode

[ADVANCED_USAGE.md](ADVANCED_USAGE.md) covers the rest: choosing packed tables, reverting, restoring a
snapshot, shadow mode, the statistics fields, the differences from native, and a guard that works in
both modes.

Keep `nodejs_compat` on while a store holds deflated segments. Reading one without zlib throws
`StoreCorruptError`.

---

## 🔧 API

| Export                                                    | What it is                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `SiteDurableObject`                                       | the Durable Object base class: `execSql`, `execTxn`, `installBridge`, `nowMs` |
| `SiteEnv`                                                 | the bindings and vars the class reads; the type declares `ASSETS` as required |
| `encode` / `decode`                                       | the codec, exact inverses of each other                                       |
| `codecGuard(host)`                                        | wraps a host surface so every value crossing it is encoded                    |
| `PHP_CODEC`                                               | the PHP half of the codec, as source, for hosts that evaluate it              |
| `toPositional(sql, params)`                               | rewrites `:name` placeholders to `?` and returns `{ text, values }`           |
| `bindable(value)`                                         | the value transform `sql.exec()` needs; refuses a `BigInt` past 2^53          |
| `UnreadableIntegerError`                                  | a read above 2^53, refused rather than answered wrongly                       |
| `StoreKindError`                                          | a `DURABLEDB_STORE` value other than `pages` or `capsules`                    |
| `StoreCodecError`                                         | a `DURABLEDB_CODEC` value outside `deflate:1`..`9`, `zstd:1`..`19` and `raw`  |
| `StoreKind` / `AddressSpace`                              | the store kinds, and the binary address space `fragment.space()` returns      |
| `ExecSqlResult`                                           | `{ rows, rowsRead, rowsWritten, lastInsertRowid, changes }`                   |
| `TxnRequest` / `TxnStatement` / `ExecTxnResult`           | the transaction contract                                                      |
| `SqlBindings`                                             | `unknown[] \| Record<string, unknown> \| null`                                |
| `Envelope` / `Encoded` / `HostSurface` / `GuardedSurface` | codec types                                                                   |

---

## 🧪 Testing

```sh
bun run build:engine
bun run typecheck
bun run test
bun run test:coverage
```

`build:engine` compiles the packed-mode engine and needs `emcc` and `tclsh` on the path. Typecheck,
tests and typedoc all need the engine build first.

Two rules the suite is built on:

- **The codec must round-trip.** A codec that can decode a type it cannot encode is a bug to fix,
  not a test to skip.
- **Fail with a named refusal rather than truncating.** A truncated value cannot be told apart from
  a correct one until much later.

---

## 🔗 Related Repositories

| Repository                                                      | What it is                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| [`drupflare/worker`](https://github.com/drupflare/worker)       | the consumer                                                               |
| [`drupflare/rom`](https://github.com/drupflare/rom)             | `composer require drupflare/rom:0.*`, the database driver that sits on top |
| [`drupflare/cartridge`](https://github.com/drupflare/cartridge) | the reentrancy gate and interrupt mask this package imports                |

---

## 📄 License

MIT (c) Gregory Mitchell 2026. See [LICENSE](LICENSE).
