// The size and speed metrics the engine's hillclimbs judge changes by (docs/benchmarks.md). Builds nothing: it reads
// build/html.wasm, build/tokens.wasm and the current src/engine.ts. The readable report goes to stderr, JSON to stdout.
//
//   node scripts/metrics.ts                  size, speed, and the comparison parsers
//   node scripts/metrics.ts --only size      size alone (instant)
//   node scripts/metrics.ts --compare HEAD   A/B: HEAD's committed engine and wrapper against the working tree's
//   node scripts/metrics.ts --compare base.wasm [--compare-index base-index.ts]
//
// Options: --samples N (rounds, default 32), --lanes N, --target-ms N (CPU per sample, default 20), --warmup-mb N
// (input parsed per workload before sampling, default 8), --suite fragment|corpus|ui (repeatable), --no-libs, --raw
// (every sample in the JSON), and --candidate x.wasm / --candidate-index x.ts to replace the working tree's side.
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';
import { rng, subsetFragment } from '../test/fragments.ts';
import {
	LIBRARIES,
	type EngineSubject,
	type Prepared,
	type Request,
	type Sample,
	type Subject,
	type Workload,
	type WorkerData,
} from './metrics/protocol.ts';
import { geomean, pairedDelta, spread, type Delta, type Spread } from './metrics/stats.ts';

const root = new URL('../', import.meta.url);
const path = (p: string): string => fileURLToPath(new URL(p, root));
const HTML_WASM = path('build/html.wasm');
const TOKENS_WASM = path('build/tokens.wasm');
const INDEX = path('src/engine.ts');
// The ui suite runs @clack/ui from a checkout of bombshell-dev/ui, beside this repo unless UI_DOM names its dom.ts.
const UI_DOM = process.env.UI_DOM ?? path('../ui/packages/ui/src/dom.ts');
const CORPUS = new URL('vendor/corpus/', root);

const SUITES = ['fragment', 'corpus', 'ui'] as const;
type Suite = (typeof SUITES)[number];

const { values: args } = parseArgs({
	options: {
		only: { type: 'string' },
		compare: { type: 'string' },
		'compare-index': { type: 'string' },
		candidate: { type: 'string' },
		'candidate-index': { type: 'string' },
		suite: { type: 'string', multiple: true },
		samples: { type: 'string', default: '32' },
		lanes: { type: 'string' },
		'target-ms': { type: 'string', default: '20' },
		'warmup-mb': { type: 'string', default: '8' },
		'no-libs': { type: 'boolean', default: false },
		raw: { type: 'boolean', default: false },
	},
});
const SAMPLES = Number(args.samples);
const TARGET_US = Number(args['target-ms']) * 1000;
const WARMUP_BYTES = Number(args['warmup-mb']) * 1e6;
const sections = { size: args.only !== 'speed', speed: args.only !== 'size' };
const suites = SUITES.filter((s) => (args.suite ?? SUITES).includes(s));

// The fragment set the speed metric is defined over: test/fragments.ts's generator of TUI-style markup (nested
// elements with attributes, text, character references), cut into three size bands. Its hash is frozen so a change
// to the generator cannot silently move the metric away from the baseline in docs/benchmarks.md.
const BANDS = [
	{ label: '400 B', min: 300, max: 520, seed: 400 },
	{ label: '1.4 KB', min: 1100, max: 1750, seed: 1400 },
	{ label: '4.2 KB', min: 3500, max: 5000, seed: 4200 },
] as const;
const PER_BAND = 32;
const FRAGMENT_SET = '663b310debe2d74a';
// Sampling processes per subject (see sample()), and how many of them are alive at once: a sampler holds about 200 MB
// once its heap reaches a steady state, so lanes run in groups, each spawned after the last is gone.
const LANES = {
	paired: { total: Number(args.lanes ?? 8), alive: 2 },
	single: { total: Number(args.lanes ?? 2), alive: 1 },
} as const;
// V8 flags for each suite's sampling processes (docs/benchmarks.md#how-it-measures). One thread does all the work, so
// CPU time counts every collection and code is optimized at the same points in every process. Fragment samples
// measure a steady state, with the young generation pinned at V8's default maximum. Corpus samples each start from a
// collected heap, so a pass's major collections land the same way every time; collecting that often would otherwise
// flush bytecode. Each lane adds its own hash seed (runSuite).
const DETERMINISTIC = ['--single-threaded'];
const STEADY = [...DETERMINISTIC, '--min-semi-space-size=16', '--max-semi-space-size=16'];
const SAMPLER_FLAGS: Record<Suite, string[]> = {
	fragment: STEADY,
	ui: STEADY,
	corpus: [...DETERMINISTIC, '--expose-gc', '--no-flush-bytecode'],
};

