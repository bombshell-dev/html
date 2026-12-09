import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	parse,
	parseFragment,
	type Element,
	type Node,
	type ParentNode,
	type Text,
} from '../src/index.ts';
import * as log from '../src/log.ts';
import * as sink from '../src/sink.ts';
import { caseAt } from './fuzz.ts';

const suite = new URL('../vendor/wpt/html/syntax/parsing/resources/', import.meta.url);

function* walk(node: Node): Generator<Node> {
	yield node;
	if ('children' in node) for (const child of node.children) yield* walk(child);
	if (node.type === 'element' && node.content) yield* walk(node.content);
}

const elements = (root: Node, name: string): Element[] =>
	[...walk(root)].filter((n): n is Element => n.type === 'element' && n.name === name);
const element = (root: Node, name: string): Element => elements(root, name)[0]!;
const texts = (root: Node): Text[] => [...walk(root)].filter((n): n is Text => n.type === 'text');
const encode = (s: string): Uint8Array => new TextEncoder().encode(s);
const slice = (input: string, span: { start: number; end: number }): string =>
	input.slice(span.start, span.end);

// The tree without locations, to compare with one parsed without them.
const bare = (root: Node): string =>
	JSON.stringify(root, (key, value: unknown) => (key === 'location' ? undefined : value));

/** Every location in the tree must hold these, whatever the input. */
let located = 0;

function checkLocations(input: string, root: Node): string[] {
	const problems: string[] = [];
	const lower = input.toLowerCase().replaceAll('\0', '\uFFFD');
	for (const node of walk(root)) {
		if (!('location' in node) || node.location === undefined) continue;
		const loc = node.location;
		located++;
		const at = `${node.type} ${'name' in node ? node.name : ''} ${JSON.stringify(loc)}`;
		if (!(loc.start >= 0 && loc.start <= loc.end && loc.end <= input.length)) {
			problems.push(`${at}: out of range`);
			continue;
		}
		const source = lower.slice(loc.start, loc.end);
		if (node.type === 'element') {
			const { startTag, endTag } = node.location!;
			const tag = lower.slice(startTag.start, startTag.end);
			const name = node.name.toLowerCase();
			const named =
				tag.startsWith(`<${name}`) ||
				tag.startsWith(`</${name}`) ||
				(name === 'img' && tag.startsWith('<image'));
			if (startTag.start !== loc.start || !named || !tag.endsWith('>')) {
				problems.push(`${at}: start tag ${JSON.stringify(tag)}`);
			}
			if (loc.end < startTag.end) problems.push(`${at}: ends inside its start tag`);
			if (endTag) {
				const end = lower.slice(endTag.start, endTag.end);
				if (!end.startsWith(`</${name}`) || !end.endsWith('>') || endTag.end !== loc.end) {
					problems.push(`${at}: end tag ${JSON.stringify(end)}`);
				}
			}
		} else if (node.type === 'doctype') {
			if (!source.startsWith('<!doctype')) problems.push(`${at}: ${JSON.stringify(source)}`);
		} else if (node.type === 'comment' || node.type === 'processing-instruction') {
			if (!/^<[!?/]/.test(source) || !(source.endsWith('>') || loc.end === input.length)) {
				problems.push(`${at}: ${JSON.stringify(source)}`);
			}
		} else if (node.type === 'text') {
			// Text the parser does not change starts and ends its source, which holds it in order: one text node may
			// join runs the parser kept around characters it dropped. References, CRs and NULs change text.
			const raw = input.slice(loc.start, loc.end);
			if (!/[&\r\0]/.test(raw) && !spans(node.data, raw)) {
				problems.push(`${at}: ${JSON.stringify(node.data)} from ${JSON.stringify(raw)}`);
			}
		}
	}
	// Children start inside their parent element, and end inside it unless an end tag ended it while it stayed open
	// (body, html, head), after which the parser may still add to it. A copy of an element, which shares its start
	// tag, starts where that element does, before the parent the copy goes in.
	const tags = new Map<number, number>();
	for (const node of walk(root)) {
		if (node.type === 'element' && node.location) {
			const at = node.location.startTag.start;
			tags.set(at, (tags.get(at) ?? 0) + 1);
		}
	}
	for (const node of walk(root)) {
		if (node.type !== 'element' || !node.location) continue;
		const parent = node.location;
		for (const child of node.children) {
			const loc = child.location;
			if (!loc) continue;
			const copy = child.type === 'element' && tags.get(child.location!.startTag.start)! > 1;
			if ((!copy && loc.start < parent.start) || (!parent.endTag && loc.end > parent.end)) {
				problems.push(
					`${child.type} ${'name' in child ? child.name : ''} ${JSON.stringify(loc)} outside ${node.name} ${JSON.stringify(parent)}`,
				);
			}
		}
	}
	return problems;
}

