// A sampling process for scripts/metrics.ts. It loads one subject, in its own process so two engines never share a
// heap, JIT state or anything else, and times workloads on request in its main thread's CPU time.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type {
	Attribute,
	ElementNamespace,
	OpLog,
	EngineOptions,
	TreeSink,
} from '../../src/engine.ts';
import type { DefaultTreeAdapterTypes } from 'parse5';
import type { EngineSubject, Prepared, Request, Sample, Workload, WorkerData } from './protocol.ts';

interface Html {
	parse(html: string, options?: EngineOptions): OpLog;
	replay<N>(log: OpLog, sink: TreeSink<N>): N[];
}

interface RawEngine {
	memory: WebAssembly.Memory;
	inbuf(cap: number): number;
	parse(len: number, context: number, flags: number, maxNodes: number, maxLog: number): number;
	scratch?(): number;
	atom?(p: number, n: number): number;
	fastResult?(): number;
}

const setup = await new Promise<WorkerData>((resolve) => process.once('message', resolve));
const { subject, bands, corpus } = setup;
const encoder = new TextEncoder();

const Kind = { root: 0, element: 1, text: 2, comment: 3, doctype: 4, pi: 5 } as const;
type Kind = (typeof Kind)[keyof typeof Kind];
const NO_ATTRIBUTES: readonly Attribute[] = [];

// The tree replay() builds for the e2e workloads. It is defined here, not borrowed from the tests, so the metric does
// not move when test helpers change.
class PlainNode {
	kind: Kind;
	name = '';
	data = '';
	attributes: readonly Attribute[] = NO_ATTRIBUTES;
	parent: PlainNode | null = null;
	children: PlainNode[] = [];
	content: PlainNode | null = null;
	constructor(kind: Kind) {
		this.kind = kind;
	}
}

function node(kind: Kind, { name = '', data = '' }: { name?: string; data?: string }): PlainNode {
	const n = new PlainNode(kind);
	n.name = name;
	n.data = data;
	return n;
}

class PlainSink implements TreeSink<PlainNode> {
	createRoot(): PlainNode {
		return new PlainNode(Kind.root);
	}
	createElement(
		name: string,
		namespace: ElementNamespace,
		attributes: readonly Attribute[],
	): PlainNode {
		const n = node(Kind.element, { name, data: namespace });
		n.attributes = attributes;
		return n;
	}
	createText(data: string): PlainNode {
		return node(Kind.text, { data });
	}
	createComment(data: string): PlainNode {
		return node(Kind.comment, { data });
	}
	createDoctype(name: string, publicId: string, systemId: string): PlainNode {
		return node(Kind.doctype, { name, data: `${publicId}\n${systemId}` });
	}
	createProcessingInstruction(target: string, data: string): PlainNode {
		return node(Kind.pi, { name: target, data });
	}
	templateContents(template: PlainNode): PlainNode {
		template.content = this.createRoot();
		return template.content;
	}
	insert(parent: PlainNode, child: PlainNode, ref: PlainNode | null): void {
		child.parent = parent;
		if (ref === null) parent.children.push(child);
		else parent.children.splice(parent.children.indexOf(ref), 0, child);
	}
	remove(child: PlainNode): void {
		const p = child.parent;
		if (p) p.children.splice(p.children.indexOf(child), 1);
		child.parent = null;
	}
	moveChildren(from: PlainNode, to: PlainNode): void {
		for (const c of from.children) {
			c.parent = to;
			to.children.push(c);
		}
		from.children = [];
	}
	appendText(text: PlainNode, data: string): void {
		text.data += data;
	}
	addAttributes(element: PlainNode, attributes: readonly Attribute[]): void {
		element.attributes = [...element.attributes, ...attributes];
	}
	setQuirksMode(): void {}
}