/** The fragment set is not the one the frozen baseline was measured on. */
class FragmentSetError extends Error {
	constructor(actual: string) {
		super(
			`the fragment set hashes to ${actual}, not ${FRAGMENT_SET}: test/fragments.ts's generator changed, so speed ` +
				'numbers are no longer comparable with docs/benchmarks.md. Restore the generator or re-baseline.',
		);
	}
}

/** A file the metrics read is missing. */
class MissingInputError extends Error {
	constructor(file: string, fix: string) {
		super(`${file} is missing. ${fix}`);
	}
}

class SamplerError extends Error {}

/** --lanes does not divide into sampler groups and --samples, or leaves an A/B too few lanes for an interval. */
class LanesError extends RangeError {
	constructor(lanes: number, alive: number) {
		super(
			`--lanes ${lanes} must be a multiple of ${alive} that divides --samples ${SAMPLES}, and at least 2 ` +
				'for --compare',
		);
	}
}

const encoder = new TextEncoder();
const bytesOf = (s: string): number => encoder.encode(s).length;
const sha = (data: string | Uint8Array): string =>
	createHash('sha256').update(data).digest('hex').slice(0, 16);

function fragmentBands(): string[][] {
	const bands = BANDS.map(({ min, max, seed }) => {
		const r = rng(seed);
		const out: string[] = [];
		while (out.length < PER_BAND) {
			const s = subsetFragment(r);
			const n = bytesOf(s);
			if (n >= min && n < max) out.push(s);
		}
		return out;
	});
	const actual = sha(JSON.stringify(bands));
	if (actual !== FRAGMENT_SET) throw new FragmentSetError(actual);
	return bands;
}

// ---- size

interface Size {
	raw: number;
	gzip: number;
	brotli: number;
}

function size(data: Uint8Array): Size {
	return {
		raw: data.length,
		// The gzip CLI, as scripts/build.sh and docs/decisions.md use, without the file name in the header.
		gzip: execFileSync('gzip', ['-9nc'], { input: data, maxBuffer: 1 << 26 }).length,
		brotli: brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
	};
}

async function wrapper(index: string): Promise<Size> {
	const result = await build({
		entryPoints: [index],
		bundle: true,
		minify: true,
		format: 'esm',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'external-wasm',
				setup(b) {
					b.onResolve({ filter: /(^|\/)wasm\.ts$/ }, (a) => ({ path: a.path, external: true }));
				},
			},
		],
	});
	return size(result.outputFiles[0]!.contents);
}

async function sizes(): Promise<Record<string, Size | number>> {
	return {
		'html.wasm': size(readFileSync(HTML_WASM)),
		'tokens.wasm': size(readFileSync(TOKENS_WASM)),
		'wasm.ts': readFileSync(path('src/wasm.ts')).length,
		'engine.ts (bundled, minified)': await wrapper(INDEX),
	};
}

// ---- subjects

const stage = pathToFileURL(`${mkdtempSync(`${tmpdir()}/html-metrics-`)}/`);
process.on('exit', () => rmSync(stage, { recursive: true, force: true }));

// Copies an engine into the staging directory under a one-letter name, so both sides of an A/B load their wrapper
// from paths of the same length in the same kind of directory. Where a module lives shifts heap layout, and with
// everything else deterministic a difference there showed up as a steady 0.6% on the JS-heavy workloads.
function staged(engine: {
	slot: 'a' | 'b';
	label: string;
	wasm: Uint8Array;
	index: string;
}): EngineSubject {
	const dir = new URL(`${engine.slot}/`, stage);
	mkdirSync(dir);
	writeFileSync(new URL('package.json', dir), '{ "type": "module" }\n');
	writeFileSync(new URL('index.ts', dir), engine.index);
	writeFileSync(new URL('html.wasm', dir), engine.wasm);
	return {
		kind: 'engine',
		label: engine.label,
		wasm: fileURLToPath(new URL('html.wasm', dir)),
		index: fileURLToPath(new URL('index.ts', dir)),
	};
}

