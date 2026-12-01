// Inputs that drive one tree construction loop as hard as the input's size allows. Each builds a document (or a
// fragment in `context`) of size proportional to n, so parse time should grow linearly in n. scripts/adversarial.ts
// times them at two sizes; test/complexity.test.ts checks their growth so a reintroduced quadratic fails CI.

import { collidingNames } from './collisions.ts';

export interface AdversarialCase {
	name: string;
	build(n: number): string;
	context?: string;
}

const times = (n: number, f: (i: number) => string): string => {
	let s = '';
	for (let i = 0; i < n; i++) s += f(i);
	return s;
};
const rep = (s: string, n: number): string => s.repeat(n);
const each = (names: string[], f: (name: string) => string): string => names.map(f).join('');
const attrs = (n: number, prefix = 'a'): string => times(n, (i) => ` ${prefix}${i}=v`);

export const cases: AdversarialCase[] = [
	// The list of active formatting elements.
	{ name: 'noah distinct', build: (n) => times(n, (i) => `<b id=${i}>x`) },
	{ name: 'noah identical', build: (n) => rep('<b>x', n) },
	{
		name: 'noah earliest deep',
		build: (n) => `<i><i><i>${times(n, (i) => `<b id=${i}>`)}${rep('<i>x', n)}`,
	},
	{ name: 'noah wide attributes', build: (n) => rep(`<b${attrs(n >> 2)}>`, 4) },
	{ name: 'noah in cell', build: (n) => `<table><tr><td>${times(n, (i) => `<b id=${i}>x`)}` },
	{ name: 'markers', build: (n) => rep('<object>', n) + rep('<b>x', n) + rep('</object>', n) },
	{ name: 'clear to marker', build: (n) => `<table><tr>${rep('<td><b><i><u>x</td>', n)}` },
	{ name: 'reconstruct after p', build: (n) => rep('<p><b><i>x</p>', n) },
	// The adoption agency algorithm.
	{ name: 'adoption climb', build: (n) => `<b>${rep('<div>', n)}${rep('</b>', n >> 3)}` },
	{ name: 'adoption removals', build: (n) => `<b>${rep('<span><div>', n)}${rep('</b>', n >> 3)}` },
	{
		name: 'adoption deep list',
		build: (n) => `<b><table>${times(n, (i) => `<i id=${i}>`)}${rep('</b>', n)}`,
	},
	{
		name: 'adoption clones',
		build: (n) => `<b>${times(n, (i) => `<i id=${i}>`)}<div>${rep('</b>x', n >> 3)}`,
	},
	{
		name: 'adoption nested',
		build: (n) => rep('<b><i><u><s>', n >> 2) + rep('<div>', n) + rep('</b></i></u></s>', n >> 5),
	},
	{ name: 'a start deep', build: (n) => `<a>${rep('<div>', n)}${rep('<a>', n >> 3)}` },
	{
		name: 'a start in table',
		build: (n) => `<a><table>${times(n, (i) => `<i id=${i}>`)}${rep('<a>', n)}`,
	},
	{ name: 'nobr deep', build: (n) => `<nobr>${rep('<div>', n)}${rep('<nobr>', n >> 3)}` },
	{ name: 'nobr repeated', build: (n) => rep('<nobr>x', n) },
	// The stack of open elements.
	{ name: 'foreign end walk', build: (n) => `<svg>${rep('<g>', n)}${rep('</x>', n)}` },
	{ name: 'foreign html end walk', build: (n) => `<math>${rep('<mrow>', n)}${rep('</div>', n)}` },
	{
		name: 'foreign camelcase end',
		build: (n) => `<svg>${rep('<foreignObject><svg>', n >> 1)}${rep('</foreignobject>', n >> 1)}`,
	},
	{ name: 'foreign breakout', build: (n) => rep(`<svg>${rep('<g>', 8)}<p>`, n >> 3) },
	{ name: 'custom end walk', build: (n) => rep('<x-a>', n) + rep('</x-b>', n) },
	{ name: 'custom end match', build: (n) => rep('<x-a><x-b>', n >> 1) + rep('</x-a>', n >> 1) },
	{ name: 'unknown end walk', build: (n) => rep('<span>', n) + rep('</sarcasm>', n) },
	{ name: 'reset mode table', build: (n) => rep('<div>', n) + rep('<table></table>', n) },
	{ name: 'reset mode template', build: (n) => rep('<div>', n) + rep('<template></template>', n) },
	{ name: 'nested tables', build: (n) => rep('<table><tr><td>', n) + rep('</table>', n) },
	{ name: 'nested tables text', build: (n) => rep('<table><tr><td>x', n) },
	{ name: 'table in table', build: (n) => rep('<div>', n) + rep('<table><table>', n) },
	{ name: 'foster parenting', build: (n) => `<table>${rep('<span>x', n)}` },
	{ name: 'foster deep', build: (n) => `<table><tr>${rep('<div>x', n)}${rep('</table>', 2)}` },
	{ name: 'table text', build: (n) => `<table>${rep(' x<!---->', n)}` },
	{ name: 'rows', build: (n) => `<table>${rep('<tr>', n)}` },
	{ name: 'captions', build: (n) => rep('<table><caption>', n) + rep('</table>', n) },
	{ name: 'templates', build: (n) => rep('<template>', n) + rep('</template>', n) },
	{ name: 'templates at eof', build: (n) => rep('<template>', n) },
	{ name: 'tables at eof', build: (n) => rep('<table><tr><td>', n) },
	{ name: 'p closing', build: (n) => `<p>${rep('<span>', n)}${rep('<p>', n)}` },
	{ name: 'p in button scope', build: (n) => rep('<p><button>', n) + rep('<div>', n) },
	{ name: 'li closing', build: (n) => `<ul>${rep('<span>', n)}${rep('<li>', n)}` },
	{ name: 'li deep', build: (n) => rep('<ul><li><div>', n) },
	{ name: 'dd dt', build: (n) => `<dl>${rep('<dt><dd>', n)}` },
	{ name: 'headings', build: (n) => rep('<h1><span>', n) + rep('</h2>', n) },
	{
		name: 'implied end tags',
		build: (n) => rep('<p><li><dd><dt><rb><rp><rt>', n >> 2) + rep('</div>', n),
	},
	{ name: 'select options', build: (n) => `<select>${rep('<option><optgroup>', n)}` },
	{ name: 'form removal', build: (n) => rep('<div>', n) + rep('<form><span></form>', n) },
	{ name: 'form deep', build: (n) => `<form>${rep('<div>', n)}</form>${rep('<form></form>', n)}` },
	{
		name: 'form in fragment',
		context: 'div',
		build: (n) => `<form>${rep('<span>', n)}</form>${rep('<body>', n)}`,
	},
	{ name: 'head elements after head', build: (n) => `<head></head>${rep('<meta>', n)}` },
	{ name: 'frameset', build: (n) => rep('<frameset>', n) + rep('</frameset>', n) },
	{ name: 'comments deep', build: (n) => rep('<div>', n) + rep('<!--x-->', n) },
	{ name: 'after body comments', build: (n) => `</html>${rep('<!--x-->', n)}` },
	// Attributes.
	{ name: 'many attributes', build: (n) => `<div${attrs(n)}>` },
	{ name: 'duplicate attributes', build: (n) => `<div${rep(' a', n)}>` },
	{ name: 'repeated attributes', build: (n) => `<div${attrs(n >> 1)}${attrs(n >> 1)}>` },
	{ name: 'html merges', build: (n) => times(n, (i) => `<html a${i}>`) },
	{ name: 'body merges', build: (n) => times(n, (i) => `<body a${i}>`) },
	{ name: 'html merge wide', build: (n) => rep(`<html${attrs(n >> 1)}>`, 2) },
	{ name: 'svg attributes', build: (n) => `<svg${attrs(n, 'viewbox')}>` },
	{ name: 'unclosed tags', build: (n) => rep('<div', n) },
	// The tokenizer.
	{ name: 'comment dashes', build: (n) => `<!--${rep('--!', n)}-->` },
	{ name: 'character references', build: (n) => rep('&amp;&noti&#x41;&#0;', n >> 2) },
	{ name: 'long numeric reference', build: (n) => `&#x${rep('0', n)}41;` },
	{ name: 'script escapes', build: (n) => `<script>${rep('<!--<script>', n)}</script>` },
	{ name: 'rawtext near end tags', build: (n) => `<textarea>${rep('</textare', n)}</textarea>` },
	{ name: 'long attribute value', build: (n) => `<div a="${rep('x&amp;', n)}">` },
	{ name: 'cdata brackets', build: (n) => `<svg><![CDATA[${rep(']]', n)}]]>` },
	// Names crafted to collide in the unseeded FNV-1a hash (test/collisions.ts).
	{ name: 'colliding custom tags', build: (n) => each(collidingNames(n), (s) => `<${s}>`) },
	{ name: 'colliding ark values', build: (n) => each(collidingNames(n), (s) => `<b id=${s}>x`) },
	{
		name: 'colliding attribute names',
		build: (n) => `<div${each(collidingNames(n), (s) => ` ${s}`)}>`,
	},
	{ name: 'colliding html merges', build: (n) => each(collidingNames(n), (s) => `<html ${s}>`) },
];

