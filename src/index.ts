import { wasmBytes } from './wasm.ts';

interface Exports {
	memory: WebAssembly.Memory;
	inbuf(cap: number): number;
	parse(len: number, context: number, flags: number): number;
	log(): number;
	logLen(): number;
	nodeCount(): number;
	textEnd(): number;
	errors(): number;
	errorCount(): number;
	scratch(): number;
	atom(p: number, n: number): number;
	atomText(id: number): number;
	atomLen(id: number): number;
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
	/** Parse a fragment in this context element instead of a document. */
	context?: string | FragmentContext;
	/** The scripting flag: `noscript` content is raw text when on. Defaults to off. */
	scripting?: boolean;
}

/** The engine's output: an op log (docs/op-log.md) and the UTF-8 bytes its strings point into. */
export interface OpLog {
	readonly ops: Int32Array;
	readonly text: Uint8Array;
	/** Nodes the log creates, counting the root (id 0). */
	readonly nodeCount: number;
	readonly fragment: boolean;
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

let engine: Exports | undefined;
const atomNames: string[] = [];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function instance(): Exports {
	engine ??= new WebAssembly.Instance(new WebAssembly.Module(wasmBytes()), {})
		.exports as unknown as Exports;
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

function contextArgs(x: Exports, context: string | FragmentContext): [number, number] {
	const c = typeof context === 'string' ? { name: context } : context;
	const bytes = encoder.encode(c.name.toLowerCase());
	let atom = -1;
	if (bytes.length <= 32) {
		new Uint8Array(x.memory.buffer, x.scratch(), bytes.length).set(bytes);
		atom = x.atom(x.scratch(), bytes.length) || -1;
	}
	let flags = NS_CODE[c.namespace ?? Namespace.HTML] << FLAG.nsShift;
	if (c.htmlIntegrationPoint) flags |= FLAG.htmlIntegrationPoint;
	if (c.inForm) flags |= FLAG.inForm;
	flags |= QUIRKS.indexOf(c.quirksMode ?? 'no-quirks') << FLAG.quirksShift;
	return [atom, flags];
}

/**
 * Parses an HTML document, or a fragment when `options.context` is set, into an op log. The engine compiles on the
 * first call.
 */
export function parse(html: string, options: ParseOptions = {}): OpLog {
	const x = instance();
	const cap = html.length * 3;
	const base = x.inbuf(cap);
	const { written } = encoder.encodeInto(html, new Uint8Array(x.memory.buffer, base, cap));
	return run(written, options);
}

/** Like parse, for input that is already UTF-8. */
export function parseBytes(html: Uint8Array, options: ParseOptions = {}): OpLog {
	const x = instance();
	const base = x.inbuf(html.length);
	new Uint8Array(x.memory.buffer, base, html.length).set(html);
	return run(html.length, options);
}

// Parses the len bytes already written at the input buffer.
function run(len: number, options: ParseOptions): OpLog {
	const x = instance();
	const base = x.inbuf(len);
	let context = 0;
	let flags = 0;
	if (options.context !== undefined) [context, flags] = contextArgs(x, options.context);
	if (options.scripting) flags |= FLAG.scripting;
	x.parse(len, context, flags);
	const log = x.log();
	return {
		ops: new Int32Array(x.memory.buffer.slice(log, log + x.logLen())),
		text: new Uint8Array(x.memory.buffer.slice(base, x.textEnd())),
		nodeCount: x.nodeCount(),
		fragment: options.context !== undefined,
	};
}

/** Applies an op log to a sink. Returns the nodes by id; node 0 is the root. */
export function replay<N>(log: OpLog, sink: TreeSink<N>): N[] {
	const x = instance();
	const { ops, text } = log;
	const str = (off: number, len: number): string =>
		len <= 0 ? '' : decoder.decode(text.subarray(off, off + len));
	const word = (i: number): number => ops[i] ?? 0;
	const nodes: N[] = [sink.createRoot(log.fragment)];
	let next = 1;
	const node = (id: number): N => nodes[id] as N;
	const attrs = (at: number, n: number): Attribute[] => {
		const list: Attribute[] = [];
		for (let k = 0; k < n; k++) {
			const r = at + k * 5;
			const a = word(r);
			const id = a & 0xffff;
			const name = id ? atomName(x, id) : str(word(r + 1), word(r + 2));
			const namespace = ATTR_NS[a >>> 16] ?? null;
			const colon = namespace ? name.indexOf(':') : -1;
			list.push({
				name,
				namespace,
				prefix: colon < 0 ? null : name.slice(0, colon),
				localName: colon < 0 ? name : name.slice(colon + 1),
				value: str(word(r + 3), word(r + 4)),
			});
		}
		return list;
	};
	const created = (n: N, parent: number): void => {
		nodes[next++] = n;
		if (parent >= 0) sink.insert(node(parent), n, null);
	};
	let i = 0;
	while (i < ops.length) {
		const head = word(i);
		const code = head & 0xff;
		if (code === Op.Element) {
			const atom = word(i + 2);
			const n = word(i + 5);
			const name = atom ? atomName(x, atom) : str(word(i + 3), word(i + 4));
			const ns = ELEMENT_NS[head >>> 8] ?? Namespace.HTML;
			created(sink.createElement(name, ns, attrs(i + 6, n)), word(i + 1));
			i += 6 + n * 5;
		} else if (code === Op.Text) {
			created(sink.createText(str(word(i + 2), word(i + 3))), word(i + 1));
			i += 4;
		} else if (code === Op.Comment) {
			created(sink.createComment(str(word(i + 2), word(i + 3))), word(i + 1));
			i += 4;
		} else if (code === Op.Insert) {
			const ref = word(i + 3);
			sink.insert(node(word(i + 1)), node(word(i + 2)), ref < 0 ? null : node(ref));
			i += 4;
		} else if (code === Op.AppendText) {
			sink.appendText(node(word(i + 1)), str(word(i + 2), word(i + 3)));
			i += 4;
		} else if (code === Op.Content) {
			nodes[next++] = sink.templateContents(node(word(i + 1)));
			i += 2;
		} else if (code === Op.Remove) {
			sink.remove(node(word(i + 1)));
			i += 2;
		} else if (code === Op.MoveChildren) {
			sink.moveChildren(node(word(i + 1)), node(word(i + 2)));
			i += 3;
		} else if (code === Op.Doctype) {
			created(
				sink.createDoctype(
					str(word(i + 2), word(i + 3)),
					str(word(i + 4), word(i + 5)),
					str(word(i + 6), word(i + 7)),
				),
				word(i + 1),
			);
			i += 8;
		} else if (code === Op.ProcessingInstruction) {
			created(
				sink.createProcessingInstruction(
					str(word(i + 2), word(i + 3)),
					str(word(i + 4), word(i + 5)),
				),
				word(i + 1),
			);
			i += 6;
		} else if (code === Op.AddAttributes) {
			const n = word(i + 3);
			sink.addAttributes(node(word(i + 1)), attrs(i + 4, n));
			i += 4 + n * 5;
		} else if (code === Op.Quirks) {
			sink.setQuirksMode(QUIRKS[word(i + 1)] ?? 'quirks');
			i += 2;
		} else {
			throw new OpLogError(code, i);
		}
	}
	return nodes;
}
