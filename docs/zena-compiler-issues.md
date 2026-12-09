# Zena compiler issues

Compiler bugs, code-size limitations and language gaps hit while building the `@bomb.sh/html` engine with zena
0.0.2-preview.1. Typestrip's log (`nibling-dev/typestrip/docs/zena-compiler-issues.md`) covers the ones this engine
works around from the start: no ternary, no `~`, `/` is float division, named imports only, bare `case` constants
are type patterns, no data segments, no `memory.copy`, and the `Memory.default` null check.

## An imported `var` cannot be assigned

This is a language rule, not a bug, but it shapes how modules share state. A module-level `var` is mutable only in
its own module; assigning it through a named import is a compile error.

```zena
// a.zena
export var pos: i32 = 0;
```
```zena
// b.zena
import { pos } from './a.zena';
export function bump(): i32 { pos = pos + 5; return pos; }
```

Compiling fails with this error:

```
b.zena:2:31 - Error: Cannot assign to immutable variable 'pos'.
```

Reading the imported `var` works and sees the owner's writes.

**Workaround.** The tokenizer and its sinks share the token being emitted through a static block of linear memory
(`T_*` addresses in `engine/layout.zena`) instead of exported globals, so the tokenizer writes fields with plain
stores and a sink reads them with plain loads, and neither module imports the other. State with one writer stays a
`var` in that module, exported for reading (`inBase` in `engine/token.zena`).

## `if` chains never become `br_table`, even after `wasm-opt`

Known (typestrip logs the zena half). `wasm-opt -Oz --converge` does not turn the tokenizer's resume and
return-state chains (`if (state == S_DATA) tail return sData(p); if (state == S_RCDATA) ...`) into a `br_table`
either; the build has none. It costs nothing measurable here because the tokenizer never dispatches on a state
variable in its hot path: states tail-call each other directly (`return_call`, 173 sites in the build), and the
chains only run after a tag or a character reference.

## No `i64.rotl`, `memory.copy` or `memory.fill` intrinsic, and `throw` needs an `Error` object

`@intrinsic('i64.rotl')` fails with `Unknown intrinsic 'i64.rotl'.` (the list is in the compiler's
`intrinsics.zena`). SipHash rotates on every round, so `engine/sip.zena` writes the rotate as a shift pair
(`(x << 13) | (x >>> 51)`). Neither the compiler nor `wasm-opt` folds it to `i64.rotl`, and V8 does not either: a
parse of one tag with 200 attributes, which hashes every name, is 2.7% slower than with `i64.rotl` from a `.wat`
module. The corpus did not change.

`memory.copy` and `memory.fill` have no intrinsic either, and the stdlib's `Memory.copy` copies a byte at a time.
`engine/mem.zena` writes `memMove` and `memFill` as `v128` loops, 64 bytes per step. Against the bulk-memory
instructions they cost 143 B brotli and 1.6% on a parse of `<b>x</b>`, which fills 14 KB of index heads; a 26 MB
document, whose regions move as they grow, did not change. Sixteen bytes per step made the small parse 30% slower.

`throw` takes an instance of `Error`, a GC object. The engine needs to unwind a parse from deep in tree construction
with an i32 status and no allocation, so `engine/token.zena` makes one `Fail` (an `Error` subclass with a mutable
status) at instantiation and throws it every time. Two things follow at v0.0.2-preview.1:

- `Error` holds a `String` message. On `--target js` that pulls in a `wasm:js-string` import and an imported string
  constant (`super('')`), which Node 22.22 cannot provide. `--target core` keeps strings in GC arrays and imports
  nothing; for this engine, which has no other strings, it compiles to the same code as `--target js`. It exports two
  string helpers and the exception tag, which `scripts/build.sh` removes.
- Zena lowers `try`/`catch` to `try_table`, the exnref encoding. Node rejects it before 22.19 and 24.15 without
  `--experimental-wasm-exnref`. Before, `engine/rt.wat` supplied the failure path in the legacy encoding, which runs
  on every engine with WasmGC.

## No data segments in linear memory

Zena has no syntax for bytes placed in linear memory, and `array.new_data` is in the intrinsic list but not lowered.
String literals are the workaround: on `--target core` each one is a passive data segment that the start function
turns into a GC byte array. The literals have no `\x` escapes, so `zenaTable` (`scripts/gen/layout.mjs`) writes every
byte as one character whose code point & 0xff is the byte, U+0100 + b for anything that is not printable ASCII or is
`'` or `\`. `loadBytes` (`engine/mem.zena`) decodes the UTF-8 and copies each table to its address at instantiation.

`loadBytes` reads with `String.getByteAt`, which the stdlib marks deprecated. `s.utf8[i]` is the suggested
replacement, but its bounds check pulls in `IndexOutOfBoundsError` and the string literal cache (+143 B brotli) and
returns through code that needs `--enable-multivalue`.

A bytes literal that compiles to an active data segment at a given address would drop the copy (31 to 40 µs per
instantiation), the GC arrays that stay alive after it, and the UTF-8 overhead.

## What worked that was worth checking

- `tail return f(x)` compiles to `return_call`, including inside `while (true)` loops, and the state machine runs in
  constant stack over megabytes of input.
- Interface dispatch costs a null check when an engine creates one class: `engine/hooks.zena` calls the sink through
  the `Sink` interface, and `wasm-opt --closed-world --gufa-optimizing` turns each call into a direct call and inlines
  it. What stays at each call is a null check of the sink global.
- Tree construction (`engine/tree.zena`, about 2,600 lines of i32 and boolean logic over linear memory) compiled
  and passed the tree-construction suite with no new workarounds. Module-level `boolean` vars, `&&`/`||`
  precedence, and recursion for "reprocess the token" all behave as in TypeScript.
