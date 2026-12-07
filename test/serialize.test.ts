import { readdirSync, readFileSync } from 'node:fs';
import { serialize as parse5Serialize, serializeOuter as parse5SerializeOuter } from 'parse5';
import { describe, expect, it } from 'vitest';
import {
	Namespace,
	parse,
	parseFragment,
	serialize,
	serializeOuter,
	type Element,
	type Node,
	type ParentNode,
} from '../src/index.ts';
import * as sink from '../src/sink.ts';
import { mixedFragment, rng, wptFragments } from './fragments.ts';

const root = new URL('../', import.meta.url);

// parse5's serializer reading the same plain tree, so a difference is the serializer's and not the parser's.
function parse5Adapter(tree: Node): object {
	const parents = new Map<Node, Node>();
	const walk = (n: Node): void => {
		const kids =
			n.type === 'element' && n.content
				? [...n.children, ...n.content.children]
				: 'children' in n
					? n.children
					: [];
		for (const c of kids) {
			parents.set(
				c,
				n.type === 'element' && n.content?.children.includes(c as never) ? n.content : n,
			);
			walk(c);
		}
	};
	walk(tree);
	return {
		getChildNodes: (n: ParentNode) => n.children,
		getParentNode: (n: Node) => parents.get(n) ?? null,
		getTagName: (n: Element) => n.name,
		getNamespaceURI: (n: Element) => n.namespace,
		getAttrList: (n: Element) =>
			n.attributes.map((a) => ({
				name: a.localName,
				value: a.value,
				namespace: a.namespace ?? undefined,
				prefix: a.prefix ?? undefined,
			})),
		getTemplateContent: (n: Element) => n.content,
		getTextNodeContent: (n: { data: string }) => n.data,
		getCommentNodeContent: (n: { data: string }) => n.data,
		getDocumentTypeNodeName: (n: { name: string }) => n.name,
		isElementNode: (n: Node) => n.type === 'element',
		isTextNode: (n: Node) => n.type === 'text',
		isCommentNode: (n: Node) => n.type === 'comment',
		isDocumentTypeNode: (n: Node) => n.type === 'doctype',
	};
}

// A WPT context spec: `td`, or `svg path` for a foreign element.
function context(spec: string): { name: string; namespace: sink.ElementNamespace } {
	const [ns, name] = spec.includes(' ') ? spec.split(' ') : ['html', spec];
	const namespace =
		ns === 'svg' ? Namespace.SVG : ns === 'math' ? Namespace.MathML : Namespace.HTML;
	return { name: name!, namespace };
}

// parse5 8.1 predates processing instructions in HTML and drops them, so both sides compare the tree without them.
// The round trip test below covers them.
function withoutPIs(n: Node): void {
	if (!('children' in n)) return;
	n.children = n.children.filter((c) => c.type !== 'processing-instruction');
	for (const c of n.children) withoutPIs(c);
	if (n.type === 'element' && n.content) withoutPIs(n.content);
}

const theirs = (tree: Node, scripting: boolean): string =>
	parse5Serialize(tree as never, {
		treeAdapter: parse5Adapter(tree) as never,
		scriptingEnabled: scripting,
	});

describe('serialize matches parse5', () => {
	const { fragment, body } = wptFragments();

	it('on WPT tree-construction documents', () => {
		let n = 0;
		for (const c of body) {
			const tree = parse(c.html, { scripting: c.scripting });
			withoutPIs(tree);
			expect(serialize(tree, { scripting: c.scripting }), c.html).toBe(
				theirs(tree, c.scripting === true),
			);
			n++;
		}
		expect(n).toBeGreaterThan(3000);
	});

	it('on WPT tree-construction fragments', () => {
		for (const c of fragment) {
			const tree = parseFragment(c.html, { context: context(c.context), scripting: c.scripting });
			withoutPIs(tree);
			expect(serialize(tree, { scripting: c.scripting }), c.html).toBe(
				theirs(tree, c.scripting === true),
			);
		}
	});

	it('on the corpus documents', () => {
		const dir = new URL('vendor/corpus/', root);
		for (const file of readdirSync(dir).filter((f) => f.endsWith('.html'))) {
			const tree = parse(readFileSync(new URL(file, dir), 'utf8'), { scripting: true });
			withoutPIs(tree);
			expect(serialize(tree, { scripting: true }) === theirs(tree, true), file).toBe(true);
		}
	});

	it('on generated fragments', () => {
		const r = rng(0x5e71a1);
		for (let i = 0; i < 2000; i++) {
			const c = mixedFragment(r);
			const tree = parseFragment(c.html, { context: context(c.context), scripting: c.scripting });
			withoutPIs(tree);
			expect(serialize(tree, { scripting: c.scripting }), c.html).toBe(
				theirs(tree, c.scripting === true),
			);
		}
	});

	it('serializes an element itself as parse5 does', () => {
		const tree = parseFragment('<p id="a&quot;b">x<br>y</p>', { context: 'div' });
		const p = tree.children[0]!;
		expect(serializeOuter(p)).toBe(
			parse5SerializeOuter(p as never, { treeAdapter: parse5Adapter(tree) as never }),
		);
	});
});

const inner = (html: string, options?: { scripting?: boolean }): string =>
	serialize(parseFragment(html, { context: 'div', ...options }), options);