function serialize(n: PlainNode): string {
	const attrs = n.attributes.map((a) => ` ${a.name}=${JSON.stringify(a.value)}`).join('');
	const content = n.content ? `[${serialize(n.content)}]` : '';
	return `<${n.kind} ${n.name} ${JSON.stringify(n.data)}${attrs}>${content}${n.children.map(serialize).join('')}</>`;
}

const hash = (parts: readonly string[]): string =>
	createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);

const threadCpu = (): number => {
	const u = process.threadCpuUsage?.() ?? process.cpuUsage();
	return u.user + u.system;
};

// Keeps each pass's last result reachable so no work can be optimized away.
let sink: unknown;

type Pass = () => number;
interface Implementation {
	pass(w: Workload, inputs: string[]): Pass | null;
	fingerprint(w: Workload, inputs: string[]): Omit<Prepared[string], 'bytes'>;
}

async function engineImplementation(engine: EngineSubject): Promise<Implementation> {
	// The subject's index.ts reaches its wasm through ./wasm.ts, and @clack/ui reaches the parser through
	// @bomb.sh/html; these hooks hand both the subject's build. Resolved module URLs are real paths, hence realpath.
	const index = pathToFileURL(realpathSync(engine.index)).href;
	const wasm = `data:text/javascript,${encodeURIComponent(
		`import { readFileSync } from 'node:fs'; export const wasmBytes = () => new Uint8Array(readFileSync(${JSON.stringify(engine.wasm)}));`,
	)}`;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (context.parentURL === index && /(^|\/)wasm\.ts$/.test(specifier)) {
				return { url: wasm, shortCircuit: true };
			}
			if (specifier === '@bomb.sh/html') return { url: index, shortCircuit: true };
			const resolved = nextResolve(specifier, context);
			return resolved.url === setup.realIndex ? { ...resolved, url: index } : resolved;
		},
	});
	const html = (await import(index)) as Html;
	const raw = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(engine.wasm)), {})
		.exports as unknown as RawEngine;
	let ui: { innerHTML: string } | undefined;
	if (setup.ui !== null) {
		const { Document } = (await import(setup.ui)) as {
			Document: new (notify: () => void) => { createElement(name: 'div'): { innerHTML: string } };
		};
		// A div, like the other fragment workloads: documentElement's context, html, never tries the fast path.
		ui = new Document(() => {}).createElement('div');
	}

	const rawParser =
		(context: number, flags: number) =>
		(b: Uint8Array): void => {
			const base = raw.inbuf(b.length);
			new Uint8Array(raw.memory.buffer, base, b.length).set(b);
			raw.parse(b.length, context, flags, 0, 0);
		};
	const divAtom = (): number => {
		if (!raw.scratch || !raw.atom) return -1;
		const name = encoder.encode('div');
		new Uint8Array(raw.memory.buffer, raw.scratch(), name.length).set(name);
		return raw.atom(raw.scratch(), name.length);
	};
	const fragment = (w: Workload): EngineOptions =>
		w.fast ? { context: 'div' } : { context: 'div', fastPath: false };
	const document: EngineOptions = { scripting: true };

	const tree = (w: Workload, source: string): PlainNode =>
		html.replay(
			html.parse(source, w.input.kind === 'band' ? fragment(w) : document),
			new PlainSink(),
		)[0]!;

	return {
		pass(w, inputs) {
			const options = w.input.kind === 'band' ? fragment(w) : document;
			const ops = w.input.kind === 'band' ? inputs.length : 1;
			switch (w.op) {
				case 'parse':
					return () => {
						for (const s of inputs) sink = html.parse(s, options);
						return ops;
					};
				case 'e2e':
					return () => {
						for (const s of inputs) sink = html.replay(html.parse(s, options), new PlainSink());
						return ops;
					};
				case 'engine': {
					const bytes = inputs.map((s) => encoder.encode(s));
					const context = w.input.kind === 'band' ? divAtom() : 0;
					const parse = rawParser(context, (w.input.kind === 'band' ? 0 : 1) | (w.fast ? 0 : 128));
					return () => {
						for (const b of bytes) parse(b);
						return ops;
					};
				}
				case 'innerHTML': {
					if (!ui) return null;
					const element = ui;
					return () => {
						for (const s of inputs) element.innerHTML = s;
						return ops;
					};
				}
			}
		},
		fingerprint(w, inputs) {
			if (w.op === 'e2e') return { fingerprint: hash(inputs.map((s) => serialize(tree(w, s)))) };
			if (w.op === 'innerHTML') {
				const element = ui!;
				return {
					fingerprint: hash(
						inputs.map((s) => {
							element.innerHTML = s;
							return element.innerHTML;
						}),
					),
				};
			}
			if (w.op === 'parse' && w.fast && w.input.kind === 'band' && raw.fastResult) {
				const parse = rawParser(divAtom(), 0);
				let accepted = 0;
				for (const s of inputs) {
					parse(encoder.encode(s));
					if (raw.fastResult() === 1) accepted++;
				}
				return { fingerprint: '', accepted };
			}
			return { fingerprint: '' };
		},
	};
}

