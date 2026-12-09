import { wasmBytes } from './wasm.ts';

// The WebAssembly API's types live in the DOM lib, which a consumer type-checking this source for Node may not load.
declare const WebAssembly: {
	Module: new (bytes: Uint8Array<ArrayBuffer>) => object;
	Instance: new (module: object, imports: object) => { readonly exports: unknown };
};

interface Exports {
	memory: { readonly buffer: ArrayBuffer };
	inbuf(cap: number): number;
	parse(len: number, context: number, flags: number, maxNodes: number, maxLog: number): number;
	log(): number;
	logLen(): number;
	nodeCount(): number;
	locs(): number;
	textEnd(): number;
	errors(): number;
	errorCount(): number;
	scratch(): number;
	atom(p: number, n: number): number;
	atomText(id: number): number;
	atomLen(id: number): number;
	seed(a: number, b: number, c: number, d: number): void;
}

export const Namespace = {
	HTML: 'http://www.w3.org/1999/xhtml',
	SVG: 'http://www.w3.org/2000/svg',
	MathML: 'http://www.w3.org/1998/Math/MathML',
	XLink: 'http://www.w3.org/1999/xlink',
	XML: 'http://www.w3.org/XML/1998/namespace',
	XMLNS: 'http://www.w3.org/2000/xmlns/',
} as const;
export type ElementNamespace =
	| typeof Namespace.HTML
	| typeof Namespace.SVG
	| typeof Namespace.MathML;
export type AttributeNamespace =
	| typeof Namespace.XLink
	| typeof Namespace.XML
	| typeof Namespace.XMLNS;
export type QuirksMode = 'no-quirks' | 'limited-quirks' | 'quirks';

/** The element a fragment is parsed in, as for `innerHTML`. */
export interface FragmentContext {
	/** The element's local name, e.g. `td` or `foreignObject`. */
	name: string;
	namespace?: ElementNamespace;
	/** A MathML `annotation-xml` whose `encoding` is `text/html` or `application/xhtml+xml`. */
	htmlIntegrationPoint?: boolean;
	/** The element is, or is inside, a `form`. */
	inForm?: boolean;
	/** The context document's mode. */
	quirksMode?: QuirksMode;
}

export interface ParseOptions {
	/** The scripting flag: `noscript` content is raw text when on. Defaults to off. */
	scripting?: boolean;
	/**
	 * Records where each node came from in the input: `location` on the plain tree's nodes, `setLocation` on a sink.
	 * Defaults to off.
	 */
	locations?: boolean;
	/**
	 * Stops a parse that builds more than this, with a LimitError. Unlimited by default. The spec makes some input
	 * build a tree quadratic in its size (`<p><i id=N>x</p>` repeated n times builds about n²/2 elements), so a host
	 * parsing untrusted input sets these. A parse that stays within them gives the same log as an unlimited one.
	 */
	limits?: ParseLimits;
}

/** What the engine takes beyond the public options. The public layers decide context by the function called. */
export interface EngineOptions extends ParseOptions {
	/** Parse a fragment in this context element instead of a document. */
	context?: string | FragmentContext;
	/**
	 * Try the fragment fast path first (docs/decisions.md), which gives the same log on the input it accepts. Off
	 * forces the full tree builder, for testing. Defaults to on.
	 */
	fastPath?: boolean;
}

export interface ParseLimits {
	/** The most nodes the log may create, not counting the root. */
	nodes?: number;
	/**
	 * The most bytes the op log may hold. A parse with `locations` writes more of it: text it changes (character
	 * references, CRs, NULs) takes a record for each change.
	 */
	logBytes?: number;
}

/** The engine's output: an op log (docs/op-log.md) and the UTF-8 bytes its strings point into. */
export interface OpLog {
	readonly ops: Int32Array;
	readonly text: Uint8Array;
	/** Nodes the log creates, counting the root (id 0). */
	readonly nodeCount: number;
	readonly fragment: boolean;
	/** With `ParseOptions.locations`: four words per node id, as byte offsets into `text` (docs/op-log.md). */
	readonly locations?: Int32Array;
}

/**
 * A range of the input, in UTF-16 code units: `input.slice(start, end)`. UTF-8 input counts in its decoded text,
 * after any byte order mark.
 */
export interface SourceSpan {
	start: number;
	end: number;
}

