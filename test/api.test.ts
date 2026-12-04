import { describe, expect, it } from 'vitest';
import {
	InputError,
	LimitError,
	Namespace,
	parse,
	parseFragment,
	type ChildNode,
	type Element,
	type Node,
} from '../src/index.ts';
import * as log from '../src/log.ts';
import * as sink from '../src/sink.ts';

// A compact rendering of the default tree, so each case asserts one literal string.
function show(n: Node): string {
	switch (n.type) {
		case 'document':
			return `#document(${n.mode})[${n.children.map(show).join(',')}]`;
		case 'fragment':
			return `#fragment[${n.children.map(show).join(',')}]`;
		case 'element': {
			const attrs = n.attributes.map((a) => ` ${a.name}=${JSON.stringify(a.value)}`).join('');
			const content = n.content ? ` content=${show(n.content)}` : '';
			return `<${n.name}${attrs}${content}>[${n.children.map(show).join(',')}]`;
		}
		case 'text':
			return JSON.stringify(n.data);
		case 'comment':
			return `<!--${n.data}-->`;
		case 'doctype':
			return `<!doctype ${n.name}>`;
		case 'processing-instruction':
			return `<?${n.target} ${n.data}?>`;
	}
}

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const first = (children: ChildNode[]): Element => children[0] as Element;

describe('parse', () => {
	it('builds a document tree', () => {
		expect(show(parse('<!doctype html><title>t</title><p class=a>hi<b>x</p><!--c-->'))).toBe(
			'#document(no-quirks)[<!doctype html>,<html>[<head>[<title>["t"]],<body>[<p class="a">["hi",<b>["x"]],<!--c-->]]]',
		);
	});

	it('records the quirks mode', () => {
		expect(parse('<p>').mode).toBe('quirks');
	});

	it('applies the scripting flag', () => {
		const noscript = (scripting: boolean): string =>
			show(parseFragment('<noscript><b>x</b></noscript>', { context: 'div', scripting }));
		expect(noscript(true)).toBe('#fragment[<noscript>["<b>x</b>"]]');
		expect(noscript(false)).toBe('#fragment[<noscript>[<b>["x"]]]');
	});
});

describe('parseFragment', () => {
	it('parses in a context element named by a string', () => {
		expect(show(parseFragment('<td>1<td>2', { context: 'tr' }))).toBe(
			'#fragment[<td>["1"],<td>["2"]]',
		);
	});

	it('parses in a FragmentContext', () => {
		const svg = parseFragment('<circle/>', { context: { name: 'svg', namespace: Namespace.SVG } });
		expect(first(svg.children).namespace).toBe(Namespace.SVG);
	});

	it('puts template contents on content', () => {
		expect(show(parseFragment('<template><i>x</i></template>', { context: 'div' }))).toBe(
			'#fragment[<template content=#fragment[<i>["x"]]>[]]',
		);
	});

	it('reorders through the adoption agency and foster parenting', () => {
		expect(show(parseFragment('<b>1<p>2</b>3</p>', { context: 'div' }))).toBe(
			'#fragment[<b>["1"],<p>[<b>["2"],"3"]]',
		);
		expect(show(parseFragment('<table>x<tr><td>y</table>', { context: 'div' }))).toBe(
			'#fragment["x",<table>[<tbody>[<tr>[<td>["y"]]]]]',
		);
	});
});

describe('input', () => {
	it('decodes bytes as UTF-8 and drops a byte order mark', () => {
		const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('<b>é</b>')]);
		expect(show(parseFragment(bytes, { context: 'div' }))).toBe('#fragment[<b>["é"]]');
	});

	it('keeps a string’s leading U+FEFF, which is text', () => {
		expect(show(parseFragment('﻿x', { context: 'div' }))).toBe('#fragment["﻿x"]');
	});

	it('joins an iterable of strings across a split surrogate pair', () => {
		expect(show(parseFragment(['<b>\uD83D', '\uDE00</b>'], { context: 'div' }))).toBe(
			'#fragment[<b>["😀"]]',
		);
	});

	it('joins an iterable of bytes across a split UTF-8 sequence', () => {
		const chunks = [encode('<b>é').subarray(0, 4), encode('é</b>').subarray(1)];
		expect(show(parseFragment(chunks, { context: 'div' }))).toBe('#fragment[<b>["é"]]');
	});

	it('takes mixed chunks from an async iterable and returns a promise', async () => {
		async function* chunks(): AsyncGenerator<string | Uint8Array> {
			yield '<ul><li>a';
			yield encode('<li>b</ul>');
		}
		const result = parseFragment(chunks(), { context: 'div' });
		expect(result).toBeInstanceOf(Promise);
		expect(show(await result)).toBe('#fragment[<ul>[<li>["a"],<li>["b"]]]');
	});

	it('takes a ReadableStream', async () => {
		const stream = new ReadableStream<string>({
			start(c) {
				c.enqueue('<p>s');
				c.enqueue('tream');
				c.close();
			},
		});
		expect(show(await parseFragment(stream, { context: 'div' }))).toBe('#fragment[<p>["stream"]]');
	});

	it('takes an empty iterable as empty input', () => {
		expect(show(parseFragment([], { context: 'div' }))).toBe('#fragment[]');
	});

	it('rejects input that is not text', () => {
		expect(() => parse(42 as never)).toThrow(new InputError('input', 'number'));
		expect(() => parse([1] as never)).toThrow(new InputError('chunk', 'number'));
		expect(new InputError('input', 'number').message).toBe(
			'html input must be a string, a Uint8Array, an iterable or a stream, not number',
		);
	});
});

describe('layers', () => {
	it('log returns an op log that replays into the same tree', () => {
		const opLog = log.parseFragment('<p>x', { context: 'div' });
		expect(opLog.fragment).toBe(true);
		expect(opLog.nodeCount).toBe(3);
		const names: string[] = [];
		log.replay(opLog, {
			createRoot: () => 'root',
			createElement: (name: string) => (names.push(name), name),
			createText: (data: string) => (names.push(data), data),
			insert: () => {},
		} as unknown as log.TreeSink<string>);
		expect(names).toEqual(['p', 'x']);
	});

	it('sink returns the root it created, and an over-budget parse never reaches the sink', () => {
		const calls: string[] = [];
		const recorder = new Proxy({} as sink.TreeSink<string>, {
			get: (_, method: string) => () => (calls.push(method), method),
		});
		expect(sink.parseFragment('<p>', { context: 'div', sink: recorder })).toBe('createRoot');
		expect(calls).toEqual(['createRoot', 'createElement', 'insert']);
		calls.length = 0;
		expect(() => sink.parse('<p>'.repeat(100), { sink: recorder, limits: { nodes: 10 } })).toThrow(
			LimitError,
		);
		expect(calls).toEqual([]);
	});
});
