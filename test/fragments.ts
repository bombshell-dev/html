// Fragment inputs for the fast path's differential test (test/fast.test.ts) and acceptance report
// (scripts/fast-report.ts), and a raw handle on build/html.wasm that exposes what src/engine.ts hides: the fast path's
// result and the log's exact bytes.
import { readdirSync, readFileSync } from 'node:fs';
import { parse as parse5, type DefaultTreeAdapterTypes } from 'parse5';

interface Engine {
	memory: WebAssembly.Memory;
	inbuf(cap: number): number;
	parse(len: number, context: number, flags: number): number;
	log(): number;
	logLen(): number;
	nodeCount(): number;
	textEnd(): number;
	scratch(): number;
	atom(p: number, n: number): number;
	fastResult(): number;
}

const root = new URL('../', import.meta.url);
const engine = new WebAssembly.Instance(
	new WebAssembly.Module(readFileSync(new URL('build/html.wasm', root))),
	{},
).exports as unknown as Engine;
const encoder = new TextEncoder();

export const FULL = 128;
const NS_SHIFT = 1;
export const FAST_RESULT = [
	'not tried',
	'accepted',
	'tag',
	'end',
	'close',
	'nest',
	'markup',
	'deep',
] as const;

export interface Fragment {
	source: string;
	html: string;
	/** The context element: a local name, or "svg x" / "math x" for a foreign one. */
	context: string;
	scripting?: boolean;
}

export interface Run {
	ops: Int32Array;
	text: Uint8Array;
	nodeCount: number;
	result: number;
}

function contextArgs(spec: string): [number, number] {
	const [a, b] = spec.split(' ');
	const name = (b ?? a ?? '').toLowerCase();
	const ns = b === undefined ? 0 : a === 'svg' ? 1 : 2;
	const bytes = encoder.encode(name);
	new Uint8Array(engine.memory.buffer, engine.scratch(), bytes.length).set(bytes);
	return [engine.atom(engine.scratch(), bytes.length) || -1, ns << NS_SHIFT];
}

/** Parses f with build/html.wasm, adding extra parse() flags. */
export function run(f: Fragment, extra = 0): Run {
	const bytes = encoder.encode(f.html);
	const base = engine.inbuf(bytes.length);
	new Uint8Array(engine.memory.buffer, base, bytes.length).set(bytes);
	const [context, flags] = contextArgs(f.context);
	engine.parse(bytes.length, context, flags | extra | (f.scripting ? 1 : 0));
	const log = engine.log();
	return {
		ops: new Int32Array(engine.memory.buffer.slice(log, log + engine.logLen())),
		text: new Uint8Array(engine.memory.buffer.slice(base, engine.textEnd())),
		nodeCount: engine.nodeCount(),
		result: engine.fastResult(),
	};
}

/** Parses the UTF-8 bytes b in a div with extra parse() flags and returns the fast path's result, for benches. */
export function parseInDiv(b: Uint8Array, extra = 0): number {
	const base = engine.inbuf(b.length);
	new Uint8Array(engine.memory.buffer, base, b.length).set(b);
	const [ctx, flags] = contextArgs('div');
	engine.parse(b.length, ctx, flags | extra);
	return engine.fastResult();
}

// A small deterministic PRNG (mulberry32), so every run sees the same inputs.
export function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const wpt = new URL('vendor/wpt/html/syntax/parsing/resources/', root);

interface DatCase {
	data: string;
	fragment?: string;
	scripting: boolean[];
}

function parseDat(source: string): DatCase[] {
	const cases: DatCase[] = [];
	let sections: Record<string, string[]> | null = null;
	let current: string[] = [];
	const finish = (): void => {
		if (!sections) return;
		cases.push({
			data: (sections['data'] ?? []).join('\n'),
			fragment: sections['document-fragment']?.[0],
			scripting:
				'script-on' in sections ? [true] : 'script-off' in sections ? [false] : [false, true],
		});
	};
	for (const line of source.split('\n')) {
		const header = /^#([a-z-]+)$/.exec(line);
		if (header) {
			if (header[1] === 'data') {
				finish();
				sections = {};
			}
			current = [];
			if (sections) sections[header[1] as string] = current;
			continue;
		}
		current.push(line);
	}
	finish();
	return cases;
}

/** Every WPT tree-construction fragment case in its context, and every document case's input as a body fragment. */
export function wptFragments(): { fragment: Fragment[]; body: Fragment[] } {
	const fragment: Fragment[] = [];
	const body: Fragment[] = [];
	for (const file of readdirSync(wpt).filter((f) => f.endsWith('.dat'))) {
		for (const c of parseDat(readFileSync(new URL(file, wpt), 'utf8'))) {
			for (const scripting of c.scripting) {
				if (c.fragment !== undefined) {
					fragment.push({ source: file, html: c.data, context: c.fragment, scripting });
				} else {
					body.push({ source: file, html: c.data, context: 'body', scripting });
				}
			}
		}
	}
	return { fragment, body };
}

