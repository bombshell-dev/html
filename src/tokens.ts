// The test engine (build/tokens.wasm): tokenizes bytes and decodes its token records into html5lib's token shape.
// Tree construction (phase 2) gets its own wrapper; this one exists for the tokenizer suite and benchmarks.

export const TokenizerState = {
	Data: 0,
	RCDATA: 1,
	RAWTEXT: 2,
	ScriptData: 3,
	PLAINTEXT: 4,
	CDATA: 5,
} as const;

export type TokenizerState = (typeof TokenizerState)[keyof typeof TokenizerState];

export type Token =
	| ['DOCTYPE', string | null, string | null, string | null, boolean]
	| ['StartTag', string, Record<string, string>]
	| ['StartTag', string, Record<string, string>, true]
	| ['EndTag', string]
	| ['Comment', string]
	| ['Character', string]
	| ['ProcessingInstruction', string, string];

export interface ParseError {
	/** Engine error code; `errorNames[code - 1]` in src/errors.ts is its spec name. */
	code: number;
	/** Byte offset into the input. */
	offset: number;
}

export interface TokenizeResult {
	tokens: Token[];
	errors: ParseError[];
	/** Atom ids of each StartTag/EndTag token's name, in token order (0 for names outside the atom table). */
	atoms: number[];
}

interface Exports {
	memory: WebAssembly.Memory;
	inbuf(cap: number): number;
	scratch(): number;
	tokenize(len: number, state: number, lastLen: number): number;
	out(): number;
	outLen(): number;
	errors(): number;
	errorCount(): number;
	atom(p: number, n: number): number;
	atomText(id: number): number;
	atomLen(id: number): number;
}

const Kind = {
	EOF: 0,
	Character: 1,
	StartTag: 2,
	EndTag: 3,
	Comment: 4,
	Doctype: 5,
	ProcessingInstruction: 6,
} as const;

export interface TokenizeOptions {
	state?: TokenizerState;
	/** The last start tag's (lowercase) name, for the appropriate end tag check. */
	lastStartTag?: string;
}

/** The engine wrote a token record this wrapper does not know: the wrapper and build/tokens.wasm disagree. */
export class TokenStreamError extends Error {
	readonly record: number;
	readonly word: number;

	constructor(record: number, word: number) {
		super(`tokens.wasm: unknown record ${record} at word ${word}`);
		this.record = record;
		this.word = word;
	}
}

/** One instance of the test engine. Not reentrant: each call reuses the instance's memory. */
export class Tokenizer {
	readonly #exports: Exports;
	readonly #decode: (bytes: Uint8Array) => string;

	constructor(module: WebAssembly.Module, decode: (bytes: Uint8Array) => string = utf8Decoder()) {
		this.#exports = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
		this.#decode = decode;
	}

	/** Tokenizes UTF-8 (or, for tests of lone surrogates, WTF-8) bytes. */
	tokenize(input: Uint8Array, options: TokenizeOptions = {}): TokenizeResult {
		const x = this.#exports;
		const base = x.inbuf(input.length);
		new Uint8Array(x.memory.buffer, base, input.length).set(input);
		let lastLen = -1;
		if (options.lastStartTag !== undefined) {
			const tag = new TextEncoder().encode(options.lastStartTag);
			new Uint8Array(x.memory.buffer, x.scratch(), tag.length).set(tag);
			lastLen = tag.length;
		}
		x.tokenize(input.length, options.state ?? TokenizerState.Data, lastLen);
		return this.#read(base);
	}

	/** Tokenizes without decoding the result, for benchmarks; returns the token record bytes. */
	run(input: Uint8Array): number {
		const x = this.#exports;
		const base = x.inbuf(input.length);
		new Uint8Array(x.memory.buffer, base, input.length).set(input);
		x.tokenize(input.length, TokenizerState.Data, -1);
		return x.outLen();
	}

	/** The atom id of a lowercase name, or 0. */
	atom(name: string): number {
		const x = this.#exports;
		const bytes = new TextEncoder().encode(name);
		const p = x.inbuf(bytes.length);
		new Uint8Array(x.memory.buffer, p, bytes.length).set(bytes);
		return x.atom(p, bytes.length);
	}

	/** The name stored for an atom id. */
	atomName(id: number): string {
		const x = this.#exports;
		return this.#decode(new Uint8Array(x.memory.buffer, x.atomText(id), x.atomLen(id)));
	}

	#read(base: number): TokenizeResult {
		const x = this.#exports;
		const mem = new Uint8Array(x.memory.buffer);
		const words = new Int32Array(x.memory.buffer, x.out(), x.outLen() >> 2);
		const str = (off: number, len: number): string =>
			this.#decode(mem.subarray(base + off, base + off + len));
		const opt = (off: number, len: number): string | null => (len < 0 ? null : str(off, len));
		const tokens: Token[] = [];
		const atoms: number[] = [];
		const w = (i: number): number => words[i] ?? 0;
		let i = 0;
		while (i < words.length) {
			const kind = w(i);
			if (kind === Kind.EOF) break;
			if (kind === Kind.Character) {
				tokens.push(['Character', str(w(i + 1), w(i + 2))]);
				i += 3;
			} else if (kind === Kind.StartTag) {
				const attrs: Record<string, string> = {};
				const n = w(i + 5);
				for (let a = 0; a < n; a++) {
					const r = i + 6 + a * 5;
					attrs[str(w(r + 1), w(r + 2))] = str(w(r + 3), w(r + 4));
				}
				const name = str(w(i + 1), w(i + 2));
				tokens.push(w(i + 4) ? ['StartTag', name, attrs, true] : ['StartTag', name, attrs]);
				atoms.push(w(i + 3));
				i += 6 + n * 5;
			} else if (kind === Kind.EndTag) {
				tokens.push(['EndTag', str(w(i + 1), w(i + 2))]);
				atoms.push(w(i + 3));
				i += 4;
			} else if (kind === Kind.Comment) {
				tokens.push(['Comment', str(w(i + 1), w(i + 2))]);
				i += 3;
			} else if (kind === Kind.Doctype) {
				tokens.push([
					'DOCTYPE',
					opt(w(i + 1), w(i + 2)),
					opt(w(i + 3), w(i + 4)),
					opt(w(i + 5), w(i + 6)),
					w(i + 7) === 0,
				]);
				i += 8;
			} else if (kind === Kind.ProcessingInstruction) {
				tokens.push(['ProcessingInstruction', str(w(i + 1), w(i + 2)), str(w(i + 3), w(i + 4))]);
				i += 5;
			} else {
				throw new TokenStreamError(kind, i);
			}
		}
		const errors: ParseError[] = [];
		const e = new Int32Array(x.memory.buffer, x.errors(), x.errorCount() * 2);
		for (let k = 0; k < e.length; k += 2) errors.push({ code: e[k] ?? 0, offset: e[k + 1] ?? 0 });
		return { tokens, errors, atoms };
	}
}

function utf8Decoder(): (bytes: Uint8Array) => string {
	const decoder = new TextDecoder();
	return (bytes) => decoder.decode(bytes);
}
