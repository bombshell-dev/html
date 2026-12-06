# Benchmarks

This page describes `scripts/metrics.ts`, the measurement harness for the engine's size and speed work: how to run
it, what each number means, how it keeps numbers stable on a loaded machine, and how to judge a change with it. It
also records the baseline the hillclimbs start from. [Size and speed decisions](decisions.md) records the
measurements behind the engine as it stands; this page is the instrument.

## Run it

```sh
pnpm metrics                    # size, speed and the comparison parsers, about 50 s
pnpm metrics --only size        # size alone, about 1 s
pnpm metrics --compare HEAD     # A/B against the last commit, about 40 s
```

The command builds nothing. It reads `build/html.wasm`, `build/tokens.wasm` and the current `src/engine.ts`, so run
`scripts/build.sh` (or `pnpm test`, which runs it) after changing the engine. The speed
section also needs `vendor/corpus`, which `scripts/corpus.sh` fetches and the test script vendors.

The readable report goes to stderr and a JSON object to stdout, so `pnpm -s metrics >
.hillclimb/run.json` keeps both. The JSON holds every number the report prints, with times in CPU microseconds per
operation, plus the commit, whether the tree is dirty, the load average and the fragment set's hash.

| Option | Effect |
| --- | --- |
| `--only size` / `--only speed` | One section. |
| `--compare <ref>` | A/B: the committed engine at a git ref (the wasm its `src/wasm.ts` embeds, and its `src/engine.ts`, or `src/index.ts` before the public layers split from it) against the working tree's `build/html.wasm` and `src/index.ts`. |
| `--compare <file.wasm>` | A/B against a saved build, driven by `--compare-index <file.ts>` or the current `src/engine.ts`. |
| `--candidate <file.wasm>`, `--candidate-index <file.ts>` | Replace the working tree's side of an A/B. |
| `--suite fragment\|corpus\|ui` | Run only these suites (repeatable). |
| `--samples N`, `--lanes N` | Rounds and sampling lanes: 32 and 8 for an A/B, 32 and 2 otherwise. |
| `--target-ms N`, `--warmup-mb N` | CPU time per sample (20) and input parsed per workload before sampling (8). |
| `--no-libs` | Skip the comparison parsers. |
| `--raw` | Add every sample, in round order, to the JSON. |

## What it measures

### Size

The size metric is **the brotli -11 size of `build/html.wasm`**, the bytes `src/wasm.ts` embeds. The report also
gives raw and `gzip -9n` sizes of `html.wasm` and `tokens.wasm`, the bytes of `src/wasm.ts`, and `src/engine.ts`
bundled and minified with esbuild (`--bundle --minify --format=esm`, with `wasm.ts` left external). Size is exact:
no noise, no sampling. `gzip -9n` omits the file name, so it reads a few bytes below the `gzip -9c` figures that
`scripts/build.sh` prints.

### Speed

The speed metric is **`fragment e2e fast`**: CPU time per fragment for `parse()` and then `replay()` into plain
objects, with the fast path on, the geometric mean over three bands of TUI-sized fragments. It is what `innerHTML`
costs a host, minus the host's own node construction.

The fragments come from `test/fragments.ts`'s generator of TUI-style markup: nested `div`, `section`, `p`, `ul`,
`li`, inline elements with `class`, `id`, `style`, `data-*` and `aria-*` attributes, text, comments, and character
references. Each band holds 32 fragments parsed in a `div`, every one accepted by the fast path.

| Band | Range | Mean size |
| --- | --- | --- |
| 400 B | 300-519 B | 405 B |
| 1.4 KB | 1100-1749 B | 1,433 B |
| 4.2 KB | 3500-4999 B | 4,229 B |

The script freezes the set by hash (`663b310debe2d74a`) and refuses to run if the generator changes, because the
baseline below would then measure something else.

Every workload is a row in the report. The other aggregates are geometric means over the bands too.

