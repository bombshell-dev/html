// A deterministic fuzzer for build/html.wasm. Every iteration draws its input from its own PRNG, seeded by the run's
// seed and the iteration number, so `scripts/fuzz.ts --seed S --only I` reproduces one input. Inputs: random bytes
// (often invalid UTF-8), grammar-aware tag soup, mutations of the WPT tree-construction inputs and corpus windows, and
// the fast path's subset markup, each as a document or a fragment in a random context with random flags.
//
// Each parse must finish with status 0, produce a log that validateLog accepts and replay() applies, and take time
// linear in its input and output. A fragment must give the same log through the fast path as through the full builder.
// Some iterations also check what must not change a log: a different seed, a fresh instance, a budget it stays within
// (and one it does not, which must stop it with the budget's status), and a memory cap (status 0 or 1, never a trap).
import { readdirSync, readFileSync } from 'node:fs';
import { replay, type OpLog } from '../src/index.ts';
import { PlainSink } from './dom.ts';
import {
	cappedModule,
	rawEngine,
	rawParse,
	sameRun,
	type RawExports,
	type RawRun,
} from './engine.ts';
import { rng, subsetFragment, wptFragments } from './fragments.ts';

const ST_MEMORY = 1;
const ST_NODES = 2;
const ST_LOG = 3;
const FULL = 128;

export interface FuzzCase {
	kind: 'bytes' | 'soup' | 'mutation' | 'subset';
	input: Uint8Array;
	/** "" for a document, else a context spec for test/engine.ts. */
	context: string;
	flags: number;
}

export interface FuzzFailure {
	iteration: number;
	check: string;
	detail: string;
	case: FuzzCase;
}

export interface FuzzStats {
	iterations: number;
	bytes: number;
	kinds: Record<FuzzCase['kind'], number>;
	fastAccepted: number;
	budgetStops: number;
	memoryStops: number;
	scaleProbes: number;
	/** The slowest parse of at least 4 KB of work, in nanoseconds per unit of work (input bytes + log bytes + 64). */
	worstNsPerUnit: number;
}

export interface FuzzOptions {
	seed: number;
	iterations: number;
	/** Stop at this time (performance.now()) even if iterations remain. */
	deadline?: number;
	/** Run only this iteration. */
	only?: number;
	/** Probability of a repetition probe (time at 1x and 8x) per soup input. */
	scaleRate?: number;
	onProgress?: (stats: FuzzStats) => void;
}

const encoder = new TextEncoder();
const root = new URL('../', import.meta.url);
const atomNames = JSON.parse(readFileSync(new URL('test/atoms.json', root), 'utf8')) as string[];
const ATOM = (name: string): number => atomNames.indexOf(name) + 1;
const A_HTML = ATOM('html');
const A_BODY = ATOM('body');
const A_TEMPLATE = ATOM('template');

// Ops (docs/op-log.md).
const OP = {
	element: 1,
	text: 2,
	comment: 3,
	doctype: 4,
	pi: 5,
	content: 6,
	insert: 7,
	remove: 8,
	move: 9,
	append: 10,
	attrs: 11,
	quirks: 12,
};
const K_DOC = 0;
const K_FRAG = 1;
const K_EL = 2;
const K_TEXT = 3;
const K_OTHER = 4;