const read = (file: string): string => readFileSync(file, 'utf8');

const candidateSubject = (): EngineSubject =>
	staged({
		slot: 'b',
		label: 'candidate',
		wasm: readFileSync(args.candidate ?? HTML_WASM),
		index: read(args['candidate-index'] ?? INDEX),
	});

// A .wasm file with --compare-index or the current src/engine.ts, or a git ref's committed engine: the wasm its
// src/wasm.ts embeds, and the src/engine.ts beside it.
async function baseSubject(spec: string): Promise<EngineSubject> {
	if (spec.endsWith('.wasm')) {
		return staged({
			slot: 'a',
			label: 'base',
			wasm: readFileSync(spec),
			index: read(args['compare-index'] ?? INDEX),
		});
	}
	const show = (file: string): string =>
		execFileSync('git', ['show', `${spec}:./${file}`], {
			cwd: fileURLToPath(root),
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 1 << 26,
		});
	const module = new URL('wasm.ts', stage);
	writeFileSync(module, show('src/wasm.ts'));
	const { wasmBytes } = (await import(module.href)) as { wasmBytes(): Uint8Array };
	return staged({ slot: 'a', label: 'base', wasm: wasmBytes(), index: engineHost(show) });
}

// The module that drives the engine: src/engine.ts, or src/index.ts before the public layers split from it.
function engineHost(show: (file: string) => string): string {
	try {
		return show('src/engine.ts');
	} catch {
		return show('src/index.ts');
	}
}

// ---- workloads

// Each suite samples in processes of its own: the corpus builds trees large enough that their old-generation garbage
// would land major collections at random inside the fragment suite's samples.
function workloads(suite: Suite): Workload[] {
	const out: Workload[] = [];
	if (suite === 'corpus') {
		out.push({ id: 'corpus engine', input: { kind: 'corpus' }, op: 'engine', fast: true });
		out.push({ id: 'corpus e2e', input: { kind: 'corpus' }, op: 'e2e', fast: true });
		return out;
	}
	BANDS.forEach(({ label }, band) => {
		const input = { kind: 'band', band } as const;
		if (suite === 'ui') {
			out.push({ id: `ui ${label} innerHTML`, input, op: 'innerHTML', fast: true });
			return;
		}
		for (const op of ['e2e', 'parse'] as const) {
			for (const fast of [true, false]) {
				out.push({ id: `fragment ${label} ${op} ${fast ? 'fast' : 'full'}`, input, op, fast });
			}
		}
	});
	return out;
}

// Aggregates: the geometric mean over the three bands, per round. The first is the speed hillclimb's metric.
const AGGREGATES = [
	{ id: 'fragment e2e fast', match: (w: Workload) => w.op === 'e2e' && w.fast },
	{ id: 'fragment e2e full', match: (w: Workload) => w.op === 'e2e' && !w.fast },
	{ id: 'fragment parse fast', match: (w: Workload) => w.op === 'parse' && w.fast },
	{ id: 'fragment parse full', match: (w: Workload) => w.op === 'parse' && !w.fast },
	{ id: 'ui innerHTML', match: (w: Workload) => w.op === 'innerHTML' },
] as const;
const HEADLINE = AGGREGATES[0].id;

// ---- sampling

class Sampler {
	readonly subject: Subject;
	readonly #process: ChildProcess;
	#pending: { resolve(v: unknown): void; reject(e: Error): void } | null = null;
	readonly ready: Promise<unknown>;

	constructor(data: WorkerData, flags: readonly string[]) {
		this.subject = data.subject;
		this.#process = fork(fileURLToPath(new URL('./metrics/worker.ts', import.meta.url)), {
			execArgv: [...flags],
			serialization: 'advanced',
			stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
		});
		this.ready = new Promise((resolve, reject) => (this.#pending = { resolve, reject }));
		this.#process.on('message', (m: { result?: unknown; error?: string }) => {
			const p = this.#pending;
			this.#pending = null;
			if (m.error !== undefined) p?.reject(new SamplerError(`${this.subject.label}: ${m.error}`));
			else p?.resolve(m.result);
		});
		this.#process.on('exit', (code) =>
			this.#pending?.reject(new SamplerError(`${this.subject.label}: sampler exited with ${code}`)),
		);
		this.#process.send(data);
	}

	request<T>(r: Request): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			this.#pending = { resolve: resolve as (v: unknown) => void, reject };
			this.#process.send(r);
		});
	}

	run(id: string, reps: number): Promise<Sample> {
		return this.request<Sample>({ type: 'run', id, reps });
	}

	kill(): void {
		this.#pending = null;
		this.#process.kill();
	}
}

