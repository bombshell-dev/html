import { describe, expect, it } from 'vitest';
import { rawEngine, rawParse } from './engine.ts';
import { parse, parseBytes, replay } from '../src/engine.ts';
import { PlainSink, type Node } from './dom.ts';

function tree(html: string): Node {
	return replay(parse(html), new PlainSink())[0] as Node;
}

function search(n: Node, name: string): Node | undefined {
	if (n.name === name && n.kind === 'element') return n;
	for (const c of n.children) {
		const found = search(c, name);
		if (found) return found;
	}
	return undefined;
}

function firstElement(n: Node, name: string): Node {
	const found = search(n, name);
	expect(found, `<${name}> in the tree`).toBeDefined();
	return found as Node;
}

const p = (html: string): Node => firstElement(tree(html), 'p');
const text = (html: string): string =>
	p(html)
		.children.map((c) => c.data)
		.join('');
const attr = (html: string, name: string): string | undefined =>
	p(html).attributes.find((a) => a.name === name)?.value;

describe('replay strings', () => {
	it('decodes multibyte UTF-8 in text and attributes', () => {
		const el = p('<p title="é€" data-x="日本語">héllo wörld, привет</p>');
		expect(el.attributes.map((a) => [a.name, a.value])).toEqual([
			['title', 'é€'],
			['data-x', '日本語'],
		]);
		expect(el.children[0]?.data).toBe('héllo wörld, привет');
	});

	it('keeps astral characters whole', () => {
		expect(text('<p>a😀b𝒳c</p>')).toBe('a😀b𝒳c');
		expect(attr('<p title="😀x">', 'title')).toBe('😀x');
		expect(text('<p>😀</p>')).toHaveLength(2);
	});

	it('replaces NUL where the spec does and keeps U+FFFD from the input', () => {
		expect(attr('<p title="a\0b">', 'title')).toBe('a�b');
		expect(text('<p>a\0b</p>')).toBe('ab');
		expect(text('<p>a�b</p>')).toBe('a�b');
		const comment = tree('<!--a\0b-->').children[0] as Node;
		expect(comment.data).toBe('a�b');
	});

	it('decodes character references in text', () => {
		expect(text('<p>&amp; &lt; &#x1F600; &#128512; &eacute; &notit;</p>')).toBe('& < 😀 😀 é ¬it;');
		expect(text('<p>&#0; &#xD800; &#x110000;</p>')).toBe('� � �');
	});

	it('decodes character references in attributes', () => {
		expect(attr('<p title="&amp;&#x41;&copy">', 'title')).toBe('&A©');
		expect(attr('<p title="&ampx &copy=1">', 'title')).toBe('&ampx &copy=1');
		expect(attr('<p title=&eacute;&#x1F600;>', 'title')).toBe('é😀');
	});

	it('keeps a U+FEFF inside a string', () => {
		expect(text('<p>a﻿b</p>')).toBe('a﻿b');
		expect(attr('<p title="﻿q">', 'title')).toBe('﻿q');
	});

	it('maps byte offsets to string offsets at every alignment', () => {
		for (const ch of ['é', '€', '😀']) {
			for (let pad = 0; pad < 70; pad++) {
				const lead = 'x'.repeat(pad);
				const html = `<p title="${lead}${ch}${lead}">${lead}${ch}${ch}${lead}</p><p>${ch}</p>`;
				const el = p(html);
				expect(el.attributes[0]?.value).toBe(`${lead}${ch}${lead}`);
				expect(el.children[0]?.data).toBe(`${lead}${ch}${ch}${lead}`);
			}
		}
	});

	it('gives ASCII input the same strings as the UTF-8 path', () => {
		const ascii = '<p title="a&amp;b">x &lt; y</p>';
		expect(text(ascii)).toBe('x < y');
		expect(attr(ascii, 'title')).toBe('a&b');
	});

	it('decodes each string when the input is not valid UTF-8', () => {
		const bytes = new Uint8Array([
			0x3c, 0x70, 0x3e, 0x61, 0xff, 0x62, 0xc3, 0xa9, 0x3c, 0x2f, 0x70, 0x3e,
		]);
		const el = firstElement(replay(parseBytes(bytes), new PlainSink())[0] as Node, 'p');
		expect(el.children[0]?.data).toBe('a�bé');
	});

	it('survives parsing again after a replay of a longer document', () => {
		const long = parse(`<p>${'é'.repeat(5000)}</p>`);
		const short = parse('<p>ok</p>');
		expect(firstElement(replay(long, new PlainSink())[0] as Node, 'p').children[0]?.data).toBe(
			'é'.repeat(5000),
		);
		expect(firstElement(replay(short, new PlainSink())[0] as Node, 'p').children[0]?.data).toBe(
			'ok',
		);
	});
});

// Found by test/fuzz.ts: the log must depend on the input alone, never on an earlier parse.
describe('log determinism', () => {
	// A DOCTYPE without an identifier wrote the previous DOCTYPE's identifier offset next to its -1 length.
	it('a missing DOCTYPE field does not depend on the previous parse', () => {
		const html = '<!doctype html>';
		const fresh = rawParse(rawEngine(), { html });
		const x = rawEngine();
		rawParse(x, { html: '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "about:legacy">' });
		const after = rawParse(x, { html });
		expect([...after.ops]).toEqual([...fresh.ops]);
		expect([...fresh.ops.subarray(0, 8)]).toEqual([4, 0, 10, 4, 0, -1, 0, -1]);
	});

	// The tokenizer held the open attribute as an address; an error inside its value grew the error list, which
	// moved the attribute records, and the value was written to where they had been. A fresh instance's error list
	// holds 128 errors, so 200 NULs in one value cross it.
	it('keeps an attribute value whose errors grow the error list', () => {
		const run = rawParse(rawEngine(), { html: `<a b=${'\0'.repeat(200)}>`, context: 'div' });
		const log = { ops: run.ops, text: run.text, nodeCount: run.nodeCount, fragment: true };
		const [root] = replay(log, new PlainSink());
		expect(root!.children[0]!.attributes).toEqual([
			{ name: 'b', namespace: null, prefix: null, localName: 'b', value: '\uFFFD'.repeat(200) },
		]);
	});
});
