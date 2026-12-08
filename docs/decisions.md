# Size and speed decisions

This page records the measurements behind the `@bomb.sh/html` engine: what it costs, what each kept trick buys, and
what was tried and rejected. `scripts/build.sh` builds two engines from the same tokenizer: `build/html.wasm`, the
shipping engine (tree construction writing an op log, [Tree construction](#tree-construction)), and
`build/tokens.wasm`, the tokenizer test engine (the token-stream sink). The tokenizer sections below measure
`tokens.wasm` as phase 1 built it.

Current size of `tokens.wasm`: **38,842 B raw / 20,496 B gzip -9 / 18,006 B brotli -11**, zero imports, after the
hardening in [Hardening](#hardening) (+1,507 B raw: SipHash and the shared hash index, and the parse guard). Before
that it was 37,335 B raw / 19,700 B gzip -9 / 17,299 B brotli -11. It grew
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

These are phase 1's numbers. [Size hillclimb](#size-hillclimb) replaced the entity and atom table formats.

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
| **Front-coded entity table**, replaced by [Size hillclimb](#size-hillclimb)'s code point order (sorted names in blocks of 32, each entry its shared-prefix length then its suffix; a byte below `'0'` ends a suffix, so entries carry no length; block heads binary-searched; values as three byte planes). | Against a DAFSA with rank-summing minimal perfect hash (the Ladybird/Zig std shape): engine 36,948 / 19,177 / 16,730 B against 44,043 / 25,517 / 21,943 B, **-6.3 KB gzip, -5.2 KB brotli**. Also faster: 79 against 56 MB/s on a document of every entity name, 103 against 49 MB/s on common entities. Both pass the whole suite. |
| Values as byte planes (all low bytes, then middle, then high). | Table alone: 3,866 B gzip against 4,263 B for packed 24-bit words, 4,116 B as UTF-8 strings. |
| Block size 32 for the front-coded table (`ENT=fc`). | B=8: +863 B gzip, +20%/+18% entity throughput. B=16: +296 B gzip, +13%/+18%. B=64: -156 B gzip, -21%/-40%. Entity-dense input is rare enough that 32 wins. |
| Longest match as "whole alphanumeric run + `;`", else the legacy names (at most 6 bytes) as prefixes. Only a whole run can end in `;`, so the table needs exact lookups only. | Replaces a trie walk; makes the front-coded table possible at all. |
| **Nibble-table SIMD scan** (`scan` in `engine/token.zena`, with `zena:simd`; first written in `rt.wat` as `rt_scan`): one routine classifies 16 bytes per step against any byte set with at most 8 distinct low-nibble patterns per high nibble (`lo[b & 15] & hi[b >> 4]`, two `i8x16.swizzle`). Every run state (data, RCDATA, RAWTEXT, script, PLAINTEXT, quoted attribute values, comments, bogus comments, CDATA, PI data, DOCTYPE identifiers) and the input-error pass share it, each with a 32-byte table. | Against the same routine scalar (one table test per byte): 613 against 429 MB/s (**+43%**) for +42 B gzip. One routine instead of typestrip's per-arity `find3`. |
| **Input-stream errors in a separate SIMD pass**, merged into the error list by offset as tokenizer errors are recorded. Every character is consumed exactly once, so the pass needs no tokenizer state, and the run states' stop sets stay at 2-4 bytes instead of every control and noncharacter lead byte. | Costs 2-3% throughput (619-623 against 603-609 MB/s without it) and 163 B gzip. Error order and positions match html5lib for every case. |
| **Tail-called states.** Each state is a function of the input position that `return_call`s the next, so a transition is a jump with the position in a register, and no state dispatch exists on the hot path (zena compiles `if` chains to compare chains, never `br_table`). | Not A/B measured: a loop-and-dispatch version is a rewrite. Needs `--enable-tail-call`, which every WasmGC engine ships. |
| **One string builder, zero-copy until it can't be.** Text, names, attribute values, comments and DOCTYPE fields all go through one builder that points into the input while it holds one contiguous untransformed run and spills to the arena on the first byte the input does not hold. Characters accumulate until another token starts. | No transform grows input more than 3x (NUL to U+FFFD), so the arena is sized once per parse and never moves; only the error, attribute and output regions grow. |
| `copy` (`engine/tokenizer.zena`, first written in `rt.wat` as `rt_copy`): builder appends of up to 16 bytes as one unaligned `v128` load/store instead of `memory.copy`. | +5-10% on entity-dense input (82 against 79 MB/s, 111 against 100 MB/s), corpus flat, +25 B gzip. |
| A NUL written past the input's end, so scalar name loops need no bounds check of their own. | Not measured separately; NUL already stops every name loop. |
| Perfect-hash atoms with hash-and-displace, replaced by [Size hillclimb](#size-hillclimb)'s open addressing (256 one-byte displacements, 512 slots for 464 names). A single multiplier, typestrip's keyword trick, cannot be collision-free for this many keys. | 512 slots instead of 1,024: -230 B gzip, -59 B brotli. |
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

Current size, with the fragment fast path and [Hardening](#hardening): **63,250 B raw / 29,596 B gzip -9 / 26,260 B
brotli -11**, zero imports. `src/wasm.ts` (brotli -11 and Z85) is 33,755 B. With the fast path alone it was 61,331 /
28,646 / 25,354 B and 32,625 B. Tree construction adds about 24.0 KB raw and 8.9 KB gzip to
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
| **Whole text runs, not character tokens.** "In body" handles a run at once: one reconstruct, one insert, `scan` for NULs and (until frameset-ok is cleared) for the first non-whitespace byte. Other modes split off a whitespace prefix with the same scan. Two new 32-byte scan tables. | Not A/B measured; character tokens would cost a dispatch per character. |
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
globals and filling `KEY`'s 3,584 index heads with `memFill`.

### Tried and rejected

| Idea | Result |
| --- | --- |
| `-O3` | 55,996 / 26,066 / 22,999 B and 15% slower (318 MB/s). |

### Algorithmic complexity

The engine parses untrusted `innerHTML`, so every path through tree construction has to be near-linear in the input.
`test/adversarial.ts` builds one input per loop the algorithm has (the list of active formatting elements, the adoption
agency, every walk of the stack of open elements, the table and template modes, attributes, and a few tokenizer states)
at a size proportional to n. `node scripts/adversarial.ts [--parse5]` times each at n = 10,000 and 100,000 and flags
growth past 30x. `test/complexity.test.ts` times each at n = 4,000 and 32,000 and requires the ratio to stay under 24x
([Complexity tests](#complexity-tests)). Each fix below kept the WPT and tokenizer suites as they were and left the op
log byte-identical: an oracle compared the op log, the replayed tree and the errors of the build before and after on the
corpus (scripting on and off, and as a `body` fragment), every WPT tree input in its own context, every adversarial case
at four sizes, and 30,000 random tag-soup fragments in seven contexts.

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
| **One fill empties the index tables.** A loop storing -1 into `KEY`'s 3,584 heads cost 1.6 µs per parse. `rt_fill` (`memory.fill` in `engine/rt.wat`) wrote 0xff bytes instead; `memFill` (`engine/mem.zena`) now does, with four `v128` stores per step. | `<b>x</b>`, parsed 200,000 times: 2.20 to 0.42 µs per parse (0.56 µs before these changes, whose loop filled 560 heads). `memFill` against `memory.fill`: +1.6% per parse, 0.52 µs; one `v128` store per step was +30%. |

Net: corpus throughput within noise of before (333-347 against 321-344 MB/s, three alternating runs of 21 rounds); a
tiny parse is faster (0.42 against 0.56 µs); `html.wasm` +3,254 B raw, +1,408 B gzip, +1,256 B brotli; `tokens.wasm`
+744 B raw, +379 B gzip, +360 B brotli.

Remaining limits:

- **Reconstruction is quadratic in output.** `<p><i id=N>x</p>` repeated n times reopens every earlier `i` in each
  paragraph, n²/2 elements, as the spec requires (Noah's Ark only bounds identical elements). 4,000 repetitions
  build 8,010,004 nodes in 884 ms, linear in the tree it builds; parse5 takes 14.7 s. A host that parses untrusted
  input bounds it with a budget ([Budget](#budget)).
- The hashes were fixed (FNV-1a), so input crafted to collide degraded their lookups to linear probes. They now take a
  seed from the host ([Seeded hashes](#seeded-hashes)).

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

## Serialization

`src/serialize.ts` implements [serializing HTML fragments](https://html.spec.whatwg.org/#serialising-html-fragments)
in TypeScript, over any tree a `TreeSource<N>` reads: the read-side counterpart of `TreeSink<N>`. `@bomb.sh/html`
exports `serialize` and `serializeOuter` for the plain tree, and `@bomb.sh/html/sink` exports them for a host's own
nodes. It replaces `parse5`'s serializer in `@clack/ui`'s `innerHTML` getter.

### Kept

| Decision | Measurement |
| --- | --- |
| **TypeScript, not the engine.** The engine cannot read a host's objects, so serializing in wasm would first copy the tree into linear memory. Building strings is what V8 already does well. | No engine import: `serialize` and `serializeOuter` from `@bomb.sh/html/sink` bundle to 2,397 B minified, 1,165 B gzip, 1,034 B brotli, with no wasm. `parse5`'s `serialize` and `serializeOuter` bundle to 29,916 / 9,826 / 8,475 B. |
| **`TreeSource` apart from `TreeSink`**, rather than one adapter for both directions as `parse5`'s `TreeAdapter` is. | esbuild, minified. A combined adapter makes the plain tree's builder a class with both halves, whose methods a bundler cannot drop: `parse` alone grows from 8,874 to 9,382 B. With both halves used, it is still 53 B larger (11,443 against 11,390). Kept apart, `parse` alone stays at 8,874 B. |
| **Six required methods**, `type children name namespace attributes data`, and optional `content` and `prefix`. `type` returns DOM `nodeType` values, so a DOM host returns `node.nodeType`. `@clack/ui`'s `parse5` adapter implements 34 methods, 16 of them write-side stubs that throw. | |
| **The plain tree's `nodeType` table holds number literals.** Reading `NodeType.Element` makes esbuild keep the table in bundles that never serialize. | `parse` alone: 9,130 B with the property reads, 8,874 B with literals. |
| **An explicit stack.** The parser builds trees of any depth from untrusted input. | 200,000 nested `span`s serialize (`test/serialize.test.ts`). |
| **The `TreeSource` indirection stays.** | A walker that reads the plain tree directly, with the same escaping, was 7-10% faster: the adapter is not where the time goes. |
| **Escaping steps through a global regex's matches with `test()`**, copying the text between them, as the `entities` package does. A string with nothing to escape costs one scan. | Against a regex test and then `replace()` with a callback, over three runs: 1.4 KB 7.81-8.10 to 6.76-6.82 µs, 4.2 KB 23.95-24.58 to 20.13-21.07 µs, corpus 2.52-2.70 to 2.23-2.34 ms. +61 B minified, +38 B brotli. `replaceAll` chains were 7-12% slower than the callback on fragments, and a `charCodeAt` loop about 2x slower. |

### Tests

`test/serialize.test.ts` runs `parse5`'s serializer on the same plain trees, through a read-only `parse5` adapter, so a
difference is the serializer's, not the parser's. It covers 3,492 WPT tree-construction documents, 412 fragment cases,
the six corpus documents and 2,000 generated fragments. Dropping `<` and `>` from attribute escaping fails three of
those suites, and leaving `basefont` out of the void elements fails the WPT documents. `parse5` 8.1 predates
processing instructions in HTML and skips them, so the differential runs with them removed. A round-trip test covers
them in place: they serialize as `<?target data?>`, as the current spec writes them.

### Measurements

Node 24, Apple Silicon, load 7.7 (compare within a row), medians of 21 rounds of CPU time, the generated fragment
bands of [Fragment fast path](#fragment-fast-path) in a `div`, and the corpus documents with scripting on:

| Input | `serialize` | `parse5` over the plain tree | `parse5` over its own tree |
| --- | --- | --- | --- |
| 400 B | 1.93 µs | 2.05 µs | 2.62 µs |
| 1.4 KB | 7.00 µs | 9.02 µs | 9.03 µs |
| 4.2 KB | 21.01 µs | 26.41 µs | 26.15 µs |
| Corpus, 6 documents | 2.22 ms | 3.56 ms | 3.33 ms |

`serialize` is 1.06-1.29x faster than `parse5` on fragments and 1.5-1.6x on documents. Before the escaping change
above, a profile of the 1.4 KB band put about 55% of the time in the walk and string building and 38% in escaping;
the generator puts a character reference in about 15% of words, so many strings need it.

### Not covered

The spec also writes an element's `is` value and a `customelementregistry` attribute, which depend on custom element
state that a `TreeSource` does not report, and serializable shadow roots. XML documents use another algorithm.

## Source locations

`locations: true` records where each node came from ([the op log's Locations](op-log.md#locations)). Before this, a
host that needed positions, such as `@clack/ui`'s script harness, searched the source for each node's text.

### Kept

| Decision | Measurement |
| --- | --- |
| **A table beside the log**, four words per node, rather than location fields in log records. A parse without the flag writes the same log as before, and replay reads the table only when the sink has `setLocation`. | Every WPT tree-construction input and 1,500 fuzz cases build the same tree with and without locations (`test/locations.test.ts`). |
| **One store per token.** Each token records only its end (`T_END`). Its start is where whatever came before it ended, which tree construction tracks while locating. The tokenizer writes the start itself only where it drops source between tokens: `</>`, CDATA's delimiters, and EOF. | Keeps `flushText` and the tag states as they were in source. Storing the start in `flushText` as well measured no different, so this is for code size in the hottest states (see the next rows). |
| **Exact text pieces instead of a text map.** While locating, the tokenizer never moves text to the arena. It emits a run of input, or one character the input does not hold (a CR made LF, U+FFFD, a character reference), as a piece of its own with its span. | No per-character work in the builder: a test for locating there cost 4-7% on every parse. |
| **Locating work out of line.** The tokenizer, tree construction and the op log each route their locating work through one function (`textLocated`, `treeLocated`, `nodeLocated`) that has several call sites, so `wasm-opt -Oz` does not inline it. Each hot path pays one `if (locating)` and a call. | V8 inlines wasm into a caller only up to a size budget. Inlined, the locating code grew `beforeToken`, `insertText` and `pop` enough that V8 stopped inlining `beforeToken` and `htmlRules` into `emitTag`, `insertText` into `insertCharsAt` and `pop` into `start` (`--trace-wasm-inlining`). Corpus engine time against the engine before locations: +5.9% with the code inlined, +2.0% out of line. |
| **No fast path while locating.** | The fragment fast path builds no tree to locate in. |

### Cost

Against the engine before locations (the sink seam of `engine/hooks.zena`), Node 24, Apple Silicon, load 4, 64 paired
rounds, two runs:

| Row | Run 1 | Run 2 |
| --- | --- | --- |
| `fragment e2e fast` (headline) | -0.6% [-1.6%, +0.4%] | -0.5% [-2.2%, +1.3%] |
| `fragment parse fast` | -1.4% [-2.0%, -0.9%] | -1.5% [-2.6%, -0.5%] |
| `fragment parse full` | -0.7% [-1.3%, -0.0%] | -1.2% [-1.9%, -0.4%] |
| corpus engine | +0.2% [-0.6%, +1.1%] | -0.7% [-4.9%, +3.7%] |
| corpus e2e | +0.2% [-1.0%, +1.5%] | +2.0% [-1.8%, +5.9%] |

A parse without the option is no slower. The parse rows reading about 1% faster is code layout, which
[the benchmark docs](benchmarks.md#the-ab-protocol-for-hillclimbs) put at about 1%. `html.wasm` grows from 22,829 to
23,577 B brotli -11 (+3.3%). A bundle of `parse` grows by 771 B minified and 302 B brotli outside the wasm: the UTF-16
conversion and replay of locations are not tree-shaken.

On the engine before that seam, where the tokenizer reached its sink through a routing module, the same change cost
+1.2% to +2.9% on the headline and +2.0% to +4.9% on corpus engine, and most of that was code shape rather than work.
With `--no-wasm-inlining` in both engines, the build with the locating code still inlined measured +0.8% `fragment
parse fast` and +1.8% corpus engine, against +6.1% and +5.9% with inlining on. Single changes moved the inlined
numbers by about 2% in either direction: making location records lazy, so that `newNode` returned to its old size,
measured 1.8-2.9% slower.

## Hardening

`@clack/ui` feeds the engine untrusted markup: LLM output and web content set as `innerHTML`. This section covers what
such input can do besides parse: collide in hash tables, exhaust memory, build a huge tree, or reach a bug no suite
covers.

### Seeded hashes

Two tables are keyed by input bytes: the interned names table (`engine/names.zena`: custom element names, duplicate
attribute checks past eight, html and body merges) and the Noah's Ark index (`engine/tree.zena`, by attribute set). Both
used fixed hashes, FNV-1a and a sum of FNV-1a pairs. FNV-1a is an iterated hash whose state is its output, so two blocks
that collide from one state collide after any common prefix (Joux, 2004). `test/collisions.ts` finds 17 colliding
four-byte block pairs by birthday search (about 0.2 s) and combines them into 2^17 names with one hash. Inserting n of
them walks a cluster of n records, so the parse is quadratic:

| Case (`test/adversarial.ts`) | Before, n = 10,000 / 100,000 | After |
| --- | --- | --- |
| colliding custom tags (`<NAME>` x n) | 356 ms / 28.8 s | 23.5 / 55.6 ms |
| colliding ark values (`<b id=NAME>x` x n) | 792 ms / 87.8 s | 28.7 / 91.2 ms |
| colliding attribute names (one tag, n names) | 337 ms / 34.5 s | 32.3 / 74.6 ms |
| colliding html merges (`<html NAME>` x n) | 597 ms / 61.6 s | 8.4 / 121 ms |

The machine was shared (load average 7 to 12) for both columns. The four cases stay in the adversarial suite.

Every input-keyed hash is now SipHash-1-3 (`engine/sip.zena`) under a 128-bit key the host passes to `seed()`.
`src/index.ts` seeds each instance from `crypto.getRandomValues`. The choice:

- A multiply-by-seed hash, or a seeded MurmurHash or CityHash, has multicollisions that hold for every seed: the
  difference that cancels does not involve the key. Aumasson, Bernstein and Boßlet built such inputs for MurmurHash2,
  MurmurHash3 and CityHash ("Hash-flooding DoS reloaded", 2012), and SipHash was designed to replace them. It is a PRF
  of its key, so input built to collide under one seed is random under another.
- 1-3 rounds, as Rust's `HashMap` uses: one round per 8-byte block and three to finish. A 6-byte name costs 5 rounds of
  14 i64 operations. Faster keyed hashes (wyhash, rapidhash) claim no PRF security.
- The tables hash rarely. The corpus interns few names, and an attribute set is hashed only once three formatting
  elements are open after the last marker. A JS reference (`test/sip.ts`) matches the engine on 2,000 random keys and
  inputs; its round function reproduces the SipHash-2-4 test vector from the paper.

The atom table needs no seed. `atomAt` hashes the input with a fixed multiplier, but the table is a perfect hash: it
reads one slot and compares the bytes, so no input costs more than one probe.

A leaked seed lets an attacker fill a probe sequence. `engine/hindex.zena`, the index both tables now share, caps probes
at 64 (twice the longest probe a random seed gave over the corpus, WPT, and every adversarial case at n = 100,000: 29).
A record that would probe further goes to a crit-bit tree on its full 64-bit hash, at most 64 levels deep, with equal
hashes chained at a leaf. A probe that meets an empty slot within the cap proves the hash absent from the tree too,
because slots never empty and a record only enters the tree when every slot of its probe was full. So a lookup costs at
most 64 probes and 64 tree levels whatever the seed. `test/seed.test.ts` plays the attacker: 200 names whose hashes
under a known seed share their low 10 bits fill the names table's probes (200 tree inserts across its rebuilds with that
seed, 0 with another), and the same for 200 ark values; the logs match another seed's. A scratch harness also checked
the tree with equal hashes, which no test can produce on purpose.

The op log never depends on the seed. `test/seed.test.ts` parses the corpus, every WPT input as a document and in its
context, every adversarial case and 300 subset fragments under two seeds and no seed, and requires identical logs.

### Resource exhaustion

Every failure to get memory, and every size that could pass 2 GiB, ends the parse with a status instead of a trap. The
engine keeps every address below 2 GiB (`MEM_LIMIT`, `0x7fff0000`), so i32 arithmetic on addresses never wraps and the
signed compares throughout the engine hold. Statuses (`wit/html.wit`): 0 complete, 1 out of memory, 2 node budget, 3 log
budget, 4 a length past what `inbuf` reserved. `src/index.ts` throws `ResourceError` (`reason` `'memory'` or `'input'`)
or `LimitError`.

A failure deep in tree construction unwinds with a wasm exception. `fail` (`engine/token.zena`) sets the status on one
`Fail`, an `Error` subclass made at instantiation, and throws it; each entry point runs the parse body under `try` and
returns `statusOf` the caught exception. No caller needs a failure path, and the next parse resets all state the
unwound one left: `tokenize` lays the regions out again, `treeBegin` resets the builder, and `parse` routes back from
the fast path first.

Zena lowers `try` to `try_table`, the exnref encoding, which Node runs from 22.19 and 24.15 (and 26). The engine is
built with `--target core`, which keeps `Error`'s `String` message in GC arrays, so it still has no imports. The
failure path was first `rt_fail` and `rt_guard` in `engine/rt.wat`, with the legacy `try`/`catch` encoding that every
engine with WasmGC ships (251 B raw, 121 B gzip). The Zena version costs 134 B raw and 90 B brotli more in
`html.wasm`, 128 B raw and 141 B brotli in `tokens.wasm`; parse time did not change.

The sites, and how each fails now:

| Site | Before | Now |
| --- | --- | --- |
| `ensureMemory` (every growth) | ignored `memory.grow`'s -1; the next store past the end trapped | `fail(ST_MEMORY)` |
| `inbuf(cap)` | `(cap + 15) & -16` and `inBase + inCap + 16` wrapped for cap near 2^31; `inbuf(0x7ffffff0)` returned a buffer | returns 0 without changing the buffer; the wrapper throws `ResourceError('input')` |
| `inbuf` reservation | reserved 16 bytes past the input, but `layout` writes the arena's start up to 35 bytes past it, which could cross the end of memory | reserves 64 |
| `parse(len)` | trusted `len` | status 4 when `len` passes the reserved capacity |
| `layout`: arena of `len * 3` | wrapped past about 700 MB of input | checked against the room left before multiplying |
| `layout`: region capacities summed | could wrap | each checked against the room left |
| `regPush(r, n)` | `len + n` could wrap or `n` be negative and skip growth | `end < len` sends it to `grow`, which fails it |
| `grow`: `cap * 2`, `need + 15`, `liveEnd + delta` | each could wrap near 2^31 | doubles only when it fits, else takes what is needed, else `fail(ST_MEMORY)` |
| Element and add-attributes records (`6 + 5n` words) | | cannot wrap: their attributes come from `R_ATTR`, which is below 2 GiB |
| Index rebuilds (`slots * 4`) | | bounded by record counts below 2 GiB; a wrap would reach `regPush` as negative and fail |
| JS: `html.length * 3`, `parseBytes` length | passed to wasm as i32 and wrapped | the wrapper throws `ResourceError('input')` past 2^31 - 1 |

Tests simulate exhaustion without allocating gigabytes. `test/engine.ts` rewrites the module's memory section to cap
memory a few pages past its initial size, so `memory.grow` fails early. `test/limits.test.ts` parses two corpus
documents, two adversarial cases and the quadratic case under 54 caps: every parse returns 0 with the unlimited log or
returns 1, and the next parse in the same instance matches a fresh instance. The build before this change trapped
(`RuntimeError: memory access out of bounds`) on the first corpus document under a 20-page cap. `test/memory.test.ts`
runs the wrapper with a capped engine in a child process, since `src/index.ts` caches its instance.

### Budget

The spec makes some input build a tree quadratic in its size. `<p><i id=N>x</p>` repeated 4,000 times is 74,890 bytes
and builds 8,010,004 nodes and a 352 MB op log in about 1.1 s. A parse now takes an optional budget: `parse(html, {
limits: { nodes, logBytes } })`, passed to the engine as `parse`'s last two arguments (0: none). A parse that would
create more nodes than `nodes` besides the root, or grow the log past `logBytes`, stops with status 2 or 3 and the
wrapper throws `LimitError` (`limit`, `max`). A limit that is not an integer from 1 to 2^31 - 1 throws
`InvalidLimitError`. Default: unlimited, so spec conformance is unchanged.

| Quadratic case, 74,890 B | Time | Result |
| --- | --- | --- |
| no budget | 1,095 ms | 8,010,004 nodes |
| `nodes: 100_000` | 6.3 ms | `LimitError` |
| `nodes: 1_000_000` | 70 ms | `LimitError` |
| `logBytes: 1 << 20` | 1.6 ms | `LimitError` |
| `logBytes: 16 << 20` | 26 ms | `LimitError` |

Both budgets are needed. Nodes bound the mirror and the stacks, but not the log: `<p><i a0 ... a2999>x</p>` then
`<p>x</p>` 3,000 times is 40,901 bytes, and reopening the 3,000-attribute `i` in every paragraph builds only 9,007 nodes
but a 180 MB log.

Neither check costs anything per node or record. Each budget is a capacity: the node mirror holds 60 bytes per node, so
`layout` trims the mirror's capacity to `(nodes + 1) * 60` and the log's to `logBytes`, and a push past either reaches
`grow`, which ends the parse. A compare in `newNode` instead cost about 2% of corpus throughput. A record counts at its
largest, before an Add attributes record drops the names its element already has.

Blink caps the DOM tree depth at 512 instead (`kMaximumHTMLParserDOMTreeDepth`): deeper nodes are attached higher up.
That is not in the spec and changes the output of input that nests deeper. It bounds depth, not size: the quadratic case
still builds n²/2 nodes. A budget never changes the output of a parse that completes, which `test/limits.test.ts` checks
exactly: for the corpus, 450 WPT inputs and 100 subset fragments, through the fast path and the full builder, a budget
equal to what the parse uses gives the unlimited log, and one less stops it.

### Fuzzing

`test/fuzz.ts` is a deterministic fuzzer. Each iteration seeds its own PRNG from the run's seed and its number, so `node
scripts/fuzz.ts --seed S --only I` reproduces one input. Inputs: random bytes, often invalid UTF-8 (15%); grammar-aware
tag soup over every atom, foreign and table names, attributes, character references, comments, DOCTYPEs and CDATA (45%);
one to six mutations of a WPT input or a 4 KB corpus window (30%); and subset markup (10%). Each is a document or a
fragment in one of 46 contexts with random flags (scripting, form, quirks mode, integration point).

Every parse must return 0 and give a log that `validateLog` accepts and `replay()` applies. `validateLog` mirrors the
tree and checks the rules `docs/op-log.md` gives a host: every op names existing nodes, Insert only names a detached
node and never makes a cycle, strings lie in `[inbuf, textEnd)`, Template contents follows its template, Add attributes
targets html or body, quirks mode comes once and first, the document has at most one element child and no text, and the
node count matches. A fragment must give the same log through the fast path as through the full builder. A parse past 4
ms that takes more than 400 ns of CPU time per byte of input and log is retimed, and fails if its best of three stays
above. Some iterations also check that a second seed (5%) and a fresh instance (2%) give the same log, that a node or
log budget below the parse's use stops it with its status and one equal to it changes nothing (6% and 4%), and that a
memory-capped instance returns 0 with the same log or 1 (3%). A repetition probe times a soup input repeated m and 8m
times (about 40 and 320 KB) and fails above 3x the work per byte.

`pnpm test` runs 4,000 iterations (about 1.5 s). `scripts/fuzz.ts` runs longer, minimizes each failure, saves it, and
for a log that differs between instances finds the earlier iteration it depends on.

Found, each fixed at its cause with a regression test in `test/replay.test.ts`:

- **A missing DOCTYPE field kept the previous DOCTYPE's offset.** A DOCTYPE without a public or system identifier wrote
  its length as -1 next to the offset of the last identifier any parse had seen. No host reads the offset of a missing
  string, but the log depended on the previous parse. `sDoctype` now zeroes the offsets. Found by the seed check in the
  first 3,000 iterations.
- **An attribute value written to a stale address.** The tokenizer held the open attribute record as an address in
  `R_ATTR`. A parse error inside its value (a NUL, for example) pushed onto `R_ERR`, which sits below `R_ATTR`; when
  that push grew `R_ERR`, `R_ATTR` moved and the value went to where the record had been. The element lost the value. It
  hit a fresh instance (whose error list holds 128 errors) more than a used one, so the fresh-instance and seed checks
  found it four times in 2.4 million inputs. The record is now held as an offset. No other module global caches a region
  address.

Runs: two processes for 12 minutes, 2,384,972 inputs (3.8 GB), found the attribute bug; after the fix, three processes
for 14 minutes, 18,536,115 inputs (29.6 GB), found nothing; two of them reran the seeds whose histories had exposed it.
After the node budget moved to the mirror's capacity, three processes for 10 minutes, 12,711,582 inputs (20.3 GB), found
nothing.

### Complexity tests

`test/complexity.test.ts` used a fixed 500 ms bound at n = 50,000, which flaked at a load average of 20. It now times
each adversarial case at n = 4,000 and 8n = 32,000 (`growth` in `test/adversarial.ts`) and requires the ratio to stay
under 24x, against about 8x for linear time and 64x for quadratic, plus a 2 s ceiling on the large run. It times the
main thread's CPU time (`process.threadCpuUsage`), not wall time, so time other processes take does not count; it
alternates the two sizes so what load still costs (shared caches and memory bandwidth) hits both; it warms both sizes,
then keeps the best of up to five pairs, stopping once the ratio is under 12. Wall time under load gave linear cases
ratios up to 41x; CPU time gives at most 14x.

Under 8 busy loops (`node -e 'for(;;){}'`, one per core) on top of the machine's own load (load average 17 to 21), the
suite passed 5 of 5 runs in 7.6 to 13.6 s, and the worst ratio was 11.3x. At a load average of 3 the whole package suite
runs in 6.1 s. The build before the complexity fixes fails it: all 16 quadratic cases measured gave 55x to 82x (noah
distinct 65.9x, 8.4 s at 32,000), and templates at EOF overflowed the stack. The build before seeding fails its four
collision cases at 62x to 69x.

### Size and speed

Sizes (`pnpm build`), against the fast path's commit:

| | Before | After |
| --- | --- | --- |
| `html.wasm` | 61,331 / 28,646 / 25,354 B | 63,250 / 29,596 / 26,260 B |
| `tokens.wasm` | 37,335 / 19,700 / 17,299 B | 38,842 / 20,496 / 18,006 B |
| `src/wasm.ts` | 32,625 B | 33,755 B |

Raw / gzip -9 / brotli -11. `html.wasm` grows 1,919 B raw and 950 B gzip: seeded hashes with the shared index and
overflow tree +1,365 raw, the status mechanism +251, the budget +252, the two fixes and the probe cap +51.

Throughput, Node 24.16, Apple Silicon, on a shared machine at a load average of 3 to 9 (other agents' work). Medians of
alternating rounds; compare within a row.

| `node scripts/bench-tree.ts 15`, base and head alternated, three runs each | Before | After |
| --- | --- | --- |
| `html.wasm`, UTF-8 in, op log out | 8.6-8.7 ms | 8.7-8.9 ms (one run 10.4) |
| `parse()`, string in | 12.7-12.9 ms | 12.8-13.0 ms |
| `parse()`, ASCII input | 9.9-10.1 ms | 10.1-10.2 ms |
| parse5 `parse()`, same runs | 93-97 ms | 97-98 ms |

The engines side by side in one process (41 alternating rounds, two runs; fragments are 300 subset fragments of 1-2 KB
in a `div`): corpus 8.64-8.70 to 8.74-8.85 ms (+0.5% to +2.4%), fast path 2.14 to 2.18-2.19 ms (+2%), full builder 2.74
to 2.81 ms (+2.5%). The seeded hashes alone measured +0.3% to +1.7% on the corpus. A parse's fixed cost (`<b>x</b>`
200,000 times) rose from 506 to 525 ns for a document and 210 to 225 ns for a fragment: the guard, the length check and
the budget.

`node scripts/bench-fragment.ts 21`, two runs each: the 1-2 KB band's fast path stayed at 7.7-8.0 us and its full
builder went from 9.4-9.5 to 9.9-10.0 us; the bands moved with parse5 between runs by as much as they moved between
builds.

Hashing costs more than FNV-1a where the tables work hardest: 5,000 custom elements of 50 names (247 KB, every start and
end tag hashes its name) 1.31-1.37 to 1.49-1.52 ms (+11% to +14%), and 3,000 tags of 12 attributes (555 KB, each tag
interns its names past the eighth) 1.96-2.01 to 2.28-2.32 ms (+15%). Repeated formatting elements with attributes
(Noah's Ark hashing) did not change. Skipping SipHash's tweak block for names, which the ark hash needs and names do
not, saved 2% on the custom elements and was not kept.

## Size hillclimb

The size hillclimb took `html.wasm` from 26,260 B to 21,930 B brotli -11 (-16.5%), against a target of 22,321 B (-15%).
`tokens.wasm` went from 18,006 B to 14,026 B and `src/wasm.ts` from 33,963 B to 28,553 B. [Benchmarks](benchmarks.md)
describes the metric and the A/B protocol. Each step was one commit, gated on the test suite, `check:engine`, a
1M-input fuzz run and a fragment speed A/B.

Against the starting engine, with `--samples 64`, the headline (`fragment e2e fast`) is 2.0% faster [-2.8%, -1.2%],
`fragment parse fast` 4.4% faster and `ui innerHTML` 0.7% faster, mostly from the entity table below. `corpus engine`
is 4.8% slower [+3.9%, +5.7%] and `corpus e2e` 0.7% slower. Bisecting puts most of the corpus cost in two tree
construction commits that trade a call per element for bytes: the insert-from-token sequence out of line (+1.1%,
-155 B) and the early insertion modes sharing their anything-else actions (+1.7%, -158 B).

Total brotli size is chaotic at the scale of one commit: two builds whose content differs by a few bytes can read 50
to 150 B apart, while the brotli size of the code section alone moves smoothly. A step whose total rose against its
code section's trend was judged by the stack's end state: dropping it at the end had to make the total larger.

### Tables derived at instantiation

The largest wins came from storing what compresses well and deriving the rest. A module-level initializer in each
entry point (`READY` in `engine/main-html.zena`) fills tables in zeroed memory above the static data once, when
the module is instantiated: Zena runs it in the module's start function. (These tables were first filled from a start
function in `engine/rt.wat`.) Instantiation costs about 18 µs more (62 against 44 µs, median of 12 rounds of 300); a parse
costs nothing more.

The stored tables reach memory the same way. Zena cannot declare a data segment in linear memory, so each generator
writes its table into its Zena module as a string literal (`zenaTable` in `scripts/gen/layout.mjs`), and the same
initializer first copies every literal to its fixed address with `loadBytes` (`engine/mem.zena`). Addresses stay
constants, so lookups still fold them into load offsets. The tables were first active data segments in WAT modules
that `wasm-merge` spliced into the build; the memory image at instantiation is byte-identical either way. The literals
cost 522 B brotli in `html.wasm` and 469 B in `tokens.wasm` (8.4 KB raw: a byte outside printable ASCII is two UTF-8
bytes), and 31 to 40 µs of CPU per instantiation for the copy.

| Table | Stored | Derived at instantiation | brotli -11 |
| --- | --- | --- | --- |
| Atom offsets | u8 lengths (293 B compressed alone) | u16 text ends, by a prefix sum (the stored table was 687 B) | -597 B |
| Atom slots | nothing | an open-addressing table, 1,024 slots for 464 names, filled by hashing each name with the lookup's own hash | -566 B, then -115 B for dropping the 256 displacements |
| Entities | names in code point order, each ended by a byte below `'0'` that carries its value's high bits, then the code point deltas | the values (u32 per entry), each name's offset, and an FNV-1a open-addressing table of 4,096 slots | -1,525 B |

The entity table replaces the front-coded one in [Kept](#kept). In code point order aliases sit together (`larr`,
`leftarrow`, `LeftArrow`, `ShortLeftArrow`, `slarr`), so most deltas are 0 or small. The names compress almost as
well as front coding, and the values, three incompressible byte planes in name order (3.1 KB compressed), cost about
500 B. Aliases go longest first, which compressed best of the orders tried (-12 B). Lookup is one hash and usually one
comparison, instead of a binary search over block heads and a walk through a block. `ENT=fc` and `ENT=dafsa` still
build the earlier encodings for comparison.

The 156 mathematical alphanumeric letters (`&Afr;` 𝔄, `&aopf;` 𝕒, `&Ascr;` 𝒜) left the table (-327 B): their code
points follow from the letter. The ones Unicode placed in Letterlike Symbols stay in the table, which is looked up
first.

### Code

Two passes over tree construction (-404 B) and the tokenizer (-500 B) found that brotli makes short regular repeats
and compare chains nearly free, so merging near-identical branches or dispatching from a table mostly did not pay.
Deleting irregular logic did: checks no input can reach (proved with trap builds and fuzzing), branches the next
state repeats, and moving out of line a large sequence that Zena had inlined at dozens of sites (`err` at 74,
`insertHtml` at about 45). Zena inlines every straight-line helper at every call site; only a helper with control flow
stays a call.

### Build

`wasm-opt` skips memory packing (-243 B): splitting the tables at zero runs saves raw bytes, but each segment's
header costs more under brotli than the zeros it drops. It always inlines functions of up to 5 bytes, against -Oz's 2
(-39 B, and -45 B on `tokens.wasm`). Every other flag tried moved the total by -40 to +260 B, within or past the chaos
above: `--dae-optimizing`, `--rse`, `--code-folding`, `--reorder-functions`, `--merge-similar-functions`,
`--duplicate-function-elimination`, `--local-cse`, and one-caller inline caps of 0 to 1,000.

### Rejected

| Idea | Result |
| --- | --- |
| Slot or category table as byte planes | Worse on the tables alone (+46 B for categories). |
| The category table's zero tail cut | +2 B: brotli already drops the zeros. |
| Entity values' high bits in a plane of their own | +44 B against carrying them in the name separators. |
| Entity deltas interleaved before each name | -29 B before the code passes, +26 B after. |
| A bitmap for legacy entities instead of a value bit | Even. |
| Adjusted SVG and MathML spellings derived from the lowercase atom and a case mask | -59 B on the table alone, before the code to apply it. Not built. |
| Deduplicated tree construction and tokenizer branches, a table-driven `startBody` | +1 to +150 B each. |

## The committed engine

`src/wasm.ts` is committed, so `@clack/ui` contributors, CI jobs other than `html`, and the shared publish and preview
workflows, which cannot add setup steps and only run `pnpm run build`, never need Zena. Its header records two hashes
(`scripts/provenance.mjs`): a SHA-256 over every input of `scripts/build.sh` (the files in `engine/`, the build
scripts and the generator modules they run, the Zena tag `scripts/zena.sh` pins and the binaryen version), and the
SHA-256 of the raw `html.wasm` it embeds.

- `pnpm build:engine` (`scripts/engine.mjs`) does nothing when the recorded input hash matches. It compares content,
  not mtimes, so a fresh clone is current. Otherwise it rebuilds with Zena from `ZENA` or `PATH`, refuses a Zena other
  than the pinned one, and fails without one, pointing at `scripts/zena.sh`. Ordinary `build` and `test` never
  download a compiler.
- `pnpm check:engine`, which the `html` CI job runs with the pinned Zena, rebuilds from source and fails unless the
  committed file's input hash is current, its embedded wasm matches its header, and the rebuilt `html.wasm` is the
  wasm it embeds. It compares raw wasm through the module's own decoder, not the file's text, because brotli's output
  can differ between zlib versions. For the same reason `scripts/bundle.mjs` leaves a file that already embeds the
  same wasm from the same inputs as it is.

The build is deterministic. Two clean builds each on Node 24.16 and Node 22.23.4 (binaryen runs on Node) gave the
same `html.wasm` and `tokens.wasm`, and both Nodes' brotli wrote the same `wasm.ts`.