type P5Node = DefaultTreeAdapterTypes.ChildNode | DefaultTreeAdapterTypes.Document;

/**
 * The innerHTML of elements in the corpus documents (vendor/corpus), each in its own element as the context: real
 * author-written markup cut at element boundaries. Takes up to 400 elements per document whose content is 64 B to
 * 8 KB long.
 */
export function corpusFragments(): Fragment[] {
	const perFile = 400;
	const minBytes = 64;
	const maxBytes = 8192;
	const dir = new URL('vendor/corpus/', root);
	const out: Fragment[] = [];
	for (const file of readdirSync(dir).filter((f) => f.endsWith('.html'))) {
		const html = readFileSync(new URL(file, dir), 'utf8');
		const doc = parse5(html, { sourceCodeLocationInfo: true });
		const found: Fragment[] = [];
		const walk = (n: P5Node): void => {
			if ('tagName' in n && n.namespaceURI === 'http://www.w3.org/1999/xhtml') {
				const loc = n.sourceCodeLocation;
				if (loc?.startTag && loc.endTag) {
					const inner = html.slice(loc.startTag.endOffset, loc.endTag.startOffset);
					const len = encoder.encode(inner).length;
					if (len >= minBytes && len <= maxBytes) {
						found.push({ source: file, html: inner, context: n.tagName });
					}
				}
			}
			if ('childNodes' in n) for (const c of n.childNodes) walk(c);
		};
		walk(doc);
		const step = Math.max(1, Math.floor(found.length / perFile));
		for (let i = 0; i < found.length && out.length < perFile * 64; i += step)
			out.push(found[i] as Fragment);
	}
	return out;
}

const WORDS =
	'lorem ipsum dolor sit amet tui clack prompt select option render layout terminal'.split(' ');
const REFS = [
	'&amp;',
	'&lt;',
	'&gt;',
	'&quot;',
	'&nbsp;',
	'&#169;',
	'&#x2014;',
	'&copy;',
	'&hellip;',
];
const PHRASING = 'span b i em strong code small u s abbr kbd mark sub sup label x-chip'.split(' ');
const ATTRS = ['class', 'id', 'style', 'title', 'data-key', 'aria-label', 'role', 'hidden'];

/** Markup over the fast path's subset, as an author would write it: every input should be accepted. */
export function subsetFragment(r: () => number): string {
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
	const chance = (p: number): boolean => r() < p;
	const tag = (name: string): string => (chance(0.05) ? name.toUpperCase() : name);
	const text = (): string => {
		let s = '';
		const n = 1 + Math.floor(r() * 6);
		for (let i = 0; i < n; i++) {
			s += chance(0.15) ? pick(REFS) : pick(WORDS);
			s += chance(0.1) ? (chance(0.3) ? '\r\n' : '\n') : ' ';
		}
		return s;
	};
	const attrs = (extra: string[] = []): string => {
		let s = '';
		const n = Math.floor(r() * 3);
		const names = [...extra, ...Array.from({ length: n }, () => pick(ATTRS))];
		for (const a of new Set(names)) {
			const v = `${pick(WORDS)}${chance(0.2) ? ` ${pick(REFS)}` : ''}`;
			const q = r();
			if (a === 'hidden') s += ' hidden';
			else if (q < 0.7) s += ` ${a}="${v}"`;
			else if (q < 0.85) s += ` ${a}='${v}'`;
			else s += ` ${a}=${pick(WORDS)}`;
		}
		return s;
	};
	const phrasing = (depth: number, inA: boolean): string => {
		let s = '';
		const n = 1 + Math.floor(r() * 4);
		for (let i = 0; i < n; i++) {
			const k = r();
			if (k < 0.45 || depth > 6) s += text();
			else if (k < 0.5)
				s += chance(0.5) ? `<br${chance(0.5) ? '/' : ''}>` : `<img src="a.png"${attrs()}>`;
			else if (k < 0.58 && !inA)
				s += `<${tag('a')} href="#x"${attrs()}>${phrasing(depth + 1, true)}</a>`;
			else if (k < 0.6) s += `<!-- ${pick(WORDS)} -->`;
			else if (k < 0.63) s += `<input type="checkbox"${attrs()}>`;
			else {
				const t = pick(PHRASING);
				s += `<${tag(t)}${attrs()}>${phrasing(depth + 1, inA)}</${tag(t)}>`;
			}
		}
		return s;
	};
	const list = (depth: number): string => {
		const t = chance(0.5) ? 'ul' : 'ol';
		let s = `<${tag(t)}${attrs()}>\n`;
		const n = 1 + Math.floor(r() * 4);
		for (let i = 0; i < n; i++) {
			s += `  <li${attrs()}>${chance(0.7) ? phrasing(depth + 1, false) : flow(depth + 1)}`;
			if (chance(0.15)) s += `<p>${phrasing(depth + 1, false)}`;
			s += chance(0.8) ? '</li>\n' : '\n';
		}
		return `${s}</${tag(t)}>`;
	};
	const flow = (depth: number): string => {
		let s = '';
		const n = 1 + Math.floor(r() * 4);
		for (let i = 0; i < n; i++) {
			const k = r();
			if (k < 0.2 || depth > 5) s += phrasing(depth + 1, false);
			else if (k < 0.45) {
				const t = pick(['div', 'section', 'nav', 'footer', 'header']);
				s += `<${tag(t)}${attrs(['class'])}>${flow(depth + 1)}</${tag(t)}>`;
			} else if (k < 0.6)
				s += `<p${attrs()}>${phrasing(depth + 1, false)}${chance(0.85) ? '</p>' : ''}`;
			else if (k < 0.72) s += list(depth);
			else if (k < 0.78) {
				const h = `h${1 + Math.floor(r() * 6)}`;
				s += `<${h}>${phrasing(depth + 1, false)}</${h}>`;
			} else if (k < 0.8) s += `<pre>${chance(0.5) ? '\n' : ''}${text()}</pre>`;
			else if (k < 0.82) {
				s += '<dl>';
				for (let j = Math.floor(r() * 3); j >= 0; j--) {
					s += `<dt>${phrasing(depth + 1, false)}${chance(0.5) ? '</dt>' : ''}`;
					s += `<dd>${phrasing(depth + 1, false)}${chance(0.5) ? '</dd>' : ''}`;
				}
				s += '</dl>';
			} else if (k < 0.85) s += '<hr>';
			else s += `<div>${phrasing(depth + 1, false)}</div>\n`;
		}
		return s;
	};
	return flow(0);
}