/** CPU microseconds per operation (a fragment, or a pass over the corpus), per workload, per round. */
type Samples = Map<string, number[]>;

const progress = (text: string): void => {
	if (process.stderr.isTTY) process.stderr.write(`\r\x1b[2K${text}`);
};

// Warms a workload up by parsing WARMUP_BYTES of input, then returns the CPU time of one pass. Every process runs the
// same sequence: a time-based warm-up would hand each one different type feedback and so different optimized code.
async function warm(s: Sampler, { id, bytes }: { id: string; bytes: number }): Promise<number> {
	const passes = Math.ceil(WARMUP_BYTES / bytes);
	for (
		let done = 0, reps = 1;
		done < passes;
		done += reps, reps = Math.min(reps * 2, passes - done)
	) {
		await s.run(id, reps);
	}
	const times = [];
	for (let k = 0; k < 3; k++) times.push((await s.run(id, 1)).cpu);
	return times.toSorted((a, b) => a - b)[1]!;
}

/**
 * Samples every workload on every subject that supports it for `rounds` rounds; lanes[l][i] is subject i's process
 * in lane l. Two processes running the same code still differ slightly for their whole lives, so rounds rotate
 * through the lanes' processes to turn that difference into noise the confidence interval sees. Each round visits
 * every workload, and the subjects take turns going first, so drift in machine load lands on all of them. With
 * `paired`, every process runs the first subject's pass count, so a sample pair does the same work.
 */
async function sample(options: {
	lanes: Sampler[][];
	list: Workload[];
	prepared: Prepared[];
	paired: boolean;
	rounds: number;
	first: number;
}): Promise<Samples[]> {
	const { lanes, list, prepared, paired, rounds, first } = options;
	const subjects = lanes[0]!.length;
	const reps = new Map<string, number>();
	const key = (i: number, id: string): string => `${paired ? 0 : i}\0${id}`;
	// Warm-up runs in parallel and only sets pass counts, so contention between processes here costs no accuracy.
	await Promise.all(
		lanes.flat().map(async (s, k) => {
			const i = k % subjects;
			for (const w of list) {
				const p = prepared[i]![w.id];
				if (!p) continue;
				const pass = await warm(s, { id: w.id, bytes: p.bytes });
				if (k === i && (!paired || i === 0))
					reps.set(key(i, w.id), Math.max(1, Math.round(TARGET_US / pass)));
			}
		}),
	);
	const out: Samples[] = prepared.map(
		(p) => new Map(list.filter((w) => p[w.id]).map((w) => [w.id, []])),
	);
	for (let round = 0; round < rounds; round++) {
		progress(`round ${first + round + 1}/${SAMPLES}`);
		const lane = lanes[round % lanes.length]!;
		const turn = Math.floor(round / lanes.length);
		for (const w of list) {
			const order = [...lane.keys()].filter((i) => prepared[i]![w.id]);
			for (let k = 0; k < order.length; k++) {
				const i = order[(k + turn) % order.length]!;
				const { cpu, ops } = await lane[i]!.run(w.id, reps.get(key(i, w.id))!);
				out[i]!.get(w.id)!.push(cpu / ops);
			}
		}
	}
	progress('');
	return out;
}

interface Run {
	list: Workload[];
	/** Per subject. */
	samples: Samples[];
	prepared: Prepared[];
	/** The lane each round ran in. */
	lanes: number[];
}

