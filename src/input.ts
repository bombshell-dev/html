/** Input every layer takes and returns synchronously: a string, UTF-8 bytes, or an iterable of either. */
export type SyncInput = string | Uint8Array | Iterable<string | Uint8Array>;
/** Input every layer takes and returns a promise for. */
export type AsyncInput = AsyncIterable<string | Uint8Array> | ReadableStream<string | Uint8Array>;
export type Input = SyncInput | AsyncInput;

/** Input that is not a string, bytes, an iterable or a stream, or a chunk that is not a string or bytes. */
export class InputError extends TypeError {
	/** What was received instead: `typeof`, or the constructor's name for an object. */
	readonly received: string;
	constructor(what: 'input' | 'chunk', received: string) {
		super(
			what === 'input'
				? `html input must be a string, a Uint8Array, an iterable or a stream, not ${received}`
				: `html input chunks must be strings or Uint8Arrays, not ${received}`,
		);
		this.received = received;
	}
}

/** What the engine parses: one string, or one buffer of UTF-8. */
type Gathered = string | Uint8Array;

const encoder = new TextEncoder();

// Gathers chunks in order. Consecutive strings join before encoding, so a surrogate pair split across two string
// chunks stays one character. A UTF-8 byte order mark is dropped when the input starts with bytes, as the spec's
// decoder does; a string's leading U+FEFF is text, and stays.
class Chunks {
	#parts: Gathered[] = [];
	#strings: string[] = [];
	#bytes = false;

	add(chunk: unknown): void {
		if (typeof chunk === 'string') {
			this.#strings.push(chunk);
			return;
		}
		if (!(chunk instanceof Uint8Array)) {
			throw new InputError('chunk', describe(chunk));
		}
		if (this.#parts.length === 0 && this.#strings.length === 0) this.#bytes = true;
		this.#flush();
		this.#parts.push(chunk);
	}

	done(): Gathered {
		this.#flush();
		const parts = this.#parts;
		if (parts.length === 0) return '';
		if (parts.length === 1) {
			const only = parts[0]!;
			return typeof only === 'string' ? only : withoutBom(only);
		}
		const encoded = parts.map((p) => (typeof p === 'string' ? encoder.encode(p) : p));
		let length = 0;
		for (const p of encoded) length += p.length;
		const out = new Uint8Array(length);
		let at = 0;
		for (const p of encoded) {
			out.set(p, at);
			at += p.length;
		}
		return this.#bytes ? withoutBom(out) : out;
	}

	#flush(): void {
		if (this.#strings.length === 0) return;
		this.#parts.push(this.#strings.join(''));
		this.#strings = [];
	}
}

const withoutBom = (bytes: Uint8Array): Uint8Array =>
	bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;

function describe(value: unknown): string {
	if (value === null) return 'null';
	if (typeof value === 'object') return value.constructor?.name ?? 'an object';
	return typeof value;
}

const isAsync = (input: object): input is AsyncInput =>
	Symbol.asyncIterator in input || 'getReader' in input;

function gather(input: SyncInput): Gathered {
	if (typeof input === 'string') return input;
	if (input instanceof Uint8Array) return withoutBom(input);
	if (input == null || typeof input[Symbol.iterator] !== 'function') {
		throw new InputError('input', describe(input));
	}
	const chunks = new Chunks();
	for (const chunk of input) chunks.add(chunk);
	return chunks.done();
}

async function gatherAsync(input: AsyncInput): Promise<Gathered> {
	const chunks = new Chunks();
	if (Symbol.asyncIterator in input) {
		for await (const chunk of input as AsyncIterable<string | Uint8Array>) chunks.add(chunk);
	} else {
		const reader = (input as ReadableStream<string | Uint8Array>).getReader();
		try {
			for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.add(r.value);
		} finally {
			reader.releaseLock();
		}
	}
	return chunks.done();
}

/**
 * Gathers input and hands it to parse: synchronously for strings, bytes and iterables, through a promise for async
 * iterables and streams. Phase 1 of streaming (docs/api-sketch.md): the engine parses once the input ends.
 */
export function withInput<T>(input: Input, parse: (gathered: Gathered) => T): T | Promise<T> {
	if (typeof input === 'string') return parse(input);
	if (input !== null && typeof input === 'object' && isAsync(input))
		return gatherAsync(input).then(parse);
	return parse(gather(input as SyncInput));
}
