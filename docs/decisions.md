# Size and speed decisions

This page records the measurements behind the `@bomb.sh/html` engine: what it costs, what each kept trick buys, and
what was tried and rejected. `scripts/build.sh` builds two engines from the same tokenizer: `build/html.wasm`, the
shipping engine (tree construction writing an op log, [Tree construction](#tree-construction)), and
`build/tokens.wasm`, the tokenizer test engine (the token-stream sink). The tokenizer sections below measure
`tokens.wasm` as phase 1 built it.

Current size of `tokens.wasm`: **36,546 B raw / 19,295 B gzip -9 / 16,910 B brotli -11**, zero imports. It grew
by 727 B raw and 344 B gzip since the phase 1 numbers below because it links the same atom table as `html.wasm`,
which now carries tree construction's category words.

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

## Tree construction

Everything in this section is for `build/html.wasm`: the tokenizer with tree construction (`engine/tree.zena`) as
its sink, writing the op log described in [op-log.md](op-log.md).

Current size: **56,274 B raw / 26,381 B gzip -9 / 23,306 B brotli -11**, zero imports. `src/wasm.ts` (brotli -11
and Z85) is 30,065 B. Tree construction adds about 19.7 KB raw and 7.1 KB gzip to the tokenizer. `wasm-opt
--metrics` reports 25,632 B of memory data and 141 functions; the largest function is 2,363 B, well inside V8's
baseline tier.

Throughput with `node scripts/bench-tree.ts 15` on the same corpus, same machine, median of 15 alternating rounds,
three runs:

| Engine | Median | Throughput |
| --- | --- | --- |
| `html.wasm`, UTF-8 bytes in, op log out | 9.0-9.4 ms | 342-357 MB/s |
| `parse()`: string in (`encodeInto`), log and text copied out | 13.4-13.7 ms | 235-239 MB/s |
| `parse()` then `replay()` into plain JS objects (`test/dom.ts`) | 39-43 ms | 75-82 MB/s |
| parse5 8.1.1 `parse()`, default tree adapter | 96-105 ms | 31-33 MB/s |

The engine is 11x parse5, and the full path to JS objects is 2.4x parse5. Replay costs about 27 ms of the 40: it
decodes every string with `TextDecoder` and allocates an object per node, which a DOM host pays in any design. The
op log for the corpus is 3.27 MB, about one byte of log per byte of input.

All six corpus documents produce the same tree as parse5 (`<noscript>` with the scripting flag on, parse5's
default), and so do 23,000 random tag-soup documents without `select`, whose parsing the spec has changed since
parse5 8.1.

### Kept

| Trick | Measurement |
| --- | --- |
| **One category word per atom** (`scripts/gen/categories.mjs` folded into the atom table): special, formatting, each scope family's boundary, implied end tags, foster parenting targets, foreign breakout, the MathML and SVG special names, and the "in body" start and end tag rule in the top bits. Every set test is a load and a mask, and "in body" dispatches on one rule number, testing "any other start tag" first. | 2,240 B raw for 560 ids. Not A/B measured: the alternative is compare chains over up to 80 names. |
| **Qualified atoms**, `atom \| ns << 16`, as element identity. "Is an HTML `p`" is one compare, and a mirror record's category word is resolved for its namespace when the element is created, so foreign elements never match HTML sets. | No cost. |
| **Create and append in one record.** An append right after a node's creation patches the creating record's parent word instead of adding an Insert record. | Corpus op log 4.98 MB to 3.27 MB (-34%); time within noise (361-364 against 353-376 MB/s). |
| **Contiguous text extends in place.** A text run that continues the last text record's bytes in the input lengthens that record while it is still the log's last. | Not measured separately; it removes Append text records where the builder splits runs (whitespace prefixes, pending table text). |
| **Whole text runs, not character tokens.** "In body" handles a run at once: one reconstruct, one insert, `rt_scan` for NULs and (until frameset-ok is cleared) for the first non-whitespace byte. Other modes split off a whitespace prefix with the same scan. Two new 32-byte scan tables. | Not A/B measured; character tokens would cost a dispatch per character. |
| **Bookmark as a list entry.** The adoption agency algorithm's bookmark is a sentinel entry in the list of active formatting elements, so moving and replacing it are list operations with no index bookkeeping. | No cost. |
| **U+FFFD at the arena's start.** Foreign content's NUL replacement points there, so every string in the log lies between `inbuf()` and `textEnd()` and a host copies one range. | 4 bytes per parse. |
| **The op log is the last region.** Growing it never moves another region. | Not measured. |
| **An indexed stack of open elements.** Each entry records the index of the last boundary of each scope kind at or below it, and a table keyed by atom (`KEY`, 4 KiB of zeroed memory) holds the topmost entry per HTML atom with a chain to the next one down. Every scope check, "pop until", the li/dd/dt walk, and "any other end tag" for an atom are constant time. Removing or inserting below the top (the adoption agency, `</form>`) marks the index stale and the next query rebuilds it. A count of open elements whose names are not atoms ends "any other end tag" for such a name early when there are none. | 200,000 nested `div`s: 21.9 s to 18 ms (the scope check for `p` walked the whole stack per tag). 50,000 nested `span`s then 50,000 `</sarcasm>`: 3.5 s to 7 ms. Corpus within noise. +737 B raw, +236 B brotli. |
| **The log writer is its own module** (`engine/oplog.zena`): records, text merging and the mirror, apart from the insertion modes, so the innerHTML fast path can drive the same writer. | 55,495 / 26,008 / 22,951 B before the split; +39 B raw, +155 B brotli from code layout, same function count and speed. |
| `-Oz`, re-checked on this engine. | `-O2` 56,570 / 26,049 / 23,000 B, `-Os` 55,575 / 26,035 / 22,972 B, `-Oz` 55,534 / 26,051 / 23,106 B. Two alternating runs: `-Oz` 373-381, `-Os` 365-367, `-O2` 355-358 MB/s. `-Oz` is smallest raw and fastest; `-Os` would save 134 B of brotli. |

### The seam for the innerHTML fast path

The next phase adds a second builder for a common subset of fragment input, in this engine, which bails to this one
on anything outside the subset. The pieces it needs are in place:

- `engine/sink-tree.zena` is the only place hooks reach a builder, so routing tokens to either builder is a change
  there.
- `engine/oplog.zena` writes every record and keeps the mirror, so both builders emit the same log for the same
  tree.
- `treeBegin` resets all builder state by zeroing region lengths and a few globals, and `tokenize` resets the
  tokenizer and lays the regions out again, so a bail reparses from byte 0 in the same instance at the cost of the
  bytes already parsed.
- What is missing is a way to stop the tokenizer mid-input. A start or end tag hook already returns the tokenizer
  state to continue in, so a stop state that `resume` returns on is a one-line addition when the fast path lands.

### Tried and rejected

| Idea | Result |
| --- | --- |
| `-O3` | 55,996 / 26,066 / 22,999 B and 15% slower (318 MB/s). |

### Algorithmic complexity

parse5 8.1 hardens its parser against inputs that make the spec's algorithms quadratic, and this engine does not
match it everywhere yet. Times for 50,000 repetitions on the same machine:

| Input | `html.wasm` | parse5 |
| --- | --- | --- |
| `<p><button>` then `<div>` x 50,000 | 8 ms | 27 ms |
| `<ul>`, `<span>` x 50,000, `<li>` x 50,000 | 9 ms | 55 ms |
| `<b id=N>x` with 50,000 distinct ids | 6.9 s | 100 ms |
| `<svg>`, `<g>` x 50,000, `</x>` x 50,000 | 4.4 s | 51 ms |
| `<b>`, `<div>` x 50,000, `</b>` x 100 | 345 ms | 21 ms |

The three slow rows are the Noah's Ark scan over the list of active formatting elements (parse5 indexes it by tag and
attribute set), the end tag walk in foreign content (which needs the stack index keyed by lowercase name across
namespaces), and the adoption agency's mid-stack edits (each forces a full index rebuild; parse5 leaves holes). A
deep stack of custom elements with unmatched custom end tags is also still quadratic: names that are not atoms
would need interning into the index.

### Not yet measured

- Dropping the name string words from Element records whose atom is not 0 (two words per element).
- Skipping the input-error pass when the host does not want errors.