async function runSuite(options: {
	suite: Suite;
	subjects: Subject[];
	paired: boolean;
	inputs: { bands: string[][]; corpus: string[] };
}): Promise<Run> {
	const { suite, subjects, paired, inputs } = options;
	const list = workloads(suite);
	const data = (subject: Subject): WorkerData => ({
		subject,
		bands: suite === 'corpus' ? [] : inputs.bands,
		corpus: suite === 'corpus' ? inputs.corpus : [],
		realIndex: pathToFileURL(INDEX).href,
		ui: suite === 'ui' ? pathToFileURL(UI_DOM).href : null,
	});
	const { total, alive } = LANES[paired ? 'paired' : 'single'];
	if (total % alive || SAMPLES % total || (paired && total < 2)) throw new LanesError(total, alive);
	const groups = total / alive;
	const merged: Run = { list, prepared: [], samples: subjects.map(() => new Map()), lanes: [] };
	for (let g = 0; g < groups; g++) {
		progress(`${suite}: starting samplers`);
		const lanes = Array.from({ length: alive }, (_, l) => {
			// Both processes of a pair share a hash seed and so lay out their heaps alike; lanes differ, so the layout
			// luck of any one seed shows up as spread between lanes rather than as a bias in every one.
			const flags = [...SAMPLER_FLAGS[suite], `--hash-seed=${7919 * (g * alive + l + 1)}`];
			return subjects.map((subject) => new Sampler(data(subject), flags));
		});
		try {
			await Promise.all(lanes.flat().map((s) => s.ready));
			const all = await Promise.all(
				lanes.flat().map((s) => s.request<Prepared>({ type: 'prepare', workloads: list })),
			);
			merged.prepared = all.slice(0, subjects.length);
			progress(`${suite}: warming up`);
			const first = Math.round((g * SAMPLES) / groups);
			const rounds = Math.round(((g + 1) * SAMPLES) / groups) - first;
			const prepared = merged.prepared;
			const samples = await sample({ lanes, list, prepared, paired, rounds, first });
			for (let r = 0; r < rounds; r++) merged.lanes.push(g * alive + (r % alive));
			samples.forEach((m, i) => {
				for (const [id, xs] of m)
					merged.samples[i]!.set(id, [...(merged.samples[i]!.get(id) ?? []), ...xs]);
			});
		} finally {
			for (const s of lanes.flat()) s.kill();
		}
	}
	return merged;
}

/** Runs each suite and merges them, so every subject has one Samples over all workloads. */
async function speedRuns(subjects: Subject[], paired: boolean): Promise<Run & { inputs: unknown }> {
	const bands = fragmentBands();
	const files =
		suites.includes('corpus') && existsSync(CORPUS)
			? readdirSync(CORPUS)
					.filter((f) => f.endsWith('.html'))
					.toSorted()
			: [];
	if (suites.includes('corpus') && files.length === 0) {
		throw new MissingInputError(
			fileURLToPath(CORPUS),
			'Run scripts/corpus.sh (pnpm test vendors it).',
		);
	}
	const corpus = files.map((f) => readFileSync(new URL(f, CORPUS), 'utf8'));
	corpusBytes = corpus.reduce((n, s) => n + bytesOf(s), 0);
	const merged: Run = {
		list: [],
		samples: subjects.map(() => new Map()),
		prepared: subjects.map(() => ({})),
		lanes: [],
	};
	for (const suite of suites) {
		if (suite === 'ui' && !existsSync(UI_DOM)) continue;
		const run = await runSuite({
			suite,
			// The UI suite measures @bomb.sh/html inside @clack/ui; the comparison parsers have no part in it.
			subjects: suite === 'ui' ? subjects.slice(0, paired ? 2 : 1) : subjects,
			paired,
			inputs: { bands, corpus },
		});
		merged.list.push(...run.list);
		merged.lanes = run.lanes;
		run.samples.forEach((s, i) => {
			for (const [id, xs] of s) merged.samples[i]!.set(id, xs);
			Object.assign(merged.prepared[i]!, run.prepared[i]);
		});
	}
	const inputs = {
		fragmentSet: sha(JSON.stringify(bands)),
		bands: BANDS.map((b, i) => ({
			label: b.label,
			fragments: bands[i]!.length,
			meanBytes: Math.round(bands[i]!.reduce((n, s) => n + bytesOf(s), 0) / bands[i]!.length),
		})),
		corpus: { files: files.length, bytes: corpusBytes, sha: sha(corpus.join('\0')) },
		fastPathAccepted: Object.fromEntries(
			Object.entries(merged.prepared[0]!)
				.filter(([, p]) => p.accepted !== undefined)
				.map(([id, p]) => [id, `${p.accepted}/${PER_BAND}`]),
		),
	};
	log();
	log(
		`inputs: fragments ${inputs.bands.map((b) => `${b.label} (${b.fragments}, mean ${b.meanBytes} B)`).join(', ')}` +
			(files.length ? `; corpus ${files.length} files, ${(corpusBytes / 1e6).toFixed(2)} MB` : ''),
	);
	return { ...merged, inputs };
}