/**
 * Where an element came from: its start tag, and the end tag that closed it, if one did. It ends with that end tag,
 * where the token that closed it starts, or at the end of the input.
 */
export interface ElementLocation extends SourceSpan {
	startTag: SourceSpan;
	endTag?: SourceSpan;
}

export interface Attribute {
	/** The qualified name, e.g. `href` or `xlink:href`. */
	readonly name: string;
	readonly namespace: AttributeNamespace | null;
	readonly prefix: string | null;
	readonly localName: string;
	readonly value: string;
}

/** What replay drives. N is the host's node type. */
export interface TreeSink<N> {
	/** The root, node 0: a document, or the fragment a fragment parse fills. */
	createRoot(fragment: boolean): N;
	createElement(
		localName: string,
		namespace: ElementNamespace,
		attributes: readonly Attribute[],
	): N;
	createText(data: string): N;
	createComment(data: string): N;
	createDoctype(name: string, publicId: string, systemId: string): N;
	createProcessingInstruction(target: string, data: string): N;
	/** The contents fragment of a `template` element just created. */
	templateContents(template: N): N;
	/** Inserts a detached child before ref, or as the last child when ref is null. */
	insert(parent: N, child: N, ref: N | null): void;
	/** Detaches child from its parent. */
	remove(child: N): void;
	/** Moves every child of from, in order, to the end of to. */
	moveChildren(from: N, to: N): void;
	appendText(text: N, data: string): void;
	/** Adds attributes (none already present) to an html or body element. */
	addAttributes(element: N, attributes: readonly Attribute[]): void;
	setQuirksMode(mode: QuirksMode): void;
	/**
	 * With `ParseOptions.locations`, called after each node is created and before it is inserted. An element gets an
	 * ElementLocation. A node the algorithm made without a token (an implied `html`, `head`, `body` or `tbody`, a
	 * template's contents) gets no call. A copy of an element (the adoption agency algorithm, or reopening a
	 * formatting element) starts at the element it copies.
	 */
	setLocation?(node: N, location: SourceSpan | ElementLocation): void;
}

const Op = {
	Element: 1,
	Text: 2,
	Comment: 3,
	Doctype: 4,
	ProcessingInstruction: 5,
	Content: 6,
	Insert: 7,
	Remove: 8,
	MoveChildren: 9,
	AppendText: 10,
	AddAttributes: 11,
	Quirks: 12,
} as const;

const FLAG = {
	scripting: 1,
	nsShift: 1,
	htmlIntegrationPoint: 8,
	inForm: 16,
	quirksShift: 5,
	full: 128,
	locations: 256,
} as const;
const NS_CODE = { [Namespace.HTML]: 0, [Namespace.SVG]: 1, [Namespace.MathML]: 2 } as const;
const ELEMENT_NS: readonly ElementNamespace[] = [Namespace.HTML, Namespace.SVG, Namespace.MathML];
const ATTR_NS: readonly (AttributeNamespace | null)[] = [
	null,
	Namespace.XLink,
	Namespace.XML,
	Namespace.XMLNS,
];
const QUIRKS: readonly QuirksMode[] = ['no-quirks', 'limited-quirks', 'quirks'];

/** The op log held an op code the replayer does not know. */
export class OpLogError extends Error {
	readonly op: number;
	readonly at: number;
	constructor(op: number, at: number) {
		super(`unknown op ${op} at word ${at}`);
		this.op = op;
		this.at = at;
	}
}

/**
 * The engine could not get the memory a parse needs. `input`: the input is too large to hold. `memory`: the input or
 * the tree it builds needs more memory than the engine can grow to (2 GiB, or less where the host limits it).
 */
export class ResourceError extends Error {
	readonly reason: 'input' | 'memory';
	constructor(reason: 'input' | 'memory') {
		super(reason === 'input' ? 'input too large to parse' : 'out of memory while parsing');
		this.reason = reason;
	}
}

/** A parse built more than `ParseOptions.limits` allows. */
export class LimitError extends Error {
	readonly limit: keyof ParseLimits;
	readonly max: number;
	constructor(limit: keyof ParseLimits, max: number) {
		super(`parse exceeded its limit of ${max} ${limit === 'nodes' ? 'nodes' : 'log bytes'}`);
		this.limit = limit;
		this.max = max;
	}
}