| Workload | Meaning |
| --- | --- |
| `fragment <band> e2e fast` | `parse(s, { context: 'div' })` then `replay()` into the harness's own plain-object sink. |
| `fragment <band> e2e full` | The same with `fastPath: false`: the full tree builder. |
| `fragment <band> parse fast` / `full` | `parse()` alone: encoding the string, the engine, copying the op log out. |
| `corpus engine` | `html.wasm`'s exports alone on the six corpus documents (3.21 MB): UTF-8 in, op log out. |
| `corpus e2e` | `parse()` and `replay()` on the corpus, with scripting on. Reported per pass and in MB/s. |
| `ui <band> innerHTML` | Setting `innerHTML` on a `@clack/ui` `div`: the real DOM, including its own node construction and the fast path. It runs the `@bomb.sh/html` that `@clack/ui` installs, not this working tree's engine, so `--compare` does not move it. Runs only with a checkout of `bombshell-dev/ui` beside this repo, or with `UI_DOM` set to its `packages/ui/src/dom.ts`. |

The sink in `scripts/metrics/worker.ts` belongs to the harness rather than the tests, so changing a test helper
cannot move the metric.

## How it measures

The numbers are main-thread CPU time (`process.threadCpuUsage()`, or `process.cpuUsage()` where Node lacks it),
because time spent waiting for a core on a loaded machine is not the engine's. CPU time alone was not enough: each
choice below removed a source of noise or bias that showed up on this machine with a load average of 2 to 6.

- **One process per subject and lane.** Each engine, and each comparison parser, runs in a forked process of its
  own. Worker threads were tried first: in one process the first three isolates created ran JS-heavy workloads 5 to
  9% faster than later ones, and a slot freed up when its isolate exited. Separate processes are symmetric, and a
  CLI runs on a main thread anyway.
- **Suites in separate processes.** The fragment, corpus and UI workloads each get fresh processes. With the corpus
  in the same heap, its old-generation garbage landed major collections at random inside fragment samples, and the
  small-fragment e2e rows had 5 to 17% noise. Alone, they have about 1%.
- **Deterministic warm-up.** Each process parses 8 MB of each workload's input before sampling, as a fixed number of
  passes. A warm-up of fixed duration gave each process different type feedback and so different optimized code:
  process-to-process offsets had a 3 to 4% standard deviation on the e2e rows. With a fixed pass count it is about
  0.5%, close to the sampling error of a lane's median.
- **V8 flags.** `--single-threaded` puts all GC work on the measured thread, where CPU time counts it whether or not
  the machine starves V8's helper threads, and optimizes code at the same point in every process rather than when a
  background compile lands. Fragment and UI samplers pin the young generation at 16 MB, V8's default maximum, so its
  sizing heuristics cannot drift. Corpus samplers collect garbage before every sample (`--expose-gc`, with
  `--no-flush-bytecode`, which a collection per sample would otherwise trigger): a corpus pass is long enough that a
  major collection lands in some samples and not others, and a clean heap at the start of each makes it land the same
  way every time. Absolute numbers are therefore a little higher than in a default Node process.
- **Interleaved, paired rounds.** Each round visits every workload, and within a workload the subjects take turns
  going first, so drift in machine load lands on all of them. In an A/B both sides run the same number of passes per
  sample (about 20 ms of CPU), back to back.
- **Lanes.** Two processes running the same code still keep a small offset for their whole lives. An A/B runs 8
  lanes, each a fresh pair of processes with its own V8 hash seed, shared by the pair. Rounds rotate through the
  lanes, two lanes alive at a time (a sampler holds about 200 MB), and each lane contributes one observation: its
  median log ratio. The confidence interval is a t interval over the 8 lanes. An interval over all 32 rounds, as if
  they were independent, gave 7 false positives in 24 aggregate comparisons of identical engines.
- **Symmetric staging.** Both sides of an A/B load their `index.ts` and wasm from same-length paths in a temporary
  directory. With a git ref's copy in a temp directory and the candidate in `src/`, identical engines differed by a
  steady 0.6% on the JS-heavy rows: where a module lives shifts heap layout, and with everything else deterministic,
  that showed.

The report gives a single run's noise as the median absolute deviation over the median (MAD/median).

## The A/B protocol for hillclimbs

