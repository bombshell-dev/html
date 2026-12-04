// Fragment parse time for TUI-sized markup (test/fragments.ts's subset generator: nested div, span, p, ul, li, b, i,
// a, code with attributes, text and character references) in a div: the fast path against the forced full builder
// and parse5's parseFragment, medians of alternating rounds. Also the cost of a bail. Usage:
// node scripts/bench-fragment.ts [rounds]
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { parse, replay } from '../src/engine.ts';
import { PlainSink } from '../test/dom.ts';
import { parseInDiv, FULL, rng, subsetFragment } from '../test/fragments.ts';

const rounds = Number(process.argv[2] ?? 15);
const encoder = new TextEncoder();
const div = parseFragment('<div></div>').childNodes[0] as DefaultTreeAdapterTypes.Element;

// 100 generated fragments per size band, so a round parses a few hundred KB at most.
function band([min, max]: [number, number], seed: number): string[] {
	const r = rng(seed);
	const out: string[] = [];
	while (out.length < 100) {
		const s = subsetFragment(r);
		const n = encoder.encode(s).length;
		if (n >= min && n < max) out.push(s);
	}
	return out;
}

const bands: [string, string[]][] = [
	['200-600 B', band([200, 600], 11)],
	['1-2 KB', band([1000, 2000], 12)],
	['3-6 KB', band([3000, 6000], 13)],
];

/** The fast path's result on a bench input was not the one the bench measures. */
class BenchInputError extends Error {
	readonly result: number;
	constructor(result: number) {
		super(`bench input gave fast path result ${result}`);
		this.result = result;
	}
}

function check(b: Uint8Array, accepted: boolean): void {
	const result = parseInDiv(b);
	if ((result === 1) !== accepted) throw new BenchInputError(result);
}

function bench(
	label: string,
	spec: { inputs: string[]; engines: Record<string, () => void> },
): void {
	const { inputs, engines } = spec;
	const bytes = inputs.reduce((n, s) => n + encoder.encode(s).length, 0);
	const times = new Map<string, number[]>(Object.keys(engines).map((k) => [k, []]));
	for (const run of Object.values(engines)) for (let i = 0; i < 5; i++) run();
	for (let r = 0; r < rounds; r++) {
		for (const [name, run] of Object.entries(engines)) {
			const t = performance.now();
			run();
			times.get(name)?.push(performance.now() - t);
		}
	}
	const median = (xs: number[]): number => xs.toSorted((a, b) => a - b)[xs.length >> 1] ?? 0;
	console.info(
		`\n${label}: ${inputs.length} fragments, mean ${Math.round(bytes / inputs.length)} B`,
	);
	for (const [name, xs] of times) {
		const ms = median(xs);
		console.info(
			`  ${name.padEnd(34)} ${((ms * 1000) / inputs.length).toFixed(2).padStart(8)} us/fragment ` +
				`${(bytes / 1e6 / (ms / 1000)).toFixed(0).padStart(5)} MB/s`,
		);
	}
}

for (const [label, inputs] of bands) {
	const utf8 = inputs.map((s) => encoder.encode(s));
	for (const b of utf8) check(b, true);
	bench(label, {
		inputs,
		engines: {
			'engine, fast path': () => {
				for (const b of utf8) parseInDiv(b);
			},
			'engine, full builder': () => {
				for (const b of utf8) parseInDiv(b, FULL);
			},
			'parse(), fast path': () => {
				for (const s of inputs) parse(s, { context: 'div' });
			},
			'parse(), full builder': () => {
				for (const s of inputs) parse(s, { context: 'div', fastPath: false });
			},
			'parse() + replay, fast path': () => {
				for (const s of inputs) replay(parse(s, { context: 'div' }), new PlainSink());
			},
			'parse() + replay, full builder': () => {
				for (const s of inputs)
					replay(parse(s, { context: 'div', fastPath: false }), new PlainSink());
			},
			'parse5 parseFragment': () => {
				for (const s of inputs) parseFragment(div, s);
			},
		},
	});
}

// A bail at the last token parses everything twice; a bail at the first costs one wasted parse setup.
const [, mid] = bands[1] as [string, string[]];
const late = mid.map((s) => encoder.encode(`${s}</sarcasm>`));
const early = mid.map((s) => encoder.encode(`<table>${s}`));
for (const b of [...late, ...early]) check(b, false);
bench('bail cost, 1-2 KB', {
	inputs: mid,
	engines: {
		'engine, bail at the last tag': () => {
			for (const b of late) parseInDiv(b);
		},
		'engine, full builder (same input)': () => {
			for (const b of late) parseInDiv(b, FULL);
		},
		'engine, bail at the first tag': () => {
			for (const b of early) parseInDiv(b);
		},
		'engine, full builder (same input) ': () => {
			for (const b of early) parseInDiv(b, FULL);
		},
	},
});