const MAX_I32 = 0x7fffffff;

/** A `ParseOptions.limits` value is not an integer from 1 to 2^31 - 1. */
export class InvalidLimitError extends RangeError {
	readonly limit: keyof ParseLimits;
	readonly value: number;
	constructor(limit: keyof ParseLimits, value: number) {
		super(`limits.${limit} must be an integer from 1 to ${MAX_I32}, not ${value}`);
		this.limit = limit;
		this.value = value;
	}
}

// parse()'s statuses (wit/html.wit).
const Status = { ok: 0, memory: 1, nodes: 2, log: 3, input: 4 } as const;

let engine: Exports | undefined;
const atomNames: string[] = [];
const ASCII = /^[^\u0080-\uffff]*$/;
const encoder = new TextEncoder();
// ignoreBOM keeps a U+FEFF at the start of a string, which is ordinary text everywhere but the start of a stream.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const strictDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });

function instance(): Exports {
	if (engine === undefined) {
		engine = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes()), {})
			.exports as unknown as Exports;
		// Keys the engine's hash tables so input cannot be crafted to collide in them. The output never depends on it.
		const key = crypto.getRandomValues(new Int32Array(4));
		engine.seed(key[0]!, key[1]!, key[2]!, key[3]!);
	}
	return engine;
}

function atomName(x: Exports, id: number): string {
	let name = atomNames[id];
	if (name === undefined) {
		name = decoder.decode(new Uint8Array(x.memory.buffer, x.atomText(id), x.atomLen(id)));
		atomNames[id] = name;
	}
	return name;
}

// The last context name and its atom, so a host that parses many fragments in one context element looks it up once.
let contextName: string | undefined;
let contextAtomId = -1;

function contextAtom(x: Exports, name: string): number {
	if (name === contextName) return contextAtomId;
	const bytes = encoder.encode(name.toLowerCase());
	let atom = -1;
	if (bytes.length <= 32) {
		new Uint8Array(x.memory.buffer, x.scratch(), bytes.length).set(bytes);
		atom = x.atom(x.scratch(), bytes.length) || -1;
	}
	contextName = name;
	contextAtomId = atom;
	return atom;
}

function contextFlags(c: FragmentContext): number {
	let flags = NS_CODE[c.namespace ?? Namespace.HTML] << FLAG.nsShift;
	if (c.htmlIntegrationPoint) flags |= FLAG.htmlIntegrationPoint;
	if (c.inForm) flags |= FLAG.inForm;
	flags |= QUIRKS.indexOf(c.quirksMode ?? 'no-quirks') << FLAG.quirksShift;
	return flags;
}

/**
 * Parses an HTML document, or a fragment when `options.context` is set, into an op log. The engine compiles on the
 * first call.
 */
export function parse(html: string, options: EngineOptions = {}): OpLog {
	const x = instance();
	// V8's UTF-8 encoder runs near 1 GB/s even on one-byte strings, while Buffer's latin1 write is a memcpy, and
	// ASCII is the same bytes in both.
	if (typeof Buffer === 'function' && ASCII.test(html)) {
		const base = reserve(x, html.length);
		latin1View(x).write(html, base, 'latin1');
		return run(html.length, options);
	}
	const cap = html.length * 3;
	const base = reserve(x, cap);
	const { written } = encoder.encodeInto(html, memoryView(x).subarray(base, base + cap));
	return run(written, options);
}

/** Like parse, for input that is already UTF-8. */
export function parseBytes(html: Uint8Array, options: EngineOptions = {}): OpLog {
	const x = instance();
	const base = reserve(x, html.length);
	memoryView(x).set(html, base);
	return run(html.length, options);
}

// The engine's memory as bytes, and as a Buffer for latin1 writes. Growing the memory detaches both, which empties
// them, so each use checks.
let memoryBytes = new Uint8Array(0);
let memoryBuffer: Buffer | undefined;

function memoryView(x: Exports): Uint8Array {
	if (memoryBytes.length === 0) {
		memoryBytes = new Uint8Array(x.memory.buffer);
		memoryBuffer = undefined;
	}
	return memoryBytes;
}

function latin1View(x: Exports): Buffer {
	const bytes = memoryView(x);
	memoryBuffer ??= Buffer.from(bytes.buffer);
	return memoryBuffer;
}

