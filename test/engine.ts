// Fresh instances of build/html.wasm with the raw ABI (wit/html.wit), for tests that compare instances: different
// seeds, budgets, or an instance after a failed parse against a new one.
import { readFileSync } from 'node:fs';

export interface RawExports {
	memory: WebAssembly.Memory;
	inbuf(cap: number): number;
	parse(len: number, context: number, flags: number, maxNodes?: number, maxLog?: number): number;
	fastResult(): number;
	log(): number;
	logLen(): number;
	nodeCount(): number;
	textEnd(): number;
	scratch(): number;
	atom(p: number, n: number): number;
	seed(a: number, b: number, c: number, d: number): void;
}

export interface RawRun {
	status: number;
	ops: Int32Array;
	text: Uint8Array;
	nodeCount: number;
	fast: number;
}

const wasm = new WebAssembly.Module(
	readFileSync(new URL('../build/html.wasm', import.meta.url)),
);
const encoder = new TextEncoder();

export function rawEngine(seed?: Int32Array, module: WebAssembly.Module = wasm): RawExports {
	const x = new WebAssembly.Instance(module, {}).exports as unknown as RawExports;
	if (seed) x.seed(seed[0]!, seed[1]!, seed[2]!, seed[3]!);
	return x;
}

/** The parse() arguments for a context spec: "" for a document, a local name, or "svg x" / "math x". */
export function contextOf(x: RawExports, spec: string): [number, number] {
	if (spec === '') return [0, 0];
	const [a, b] = spec.split(' ');
	const name = (b ?? a ?? '').toLowerCase();
	const ns = b === undefined ? 0 : a === 'svg' ? 1 : 2;
	const bytes = encoder.encode(name);
	if (bytes.length > 32) return [-1, ns << 1];
	new Uint8Array(x.memory.buffer, x.scratch(), bytes.length).set(bytes);
	return [x.atom(x.scratch(), bytes.length) || -1, ns << 1];
}

export interface RawOptions {
	context?: string;
	flags?: number;
	maxNodes?: number;
	maxLog?: number;
}

export function rawParse(x: RawExports, input: string | Uint8Array, o: RawOptions = {}): RawRun {
	const bytes = typeof input === 'string' ? encoder.encode(input) : input;
	const base = x.inbuf(bytes.length);
	new Uint8Array(x.memory.buffer, base, bytes.length).set(bytes);
	const [context, flags] = contextOf(x, o.context ?? '');
	const status = x.parse(bytes.length, context, flags | (o.flags ?? 0), o.maxNodes ?? 0, o.maxLog ?? 0);
	const log = x.log();
	return {
		status,
		ops: new Int32Array(x.memory.buffer.slice(log, log + x.logLen())),
		text: new Uint8Array(x.memory.buffer.slice(base, x.textEnd())),
		nodeCount: x.nodeCount(),
		fast: x.fastResult(),
	};
}

export const sameRun = (a: RawRun, b: RawRun): boolean =>
	a.status === b.status &&
	a.nodeCount === b.nodeCount &&
	Buffer.from(a.ops.buffer).equals(Buffer.from(b.ops.buffer)) &&
	Buffer.from(a.text).equals(Buffer.from(b.text));
