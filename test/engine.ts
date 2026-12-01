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

const htmlWasm = readFileSync(new URL('../build/html.wasm', import.meta.url));
const wasm = new WebAssembly.Module(htmlWasm);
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
	html: string | Uint8Array;
	context?: string;
	flags?: number;
	maxNodes?: number;
	maxLog?: number;
}

export function rawParse(x: RawExports, o: RawOptions): RawRun {
	const bytes = typeof o.html === 'string' ? encoder.encode(o.html) : o.html;
	const base = x.inbuf(bytes.length);
	new Uint8Array(x.memory.buffer, base, bytes.length).set(bytes);
	const [context, flags] = contextOf(x, o.context ?? '');
	const status = x.parse(
		bytes.length,
		context,
		flags | (o.flags ?? 0),
		o.maxNodes ?? 0,
		o.maxLog ?? 0,
	);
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

function leb(n: number): number[] {
	const out: number[] = [];
	do {
		let b = n & 0x7f;
		n >>>= 7;
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return out;
}

function readLeb(b: Uint8Array, at: number): [number, number] {
	let n = 0;
	let shift = 0;
	for (;;) {
		const x = b[at++]!;
		n |= (x & 0x7f) << shift;
		shift += 7;
		if (!(x & 0x80)) return [n >>> 0, at];
	}
}

/** capMemory was given bytes without a memory section. */
export class NoMemoryError extends Error {
	constructor() {
		super('the module has no memory section');
	}
}

/** A module's bytes with its memory capped at `extra` pages past its initial size, so memory.grow fails. */
export function capMemory(bytes: Uint8Array, extra: number): Uint8Array<ArrayBuffer> {
	let at = 8;
	while (at < bytes.length) {
		const id = bytes[at]!;
		const [size, body] = readLeb(bytes, at + 1);
		if (id === 5) {
			const [, limits] = readLeb(bytes, body);
			const [initial] = readLeb(bytes, limits + 1);
			const section = [1, 1, ...leb(initial), ...leb(initial + extra)];
			return new Uint8Array([
				...bytes.subarray(0, at),
				5,
				...leb(section.length),
				...section,
				...bytes.subarray(body + size),
			]);
		}
		at = body + size;
	}
	throw new NoMemoryError();
}

const capped = new Map<number, WebAssembly.Module>();
export function cappedModule(extra: number): WebAssembly.Module {
	let m = capped.get(extra);
	if (!m) {
		m = new WebAssembly.Module(capMemory(htmlWasm, extra));
		capped.set(extra, m);
	}
	return m;
}