const OUTSIDE = [
	'<table><tr><td>x</td></tr></table>',
	'<template><p>t</p></template>',
	'<select><option>a</select>',
	'<svg><circle r=1/></svg>',
	'<math><mi>x</mi></math>',
	'<script>a<b</script>',
	'<style>p{}</style>',
	'<textarea>\nx</textarea>',
	'<title>t</title>',
	'<b><i>x</b>y</i>',
	'</span>',
	'</p>',
	'</br>',
	'<!DOCTYPE html>',
	'<?pi x?>',
	'<![CDATA[x]]>',
	'a\0b',
	'<a href=1>x<a href=2>y</a>',
	'<h1>a<h2>b</h2></h1>',
	'<p><span><div>x</div></span></p>',
	'<ul><li><span>a<li>b</ul>',
	'<button>x</button>',
	'<form><input></form>',
	'<nobr>x</nobr>',
	'<dl><dt><span>a<dd>b</dl>',
	'<image src=x>',
	'<frameset>',
	'<body x=1>',
	'<html lang=en>',
	'<xmp><b></xmp>',
	'<listing>\nx</listing>',
	'<noscript><b>x</b></noscript>',
	'<iframe>x</iframe>',
	'<object>x</object>',
	'<ruby>a<rt>b</ruby>',
	'<font color=red>x</font>',
	'&notanentity;',
	'&amp',
	'<li>x',
	'<p>a<p>b',
	'<b><b><b><b>x</b></b></b></b>',
	'<div><li>x</li></div>',
	'<x-a><x-b>t</x-a></x-b>',
	'<plaintext>x',
];
const CONTEXTS = [
	'div',
	'span',
	'p',
	'li',
	'body',
	'ul',
	'td',
	'a',
	'b',
	'x-host',
	'section',
	'h1',
	'pre',
	'table',
	'tr',
	'select',
	'template',
	'textarea',
	'html',
	'svg svg',
	'math mi',
	'noscript',
	'button',
	'head',
];

/** Subset markup with one to three out-of-subset constructs spliced in at random positions, in a random context. */
export function mixedFragment(r: () => number): Fragment {
	let html = subsetFragment(r);
	const n = 1 + Math.floor(r() * 3);
	for (let i = 0; i < n; i++) {
		const at = Math.floor(r() * (html.length + 1));
		const cut = html.lastIndexOf('>', at) + 1;
		html =
			html.slice(0, cut) + (OUTSIDE[Math.floor(r() * OUTSIDE.length)] as string) + html.slice(cut);
	}
	return {
		source: 'mixed',
		html,
		context: CONTEXTS[Math.floor(r() * CONTEXTS.length)] as string,
		scripting: r() < 0.5,
	};
}
