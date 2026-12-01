# Size and speed decisions

This page records the measurements behind the `@bomb.sh/html` engine: what it costs, what each kept trick buys, and
what was tried and rejected. `scripts/build.sh` builds two engines from the same tokenizer: `build/html.wasm`, the
shipping engine (tree construction writing an op log, [Tree construction](#tree-construction)), and
`build/tokens.wasm`, the tokenizer test engine (the token-stream sink). The tokenizer sections below measure
`tokens.wasm` as phase 1 built it.

Current size of `tokens.wasm`: **37,335 B raw / 19,700 B gzip -9 / 17,299 B brotli -11**, zero imports. It grew
by 727 B raw and 344 B gzip since the phase 1 numbers below because it links the same atom table as `html.wasm`,
which now carries tree construction's category words, by 744 B raw and 379 B gzip more for the names table that
finds duplicate attributes on a tag with many ([Algorithmic complexity](#algorithmic-complexity)), and by 45 B raw
for zeroing the gap before the arena ([Replay](#replay)) and the stop state ([Fragment fast path](#fragment-fast-path)).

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

Current size, with the fragment fast path: **61,331 B raw / 28,646 B gzip -9 / 25,354 B brotli -11**, zero
imports. `src/wasm.ts` (brotli -11 and Z85) is 32,625 B. Tree construction adds about 24.0 KB raw and 8.9 KB gzip to
the tokenizer. `wasm-opt --metrics` reports 25,632 B of memory data and 166 functions; the largest function is
2,434 B, well inside V8's baseline tier.

Throughput with `node scripts/bench-tree.ts 15` on the same corpus, same machine, median of 15 alternating rounds,
three runs:

| Engine | Median | Throughput |
| --- | --- | --- |
| `html.wasm`, UTF-8 bytes in, op log out | 9.3-9.6 ms | 333-347 MB/s |
| `parse()`: string in (`encodeInto`), log and text copied out | 13.8-14.8 ms | 217-232 MB/s |
| `parse()` then `replay()` into plain JS objects (`test/dom.ts`) | 37-45 ms | 72-87 MB/s |
| parse5 8.1.1 `parse()`, default tree adapter | 96-109 ms | 29-33 MB/s |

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
| **An indexed stack of open elements.** First version: per entry, the index of the last boundary of each scope kind at or below it, and the topmost entry per HTML atom in `KEY`. Every scope check, "pop until", the li/dd/dt walk, and "any other end tag" for an atom are constant time. Removing or inserting below the top marked the index stale for a rebuild. The current index is in [Algorithmic complexity](#algorithmic-complexity). | 200,000 nested `div`s: 21.9 s to 18 ms (the scope check for `p` walked the whole stack per tag). 50,000 nested `span`s then 50,000 `</sarcasm>`: 3.5 s to 7 ms. Corpus within noise. +737 B raw, +236 B brotli. |
| **The log writer is its own module** (`engine/oplog.zena`): records, text merging and the mirror, apart from the insertion modes, so the innerHTML fast path can drive the same writer. | 55,495 / 26,008 / 22,951 B before the split; +39 B raw, +155 B brotli from code layout, same function count and speed. |
| `-Oz`, re-checked on this engine. | `-O2` 56,570 / 26,049 / 23,000 B, `-Os` 55,575 / 26,035 / 22,972 B, `-Oz` 55,534 / 26,051 / 23,106 B. Two alternating runs: `-Oz` 373-381, `-Os` 365-367, `-O2` 355-358 MB/s. `-Oz` is smallest raw and fastest; `-Os` would save 134 B of brotli. |

### The seam for the innerHTML fast path

The fast path ([Fragment fast path](#fragment-fast-path)) plugs in where this section said it would:
`engine/sink-tree.zena` routes the hooks, both builders write through `engine/oplog.zena`, and a tag hook stops the
tokenizer by returning `S_STOP`, on which `resume` returns 1. A bail reparses from byte 0 in the same instance:
`tokenize` lays the regions out again, and `treeBegin` resets the builder by zeroing region lengths and a few
globals and filling `KEY`'s 3,584 index heads with one `memory.fill`.

### Tried and rejected

| Idea | Result |
| --- | --- |
| `-O3` | 55,996 / 26,066 / 22,999 B and 15% slower (318 MB/s). |

### Algorithmic complexity

The engine parses untrusted `innerHTML`, so every path through tree construction has to be near-linear in the input.
`test/adversarial.ts` builds one input per loop the algorithm has (the list of active formatting elements, the
adoption agency, every walk of the stack of open elements, the table and template modes, attributes, and a few
tokenizer states) at a size proportional to n. `node scripts/adversarial.ts [--parse5]` times each at n = 10,000 and
100,000 and flags growth past 30x. `test/complexity.test.ts` runs each at n = 50,000 against a 500 ms bound: every
case takes under 40 ms here, and every quadratic path it caught took 4 s or more at that size, so a reintroduced one
fails CI. Each fix below kept the WPT and tokenizer suites as they were and left the op log byte-identical: an
oracle compared the op log, the replayed tree and the errors of the build before and after on the corpus (scripting
on and off, and as a `body` fragment), every WPT tree input in its own context, every adversarial case at four
sizes, and 30,000 random tag-soup fragments in seven contexts.

The rows this section listed as open, at 50,000 repetitions (best of three):

| Input | Before | After | parse5 8.1 |
| --- | --- | --- | --- |
| `<p><button>` then `<div>` x n | 2.9 ms | 3.0 ms | 23.6 ms |
| `<ul>`, `<span>` x n, `<li>` x n | 6.4 ms | 6.3 ms | 26.7 ms |
| `<b id=N>x` with n distinct ids | 6,762 ms | 6.6 ms | 59.9 ms |
| `<svg>`, `<g>` x n, `</x>` x n | 4,401 ms | 4.1 ms | 39.1 ms |
| `<b>`, `<div>` x n, `</b>` x 100 | 316 ms | 2.9 ms | 14.0 ms |
| `<x-a>` x n, `</x-b>` x n | 11,150 ms | 4.8 ms | 34.1 ms |

Every adversarial case that grew faster than linearly, at n = 10,000 and 100,000 ("skipped": the small run took over
200 ms, so the large one was not run):

| Case | Before | After |
| --- | --- | --- |
| noah distinct (`<b id=N>x`) | 274 ms / 30.7 s | 4.3 / 21.5 ms |
| noah earliest deep | 417 ms / 52.9 s | 2.5 / 27.7 ms |
| noah wide attributes (4 identical tags, n/4 attributes) | 73 ms / 6.5 s | 7.8 / 16.1 ms |
| noah in cell | 268 ms / 31.1 s | 1.6 / 16.3 ms |
| adoption climb (`<b>`, n `<div>`, n/8 `</b>`) | 871 ms / skipped | 3.1 / 17.5 ms |
| adoption removals | 1,528 ms / skipped | 4.7 / 24.5 ms |
| adoption deep list | 447 ms / skipped | 2.1 / 19.3 ms |
| adoption clones | 315 ms / skipped | 2.6 / 16.0 ms |
| adoption nested | 1,630 ms / skipped | 2.9 / 25.8 ms |
| a start in table (parse5: 209 ms / skipped) | 466 ms / skipped | 2.9 / 23.2 ms |
| foreign end walk | 169 ms / 32.8 s | 1.3 / 9.6 ms |
| foreign html end walk | 206 ms / skipped | 1.2 / 10.0 ms |
| custom end walk | 556 ms / skipped | 1.3 / 11.5 ms |
| reset mode table | 519 ms / skipped | 2.9 / 20.3 ms |
| reset mode template | 623 ms / skipped | 2.6 / 23.5 ms |
| table in table | 1,175 ms / skipped | 4.4 / 25.4 ms |
| form removal | 919 ms / skipped | 2.8 / 26.6 ms |
| templates at eof | stack overflow from 20,000 | 1.4 / 11.2 ms |
| many attributes | 128 ms / 11.6 s | 0.9 / 14.0 ms |
| svg attributes | 200 ms / 25.2 s | 1.0 / 8.0 ms |
| html merges (`<html aN>` x n) | 167 ms / 18.3 s | 1.5 / 10.9 ms |
| body merges | 170 ms / 17.4 s | 1.2 / 9.8 ms |
| html merge wide (2 tags, n/2 attributes) | 76 ms / 6.6 s | 0.9 / 6.7 ms |

The fixes, in commit order:

| Fix | Measurement |
| --- | --- |
| **EOF closes templates in a loop.** `other` reprocessed the EOF token by recursing, one frame per open template. | 20,000 open templates overflowed the stack; 100,000 now take 11 ms. |
| **Stack slots with holes.** An open element keeps its slot until popped; removing one from the middle leaves the slot empty, and entries link to the live entries below and above. Each entry sits on a doubly linked chain per key (`KEY`, now 14 KiB of zeroed memory): HTML elements by atom, SVG and MathML elements by lowercase atom (one chain, as foreign end tags match either), and other names through an interned names table (`engine/names.zena`: append-only records and an open-addressed index, emptied with the regions). The adoption agency's last step moves only the furthest block and the clones directly below it down one slot, so the clone of the formatting element takes the furthest block's slot and nothing above moves (parse5 8.1's `replaceFormattingElement`). "Reset the insertion mode" takes the topmost of the 14 atoms its rules name, and foreign content's end tag walk becomes "the topmost foreign element with this name, if no HTML element is above it". | The foreign, custom, reset mode, table in table and form removal rows above. |
| **No hierarchy check in the adoption agency.** It walked up from the common ancestor looking for last node. An open element is never a DOM ancestor of one below it on the stack (new elements are leaves pushed on top, and the agency only moves nodes under elements below them), and the target is, or is the parent of, an element below last node. | adoption climb: 139 ms / 16.1 s to 4.3 / 24.1 ms. Removing the check changed no output on the oracle's inputs. |
| **A linked list of active formatting elements.** Records in R_AFE with a free list; a node's `N_AFE` (a new mirror word) holds its record. Each element entry is on a chain per atom, newest first, so "the last element after the last marker with this tag" is a load plus a depth check (an entry's depth counts the markers before it), and on its Noah's Ark class (same atom, attributes and depth), oldest first, found by a hash of the attribute set. The bookmark is the record the clone is entered after. Both orders hold because the list keeps open elements in stack order, which parse5 8.1 relies on as well. | The noah and remaining adoption rows above. |
| **Duplicate attributes through the names table past eight.** The tokenizer compared every attribute name with every earlier one on the tag. Past 8, it stamps the names in the table and checks the stamp. | many attributes and svg attributes above. |
| **html and body merges by name.** The names table marks which names the html and body elements carry (two fields per name), set up on the first merge, so a merge checks each new attribute once instead of every earlier attribute and every earlier merge. `sameAttrs` for a Noah's Ark class pairs attributes by name the same way past eight. | The merge rows above. |
| **Counts instead of class chains.** Per stack entry, the open scope boundaries, special elements and li-stopping special elements at or below it, and the slot of the topmost HTML element at or below it, so "is one above this entry" compares two counts. Only removing a form or head element from the middle recounts the entries above it, which were all pushed after it. | Corpus 280-285 to 290-306 MB/s against chains per class (three alternating runs of 21 rounds; 334-345 MB/s before the stack changes). |
| **Arks only past three.** Entries after the last marker join Noah's Ark classes only once there are three of them, as no class can need a removal before. A marker saves the outer count. Most documents never hash an attribute. | Corpus 290-306 to 339-348 MB/s: every `<a href>` hashed its URL. |
| **One `memory.fill` empties the index tables.** A loop storing -1 into `KEY`'s 3,584 heads cost 1.6 µs per parse. `rt_fill` (`engine/rt.wat`) writes 0xff bytes instead. | `<b>x</b>`, parsed 200,000 times: 2.20 to 0.42 µs per parse (0.56 µs before these changes, whose loop filled 560 heads). |

Net: corpus throughput within noise of before (333-347 against 321-344 MB/s, three alternating runs of 21 rounds); a
tiny parse is faster (0.42 against 0.56 µs); `html.wasm` +3,254 B raw, +1,408 B gzip, +1,256 B brotli; `tokens.wasm`
+744 B raw, +379 B gzip, +360 B brotli.

Remaining limits:

- **Reconstruction is quadratic in output.** `<p><i id=N>x</p>` repeated n times reopens every earlier `i` in each
  paragraph, n²/2 elements, as the spec requires (Noah's Ark only bounds identical elements). 4,000 repetitions
  build 8,010,004 nodes in 884 ms, linear in the tree it builds; parse5 takes 14.7 s.
- **The hashes are fixed.** The names table and the Noah's Ark index use unseeded hashes (FNV-1a, and a murmur3
  finalizer over a sum), so input crafted to collide degrades their lookups to linear probes. parse5 relies on V8's
  seeded string hashing; a seed would have to come from the host.

### Not yet measured

- Dropping the name string words from Element records whose atom is not 0 (two words per element).
- Skipping the input-error pass when the host does not want errors.

## Replay

`node scripts/bench-tree.ts` on the same corpus, medians of alternating rounds. The machine was shared and noisy while
these ran, so compare rows within a run. `replay()` only rows replay logs parsed beforehand. The counting sink makes
no nodes, so it isolates replay's own work from the sink's allocation.

Profile of `parse()` + `replay()` into plain objects before any change: `TextDecoder.decode` and its UTF-8 decode 31%
(one call per string), garbage collection 12%, `encodeInto` 9%, attribute objects 5%, the engine 15%.

| Row (alternating processes, 9 rounds) | Before | After |
| --- | --- | --- |
| `html.wasm`, UTF-8 in | 11.7 ms, 274 MB/s | 11.2 ms, 287 MB/s |
| `parse()`, string in | 16.7 ms, 192 MB/s | 16.2 ms, 198 MB/s |
| `parse()`, ASCII input | 16.9 ms, 190 MB/s | 12.8 ms, 251 MB/s |
| `parse()` + `replay()`, plain objects | 53.0 ms, 61 MB/s | 38.2 ms, 84 MB/s |
| `replay()` only, plain objects | 27.2 ms, 118 MB/s | 16.4 ms, 196 MB/s |
| `replay()` only, counting sink | 22.1 ms, 145 MB/s | 10.0 ms, 321 MB/s |
| parse5 `parse()` | 119.4 ms, 27 MB/s | 118.6 ms, 27 MB/s |

On a quieter run the same change read 44 ms to 33 ms for `parse()` + `replay()` (72 to about 97 MB/s) and 16 ms to 8
ms for the counting sink.

### Kept

- **Decode the text once.** `replay()` decodes `[inbuf, textEnd)` in one `TextDecoder.decode` call and slices the
  result. ASCII text slices by byte offset. Other text goes through a byte to UTF-16 offset table with one entry per
  32 bytes, built by testing eight words at a time for a high bit; a lookup counts at most 31 bytes. Building the
  table costs 0.8 ms and the decode 1.1 ms on the corpus, against about 13 ms of per-string decoding. Text that is
  not valid UTF-8 (`parseBytes` input) fails the fatal decoder and falls back to decoding each string. Every WPT
  tree case and the corpus take the bulk path.
- **Engine: the arena follows the input, not its capacity** (`engine/token.zena`, `layout` and `fffdOff`). It sat
  after the high-water capacity, which `parse()` sets to 3 bytes per character, so the text a host copies held
  megabytes of stale slack and could not be decoded whole. The copy shrinks from about 3x the input to 1.0-1.1x, and
  a small parse after a large one no longer copies the large one's slack.
- **Engine: zero the gap between the input and the arena.** Stale bytes there broke the fatal decode. At most 31
  bytes per parse.
- **`ignoreBOM` on the decoder.** The old per-string decoder dropped a U+FEFF at the start of every string, so
  `<p>a<U+FEFF>b` lost it from a string that began with one. It is ordinary text and now survives (tested).
- **Non-namespaced attributes skip the prefix split.** About 2% of replay-only time, within noise run to run, kept
  because it is simpler to read as a fast path.
- **ASCII input is written with a latin1 write** (`Buffer`, when it exists). V8's UTF-8 encoder runs at about 0.9
  GB/s even on one-byte strings, so `encodeInto` costs 3.6 ms per corpus pass. A `/^[^\u0080-￿]*$/` test (1.1
  ms, exits at the first non-ASCII character) plus `Buffer.write(html, 'latin1')` (0.12 ms) cuts the ASCII row by
  about 20%. Non-ASCII input pays the test's early exit, which measured at most 0.3 ms.

### Rejected

- **Other encode routes for non-ASCII input.** `Buffer.utf8Write`, `Buffer.write`, `Buffer.from` and
  `Buffer.byteLength` all run at the same 0.9 GB/s or slower than `encodeInto` (3.6, 3.6, 7.1 and 3.0 ms). The
  corpus is non-ASCII throughout, so `encodeInto` stays.
- **Other ASCII tests.** `/[\u0080-￿]/.test` 3.2 ms and `/[^\0-\x7f]/.test` 2.2 ms, against 1.1 ms for the
  anchored negated class.
- **Lazy strings.** Skipping decoding of a category in the counting-sink replay (6.9 ms) gives 6.6 ms without
  non-atom names, 5.9 ms without attribute values and 5.7 ms without text data. The three together give 4.7 ms. The
  most lazy strings could save is therefore about 2 ms of 33 ms with plain objects, before paying for the
  `(offset, length)` bookkeeping, and the sink would receive something that is not a string. The `TreeSink`
  contract stays eager.
- **Cache of decoded attribute values.** A 1024-entry direct-mapped cache keyed by length and the first 8 bytes,
  verified byte by byte, made the counting-sink replay 16% slower (7.8 against 6.7 ms). A substring of a short
  string is cheaper than hashing and verifying it.
- **Shared empty attribute array.** No change beyond noise, and a sink that mutates the array would corrupt it.
- **Preallocating `nodes` with the node count.** No measurable change, and the array turns holey.
- **Inlining `created` at the element and text sites.** Within noise, and worse on one run. V8 already inlines the
  closures, and each sink call stays monomorphic because a parse uses one sink.
- **Skipping the log and text copies in `parse()`.** The copies cost about 0.3 ms per 3 MB each, and they keep an
  `OpLog` valid across later parses.

### Remaining

With the counting sink `replay()` spends 29% in its own loop, 20% building attributes, 17% decoding, 10% building
the offset table and 5% in GC. With plain objects the sink's allocation is about 6 ms of the 16 ms.

## Fragment fast path

`@clack/ui` sets `innerHTML` with author-written markup of ordinary tags, so most of its parses are fragments that
never need the tree construction algorithm's repairs. `engine/fast.zena` is a second tree builder for that input,
modeled on WebKit's `HTMLDocumentParserFastPath.cpp`, which bails to the full parser on anything outside a subset.
Unlike WebKit's, which tokenizes for itself, this one keeps the shared tokenizer, so attribute parsing, character
references, comments and newline normalization stay exactly the full parser's. It replaces only tree construction.

`parse()` tries it first for a fragment whose context element runs plain "in body" rules: an HTML element whose fragment
parse starts the tokenizer in the data state (`treeInitialState`) and whose category word lacks `K_CONTEXT_NOT_BODY`
(`caption colgroup frameset html select table tbody template tfoot thead tr`). A context name that is not an atom, such
as a custom element, qualifies. Documents never try it. Flag bit 7 (`F_FULL`, `fastPath: false` in `src/index.ts`) skips
it, and `fastResult()` reports what happened: not tried, accepted, or the bail reason.

On a bail the fast path stops the tokenizer at the next tag, and `parse()` reparses from byte 0 with the full builder in
the same instance. The reparse resets everything a parse owns: `tokenize` lays the regions out again and `treeBegin`
resets the builder.

### The subset

The fast path accepts input on which the full builder never repairs anything. Every element is inserted at the current
node. Every end tag closes the current node. The only implied end tags are the trivial ones: closing an open `p`, `li`,
`dd` or `dt` with nothing but those elements above it. On such input the full builder's list of active formatting
elements always equals the set of open formatting elements, so "reconstruct the active formatting elements" never
inserts anything, and the adoption agency algorithm always finds its formatting element as the current node and pops it.
No scope boundary is ever open, so every "in scope" check reduces to "is it open". Under those invariants the fast path
makes the same `engine/oplog.zena` calls in the same order, so the log is byte-identical by construction, and the
differential test checks it.

Every subset test reads the tag's category word: the "in body" start tag rule in bits 16-21 and end tag rule in bits
24-31, and the special, implied-end and heading bits.

| Token | Accepted | Bails |
| --- | --- | --- |
| Start tag, rule "any other" (custom elements, `span`, `label`, ...) or formatting (`b i em strong code small s u font ...`) | Inserted at the current node and pushed. | |
| `area br embed img keygen wbr input param source track` | Inserted, not pushed. | |
| `a` | Inserted and pushed. | Another `a` is open (the full builder runs the adoption agency). |
| Block (`div p ul ol section ...`), headings, `pre listing`, `hr` | Close an open `p` first if only `p`, `li`, `dd` or `dt` lie above it. `pre` drops a leading newline. | The `p` has anything else above it. A heading while a heading is the current node. |
| `li`, `dd`, `dt` | Close the open item the full builder would close if only `p`, `li`, `dd` or `dt` lie above it. | Anything else lies above it, or the search passes 32 elements. |
| End tag | Pops the current node when it matches. A block, `p`, `li`, `dd`, `dt` or heading end tag may close an unclosed `p`, `li`, `dd` or `dt` above its element first. | Anything else, including a stray end tag. |
| Text | Inserted at the current node, NULs dropped. | |
| Comment | Inserted at the current node. | |
| DOCTYPE, processing instruction | | Always. |
| Any other start tag (`table`, `template`, `select`, `option`, `button`, `form`, `svg`, `math`, `script`, `style`, `textarea`, `title`, `xmp`, `iframe`, `noscript`, `nobr`, `image`, `body`, `html`, `head`-only tags, ...) | | Always. |

A CDATA section in HTML content is a bogus comment token, so the fast path handles it as a comment, as the full builder
does.

The subset differs from WebKit's in both directions. WebKit accepts 18 tags and validates content models (no flow
content inside `p`, only `li` inside `ul`), so it rejects `<p>a<p>b` and `<ul><li>a<li>b</ul>`. Here the in-body rule
groups admit every ordinary tag at once, and the trivial implied end tags make unclosed `p` and `li` acceptable, which
author markup uses. WebKit accepts `button`, `select`, `option` and `label`; this subset leaves out `button` (a
button-scope boundary, which would end "p in scope is p open") and `select` and `option` (their own rules).
WebKit also rejects comments, `img` (it starts loads) and `on*` attributes (they could run twice after a bail). The
op log has no side effects, so those reasons do not apply here.

### Measurements

`node scripts/fast-report.ts`, inputs from `test/fragments.ts`:

| Inputs | Count | Eligible | Accepted, of eligible | Bails |
| --- | --- | --- | --- | --- |
| WPT tree-construction fragment cases | 412 | 74 | 5.4% | tag 44, end 26 |
| WPT document cases as `body` fragments | 3,492 | 3,492 | 11.1% | tag 1,551, markup 1,393, end 132, close 18, nest 10 |
| Corpus elements' innerHTML in their own element | 2,060 | 1,926 | 91.7% (64.6% of bytes) | tag 159 |
| Generated subset markup | 3,000 | 3,000 | 100% | none |
| Generated subset markup with out-of-subset constructs spliced in | 5,000 | 3,233 | 6.9% | tag 1,870, end 472, close 365, nest 134, markup 168 |

The WPT cases exist to exercise the repairs, so they mostly bail. On the corpus, the remaining start tag bails are
`link` 110 and `meta` 3 (Wikipedia's inline metadata), `table` 19, `template` 11, `button` 7, `svg` 4, `style` 4,
`form` 1. `dl` lists caused 69 more bails before `dd` and `dt` joined the subset. `link` and `meta` are void in
body, but they share the "in head" start tag rule with `script`, `style`, `template` and `title`, so admitting them
needs that group split in `scripts/gen/categories.mjs` and `engine/tree.zena`. `@clack/ui` markup does not use them.

Speed with `node scripts/bench-fragment.ts 21`, Node 24, Apple Silicon, medians of 21 alternating rounds, then the
median of five runs, 100 generated subset fragments per size band in a `div`. The machine was shared, so compare
within a row. The generator puts a character reference in about 15% of words, which makes the tokenizer a larger
share than in plain markup.

| Band | Fast path, engine | Full builder, engine | `parse()` fast / full | `parse()` + `replay()` fast / full | parse5 `parseFragment` |
| --- | --- | --- | --- | --- | --- |
| 200-600 B (mean 372 B) | 3.28 us | 4.32 us | 4.52 / 5.29 us | 7.79 / 8.71 us | 21.1 us |
| 1-2 KB (mean 1,363 B) | 8.60 us | 10.6 us | 10.1 / 12.2 us | 19.7 / 21.9 us | 64.3 us |
| 3-6 KB (mean 4,198 B) | 23.3 us | 29.4 us | 26.6 / 33.3 us | 51.7 / 57.9 us | 183 us |

The fast path is 1.23-1.32x the full builder in the engine, 1.17-1.25x through `parse()`, and 1.11-1.12x through
`parse()` and `replay()`, where replay dominates. Before the complexity fixes, a hand-written 1,080 B menu (nested
`div`, `ul`, `li`, `span`, `b`, `code`, `a` with classes, no references) parsed in 7.9 us against 11.8 us, 1.5x. Every
full-builder fragment parse also resets the stack index (`treeBegin` fills `KEY`'s index heads), which the fast path
skips. A profile of the 1-2 KB band puts about 80% of the fast path's time in the tokenizer.

A bail at the last tag costs 18.2 us against 10.3 us for the full builder alone (1.77x): the input is tokenized twice.
A bail at the first tag costs 11.1 against 10.6 us. Documents do not try the fast path, and corpus throughput is
unchanged within noise (283-356 MB/s for both builds on a loaded machine).

Size: the fast path adds 1,799 B raw, 840 B gzip and 701 B brotli to `html.wasm`, and 875 B to `src/wasm.ts`
(current totals in [Tree construction](#tree-construction)).

### Found on the way

The tokenizer's string builder kept its last start offset across parses, so an empty comment at the start of the input
wrote the previous parse's offset into the log. The length is 0, so no host saw a difference, but the log depended on
the previous parse, and the differential test caught it. `tokenize` now resets it.
