// Tokenizer throughput on vendor/corpus (scripts/corpus.sh): build/tokens.wasm against parse5's tokenizer, medians of
// alternating rounds. Usage: node scripts/bench.ts [rounds] [wasm path]
import { readdirSync, readFileSync } from 'node:fs';
import { Tokenizer as Parse5Tokenizer, type TokenHandler } from 'parse5';
import { Tokenizer } from '../src/tokens.ts';

const root = new URL('../', import.meta.url);
const rounds = Number(process.argv[2] ?? 9);
const wasmPath = process.argv[3] ?? new URL('build/tokens.wasm', root).pathname;
const dir = new URL('vendor/corpus/', root);
const files = readdirSync(dir).filter((f) => f.endsWith('.html'));
const strings = files.map((f) => readFileSync(new URL(f, dir), 'utf8'));
const bytes = strings.map((s) => new TextEncoder().encode(s));
const total = bytes.reduce((n, b) => n + b.length, 0);

const wasm = new Tokenizer(new WebAssembly.Module(readFileSync(wasmPath)));
const encoder = new TextEncoder();
let scratch = new Uint8Array(0);

const noop = (): void => {};
const handler: TokenHandler = {
	onComment: noop,
	onDoctype: noop,
	onStartTag: noop,
	onEndTag: noop,
	onEof: noop,
	onCharacter: noop,
	onNullCharacter: noop,
	onWhitespaceCharacter: noop,
};

const engines: Record<string, () => void> = {
	'tokens.wasm (UTF-8 bytes)': () => {
		for (const b of bytes) wasm.run(b);
	},
	'tokens.wasm (string, encodeInto)': () => {
		for (const s of strings) {
			if (scratch.length < s.length * 3) scratch = new Uint8Array(s.length * 3);
			const { written } = encoder.encodeInto(s, scratch);
			wasm.run(scratch.subarray(0, written));
		}
	},
	parse5: () => {
		for (const s of strings) new Parse5Tokenizer({}, handler).write(s, true);
	},
};

const times = new Map<string, number[]>(Object.keys(engines).map((k) => [k, []]));
for (const run of Object.values(engines)) run();
for (let r = 0; r < rounds; r++) {
	for (const [name, run] of Object.entries(engines)) {
		const t = performance.now();
		run();
		times.get(name)?.push(performance.now() - t);
	}
}
const median = (xs: number[]): number => xs.toSorted((a, b) => a - b)[xs.length >> 1] ?? 0;
console.info(`corpus: ${files.length} files, ${(total / 1e6).toFixed(2)} MB; ${rounds} rounds`);
for (const [name, xs] of times) {
	const ms = median(xs);
	console.info(
		`${name.padEnd(34)} ${ms.toFixed(1).padStart(7)} ms  ${(total / 1e6 / (ms / 1000)).toFixed(0)} MB/s`,
	);
}
