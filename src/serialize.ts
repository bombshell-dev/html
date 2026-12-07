// The HTML fragment serialization algorithm (https://html.spec.whatwg.org/#serialising-html-fragments) over any host
// tree, read through a TreeSource. It imports nothing from the engine, so a host that only serializes loads no wasm.

const HTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
const MATHML = 'http://www.w3.org/1998/Math/MathML';
const XML = 'http://www.w3.org/XML/1998/namespace';
const XMLNS = 'http://www.w3.org/2000/xmlns/';
const XLINK = 'http://www.w3.org/1999/xlink';

/** DOM `nodeType` values, the kinds of node a TreeSource reports. */
export const NodeType = {
	Element: 1,
	Text: 3,
	ProcessingInstruction: 7,
	Comment: 8,
	Document: 9,
	Doctype: 10,
	Fragment: 11,
} as const;
export type NodeType = (typeof NodeType)[keyof typeof NodeType];

/** An attribute as serialization reads it. The parser's Attribute has this shape. */
export interface SourceAttribute {
	readonly namespace: string | null;
	readonly prefix: string | null;
	readonly localName: string;
	readonly value: string;
}

/** What serialization reads from a host tree: the counterpart of TreeSink. N is the host's node type. */
export interface TreeSource<N> {
	/** The node's kind, as its DOM `nodeType`. */
	type(node: N): NodeType;
	/** The children of a document, fragment or element, in order. A template's are not its contents. */
	children(node: N): ArrayLike<N>;
	/** An element's local name, a doctype's name, or a processing instruction's target. */
	name(node: N): string;
	namespace(element: N): string | null;
	attributes(element: N): ArrayLike<SourceAttribute>;
	/** The data of a text, comment or processing instruction node. */
	data(node: N): string;
	/** A template's contents. Without it, a template's children are serialized instead. */
	content?(template: N): N | null;
	/** An element's prefix. Only an element outside the HTML, SVG and MathML namespaces serializes it. */
	prefix?(element: N): string | null;
}

export interface SerializeOptions {
	/** The scripting flag: `noscript` content is written unescaped when on, as the parser reads it. Defaults to off. */
	scripting?: boolean;
}

/** Options for serializing a host tree: the TreeSource that reads its nodes. */
export interface SourceOptions<N> extends SerializeOptions {
	source: TreeSource<N>;
}

const VOID = new Set([
	'area',
	'base',
	'basefont',
	'bgsound',
	'br',
	'col',
	'embed',
	'frame',
	'hr',
	'img',
	'input',
	'keygen',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
]);
const RAW_TEXT = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

const TEXT_ESCAPE = /[&<>\u00a0]/g;
const ATTRIBUTE_ESCAPE = /[&"<>\u00a0]/g;
const ENTITY: Record<string, string> = {
	'&': '&amp;',
	'"': '&quot;',
	'<': '&lt;',
	'>': '&gt;',
	'\u00a0': '&nbsp;',
};

// Steps through the matches of a global regex with test(), copying the text between them. A string with nothing to
// escape costs one scan and is returned as is. Faster than replace() with a callback (docs/decisions.md).
function escapeString(pattern: RegExp, s: string): string {
	pattern.lastIndex = 0;
	if (!pattern.test(s)) return s;
	let out = '';
	let last = 0;
	do {
		const i = pattern.lastIndex - 1;
		out += s.substring(last, i) + ENTITY[s[i]!]!;
		last = i + 1;
	} while (pattern.test(s));
	return out + s.substring(last);
}

function attributeName(a: SourceAttribute): string {
	switch (a.namespace) {
		case null:
			return a.localName;
		case XML:
			return `xml:${a.localName}`;
		case XMLNS:
			return a.localName === 'xmlns' ? 'xmlns' : `xmlns:${a.localName}`;
		case XLINK:
			return `xlink:${a.localName}`;
		default:
			return a.prefix === null ? a.localName : `${a.prefix}:${a.localName}`;
	}
}

/** Serializes the children of `node`, as the `innerHTML` getter does. A template serializes its contents. */
export function serializeChildren<N>(
	node: N,
	{ source, scripting = false }: SourceOptions<N>,
): string {
	let raw = false;
	let container = node;
	if (source.type(node) === NodeType.Element && source.namespace(node) === HTML) {
		const name = source.name(node);
		if (VOID.has(name)) return '';
		if (name === 'template') container = source.content?.(node) ?? node;
		raw = RAW_TEXT.has(name) || (scripting && name === 'noscript');
	}
	return serializeNodes(source.children(container), { source, scripting, raw });
}

/** Serializes `node` and its descendants, as the `outerHTML` getter does. A document or fragment serializes its children. */
export function serializeNode<N>(node: N, { source, scripting = false }: SourceOptions<N>): string {
	const type = source.type(node);
	const nodes =
		type === NodeType.Document || type === NodeType.Fragment ? source.children(node) : [node];
	return serializeNodes(nodes, { source, scripting, raw: false });
}

interface Walk<N> {
	source: TreeSource<N>;
	scripting: boolean;
	/** Whether the first nodes' parent writes its text unescaped. */
	raw: boolean;
}

// The tree's depth is not bounded, so the open elements live on an explicit stack: per element, its siblings, the
// index of the next one, its tag and whether its parent's text is raw.
function serializeNodes<N>(
	first: ArrayLike<N>,
	{ source, scripting, raw: rawParent }: Walk<N>,
): string {
	const siblings: ArrayLike<N>[] = [];
	const indices: number[] = [];
	const tags: string[] = [];
	const raws: boolean[] = [];
	let nodes = first;
	let index = 0;
	let raw = rawParent;
	let html = '';
	for (;;) {
		if (index < nodes.length) {
			const node = nodes[index++]!;
			switch (source.type(node)) {
				case NodeType.Element: {
					const name = source.name(node);
					const namespace = source.namespace(node);
					const isHTML = namespace === HTML;
					let tag = name;
					if (!isHTML && namespace !== SVG && namespace !== MATHML) {
						const prefix = source.prefix?.(node) ?? null;
						if (prefix !== null) tag = `${prefix}:${name}`;
					}
					html += `<${tag}`;
					const attributes = source.attributes(node);
					for (let i = 0; i < attributes.length; i++) {
						const a = attributes[i]!;
						html += ` ${attributeName(a)}="${escapeString(ATTRIBUTE_ESCAPE, a.value)}"`;
					}
					html += '>';
					if (isHTML && VOID.has(name)) break;
					siblings.push(nodes);
					indices.push(index);
					tags.push(tag);
					raws.push(raw);
					const container = isHTML && name === 'template' ? (source.content?.(node) ?? node) : node;
					nodes = source.children(container);
					index = 0;
					raw = isHTML && (RAW_TEXT.has(name) || (scripting && name === 'noscript'));
					break;
				}
				case NodeType.Text: {
					const data = source.data(node);
					html += raw ? data : escapeString(TEXT_ESCAPE, data);
					break;
				}
				case NodeType.Comment:
					html += `<!--${source.data(node)}-->`;
					break;
				case NodeType.ProcessingInstruction:
					html += `<?${source.name(node)} ${source.data(node)}?>`;
					break;
				case NodeType.Doctype:
					html += `<!DOCTYPE ${source.name(node)}>`;
					break;
				// A document or fragment is never a child.
			}
		} else {
			if (tags.length === 0) return html;
			html += `</${tags.pop()!}>`;
			nodes = siblings.pop()!;
			index = indices.pop()!;
			raw = raws.pop()!;
		}
	}
}