describe('serialize', () => {
	it('escapes text', () => {
		expect(inner('a &amp; b &lt; c &gt; d&nbsp;e "f"')).toBe('a &amp; b &lt; c &gt; d&nbsp;e "f"');
	});

	it('escapes attribute values, including < and >', () => {
		expect(inner("<b title='a&amp;\"<>&nbsp;'></b>")).toBe(
			'<b title="a&amp;&quot;&lt;&gt;&nbsp;"></b>',
		);
	});

	it('writes raw text parents unescaped', () => {
		for (const tag of ['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes']) {
			expect(inner(`<${tag}>a<b>&amp;</${tag}>`)).toBe(`<${tag}>a<b>&amp;</${tag}>`);
		}
		expect(inner('<plaintext>a<b>&')).toBe('<plaintext>a<b>&</plaintext>');
	});

	// An SVG style or script is foreign content: its text parses as markup, so writing it raw would let a reparse
	// close the element early and create live elements (mutation XSS).
	it('escapes text in SVG style and script', () => {
		const html =
			'<svg><style>a&lt;/style&gt;&lt;img onerror=x&gt;</style><script>&lt;b&gt;</script></svg>';
		const out = inner(html);
		expect(out).toBe(html);
		expect(inner(out)).toBe(out);
	});

	it("serializes the children of the element it is given by that element's rules", () => {
		const div = (html: string): ParentNode =>
			parseFragment(html, { context: 'div' }).children[0] as ParentNode;
		expect(serialize(div('<script>a<b</script>'))).toBe('a<b');
		expect(serialize(div('<svg><style>a&lt;b</style></svg>').children[0]!)).toBe('a&lt;b');
		const br: Element = {
			type: 'element',
			name: 'br',
			namespace: Namespace.HTML,
			attributes: [],
			children: [{ type: 'text', data: 'x' }],
		};
		expect(serialize(br)).toBe('');
	});

	it('writes noscript unescaped only with scripting on', () => {
		expect(inner('<noscript>a&lt;b</noscript>', { scripting: true })).toBe(
			'<noscript>a&lt;b</noscript>',
		);
		expect(inner('<noscript>a&lt;b</noscript>')).toBe('<noscript>a&lt;b</noscript>');
		const tree = parseFragment('<noscript>&lt;</noscript>', { context: 'div', scripting: true });
		expect(serialize(tree)).toBe('<noscript>&amp;lt;</noscript>');
	});

	it('omits end tags of HTML void elements only', () => {
		expect(inner('<br><img src=x><hr><input><wbr>')).toBe('<br><img src="x"><hr><input><wbr>');
		expect(inner('<svg><br/><img/></svg>')).toBe('<svg></svg><br><img>');
		expect(inner('<svg><path/><image/></svg>')).toBe('<svg><path></path><image></image></svg>');
	});

	it('serializes template contents', () => {
		const tree = parseFragment('<template><b>x</b></template>', { context: 'div' });
		expect(serialize(tree)).toBe('<template><b>x</b></template>');
		expect(serialize(tree.children[0]!)).toBe('<b>x</b>');
	});

	it('names namespaced attributes', () => {
		expect(
			inner(
				'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="x" xlink:href="#a" xml:lang="en"></svg>',
			),
		).toBe(
			'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="x" xlink:href="#a" xml:lang="en"></svg>',
		);
	});

	it('writes processing instructions that parse back to themselves', () => {
		const html = '<?a><?b c d?><p><?e f>';
		const once = inner(html);
		expect(once).toBe('<?a ?><?b c d?><p><?e f?></p>');
		expect(inner(once)).toBe(once);
	});

	it('serializes a document with its doctype and comments', () => {
		expect(serialize(parse('<!doctype html><!--a--><p>b'))).toBe(
			'<!DOCTYPE html><!--a--><html><head></head><body><p>b</p></body></html>',
		);
	});

	it('handles nesting deeper than the call stack', () => {
		const depth = 200_000;
		const tree = parseFragment('<span>'.repeat(depth), { context: 'div' });
		const out = serialize(tree);
		expect(out.length).toBe(depth * '<span></span>'.length);
	});
});

describe('serialize over a TreeSource', () => {
	interface HostNode {
		nodeType: number;
		localName?: string;
		namespaceURI?: string | null;
		prefix?: string | null;
		attrs?: sink.SourceAttribute[];
		childNodes: HostNode[];
		data?: string;
		target?: string;
	}
	const source: sink.TreeSource<HostNode> = {
		type: (n) => n.nodeType as sink.NodeType,
		children: (n) => n.childNodes,
		name: (n) => n.localName ?? n.target ?? '',
		namespace: (n) => n.namespaceURI ?? null,
		attributes: (n) => n.attrs ?? [],
		data: (n) => n.data ?? '',
		prefix: (n) => n.prefix ?? null,
	};
	// An element in the HTML namespace unless `rest` says otherwise.
	const el = (localName: string, rest: Partial<HostNode> = {}): HostNode => ({
		nodeType: 1,
		localName,
		namespaceURI: Namespace.HTML,
		childNodes: [],
		...rest,
	});

	it('writes the qualified name of an element in another namespace', () => {
		const x = el('item', { namespaceURI: 'urn:x', prefix: 'x' });
		expect(sink.serializeOuter(x, { source })).toBe('<x:item></x:item>');
		expect(sink.serializeOuter(el('div', { prefix: 'h' }), { source })).toBe('<div></div>');
	});

	it('writes a processing instruction and an attribute in another namespace', () => {
		const pi: HostNode = {
			nodeType: 7,
			target: 'xml-stylesheet',
			data: 'href="a"',
			childNodes: [],
		};
		const host = el('div', {
			childNodes: [pi],
			attrs: [{ namespace: 'urn:x', prefix: 'x', localName: 'a', value: '1' }],
		});
		expect(sink.serializeOuter(host, { source })).toBe(
			'<div x:a="1"><?xml-stylesheet href="a"?></div>',
		);
	});

	it("serializes a template's children when the source has no contents", () => {
		const template = el('template', { childNodes: [{ nodeType: 3, data: '<', childNodes: [] }] });
		expect(sink.serialize(template, { source })).toBe('&lt;');
	});
});