// Per-round geometric means over the bands of each aggregate.
function aggregate(list: Workload[], samples: Samples): Map<string, number[]> {
	const out = new Map<string, number[]>();
	for (const a of AGGREGATES) {
		const parts = list.filter((w) => w.input.kind === 'band' && a.match(w) && samples.has(w.id));
		if (parts.length === 0) continue;
		const rounds = samples.get(parts[0]!.id)!.length;
		out.set(
			a.id,
			Array.from({ length: rounds }, (_, r) => geomean(parts.map((w) => samples.get(w.id)![r]!))),
		);
	}
	return out;
}

const spreads = (m: Map<string, number[]>): Record<string, Spread> =>
	Object.fromEntries([...m].map(([id, xs]) => [id, spread(xs)]));

// ---- report

let corpusBytes = 0;
const isCorpus = (id: string): boolean => id.startsWith('corpus');
const fmtTime = (us: number, id: string): string =>
	isCorpus(id) ? `${(us / 1000).toFixed(2)} ms` : `${us.toFixed(2)} us`;
const pct = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const log = (line = ''): void => {
	process.stderr.write(`${line}\n`);
};
const labelled = (id: string): string => (id === HEADLINE ? `${id} (headline)` : id);

function table(rows: string[][]): void {
	const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
	for (const r of rows) {
		log(
			`  ${r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]!) : cell.padStart(widths[c]!))).join('  ')}`,
		);
	}
}

function sizeTable(s: Record<string, Size | number>): void {
	log('size in bytes (gzip -9n, brotli quality 11)');
	table([
		['', 'raw', 'gzip', 'brotli'],
		...Object.entries(s).map(([name, v]) =>
			typeof v === 'number'
				? [name, String(v), '', '']
				: [name, String(v.raw), String(v.gzip), String(v.brotli)],
		),
	]);
}

function speedRow(id: string, s: Spread): string[] {
	const mbs = isCorpus(id) ? `${(corpusBytes / s.median).toFixed(0)} MB/s` : '';
	return [labelled(id), fmtTime(s.median, id), `±${(s.noise * 100).toFixed(1)}%`, mbs];
}

function deltaRow(id: string, d: Delta): string[] {
	return [labelled(id), pct(d.ratio - 1), `[${pct(d.low - 1)}, ${pct(d.high - 1)}]`, d.verdict];
}

async function compare(
	base: EngineSubject,
	candidate: EngineSubject,
): Promise<Record<string, unknown>> {
	const run = await speedRuns([base, candidate], true);
	const [a, b] = run.samples as [Samples, Samples];
	const [prepA, prepB] = run.prepared as [Prepared, Prepared];
	const differ = Object.keys(prepA).filter(
		(id) => prepA[id]!.fingerprint !== prepB[id]?.fingerprint,
	);
	const aggA = aggregate(run.list, a);
	const aggB = aggregate(run.list, b);
	const delta = (xs: number[], ys: number[]): Delta =>
		pairedDelta({ base: xs, candidate: ys, lanes: run.lanes });
	const aggregates = Object.fromEntries(
		[...aggA].map(([id, xs]) => [id, delta(xs, aggB.get(id)!)]),
	);
	const deltas = Object.fromEntries([...a].map(([id, xs]) => [id, delta(xs, b.get(id)!)]));
	log();
	log(
		`speed A/B: candidate against base, CPU time per op; ${SAMPLES} paired rounds in ${new Set(run.lanes).size} lanes, ` +
			'95% CI over the lanes',
	);
	table([
		['', 'delta', '95% CI', 'verdict'],
		...Object.entries(aggregates).map(([id, d]) => deltaRow(id, d)),
		...Object.entries(deltas).map(([id, d]) => deltaRow(id, d)),
	]);
	if (differ.length > 0)
		log(`\nWARNING: base and candidate build different trees for: ${differ.join(', ')}`);
	return {
		inputs: run.inputs,
		base,
		candidate,
		outputsMatch: differ.length === 0,
		outputsDiffer: differ,
		headline: aggregates[HEADLINE],
		aggregates,
		workloads: deltas,
		absolute: {
			base: { aggregates: spreads(aggA), workloads: spreads(a) },
			candidate: { aggregates: spreads(aggB), workloads: spreads(b) },
		},
		...(args.raw ? { raw: { base: Object.fromEntries(a), candidate: Object.fromEntries(b) } } : {}),
	};
}