/** Checks the rules docs/op-log.md gives a host. Returns the first broken rule, or null. */
export function validateLog(run: RawRun, fragment: boolean): string | null {
	const { ops, text } = run;
	const kind: number[] = [fragment ? K_FRAG : K_DOC];
	const atom: number[] = [0];
	const parent: number[] = [-1];
	const children: number[][] = [[]];
	let sawElement = false;
	let sawQuirks = false;
	const str = (off: number, len: number): string | null => {
		if (len < 0 || off < 0 || off > text.length || len > text.length - off)
			return `string (${off}, ${len}) outside [0, ${text.length}]`;
		return null;
	};
	// A DOCTYPE's missing name or identifier has length -1.
	const optional = (off: number, len: number): string | null => (len === -1 ? null : str(off, len));
	const node = (id: number): string | null =>
		id >= 0 && id < kind.length ? null : `node ${id} does not exist`;
	const container = (id: number): string | null =>
		node(id) ??
		(kind[id] === K_EL || kind[id] === K_DOC || kind[id] === K_FRAG
			? null
			: `node ${id} cannot have children`);
	const isAncestor = (a: number, b: number): boolean => {
		for (let n = b; n >= 0; n = parent[n]!) if (n === a) return true;
		return false;
	};
	const attach = (
		c: number,
		{ parent: p, ref }: { parent: number; ref: number },
	): string | null => {
		const bad = container(p) ?? node(c);
		if (bad) return bad;
		if (parent[c] !== -1) return `node ${c} is attached to ${parent[c]}`;
		if (isAncestor(c, p)) return `inserting ${c} into ${p} makes a cycle`;
		if (kind[p] === K_DOC && kind[c] === K_TEXT) return 'text under the document';
		if (kind[p] === K_DOC && kind[c] === K_EL && children[p]!.some((x) => kind[x] === K_EL))
			return 'second document element';
		const list = children[p]!;
		if (ref < 0) list.push(c);
		else {
			const at = list.indexOf(ref);
			if (at < 0) return `reference ${ref} is not a child of ${p}`;
			list.splice(at, 0, c);
		}
		parent[c] = p;
		return null;
	};
	const detach = (c: number): string | null => {
		const bad = node(c);
		if (bad) return bad;
		const p = parent[c]!;
		if (p < 0) return `removing detached node ${c}`;
		const list = children[p]!;
		list.splice(list.indexOf(c), 1);
		parent[c] = -1;
		return null;
	};
	const create = (n: { kind: number; atom: number }, p: number): string | null => {
		const id = kind.length;
		kind.push(n.kind);
		atom.push(n.atom);
		parent.push(-1);
		children.push([]);
		return p === -1 ? null : attach(id, { parent: p, ref: -1 });
	};
	const attrs = (at: number, n: number): string | null => {
		for (let k = 0; k < n; k++) {
			const r = at + k * 5;
			if (r + 5 > ops.length) return 'attribute past the log';
			const a = ops[r]!;
			if ((a & 0xffff) > atomNames.length || a >>> 16 > 3) return `bad attribute atom word ${a}`;
			const bad = str(ops[r + 1]!, ops[r + 2]!) ?? str(ops[r + 3]!, ops[r + 4]!);
			if (bad) return bad;
			if ((a & 0xffff) === 0 && ops[r + 2]! <= 0) return 'attribute without a name';
		}
		return null;
	};
	let i = 0;
	while (i < ops.length) {
		const head = ops[i]!;
		const code = head & 0xff;
		const need = (w: number): boolean => i + w <= ops.length;
		let bad: string | null = null;
		let words = 0;
		if (code === OP.element) {
			const n = ops[i + 5]!;
			words = 6 + 5 * n;
			if (!need(6) || n < 0 || !need(words)) bad = 'element record past the log';
			else if (head >>> 8 > 2) bad = `bad element namespace ${head >>> 8}`;
			else if (ops[i + 2]! < 0 || ops[i + 2]! > atomNames.length)
				bad = `bad element atom ${ops[i + 2]}`;
			else if (ops[i + 2] === 0 && ops[i + 4]! <= 0) bad = 'element without a name';
			else
				bad =
					str(ops[i + 3]!, ops[i + 4]!) ??
					attrs(i + 6, n) ??
					create({ kind: K_EL, atom: ops[i + 2]! | ((head >>> 8) << 16) }, ops[i + 1]!);
			sawElement = true;
		} else if (code === OP.text || code === OP.comment) {
			words = 4;
			bad = need(4)
				? (str(ops[i + 2]!, ops[i + 3]!) ??
					create({ kind: code === OP.text ? K_TEXT : K_OTHER, atom: 0 }, ops[i + 1]!))
				: 'record past the log';
		} else if (code === OP.doctype) {
			words = 8;
			bad = need(8)
				? (optional(ops[i + 2]!, ops[i + 3]!) ??
					optional(ops[i + 4]!, ops[i + 5]!) ??
					optional(ops[i + 6]!, ops[i + 7]!) ??
					create({ kind: K_OTHER, atom: 0 }, ops[i + 1]!))
				: 'record past the log';
		} else if (code === OP.pi) {
			words = 6;
			bad = need(6)
				? (str(ops[i + 2]!, ops[i + 3]!) ??
					str(ops[i + 4]!, ops[i + 5]!) ??
					create({ kind: K_OTHER, atom: 0 }, ops[i + 1]!))
				: 'record past the log';
		} else if (code === OP.content) {
			words = 2;
			const t = ops[i + 1]!;
			if (!need(2)) bad = 'record past the log';
			else if (t !== kind.length - 1 || atom[t] !== A_TEMPLATE)
				bad = `template contents for node ${t}, not a template just created`;
			else bad = create({ kind: K_FRAG, atom: 0 }, -1);
		} else if (code === OP.insert) {
			words = 4;
			bad = need(4)
				? attach(ops[i + 2]!, { parent: ops[i + 1]!, ref: ops[i + 3]! })
				: 'record past the log';
		} else if (code === OP.remove) {
			words = 2;
			bad = need(2) ? detach(ops[i + 1]!) : 'record past the log';
		} else if (code === OP.move) {
			words = 3;
			const from = ops[i + 1]!;
			const to = ops[i + 2]!;
			bad = need(3) ? (container(from) ?? container(to)) : 'record past the log';
			if (!bad && isAncestor(from, to))
				bad = `moving the children of ${from} into its descendant ${to}`;
			if (!bad)
				for (const c of children[from]!.slice())
					bad ??= detach(c) ?? attach(c, { parent: to, ref: -1 });
		} else if (code === OP.append) {
			words = 4;
			bad = need(4) ? (node(ops[i + 1]!) ?? str(ops[i + 2]!, ops[i + 3]!)) : 'record past the log';
			if (!bad && kind[ops[i + 1]!] !== K_TEXT)
				bad = `appending text to node ${ops[i + 1]}, not a text node`;
		} else if (code === OP.attrs) {
			const n = ops[i + 3]!;
			words = 4 + 5 * n;
			const el = ops[i + 1]!;
			if (!need(4) || n < 1 || !need(words)) bad = 'add attributes record past the log or empty';
			else bad = node(el) ?? attrs(i + 4, n);
			if (!bad && atom[el] !== A_HTML && atom[el] !== A_BODY)
				bad = `adding attributes to node ${el}, not html or body`;
		} else if (code === OP.quirks) {
			words = 2;
			if (sawQuirks || sawElement || fragment)
				bad = 'quirks mode twice, after an element, or in a fragment';
			else if (ops[i + 1] !== 1 && ops[i + 1] !== 2) bad = `bad quirks mode ${ops[i + 1]}`;
			sawQuirks = true;
		} else {
			bad = `unknown op ${code}`;
		}
		if (bad) return `word ${i}: ${bad}`;
		i += words;
	}
	if (kind.length !== run.nodeCount)
		return `log creates ${kind.length} nodes, nodeCount() is ${run.nodeCount}`;
	return null;
}