export interface Growth {
	/** Best CPU time at n and at 8n, in ms. */
	small: number;
	large: number;
	/** large / small, with small floored at FLOOR_MS so timer resolution cannot inflate it. */
	ratio: number;
}

/** The input grows this much between the two sizes. Linear time gives a ratio near 8, quadratic near 64. */
export const SCALE = 8;
const FLOOR_MS = 0.25;

// The main thread's CPU time in ms: unlike wall time, it does not count the time other processes take the core.
// Node before 23.9 lacks threadCpuUsage; the process's CPU time also counts V8's helper threads.
const cpu = (): number => {
	const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
	return (user + system) / 1000;
};

/**
 * Times case c at n and SCALE * n in CPU time, alternating the two sizes so what load still costs (cache and memory
 * bandwidth shared with other processes) hits both, and keeps the best of up to `runs` of each. Stops early once the
 * ratio is clearly linear.
 */
export interface GrowthOptions {
	n: number;
	run: (html: string, context?: string) => void;
	runs?: number;
}

export function growth(c: AdversarialCase, { n, run, runs = 5 }: GrowthOptions): Growth {
	const small = c.build(n);
	const large = c.build(n * SCALE);
	const time = (html: string): number => {
		const t = cpu();
		run(html, c.context);
		return cpu() - t;
	};
	time(small);
	time(large);
	let s = Infinity;
	let l = Infinity;
	for (let k = 0; k < runs; k++) {
		s = Math.min(s, time(small));
		l = Math.min(l, time(large));
		if (l / Math.max(s, FLOOR_MS) < 1.5 * SCALE) break;
	}
	return { small: s, large: l, ratio: l / Math.max(s, FLOOR_MS) };
}
