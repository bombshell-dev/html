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
with an i32 status and no allocation, so `engine/rt.wat` declares a wasm tag and exports `rt_fail` (throw) and
`rt_guard` (try/catch around the parse body, which it imports back from the zena module as `rt_body`). `wasm-merge`
resolves the imports in both directions.

A preallocated `Error` subclass with a status field would avoid the allocation, but two costs remain at
v0.0.2-preview.1:

- `Error` holds a `String` message. On `--target js` that pulls in a `wasm:js-string` import and an imported string
  constant, and the engine has no imports today.
- Zena lowers `try`/`catch` to `try_table`, the exnref encoding. Node rejects it before 22.19 and 24.15 without
  `--experimental-wasm-exnref`. `rt.wat`'s legacy `try` runs on every engine with WasmGC.

## What worked that was worth checking

- `tail return f(x)` compiles to `return_call`, including inside `while (true)` loops, and the state machine runs in
  constant stack over megabytes of input.
- `export * from './sink-tokens.zena'` (the generated `engine/hooks.zena`) adds no trampolines: the sink's hooks
  compile to direct calls that `wasm-opt` inlines.
- Tree construction (`engine/tree.zena`, about 2,600 lines of i32 and boolean logic over linear memory) compiled
  and passed the tree-construction suite with no new workarounds. Module-level `boolean` vars, `&&`/`||`
  precedence, and recursion for "reprocess the token" all behave as in TypeScript.
