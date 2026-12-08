#!/usr/bin/env bash
set -euo pipefail

WA_REPO="https://github.com/rhashimoto/wa-sqlite.git"
WA_COMMIT="205eed588e60ac43401292df6583dbdc7c7fe966"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="$root/build/.cache/wa-sqlite"

if [ ! -d "$cache/.git" ]; then
	rm -rf "$cache"
	mkdir -p "$(dirname "$cache")"
	git clone --quiet "$WA_REPO" "$cache"
fi
git -C "$cache" checkout --quiet "$WA_COMMIT"

# the factory is async under emcc 6.0.9 (see results); WASM_ASYNC_COMPILATION=0 breaks it
EMFLAGS_EXTRA="-s INITIAL_MEMORY=1MB -s DYNAMIC_EXECUTION=0"

make -C "$cache" deps/version-3.53.0/sqlite3.c

# the Makefile checks this with `cmp file` reading stdin, which BSD cmp rejects; same sha3 check here
EXT_SHA3="ee39ddf5eaa21e1d0ebcbceeab42822dd0c4f82d8039ce173fd4814807faabfa"
ext_src="$cache/cache/extension-functions.c"
ext_dst="$cache/deps/extension-functions.c"
if [ ! -f "$ext_dst" ]; then
	mkdir -p "$cache/cache" "$cache/deps"
	[ -f "$ext_src" ] || curl -LsSf 'https://www.sqlite.org/contrib/download/extension-functions.c?get=25' -o "$ext_src"
	[ "$(openssl dgst -sha3-256 -r "$ext_src" | cut -d' ' -f1)" = "$EXT_SHA3" ]
	cp "$ext_src" "$ext_dst"
fi

rm -f "$cache/dist/wa-sqlite.mjs" "$cache/dist/wa-sqlite.wasm"
make -C "$cache" dist/wa-sqlite.mjs EMFLAGS_EXTRA="$EMFLAGS_EXTRA"

mkdir -p "$root/engine"
cp "$cache/dist/wa-sqlite.mjs" "$cache/dist/wa-sqlite.wasm" "$root/engine/"