async function measure(): Promise<Record<string, unknown>> {
	const libs: Subject[] = args['no-libs']
		? []
		: LIBRARIES.map((name) => ({ kind: 'library', label: name, name }));
	const engine = staged({
		slot: 'a',
		label: '@bomb.sh/html',
		wasm: readFileSync(HTML_WASM),
		index: read(INDEX),
	});
	const subjects = [engine, ...libs];
	const run = await speedRuns(subjects, false);
	const own = run.samples[0]!;
	const agg = spreads(aggregate(run.list, own));
	const workloadStats = spreads(own);
	log();
	log(`speed: CPU time per op, median of ${SAMPLES} rounds, noise is MAD/median`);
	table([
		['', 'median', 'noise', ''],
		...Object.entries(agg).map(([id, s]) => speedRow(id, s)),
		...Object.entries(workloadStats).map(([id, s]) => speedRow(id, s)),
	]);
	const libraries: Record<string, Record<string, Spread>> = {};
	if (libs.length > 0) {
		const compared = run.list.filter((w) => run.samples.slice(1).some((s) => s.has(w.id)));
		const rows = [['', '@bomb.sh/html', ...libs.map((s) => s.label)]];
		for (const w of compared) {
			rows.push([
				w.id,
				...subjects.map((s, i) => {
					const xs = run.samples[i]!.get(w.id);
					if (!xs) return '';
					const st = spread(xs);
					if (i > 0) (libraries[s.label] ??= {})[w.id] = st;
					return fmtTime(st.median, w.id);
				}),
			]);
		}
		log();
		log(
			'comparison parsers on the same inputs, same method (not part of the metric). @bomb.sh/html and parse5',
		);
		log('build WHATWG trees; htmlparser2, ultrahtml and node-html-parser are not spec-compliant.');
		table(rows);
	}
	return {
		inputs: run.inputs,
		unit: 'CPU microseconds per fragment, or per pass over the corpus',
		headline: { id: HEADLINE, ...agg[HEADLINE] },
		aggregates: agg,
		workloads: workloadStats,
		...(libs.length > 0 ? { libraries } : {}),
		...(args.raw ? { raw: Object.fromEntries(own) } : {}),
	};
}

async function main(): Promise<void> {
	for (const [file, fix] of [
		[HTML_WASM, 'Run scripts/build.sh (or `pnpm test`) first.'],
		[TOKENS_WASM, 'Run scripts/build.sh first.'],
	] as const) {
		if (!existsSync(file)) throw new MissingInputError(file, fix);
	}
	const git = (...a: string[]): string =>
		execFileSync('git', a, { cwd: fileURLToPath(root), encoding: 'utf8' }).trim();
	const head = git('rev-parse', '--short', 'HEAD');
	const dirty = git('status', '--porcelain', '--', '.').length > 0;
	const report: Record<string, unknown> = {
		commit: head,
		dirty,
		node: process.version,
		cpu: cpus()[0]?.model,
		loadavg: loadavg().map((x) => Number(x.toFixed(2))),
		samples: SAMPLES,
		targetMs: TARGET_US / 1000,
	};
	log(
		`@bomb.sh/html metrics at ${head}${dirty ? ' (dirty)' : ''}, node ${process.version}, ` +
			`load ${loadavg()[0]!.toFixed(1)}`,
	);

	if (sections.size) {
		const s = await sizes();
		report.size = s;
		log();
		sizeTable(s);
	}
	if (args.compare !== undefined) {
		const a0 = await baseSubject(args.compare);
		const b0 = candidateSubject();
		const a = size(readFileSync(a0.wasm));
		const b = size(readFileSync(b0.wasm));
		log();
		log(
			`size A/B, html.wasm brotli -11: ${a.brotli} -> ${b.brotli} B (${pct(b.brotli / a.brotli - 1)})`,
		);
		report.compare = {
			size: { base: a, candidate: b },
			...(sections.speed ? await compare(a0, b0) : {}),
		};
	} else if (sections.speed) {
		report.speed = await measure();
	}
	process.stdout.write(`${JSON.stringify(report, null, '\t')}\n`);
}

try {
	await main();
} catch (error) {
	if (
		!(
			error instanceof LanesError ||
			error instanceof MissingInputError ||
			error instanceof FragmentSetError
		)
	) {
		throw error;
	}
	console.error(`metrics: ${error.message}`);
	process.exitCode = 1;
}