Judge every change by an A/B in one process tree, never by comparing absolute numbers from separate runs. At a load
average of 2 to 3, the absolute headline ranged from 15.21 to 15.66 µs across five runs of the final harness, a 3%
spread, while A/A intervals stayed within about ±0.5%. Under heavier load the absolute numbers move further.

1. Start from a clean tree whose `HEAD` is the last accepted state, with `scripts/build.sh` run.
2. Make one change, rebuild if the engine changed, and run the regression gate (see [Baseline](#baseline)).
3. Run `pnpm -s metrics --compare HEAD > .hillclimb/<id>.json`.
4. Read the verdict.
   - **Size:** the `size A/B` line is exact. Any decrease is real.
   - **Speed:** read the headline row. It is a win when the whole 95% interval is below zero and the delta is at
     least 1%. Between 0.5% and 1%, run the A/B a second time and keep the change only if both runs say faster.
     Under 0.5% is noise. Check that no other aggregate regressed past its interval, and that the report has no
     `base and candidate build different trees` warning: the e2e and `innerHTML` rows fingerprint their output, and
     a speed change must not change it.
5. Commit an accepted change, so the next A/B compares against it, and log the row in `.hillclimb/decision.tsv`.
   `.hillclimb/` is ignored by git.

`--samples 64` halves the within-lane error at twice the time, for a borderline call. To compare two arbitrary
builds, save one with `cp build/html.wasm .hillclimb/base.wasm` and pass `--compare .hillclimb/base.wasm`.

Two cautions from the sensitivity runs. A change can move numbers by about 1% through code layout alone: the
forced-full-builder variant below changed one line of `run()`, and the full-builder rows, whose behavior it does not
change, read 0.5 to 1.2% faster. And CPU time on the main thread does not count work V8 does on other threads in a
default process; with `--single-threaded` there is none, so an allocation-heavy change pays its full GC cost here.

## Sensitivity

`node scripts/metrics/sensitivity.ts [spin factors]` reruns these checks under the machine's current load. It builds
each variant in a temporary directory and runs the fragment suite's A/B against the current build: the wrapper
forced onto the full tree builder, `html.wasm` optimized with `-O3` instead of `-Oz`, and the wrapper with a spin
loop in `parse()` of `0.0125 × length` iterations, and multiples of it.

Three runs at load 2 to 3, on the final harness and on the one before it, which differed only in the sink:

| Variant | `fragment e2e fast` (headline) | `fragment parse fast` |
| --- | --- | --- |
| Identical engines (6 runs) | -0.1% to +0.1%, every interval spanning 0 | -0.4% to -0.0% (one run -0.4% [-0.7%, -0.1%]) |
| Forced full builder | +13.0%, +13.1%, +13.5% | +23.7% to +24.2% |
| `-O3` instead of `-Oz` | +4.0%, +4.1%, +4.5% | +8.0% to +8.5% |
| Spin 0.05 | +2.8%, +3.2% | +6.1%, +6.4% |
| Spin 0.025 | +0.5%, +0.9%, +1.5% | +2.8% to +3.0% |
| Spin 0.0125 | -0.2%, -0.0%, +0.7% | +1.5% to +1.7% |

Each detected delta's interval was about ±0.3 to ±0.5% wide. Identical engines read within ±0.5%. Across ten A/A
runs (these six and four full-suite runs), one showed a correlated -0.4% on three rows, outside their intervals. So
the harness resolves a 1% change in one run. The smallest injection, +1.5% on `parse()` and about +0.7% on the
headline, was resolved on `parse()` in all three runs, and on the headline in the final harness's run. The earlier
sink did not respond linearly to the spin on the e2e rows, so its two runs say less about the headline's floor. The `-O3` row also settles a question [Size and speed
decisions](decisions.md) left at "same throughput": with tree construction in the engine, `-O3` is 4% slower on the
headline and 15% slower on the corpus than `-Oz`, as well as larger.

## Baseline

Commit `9118945` plus this harness, Node 24.16, Apple M1, load average 1.9, `pnpm --filter @bomb.sh/html metrics`.

Size, in bytes:

| File | Raw | gzip -9n | brotli -11 |
| --- | --- | --- | --- |
| `html.wasm` (the size metric) | 63,250 | 29,586 | **26,260** |
| `tokens.wasm` | 38,842 | 20,484 | 18,006 |
| `src/wasm.ts` | 33,963 | | |
| `src/index.ts`, bundled and minified | 5,619 | 2,517 | 2,286 |

The size hillclimb's target, -15%, is 22,321 B or less. It reached 21,930 B
([Size hillclimb](decisions.md#size-hillclimb)).

Speed, CPU time per operation, median of 32 rounds, with MAD/median:

| Workload | Fast path | Full builder |
| --- | --- | --- |
| **`fragment e2e` (the speed metric, geomean)** | **15.21 µs ±0.9%** | 16.99 µs ±1.3% |
| `fragment parse` (geomean) | 8.13 µs ±0.4% | 10.15 µs ±0.6% |
| 400 B e2e | 5.25 µs ±2.7% | 6.01 µs ±4.1% |
| 1.4 KB e2e | 15.56 µs ±1.3% | 17.13 µs ±1.2% |
| 4.2 KB e2e | 43.29 µs ±0.7% | 46.98 µs ±0.3% |
| 400 B parse | 2.91 µs ±0.5% | 3.55 µs ±1.6% |
| 1.4 KB parse | 8.10 µs ±0.4% | 10.28 µs ±0.3% |
| 4.2 KB parse | 22.73 µs ±0.4% | 28.76 µs ±0.3% |

| Workload | Median |
| --- | --- |
| `corpus engine` | 8.69 ms ±0.7%, 369 MB/s |
| `corpus e2e` | 35.00 ms ±4.6%, 92 MB/s |
| `ui innerHTML` (geomean) | 59.14 µs ±0.3% |
| `ui` 400 B / 1.4 KB / 4.2 KB `innerHTML` | 20.24 / 60.60 / 168.80 µs |

The `ui` rows above set `innerHTML` on `documentElement`. Its context, `html`, never tries the fast path and wraps
the fragment in `head` and `body`, so they measure the full builder on a different tree. The harness now uses a `div`.
On `@bomb.sh/html` 0.1.0 and `@clack/ui`'s first `innerHTML` setter, at load 4.5: 22.41 µs geomean, 7.58 / 22.89 /
64.94 µs per band. In one process on the 1.4 KB band, a `div` took 23.3 µs and an `html` element 26.6 µs.

The speed hillclimb's target, -20%, is 12.17 µs or less on `fragment e2e fast`.

The regression gate was green at this baseline: `pnpm --filter @bomb.sh/html test` (11,043 passed, 14 expected
failures), root `pnpm test` (893 passed), `pnpm --filter @bomb.sh/html check:engine`, `pnpm lint` (no new warnings)
and `pnpm format:check`.

## Comparison parsers

These rows give context and are not part of the metric. Each parser runs on the same inputs with the same method,
building its own tree: parse5 8.1.1 (`parseFragment` in a `div`, and `parse`), htmlparser2 12.0.0 (`parseDocument`,
which uses domhandler), ultrahtml 1.7.0 (`parse`) and node-html-parser 9.0.7 (`parse`). Only `@bomb.sh/html` and
parse5 implement the WHATWG tree construction algorithm. htmlparser2, ultrahtml and node-html-parser are not
spec-compliant: they skip implied end tags, foster parenting, the adoption agency and the rest, which is most of the
work a spec-compliant parser does on real markup.

| Workload | @bomb.sh/html | parse5 | htmlparser2 | ultrahtml | node-html-parser |
| --- | --- | --- | --- | --- | --- |
| 400 B fragments | 5.25 µs | 14.51 µs | 6.94 µs | 3.77 µs | 9.75 µs |
| 1.4 KB fragments | 15.56 µs | 53.72 µs | 24.21 µs | 13.53 µs | 26.86 µs |
| 4.2 KB fragments | 43.29 µs | 158.61 µs | 70.81 µs | 39.22 µs | 81.51 µs |
| Corpus (3.21 MB) | 35.00 ms | 239.14 ms | 116.55 ms | 38.33 ms | 176.77 ms |
