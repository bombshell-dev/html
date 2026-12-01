# Size and speed decisions

This page records the measurements behind the `@bomb.sh/html` engine: what it costs, what each kept trick buys, and
what was tried and rejected. Every number is for `build/tokens.wasm`, the tokenizer test engine (the tokenizer plus
the token-stream sink), built by `scripts/build.sh`.

Current size: **35,819 B raw / 18,951 B gzip -9 / 16,684 B brotli -11**, zero imports.

Throughput is measured with `node scripts/bench.ts 15` on `vendor/corpus` (`scripts/corpus.sh`: three WHATWG spec
pages, two Wikipedia articles and one MDN page, 3.21 MB), Node 24.16, Apple Silicon, median of 15 alternating
rounds. Each run includes copying the input into the engine's memory.

| Engine | Median | Throughput |
| --- | --- | --- |
| `tokens.wasm`, UTF-8 bytes in | 5.2 ms | 613-621 MB/s |
| `tokens.wasm`, string in (`TextEncoder.encodeInto` first) | 8.7 ms | 368 MB/s |
| parse5 8.1.1 `Tokenizer`, no-op handler | 71-73 ms | 44-45 MB/s |

## Where the bytes go

`wasm-opt --metrics` reports 22,655 B of memory data (zero runs inside the tables are dropped by memory packing) and
74 functions. The tables, compressed alone:

| Table | Raw | gzip -9 | brotli -11 |
| --- | --- | --- | --- |
| Named character references (`entities.wat`, front-coded) | 16,583 | 9,336 | 8,224 |
| Atoms (`atoms.wat`, 559 ids, 464 hashed) | 7,324 | 4,339 | 3,484 |
| Byte classes, scan tables, C1 replacements (`chartable.wat`) | 704 | 218 | 202 |

Code is about 13 KB raw and 5 KB gzip of the total.

## Kept

| Trick | Measurement |
| --- | --- |
| **Front-coded entity table** (sorted names in blocks of 32, each entry its shared-prefix length then its suffix; a byte below `'0'` ends a suffix, so entries carry no length; block heads binary-searched; values as three byte planes). | Against a DAFSA with rank-summing minimal perfect hash (the Ladybird/Zig std shape): engine 36,948 / 19,177 / 16,730 B against 44,043 / 25,517 / 21,943 B, **-6.3 KB gzip, -5.2 KB brotli**. Also faster: 79 against 56 MB/s on a document of every entity name, 103 against 49 MB/s on common entities. Both pass the whole suite. |
| Values as byte planes (all low bytes, then middle, then high). | Table alone: 3,866 B gzip against 4,263 B for packed 24-bit words, 4,116 B as UTF-8 strings. |
| Block size 32 for the front-coded table. | B=8: +863 B gzip, +20%/+18% entity throughput. B=16: +296 B gzip, +13%/+18%. B=64: -156 B gzip, -21%/-40%. Entity-dense input is rare enough that 32 wins. |
| Longest match as "whole alphanumeric run + `;`", else the legacy names (at most 6 bytes) as prefixes. Only a whole run can end in `;`, so the table needs exact lookups only. | Replaces a trie walk; makes the front-coded table possible at all. |
| **Nibble-table SIMD scan** (`rt_scan`): one routine classifies 16 bytes per step against any byte set with at most 8 distinct low-nibble patterns per high nibble (`lo[b & 15] & hi[b >> 4]`, two `i8x16.swizzle`). Every run state (data, RCDATA, RAWTEXT, script, PLAINTEXT, quoted attribute values, comments, bogus comments, CDATA, PI data, DOCTYPE identifiers) and the input-error pass share it, each with a 32-byte table. | Against the same routine scalar (one table test per byte): 613 against 429 MB/s (**+43%**) for +42 B gzip. One routine instead of typestrip's per-arity `find3`. |
| **Input-stream errors in a separate SIMD pass**, merged into the error list by offset as tokenizer errors are recorded. Every character is consumed exactly once, so the pass needs no tokenizer state, and the run states' stop sets stay at 2-4 bytes instead of every control and noncharacter lead byte. | Costs 2-3% throughput (619-623 against 603-609 MB/s without it) and 163 B gzip. Error order and positions match html5lib for every case. |
| **Tail-called states.** Each state is a function of the input position that `return_call`s the next, so a transition is a jump with the position in a register, and no state dispatch exists on the hot path (zena compiles `if` chains to compare chains, never `br_table`). | Not A/B measured: a loop-and-dispatch version is a rewrite. Needs `--enable-tail-call`, which every WasmGC engine ships. |
| **One string builder, zero-copy until it can't be.** Text, names, attribute values, comments and DOCTYPE fields all go through one builder that points into the input while it holds one contiguous untransformed run and spills to the arena on the first byte the input does not hold. Characters accumulate until another token starts. | No transform grows input more than 3x (NUL to U+FFFD), so the arena is sized once per parse and never moves; only the error, attribute and output regions grow. |
| `rt_copy`: builder appends of up to 16 bytes as one unaligned `v128` load/store instead of `memory.copy`. | +5-10% on entity-dense input (82 against 79 MB/s, 111 against 100 MB/s), corpus flat, +25 B gzip. |
| A NUL written past the input's end, so scalar name loops need no bounds check of their own. | Not measured separately; NUL already stops every name loop. |
| Perfect-hash atoms with hash-and-displace (256 one-byte displacements, 512 slots for 464 names). A single multiplier, typestrip's keyword trick, cannot be collision-free for this many keys. | 512 slots instead of 1,024: -230 B gzip, -59 B brotli. |
| `-Oz` for both `wasm-opt` passes (typestrip uses `-O2`). | 36,517 / 19,181 / 16,743 B against 36,983 / 19,204 / 16,792 B; three alternating runs of 15 rounds put the two within noise (566-615 against 573-599 MB/s). Re-measure when tree construction lands. |
| `--closed-world --gufa-optimizing --low-memory-unused --one-caller-inline-max-function-size=150`, as in typestrip. | Not re-measured; the module has the same shape (i32-only exports, static data above 1 KiB). |

## Tried and rejected

| Idea | Result |
| --- | --- |
| DAFSA entity table | See above: +6.3 KB gzip and slower. |
| Sorted entity names with a `u16` offset table and binary search | Table alone 16,039 B gzip against 9,887 B front-coded with the same packed values (the offsets compress poorly). |
| Entity names in hash order (a minimal perfect hash with no slot table) | Names alone 6,744 B gzip against 6,111 B sorted, before front coding, which needs sorted order. |
| `-O3` | 19,214 B gzip and 15% slower (526-529 MB/s). |
| No one-caller inline cap | 19,215 B gzip, no faster. |
| A scalar scan loop | See the SIMD scan above: 30% slower. |

## Not yet measured

- A small direct-mapped cache of recent entity matches in zeroed memory (no binary cost), for documents that repeat a
  few entities. Entity-dense input runs at about 100 MB/s against 600 for the corpus.
- Skipping the input-error pass when the host does not want errors (phase 2's flags), worth the 2-3% above.