async function libraryImplementation(
	library: Extract<WorkerData['subject'], { kind: 'library' }>,
): Promise<Implementation> {
	let fragment: (html: string) => unknown;
	let document: (html: string) => unknown;
	switch (library.name) {
		case 'parse5': {
			const p5 = await import('parse5');
			const div = p5.parseFragment('<div></div>').childNodes[0] as DefaultTreeAdapterTypes.Element;
			fragment = (html) => p5.parseFragment(div, html, {});
			document = (html) => p5.parse(html);
			break;
		}
		case 'htmlparser2': {
			const { parseDocument } = await import('htmlparser2');
			fragment = document = (html) => parseDocument(html);
			break;
		}
		case 'ultrahtml': {
			const { parse } = await import('ultrahtml');
			fragment = document = (html) => parse(html);
			break;
		}
		case 'node-html-parser': {
			const { parse } = await import('node-html-parser');
			fragment = document = (html) => parse(html);
			break;
		}
	}
	return {
		pass(w, inputs) {
			if (w.op !== 'e2e' || (w.input.kind === 'band' && !w.fast)) return null;
			const parse = w.input.kind === 'band' ? fragment : document;
			const ops = w.input.kind === 'band' ? inputs.length : 1;
			return () => {
				for (const html of inputs) sink = parse(html);
				return ops;
			};
		},
		fingerprint: () => ({ fingerprint: '' }),
	};
}

const implementation =
	subject.kind === 'engine'
		? await engineImplementation(subject)
		: await libraryImplementation(subject);
const passes = new Map<string, Pass>();

function prepare(workloads: Workload[]): Prepared {
	const out: Prepared = {};
	for (const w of workloads) {
		const inputs = w.input.kind === 'band' ? bands[w.input.band]! : corpus;
		const pass = implementation.pass(w, inputs);
		if (!pass) continue;
		passes.set(w.id, pass);
		const bytes = inputs.reduce((n, x) => n + encoder.encode(x).length, 0);
		out[w.id] = { ...implementation.fingerprint(w, inputs), bytes };
	}
	return out;
}

// Exposed only where scripts/metrics.ts wants each sample to start from a collected heap.
const gc = (globalThis as { gc?: () => void }).gc;

function time(id: string, reps: number): Sample {
	const pass = passes.get(id)!;
	gc?.();
	let ops = 0;
	const start = threadCpu();
	for (let r = 0; r < reps; r++) ops += pass();
	return { cpu: threadCpu() - start, ops };
}

process.on('message', (request: Request) => {
	try {
		const result =
			request.type === 'prepare' ? prepare(request.workloads) : time(request.id, request.reps);
		process.send!({ result });
	} catch (error) {
		process.send!({ error: String((error as Error)?.stack ?? error) });
	}
});
process.send!({ result: 'ready' });
void sink;
