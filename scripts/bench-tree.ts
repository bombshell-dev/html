// Parse throughput on vendor/corpus (scripts/corpus.sh): build/html.wasm against parse5's parse(), medians of
// alternating rounds. Usage: node scripts/bench-tree.ts [rounds] [wasm path]
import { readdirSync, readFileSync } from 'node:fs';
import { parse as parse5 } from 'parse5';
import { parse, replay } from '../src/engine.ts';
import { createNode, PlainSink, type Node } from '../test/dom.ts';

interface Engine {
	memory: WebAssembly.Memory;
	inbuf(cap: number): number;
	parse(len: number, context: number, flags: number): number;
	logLen(): number;
}

const root = new URL('../', import.meta.url);
const rounds = Number(process.argv[2] ?? 9);
const wasmPath = process.argv[3] ?? new URL('build/html.wasm', root).pathname;
const dir = new URL('vendor/corpus/', root);
const files = readdirSync(dir).filter((f) => f.endsWith('.html'));
const strings = files.map((f) => readFileSync(new URL(f, dir), 'utf8'));
const ascii = strings.map((s) => s.replace(/[\u0080-\uffff]/g, '?'));
const bytes = strings.map((s) => new TextEncoder().encode(s));
const total = bytes.reduce((n, b) => n + b.length, 0);
const engine = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)), {})
	.exports as unknown as Engine;

const logs = strings.map((s) => parse(s, { scripting: true }));
class CountSink extends PlainSink {
	override createElement(): Node {
		return nil;
	}
	override createText(): Node {
		return nil;
	}
	override createComment(): Node {
		return nil;
	}
	override insert(): void {}
	override appendText(): void {}
}
const nil = createNode('text');

let logBytes = 0;
const engines: Record<string, () => void> = {
	'html.wasm, UTF-8 in, op log out': () => {
		logBytes = 0;
		for (const b of bytes) {
			const base = engine.inbuf(b.length);
			new Uint8Array(engine.memory.buffer, base, b.length).set(b);
			engine.parse(b.length, 0, 1);
			logBytes += engine.logLen();
		}
	},
	'parse() (string in, log copied out)': () => {
		for (const s of strings) parse(s, { scripting: true });
	},
	'parse() (ASCII input)': () => {
		for (const s of ascii) parse(s, { scripting: true });
	},
	'parse() + replay to plain objects': () => {
		for (const s of strings) replay(parse(s, { scripting: true }), new PlainSink());
	},
	'replay() only, plain objects': () => {
		for (const l of logs) replay(l, new PlainSink());
	},
	'replay() only, counting sink': () => {
		for (const l of logs) replay(l, new CountSink());
	},
	'parse5 parse()': () => {
		for (const s of strings) parse5(s);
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
console.info(
	`corpus: ${files.length} files, ${(total / 1e6).toFixed(2)} MB; op log ${(logBytes / 1e6).toFixed(2)} MB; ${rounds} rounds`,
);
for (const [name, xs] of times) {
	const ms = median(xs);
	console.info(
		`${name.padEnd(36)} ${ms.toFixed(1).padStart(7)} ms  ${(total / 1e6 / (ms / 1000)).toFixed(0).padStart(4)} MB/s`,
	);
}
