#!/bin/sh
set -e
cd "$(dirname "$0")/.."
ZENA=${ZENA:-$(command -v zena || true)}
if [ ! -x "$ZENA" ]; then
  echo "build: no Zena compiler. Put zena on PATH or set ZENA; scripts/zena.sh downloads the pinned release." >&2
  exit 1
fi
BIN=./node_modules/.bin
# Only the features zena emits (SIMD for engine/token.zena's scan), tail calls (the tokenizer's state transitions) and
# exception handling (rt.wat's rt_fail and rt_guard, in the legacy try/catch encoding), so wasm-opt cannot introduce
# features engines don't ship. Every engine with WasmGC also ships all three.
FEATURES="--enable-exception-handling --enable-simd --enable-tail-call --enable-gc --enable-reference-types --enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int"
# The engine exports only i32 functions and memory, so --closed-world is exact and unlocks --gufa-optimizing.
# --one-caller-inline-max-function-size keeps single-caller inlining from building functions too big for V8's
# baseline tier. --low-memory-unused folds `p + C` into load offsets; scripts/gen/layout.mjs keeps every static
# table above 1 KiB, so no address lives in that range.
CLOSED="--low-memory-unused --closed-world --gufa-optimizing --one-caller-inline-max-function-size=600"
G=""
OUT=build
if [ -n "$NAMES" ]; then
  G="-g"
  OUT=build/named
fi
mkdir -p "$OUT"

# Static tables (engine/*.wat, written by scripts/gen) are active data segments in modules that import the engine's
# memory; engine/rt.wat supplies the parse's failure path (rt_fail, rt_guard). Its exports only satisfy the zena
# module's "rt" imports, so they are removed after the merge.
# engine <name> <zena entry> <data.wat>...
engine() {
  name=$1
  entry=$2
  shift 2
  node scripts/gen/hooks.mjs "$name"
  "$ZENA" $G -O s build "$entry" -o "$OUT/$name.zena.wasm" --target js
  rm -f engine/hooks.zena
  args=""
  for w in "$@"; do
    b=$OUT/$(basename "$w" .wat).data.wasm
    "$BIN/wasm-as" $G "$w" -o "$b"
    args="$args $b $(basename "$w" .wat)"
  done
  "$BIN/wasm-as" $G engine/rt.wat $FEATURES -o "$OUT/rt.wasm"
  # shellcheck disable=SC2086
  "$BIN/wasm-merge" $G "$OUT/$name.zena.wasm" engine "$OUT/rt.wasm" rt $args $FEATURES -o "$OUT/$name.merged.wasm"
  "$BIN/wasm-opt" $G "$OUT/$name.merged.wasm" $FEATURES --remove-exports "--pass-arg=remove-exports@rt_*" -o "$OUT/$name.merged.wasm"
  # -Oz rather than typestrip's -O2: smaller at the same throughput for the tokenizer (docs/decisions.md).
  # No memory-packing: splitting the tables at their zero runs saves raw bytes, but each extra segment's header
  # costs more under brotli than the zeros it drops. Always inlining functions of up to 5 bytes (-Oz's default is 2)
  # shrinks both engines under brotli. Of the sizes tried, 3 to 24, 5 was the smallest for both.
  "$BIN/wasm-opt" $G "$OUT/$name.merged.wasm" $FEATURES $CLOSED --skip-pass=memory-packing --always-inline-max-function-size=5 -Oz --converge --precompute-propagate --simplify-locals-nostructure -Oz --converge -o "$OUT/$name.wasm"
  imports=$("$BIN/wasm-dis" "$OUT/$name.wasm" | grep -c '(import ' || true)
  if [ "$imports" != 0 ]; then
    echo "build: $OUT/$name.wasm has $imports imports" >&2
    exit 1
  fi
  printf "%s.wasm %s bytes, gzip -9 %s, brotli -11 %s\n" "$name" "$(wc -c < "$OUT/$name.wasm" | tr -d ' ')" \
    "$(gzip -9c "$OUT/$name.wasm" | wc -c | tr -d ' ')" \
    "$(node -e 'const z=require("zlib");process.stdout.write(String(z.brotliCompressSync(require("fs").readFileSync(process.argv[1]),{params:{[z.constants.BROTLI_PARAM_QUALITY]:11}}).length))' "$OUT/$name.wasm")"
}

engine tokens engine/main-tokens.zena engine/chartable.wat engine/atoms.wat engine/entities.wat
engine html engine/main-html.zena engine/chartable.wat engine/atoms.wat engine/entities.wat engine/treedata.wat
[ -n "$NAMES" ] || node scripts/bundle.mjs