// A limit as the engine takes it: 0 for none.
function limitArg(name: keyof ParseLimits, limits: ParseLimits | undefined): number {
	const max = limits?.[name];
	if (max === undefined) return 0;
	if (!Number.isInteger(max) || max < 1 || max > MAX_I32) throw new InvalidLimitError(name, max);
	return max;
}

// The input buffer's address, as the last reserve returned it.
let inputBase = 0;

// The input buffer's address for cap bytes. The engine returns 0 when it cannot hold them.
function reserve(x: Exports, cap: number): number {
	const base = cap > MAX_I32 ? 0 : x.inbuf(cap);
	if (base === 0) throw new ResourceError('input');
	inputBase = base;
	return base;
}

// Parses the len bytes already written at the input buffer.
function run(len: number, options: EngineOptions): OpLog {
	const x = instance();
	const base = inputBase;
	let context = 0;
	let flags = 0;
	const c = options.context;
	if (typeof c === 'string') context = contextAtom(x, c);
	else if (c !== undefined) {
		context = contextAtom(x, c.name);
		flags = contextFlags(c);
	}
	if (options.scripting) flags |= FLAG.scripting;
	if (options.locations) flags |= FLAG.locations;
	if (options.fastPath === false) flags |= FLAG.full;
	const nodes = limitArg('nodes', options.limits);
	const logBytes = limitArg('logBytes', options.limits);
	const status = x.parse(len, context, flags, nodes, logBytes);
	if (status === Status.nodes) throw new LimitError('nodes', nodes);
	if (status === Status.log) throw new LimitError('logBytes', logBytes);
	if (status === Status.memory) throw new ResourceError('memory');
	if (status !== Status.ok) throw new ResourceError('input');
	// One copy holds the log and then the text, since each buffer a parse allocates costs more than its bytes.
	const log = x.log();
	const logLen = x.logLen();
	const textLen = x.textEnd() - base;
	const out = new Uint8Array(logLen + textLen);
	const memory = memoryView(x);
	out.set(memory.subarray(log, log + logLen));
	out.set(memory.subarray(base, base + textLen), logLen);
	const nodeCount = x.nodeCount();
	const result: OpLog = {
		ops: new Int32Array(out.buffer, 0, logLen >> 2),
		text: out.subarray(logLen),
		nodeCount,
		fragment: options.context !== undefined,
	};
	if (!options.locations) return result;
	const at = x.locs();
	return { ...result, locations: new Int32Array(memory.buffer.slice(at, at + nodeCount * 16)) };
}

/**
 * Block size for the byte to UTF-16 offset table, as a shift. A string's offset is a byte offset, so the host
 * decodes the whole text once and slices it, which needs each offset in code units. The table holds the unit count
 * at the start of every block, shifted left once, with the low bit set when the block has a non-ASCII byte.
 */
const BLOCK_SHIFT = 5;
const BLOCK = 1 << BLOCK_SHIFT;

// The start of the first block that holds a non-ASCII byte, or the length when there is none.
function asciiBlocks(bytes: Uint8Array): number {
	const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);
	const full = bytes.length >> BLOCK_SHIFT;
	for (let k = 0; k < full; k++) {
		const w = k * (BLOCK / 4);
		if (
			(words[w]! |
				words[w + 1]! |
				words[w + 2]! |
				words[w + 3]! |
				words[w + 4]! |
				words[w + 5]! |
				words[w + 6]! |
				words[w + 7]!) &
			0x80808080
		)
			return k << BLOCK_SHIFT;
	}
	for (let j = full << BLOCK_SHIFT; j < bytes.length; j++)
		if (bytes[j]! & 0x80) return full << BLOCK_SHIFT;
	return bytes.length;
}

function unitTable(bytes: Uint8Array): Int32Array {
	const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);
	const full = bytes.length >> BLOCK_SHIFT;
	const table = new Int32Array(full + 1);
	let units = 0;
	for (let k = 0; k < full; k++) {
		const w = k * (BLOCK / 4);
		const high =
			(words[w]! |
				words[w + 1]! |
				words[w + 2]! |
				words[w + 3]! |
				words[w + 4]! |
				words[w + 5]! |
				words[w + 6]! |
				words[w + 7]!) &
			0x80808080;
		if (high === 0) {
			table[k] = units << 1;
			units += BLOCK;
		} else {
			table[k] = (units << 1) | 1;
			for (let j = k << BLOCK_SHIFT, end = j + BLOCK; j < end; j++) units += unitsOf(bytes[j]!);
		}
	}
	table[full] = (units << 1) | 1;
	return table;
}