// Inputs.

const TAGS = [
	...atomNames.filter((n) => !n.includes(':')),
	...'table tr td th tbody thead tfoot caption colgroup col select option optgroup template svg math foreignObject desc title mi mo mn ms mtext annotation-xml p li dd dt a b i u s em strong font nobr form button frameset frame html body head script style textarea plaintext xmp iframe noembed noframes noscript image isindex input hr br img marquee object applet h1 h2 h3 h4 h5 h6 pre listing ruby rb rt rp rtc menu search hgroup div span ul ol dl'.split(
		' ',
	),
	...'table tr td select option template svg math p li a b i nobr form button'.split(' '),
	'x-a',
	'x-b',
	'foo',
	'my-el',
	'clippath',
	'foreignobject',
	'FONT',
	'TABLE',
	'Svg',
];
const ATTRS = [
	'id',
	'class',
	'href',
	'color',
	'face',
	'size',
	'type',
	'encoding',
	'definitionurl',
	'viewbox',
	'xlink:href',
	'xml:lang',
	'xmlns',
	'xmlns:xlink',
	'a',
	'b',
	'x',
	'hidden',
	'style',
	'name',
];
const VALUES = [
	'',
	'x',
	'text/html',
	'application/xhtml+xml',
	'hidden',
	'red',
	'1',
	'a b',
	'&amp;',
	'&notin;',
	'"',
	"'",
	'<p>',
	'javascript:x',
];
const TEXTS = [
	'x',
	'hello',
	' ',
	'\n',
	'\r\n',
	'\r',
	'\t',
	'\0',
	' ',
	'é',
	'😀',
	'﻿',
	'&amp;',
	'&amp',
	'&notin',
	'&notin;',
	'&#0;',
	'&#x110000;',
	'&#xD800;',
	'&#128;',
	'&#x80',
	'&',
	'<',
	'>',
	'</',
	'<!',
	'<?',
	']]>',
	'--',
	'\u000b',
	'\u0001',
	'￾',
];
const MARKUP = [
	'<!-- c -->',
	'<!---->',
	'<!-->',
	'<!--->',
	'<!-- -- -->',
	'<!--!-->',
	'<!-- unterminated',
	'<!DOCTYPE html>',
	'<!doctype html public "-//W3C//DTD HTML 4.01//EN">',
	'<!DOCTYPE html PUBLIC "-//W3O//DTD W3 HTML Strict 3.0//EN//">',
	'<!DOCTYPE>',
	'<![CDATA[x]]>',
	'<![CDATA[',
	'<?xml version="1.0"?>',
	'<?pi',
	'</>',
	'</ >',
	'</3>',
	'<3>',
	'<a\0b>',
	'<p\n>',
	'</p foo=bar>',
	'<br/>',
	'</br>',
	'<div/>',
	'<svg/>',
	'<script><!--<script></script>--></script>',
	'<textarea>\n</textarea>',
	'<style></sty',
];
const CONTEXTS = [
	'body',
	'div',
	'p',
	'span',
	'li',
	'ul',
	'a',
	'b',
	'x-host',
	'pre',
	'td',
	'th',
	'tr',
	'tbody',
	'thead',
	'caption',
	'colgroup',
	'table',
	'select',
	'option',
	'optgroup',
	'template',
	'html',
	'head',
	'frameset',
	'textarea',
	'title',
	'script',
	'style',
	'xmp',
	'iframe',
	'noembed',
	'noframes',
	'noscript',
	'plaintext',
	'button',
	'form',
	'svg svg',
	'svg foreignObject',
	'svg desc',
	'svg title',
	'svg g',
	'math math',
	'math mi',
	'math annotation-xml',
	'math ms',
];