// Whether data starts and ends raw and is a subsequence of it.
function spans(data: string, raw: string): boolean {
	if (data[0] !== raw[0] || data.at(-1) !== raw.at(-1)) return false;
	let at = 0;
	for (const c of data) {
		at = raw.indexOf(c, at) + 1;
		if (at === 0) return false;
	}
	return true;
}

function datInputs(): { data: string; fragment?: string }[] {
	const inputs: { data: string; fragment?: string }[] = [];
	for (const file of readdirSync(suite).filter((f) => f.endsWith('.dat'))) {
		const sections = readFileSync(new URL(file, suite), 'utf8')
			.split(/^#data\n/m)
			.slice(1);
		for (const section of sections) {
			const end = section.search(
				/^#(errors|new-errors|document-fragment|script-off|script-on|document)$/m,
			);
			const data = section.slice(0, end === -1 ? undefined : end).replace(/\n$/, '');
			const fragment = /^#document-fragment\n(.*)$/m.exec(section)?.[1];
			inputs.push({ data, fragment: fragment?.includes(' ') ? undefined : fragment });
		}
	}
	return inputs;
}

describe('source locations', () => {
	it('are off by default', () => {
		const doc = parse('<p>a</p>');
		expect([...walk(doc)].some((n) => 'location' in n)).toBe(false);
		expect(log.parse('<p>a</p>').locations).toBeUndefined();
	});

	it('locate a script and its text, as a test harness needs for stack traces', () => {
		const input = '<!doctype html>\n<title>t</title>\n<script>\nfoo();\n</script>\n';
		const doc = parse(input, { locations: true });
		const script = element(doc, 'script');
		const { startTag, endTag } = script.location!;
		expect(slice(input, startTag)).toBe('<script>');
		expect(slice(input, endTag!)).toBe('</script>');
		expect(input.slice(startTag.end, endTag!.start)).toBe((script.children[0] as Text).data);
		expect(slice(input, (script.children[0] as Text).location!)).toBe('\nfoo();\n');
	});

	it('give elements their start and end tags', () => {
		const input = '<div id=a><p>one</p><p>two<div>three</div></div>';
		const doc = parse(input, { locations: true });
		const [p1, p2] = elements(doc, 'p');
		const [outer, inner] = elements(doc, 'div');
		expect(outer!.location).toEqual({
			start: 0,
			end: input.length,
			startTag: { start: 0, end: 10 },
			endTag: { start: input.length - 6, end: input.length },
		});
		expect(slice(input, p1!.location!)).toBe('<p>one</p>');
		// An implied end: the second p ends where the div that closed it starts.
		expect(p2!.location!.endTag).toBeUndefined();
		expect(slice(input, p2!.location!)).toBe('<p>two');
		expect(slice(input, inner!.location!)).toBe('<div>three</div>');
	});

	it('end void and self-closing elements with their start tag', () => {
		const input = '<p>a<br>b<svg><path/></svg>';
		const doc = parse(input, { locations: true });
		const br = element(doc, 'br');
		expect(br.location).toEqual({ start: 4, end: 8, startTag: { start: 4, end: 8 } });
		expect(slice(input, element(doc, 'path').location!)).toBe('<path/>');
		expect(slice(input, element(doc, 'svg').location!)).toBe('<svg><path/></svg>');
	});

	it('end what the input leaves open at its end', () => {
		const input = '<div><span>x';
		const doc = parse(input, { locations: true });
		expect(element(doc, 'span').location!.end).toBe(input.length);
		expect(element(doc, 'div').location!.end).toBe(input.length);
	});

	it('leave implied elements without one', () => {
		const doc = parse('<p>x', { locations: true });
		expect(element(doc, 'html').location).toBeUndefined();
		expect(element(doc, 'head').location).toBeUndefined();
		expect(element(doc, 'body').location).toBeUndefined();
		const table = parse('<table><tr><td>x', { locations: true });
		expect(element(table, 'tbody').location).toBeUndefined();
		expect(element(table, 'tr').location).toBeDefined();
	});

	it('end body and html with their end tags, which leave them open', () => {
		const input = '<html><body><p>x</p></body></html>\n';
		const doc = parse(input, { locations: true });
		expect(slice(input, element(doc, 'body').location!.endTag!)).toBe('</body>');
		expect(slice(input, element(doc, 'html').location!.endTag!)).toBe('</html>');
		expect(element(doc, 'html').location!.start).toBe(0);
		// What follows </html> goes in body, which with no end tag of its own covers it.
		const after = '<html><body>x</html>\n';
		expect(element(parse(after, { locations: true }), 'body').location!.end).toBe(after.length);
	});

	it('end an element the adoption agency replaces where the token that replaced it starts', () => {
		const input = '<a>1<b>2<div>3</a>';
		const [b] = elements(parse(input, { locations: true }), 'b');
		expect(b!.location!.end).toBe(input.indexOf('</a>'));
	});

	it('give an end tag that HTML rules process only to HTML elements', () => {
		const input = '<table><tr><td><svg><td><foreignObject><span></td>';
		const [td, svgTd] = elements(parse(input, { locations: true }), 'td');
		expect(slice(input, td!.location!.endTag!)).toBe('</td>');
		expect(svgTd!.location).toEqual({ start: 20, end: 45, startTag: { start: 20, end: 24 } });
	});

	it('start a copy of an element where the element it copies starts', () => {
		const input = '<b>1<p>2</b>3</p>';
		const doc = parse(input, { locations: true });
		const [b, copy] = elements(doc, 'b');
		expect(copy!.location!.startTag).toEqual(b!.location!.startTag);
		expect(slice(input, b!.location!.startTag)).toBe('<b>');
	});

	it('locate comments, doctypes and processing instructions', () => {
		const input = '<!DOCTYPE html><!-- a --><svg><?pi x?></svg>';
		const doc = parse(input, { locations: true });
		const [doctype, comment] = doc.children;
		expect(slice(input, doctype!.location!)).toBe('<!DOCTYPE html>');
		expect(slice(input, comment!.location!)).toBe('<!-- a -->');
		const [pi] = element(doc, 'svg').children;
		expect(pi!.type).toBe('processing-instruction');
		expect(slice(input, pi!.location!)).toBe('<?pi x?>');
	});

	it('locate text exactly through character references and CRLF', () => {
		const input = '<!doctype html>\r\n<p>Hello &amp; bye\r\nnow</p>';
		const doc = parse(input, { locations: true });
		const [text] = element(doc, 'p').children as Text[];
		expect(text!.data).toBe('Hello & bye\nnow');
		expect(slice(input, text!.location!)).toBe('Hello &amp; bye\r\nnow');
		// A text node that starts with CRLF starts with its CR.
		const crlf = '<p>\r\nx</p>';
		expect(slice(crlf, texts(parse(crlf, { locations: true }))[0]!.location!)).toBe('\r\nx');
	});

	it('locate the part of a text token that becomes a node', () => {
		// The whitespace before "Hello" is dropped before html, and the CRLF does not count twice.
		const input = '<!doctype html>\r\n \r\nHello';
		const doc = parse(input, { locations: true });
		const [text] = texts(doc);
		expect(slice(input, text!.location!)).toBe('Hello');
		// In head, whitespace stays there, a reference to a space included, and the rest closes head.
		const head = '<head> &#32;x</head>';
		const split = parse(head, { locations: true });
		const [ws, x] = texts(split);
		expect(slice(head, ws!.location!)).toBe(' &#32;');
		expect(slice(head, x!.location!)).toBe('x');
		expect(element(split, 'head').location!.end).toBe(12);
	});

	it('skip the newline after pre', () => {
		const input = '<pre>\nx</pre><textarea>\r\ny</textarea>';
		const doc = parse(input, { locations: true });
		const [x, y] = texts(doc);
		expect(slice(input, x!.location!)).toBe('x');
		expect(slice(input, y!.location!)).toBe('y');
	});

	it('count UTF-16 code units, for strings and bytes', () => {
		const input = '<p>é😀</p><b>x</b>';
		const fromString = parse(input, { locations: true });
		expect(slice(input, element(fromString, 'b').location!)).toBe('<b>x</b>');
		const bytes = new TextEncoder().encode('﻿' + input);
		const fromBytes = parse(bytes, { locations: true });
		expect(element(fromBytes, 'b').location).toEqual(element(fromString, 'b').location);
		expect(texts(fromBytes)[0]!.location).toEqual({ start: 3, end: 6 });
		// A truncated sequence decodes to one U+FFFD, which counts as one unit.
		const truncated = new Uint8Array([...encode('<p>'), 0xe2, 0x82, ...encode('<b>x</b>')]);
		const invalid = parse(truncated, { locations: true });
		expect(texts(invalid)[0]!.location).toEqual({ start: 3, end: 4 });
		expect(element(invalid, 'b').location!.startTag).toEqual({ start: 4, end: 7 });
	});

	it('locate fragments, which skip the fast path', () => {
		const input = '<b>x</b>y';
		const fragment = parseFragment(input, { context: 'div', locations: true });
		expect(slice(input, (fragment.children[0] as Element).location!)).toBe('<b>x</b>');
		expect(slice(input, (fragment.children[1] as Text).location!)).toBe('y');
	});

	it('reach a sink through setLocation', () => {
		const calls: [string, unknown][] = [];
		const names = new Map<object, string>();
		const builder: sink.TreeSink<object> = {
			createRoot: () => ({}),
			createElement: (name) => {
				const n = {};
				names.set(n, name);
				return n;
			},
			createText: () => ({}),
			createComment: () => ({}),
			createDoctype: () => ({}),
			createProcessingInstruction: () => ({}),
			templateContents: () => ({}),
			insert: () => {},
			remove: () => {},
			moveChildren: () => {},
			appendText: () => {},
			addAttributes: () => {},
			setQuirksMode: () => {},
			setLocation: (node, location) => calls.push([names.get(node) ?? '#text', location]),
		};
		sink.parse('<i>x</i>', { sink: builder, locations: true });
		expect(calls).toEqual([
			['i', { start: 0, end: 8, startTag: { start: 0, end: 3 }, endTag: { start: 4, end: 8 } }],
			['#text', { start: 3, end: 4 }],
		]);
	});

	it('hold over the WPT tree-construction inputs, and change no tree', () => {
		const problems: string[] = [];
		for (const { data, fragment } of datInputs()) {
			for (const scripting of [false, true]) {
				const parseIt = (locations: boolean): ParentNode =>
					fragment === undefined
						? parse(data, { scripting, locations })
						: parseFragment(data, { context: fragment, scripting, locations });
				const tree = parseIt(true);
				if (bare(tree) !== bare(parseIt(false)))
					problems.push(`${JSON.stringify(data)}: tree differs`);
				for (const p of checkLocations(data, tree)) problems.push(`${JSON.stringify(data)}: ${p}`);
			}
		}
		expect(problems).toEqual([]);
		expect(located).toBeGreaterThan(10_000);
	});

	it('hold over fuzzed input, and change no tree', () => {
		const problems: string[] = [];
		// Invalid UTF-8 decodes to replacement characters, so only well-formed input is checked against its text.
		const decoder = new TextDecoder('utf-8', { fatal: true });
		let checked = 0;
		for (let i = 0; i < 1500; i++) {
			const { input } = caseAt(20261207, i);
			const tree = parse(input, { locations: true });
			if (bare(tree) !== bare(parse(input))) problems.push(`#${i}: tree differs`);
			let text: string;
			try {
				text = decoder.decode(input);
			} catch {
				continue;
			}
			checked++;
			for (const p of checkLocations(text, tree)) problems.push(`#${i}: ${p}`);
		}
		expect(checked).toBeGreaterThan(500);
		expect(problems).toEqual([]);
	});
});