// The code units a byte adds to valid UTF-8: its lead byte decides, a continuation adds none.
const unitsOf = (b: number): number => (b < 0x80 ? 1 : b >= 0xf0 ? 2 : b >= 0xc0 ? 1 : 0);

/**
 * The location records with each byte offset into `bytes` as a UTF-16 offset. Offsets up to `ascii` are the same in
 * both; past it, the units between each offset and the next, sorted, add up. Every offset is at a character boundary,
 * so decoding the bytes between two on their own counts what decoding the whole input would, invalid UTF-8 included.
 */
function unitLocations(
	locations: Int32Array,
	{ bytes, ascii }: { bytes: Uint8Array; ascii: number },
): Int32Array {
	const past: number[] = [];
	for (const off of locations) if (off > ascii) past.push(off);
	if (past.length === 0) return locations;
	past.sort((a, b) => a - b);
	const units = new Map<number, number>();
	const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
	let at = ascii;
	let count = ascii;
	for (const off of past) {
		if (off === at) continue;
		count += decoder.decode(bytes.subarray(at, off)).length;
		at = off;
		units.set(off, count);
	}
	return locations.map((off) => (off > ascii ? units.get(off)! : off));
}

/** Applies an op log to a sink. Returns the nodes by id; node 0 is the root. */
export function replay<N>(log: OpLog, sink: TreeSink<N>): N[] {
	const x = instance();
	const { ops } = log;
	let bytes = log.text;
	if (bytes.byteOffset & 3) bytes = bytes.slice();
	// Decoded once, in two parts split at the first block with a non-ASCII byte: the ASCII head, which strings slice
	// by byte offset and which stays a one-byte string, and the rest, which they slice through the table. ASCII input
	// usually has non-ASCII bytes only in the arena, after it. Text that is not valid UTF-8 falls back to decoding
	// each string.
	let split = bytes.length;
	let ascii = '';
	let rest = bytes;
	let tail = '';
	let table: Int32Array | null = null;
	let whole = true;
	try {
		split = asciiBlocks(bytes);
		ascii = strictDecoder.decode(bytes.subarray(0, split));
		if (split < bytes.length) {
			rest = bytes.subarray(split);
			tail = strictDecoder.decode(rest);
			table = unitTable(rest);
		}
	} catch {
		whole = false;
	}
	// The table lookup is written out twice rather than called, so a string in the tail costs no more calls than
	// one decoded whole.
	const str = (off: number, len: number): string => {
		if (len <= 0) return '';
		if (!whole) return decoder.decode(bytes.subarray(off, off + len));
		const end = off + len;
		if (end <= split) return ascii.substring(off, end);
		const b = end - split;
		const eb = table![b >> BLOCK_SHIFT]!;
		let ub = eb >> 1;
		if (eb & 1) for (let j = b & ~(BLOCK - 1); j < b; j++) ub += unitsOf(rest[j]!);
		else ub += b & (BLOCK - 1);
		if (off < split) return ascii.substring(off) + tail.substring(0, ub);
		const a = off - split;
		const ea = table![a >> BLOCK_SHIFT]!;
		let ua = ea >> 1;
		if (ea & 1) for (let j = a & ~(BLOCK - 1); j < a; j++) ua += unitsOf(rest[j]!);
		else ua += a & (BLOCK - 1);
		return tail.substring(ua, ub);
	};
	const nodes: N[] = [sink.createRoot(log.fragment)];
	let next = 1;
	const locations = log.locations && unitLocations(log.locations, { bytes, ascii: split });
	const span = (start: number, end: number): SourceSpan => ({ start, end });
	const locate = (n: N, id: number): void => {
		const r = id * 4;
		const start = locations![r]!;
		if (start < 0) return;
		const end = locations![r + 1]!;
		const tagEnd = locations![r + 2]!;
		if (tagEnd < 0) {
			sink.setLocation!(n, span(start, end));
			return;
		}
		const endTag = locations![r + 3]!;
		const location: ElementLocation = { start, end, startTag: span(start, tagEnd) };
		if (endTag >= 0) location.endTag = span(endTag, end);
		sink.setLocation!(n, location);
	};
	const attrs = (at: number, n: number): Attribute[] => {
		const list: Attribute[] = [];
		for (let k = 0; k < n; k++) {
			const r = at + k * 5;
			const a = ops[r]!;
			const id = a & 0xffff;
			const name = id ? atomName(x, id) : str(ops[r + 1]!, ops[r + 2]!);
			const value = str(ops[r + 3]!, ops[r + 4]!);
			const ns = a >>> 16;
			if (ns === 0) {
				list.push({ name, namespace: null, prefix: null, localName: name, value });
				continue;
			}
			const namespace = ATTR_NS[ns] ?? null;
			const colon = namespace ? name.indexOf(':') : -1;
			list.push({
				name,
				namespace,
				prefix: colon < 0 ? null : name.slice(0, colon),
				localName: colon < 0 ? name : name.slice(colon + 1),
				value,
			});
		}
		return list;
	};
	const created = (n: N, parent: number): void => {
		if (locations && sink.setLocation) locate(n, next);
		nodes[next++] = n;
		if (parent >= 0) sink.insert(nodes[parent] as N, n, null);
	};
	const end = ops.length;
	let i = 0;
	while (i < end) {
		const head = ops[i]!;
		const code = head & 0xff;
		if (code === Op.Element) {
			const atom = ops[i + 2]!;
			const n = ops[i + 5]!;
			const name = atom ? atomName(x, atom) : str(ops[i + 3]!, ops[i + 4]!);
			const ns = ELEMENT_NS[head >>> 8] ?? Namespace.HTML;
			created(sink.createElement(name, ns, attrs(i + 6, n)), ops[i + 1]!);
			i += 6 + n * 5;
		} else if (code === Op.Text) {
			created(sink.createText(str(ops[i + 2]!, ops[i + 3]!)), ops[i + 1]!);
			i += 4;
		} else if (code === Op.Comment) {
			created(sink.createComment(str(ops[i + 2]!, ops[i + 3]!)), ops[i + 1]!);
			i += 4;
		} else if (code === Op.Insert) {
			const ref = ops[i + 3]!;
			sink.insert(
				nodes[ops[i + 1]!] as N,
				nodes[ops[i + 2]!] as N,
				ref < 0 ? null : (nodes[ref] as N),
			);
			i += 4;
		} else if (code === Op.AppendText) {
			sink.appendText(nodes[ops[i + 1]!] as N, str(ops[i + 2]!, ops[i + 3]!));
			i += 4;
		} else if (code === Op.Content) {
			nodes[next++] = sink.templateContents(nodes[ops[i + 1]!] as N);
			i += 2;
		} else if (code === Op.Remove) {
			sink.remove(nodes[ops[i + 1]!] as N);
			i += 2;
		} else if (code === Op.MoveChildren) {
			sink.moveChildren(nodes[ops[i + 1]!] as N, nodes[ops[i + 2]!] as N);
			i += 3;
		} else if (code === Op.Doctype) {
			created(
				sink.createDoctype(
					str(ops[i + 2]!, ops[i + 3]!),
					str(ops[i + 4]!, ops[i + 5]!),
					str(ops[i + 6]!, ops[i + 7]!),
				),
				ops[i + 1]!,
			);
			i += 8;
		} else if (code === Op.ProcessingInstruction) {
			created(
				sink.createProcessingInstruction(
					str(ops[i + 2]!, ops[i + 3]!),
					str(ops[i + 4]!, ops[i + 5]!),
				),
				ops[i + 1]!,
			);
			i += 6;
		} else if (code === Op.AddAttributes) {
			const n = ops[i + 3]!;
			sink.addAttributes(nodes[ops[i + 1]!] as N, attrs(i + 4, n));
			i += 4 + n * 5;
		} else if (code === Op.Quirks) {
			sink.setQuirksMode(QUIRKS[ops[i + 1]!] ?? 'quirks');
			i += 2;
		} else {
			throw new OpLogError(code, i);
		}
	}
	return nodes;
}

/** Parses input that the public layers have gathered into one string or one UTF-8 buffer. */
export function parseInput(input: string | Uint8Array, options: EngineOptions): OpLog {
	return typeof input === 'string' ? parse(input, options) : parseBytes(input, options);
}