let seeds: Uint8Array[] | undefined;
function mutationSeeds(): Uint8Array[] {
	if (seeds) return seeds;
	const { fragment, body } = wptFragments();
	seeds = [...fragment, ...body].map((f) => encoder.encode(f.html));
	const dir = new URL('vendor/corpus/', root);
	for (const f of readdirSync(dir).filter((name) => name.endsWith('.html'))) {
		const doc = readFileSync(new URL(f, dir));
		for (let at = 0; at < doc.length; at += 3001) seeds.push(doc.subarray(at, at + 4000));
	}
	return seeds;
}

function generate(r: () => number): FuzzCase {
	const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
	const int = (n: number): number => Math.floor(r() * n);
	const chance = (p: number): boolean => r() < p;
	const tagName = (): string => (chance(0.05) ? pick(TAGS).toUpperCase() : pick(TAGS));
	const soup = (tokens: number): string => {
		let s = '';
		for (let k = 0; k < tokens; k++) {
			const t = r();
			if (t < 0.38) {
				s += `<${tagName()}`;
				const n = chance(0.6) ? int(3) : int(12);
				for (let a = 0; a < n; a++) {
					s += ` ${pick(ATTRS)}`;
					if (chance(0.7)) {
						const q = r();
						const v = pick(VALUES);
						s +=
							q < 0.5
								? `="${v.replace(/"/g, '')}"`
								: q < 0.8
									? `='${v.replace(/'/g, '')}'`
									: `=${v.replace(/[\s>"'=<`]/g, '') || 'v'}`;
					}
				}
				s += chance(0.08) ? '/>' : '>';
			} else if (t < 0.62) {
				s += `</${tagName()}>`;
			} else if (t < 0.92) {
				s += pick(TEXTS);
			} else {
				s += pick(MARKUP);
			}
		}
		return s;
	};
	const k = r();
	let c: FuzzCase;
	if (k < 0.15) {
		const n = int(chance(0.9) ? 256 : 4096);
		const bytes = new Uint8Array(n);
		const biased = encoder.encode('<>/!-&;#="\' \0\nabcdefxyz?[]');
		for (let j = 0; j < n; j++) bytes[j] = chance(0.6) ? biased[int(biased.length)]! : int(256);
		c = { kind: 'bytes', input: bytes, context: '', flags: 0 };
	} else if (k < 0.6) {
		c = {
			kind: 'soup',
			input: encoder.encode(soup(chance(0.8) ? int(60) : int(800))),
			context: '',
			flags: 0,
		};
	} else if (k < 0.9) {
		const base = pick(mutationSeeds());
		let b = Array.from(base);
		const edits = 1 + int(6);
		for (let e = 0; e < edits; e++) {
			const at = int(b.length + 1);
			const op = int(6);
			if (op === 0) b[at] = int(256);
			else if (op === 1) b.splice(at, int(16));
			else if (op === 2) b.splice(at, 0, ...encoder.encode(soup(1 + int(4))));
			else if (op === 3) b.splice(at, 0, ...b.slice(int(b.length), int(b.length) + int(200)));
			else if (op === 4) b = b.slice(0, at);
			else b.splice(at, 0, ...encoder.encode(pick(MARKUP)));
		}
		c = { kind: 'mutation', input: Uint8Array.from(b), context: '', flags: 0 };
	} else {
		c = { kind: 'subset', input: encoder.encode(subsetFragment(r)), context: 'div', flags: 0 };
	}
	if (c.kind !== 'subset' && chance(0.6)) c.context = pick(CONTEXTS);
	if (c.kind === 'subset' && chance(0.3)) c.context = pick(CONTEXTS);
	if (chance(0.5)) c.flags |= 1;
	if (c.context !== '') {
		if (chance(0.2)) c.flags |= 16;
		if (chance(0.2)) c.flags |= int(3) << 5;
		if (c.context === 'math annotation-xml' && chance(0.5)) c.flags |= 8;
	}
	return c;
}

// The checks.

class Check extends Error {
	readonly check: string;
	constructor(check: string, detail: string) {
		super(detail);
		this.check = check;
	}
}

// ns of parse time per unit of work above which a parse is retimed, and past which its best of three fails. A
// corpus parse is about 3 ns per byte; the quadratic paths the adversarial suite found ran at 10,000 and more.
const SLOW_NS = 400;
const SLOW_FLOOR_MS = 4;

// The main thread's CPU time in ms, so other processes on a loaded machine do not count against a parse.
const cpu = (): number => {
	const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
	return (user + system) / 1000;
};

function timed(x: RawExports, c: FuzzCase): [RawRun, number] {
	const t = cpu();
	const run = rawParse(x, { html: c.input, context: c.context, flags: c.flags });
	return [run, cpu() - t];
}

const work = (c: FuzzCase, run: RawRun): number => c.input.length + run.ops.length * 4 + 64;

function oplog(run: RawRun, fragment: boolean): OpLog {
	return { ops: run.ops, text: run.text, nodeCount: run.nodeCount, fragment };
}

interface Engines {
	main: RawExports;
	other: RawExports;
	capped: RawExports[];
}

/** What checking a case needs besides the case: instances, the iteration's PRNG, counters. */
export interface Session {
	engines: Engines;
	r: () => number;
	stats: FuzzStats;
	/** Probability of a repetition probe per soup input. */
	scaleRate: number;
}

function checkCase(session: Session, c: FuzzCase): void {
	const { engines: e, r, stats } = session;
	const fragment = c.context !== '';
	let run: RawRun;
	let ms: number;
	try {
		[run, ms] = timed(e.main, c);
	} catch (err) {
		throw new Check('trap', String(err));
	}
	if (run.status !== 0) throw new Check('status', `status ${run.status}`);
	const bad = validateLog(run, fragment);
	if (bad) throw new Check('log', bad);
	try {
		replay(oplog(run, fragment), new PlainSink());
	} catch (err) {
		throw new Check('replay', String(err));
	}
	const units = work(c, run);
	if (ms > SLOW_FLOOR_MS && (ms * 1e6) / units > SLOW_NS) {
		let best = ms;
		for (let k = 0; k < 3; k++) best = Math.min(best, timed(e.main, c)[1]);
		if (best > SLOW_FLOOR_MS && (best * 1e6) / units > SLOW_NS) {
			throw new Check(
				'slow',
				`${best.toFixed(1)} ms for ${units} units (${((best * 1e6) / units).toFixed(0)} ns each)`,
			);
		}
		ms = best;
	}
	if (units >= 4096) stats.worstNsPerUnit = Math.max(stats.worstNsPerUnit, (ms * 1e6) / units);
	if (fragment) {
		if (run.fast === 1) stats.fastAccepted++;
		const full = timed(e.main, { ...c, flags: c.flags | FULL })[0];
		if (!sameRun(run, full))
			throw new Check(
				'fast',
				`fast path result ${run.fast} gives a different log than the full builder`,
			);
	}
	if (r() < 0.05 && !sameRun(run, timed(e.other, c)[0]))
		throw new Check('seed', 'another seed gives a different log');
	if (r() < 0.02 && !sameRun(run, timed(rawEngine(), c)[0]))
		throw new Check('instance', 'a fresh instance gives a different log');
	if (r() < 0.06 && run.nodeCount > 2) {
		const max = 1 + Math.floor(r() * (run.nodeCount - 2));
		const stopped = rawParse(e.main, {
			html: c.input,
			context: c.context,
			flags: c.flags,
			maxNodes: max,
		});
		if (stopped.status !== ST_NODES)
			throw new Check(
				'budget',
				`node budget ${max} of ${run.nodeCount - 1} gave status ${stopped.status}`,
			);
		const within = rawParse(e.main, {
			html: c.input,
			context: c.context,
			flags: c.flags,
			maxNodes: run.nodeCount - 1,
		});
		if (!sameRun(run, within))
			throw new Check('budget', 'a node budget the parse stays within changed its log');
		stats.budgetStops++;
	}
	if (r() < 0.04 && run.ops.length > 2) {
		const max = 4 + Math.floor(r() * (run.ops.length * 4 - 5));
		const stopped = rawParse(e.main, {
			html: c.input,
			context: c.context,
			flags: c.flags | FULL,
			maxLog: max,
		});
		if (stopped.status !== ST_LOG)
			throw new Check(
				'budget',
				`log budget ${max} of ${run.ops.length * 4} gave status ${stopped.status}`,
			);
		stats.budgetStops++;
	}
	if (r() < 0.03) {
		const x = e.capped[Math.floor(r() * e.capped.length)]!;
		let capped: RawRun;
		try {
			if (x.inbuf(c.input.length) === 0) return;
			capped = timed(x, c)[0];
		} catch (err) {
			throw new Check('trap', `capped memory: ${String(err)}`);
		}
		if (capped.status === ST_MEMORY) stats.memoryStops++;
		else if (!sameRun(run, capped))
			throw new Check('memory', `capped memory gave status ${capped.status} or a different log`);
	}
	if (c.kind === 'soup' && r() < session.scaleRate) scaleProbe(session, c);
}

// Times the input repeated m and 8m times, sized to about 40 KB and 320 KB. Work per unit (input and log bytes)
// must stay within 3x, as linear time gives 1x and the quadratic paths found so far gave 8x and more.
function scaleProbe(session: Session, c: FuzzCase): void {
	const x = session.engines.main;
	if (c.input.length === 0) return;
	const m = Math.max(1, Math.round(40_000 / c.input.length));
	const rate = (times: number): number => {
		const input = new Uint8Array(c.input.length * times);
		for (let k = 0; k < times; k++) input.set(c.input, k * c.input.length);
		const big = { ...c, input };
		let best = Infinity;
		let units = 1;
		for (let k = 0; k < 3; k++) {
			const [run, ms] = timed(x, big);
			if (run.status !== 0) return 0;
			units = work(big, run);
			best = Math.min(best, ms);
		}
		return Math.max(best, 0.05) / units;
	};
	session.stats.scaleProbes++;
	const small = rate(m);
	const large = rate(8 * m);
	if (small > 0 && large / small > 3) {
		const again = rate(8 * m) / rate(m);
		if (again > 3)
			throw new Check(
				'scale',
				`work per unit grew ${again.toFixed(1)}x from ${m} to ${8 * m} repetitions`,
			);
	}
}

/** The PRNG for one iteration of a run. */
export const iterationRng = (seed: number, i: number): (() => number) =>
	rng((Math.imul(seed, 0x9e3779b1) ^ Math.imul(i + 1, 0x85ebca77)) >>> 0);

export function caseAt(seed: number, i: number): FuzzCase {
	return generate(iterationRng(seed, i));
}

export function createEngines(): Engines {
	return {
		main: rawEngine(new Int32Array([1, 2, 3, 4])),
		other: rawEngine(new Int32Array([-5, 6, -7, 8])),
		capped: [2, 8, 32].map((extra) => rawEngine(undefined, cappedModule(extra))),
	};
}

/** Runs one case through every check. Returns the failure, or null. */
export function runCase(session: Session, c: FuzzCase): FuzzFailure | null {
	try {
		checkCase(session, c);
		return null;
	} catch (err) {
		if (err instanceof Check)
			return { iteration: -1, check: err.check, detail: err.message, case: c };
		return {
			iteration: -1,
			check: 'harness',
			detail: String((err as Error).stack ?? err),
			case: c,
		};
	}
}

export function fuzz(o: FuzzOptions): { stats: FuzzStats; failures: FuzzFailure[] } {
	const stats = fuzzStats();
	const failures: FuzzFailure[] = [];
	let e = createEngines();
	const first = o.only ?? 0;
	const last = o.only === undefined ? o.iterations : o.only + 1;
	for (let i = first; i < last; i++) {
		if (o.deadline !== undefined && performance.now() > o.deadline) break;
		const r = iterationRng(o.seed, i);
		const c = generate(r);
		stats.iterations++;
		stats.bytes += c.input.length;
		stats.kinds[c.kind]++;
		const f = runCase({ engines: e, r, stats, scaleRate: o.scaleRate ?? 0 }, c);
		if (f) {
			failures.push({ ...f, iteration: i });
			// A failure may leave an instance in any state; later iterations start from fresh ones.
			e = createEngines();
		}
		if (o.onProgress && i % 10_000 === 9_999) o.onProgress(stats);
	}
	return { stats, failures };
}

/**
 * Removes chunks of a failing case's input while the same check still fails, for a smaller reproduction. Every
 * optional check runs (the PRNG always draws 0), so a failure in one of them reproduces too.
 */
export function minimize(f: FuzzFailure): FuzzFailure {
	let best = f;
	const fails = (input: Uint8Array): FuzzFailure | null => {
		const got = runCase(
			{ engines: createEngines(), r: () => 0, stats: fuzzStats(), scaleRate: 0 },
			{ ...f.case, input },
		);
		return got && got.check === f.check ? { ...got, iteration: f.iteration } : null;
	};
	for (let size = best.case.input.length >> 1; size >= 1; size >>= 1) {
		for (let at = 0; at + size <= best.case.input.length;) {
			const input = new Uint8Array([
				...best.case.input.subarray(0, at),
				...best.case.input.subarray(at + size),
			]);
			const got = fails(input);
			if (got) best = got;
			else at += size;
		}
	}
	return best;
}

function fuzzStats(): FuzzStats {
	return {
		iterations: 0,
		bytes: 0,
		kinds: { bytes: 0, soup: 0, mutation: 0, subset: 0 },
		fastAccepted: 0,
		budgetStops: 0,
		memoryStops: 0,
		scaleProbes: 0,
		worstNsPerUnit: 0,
	};
}
