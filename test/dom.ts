// A plain-object tree for replay, and html5lib's tree-construction dump format over it.
import {
	Namespace,
	type Attribute,
	type ElementNamespace,
	type QuirksMode,
	type TreeSink,
} from '../src/engine.ts';
import type { Node as TreeNode } from '../src/tree.ts';

export interface Node {
	kind: 'document' | 'fragment' | 'element' | 'text' | 'comment' | 'doctype' | 'pi';
	parent: Node | null;
	children: Node[];
	name: string;
	namespace: ElementNamespace | null;
	attributes: Attribute[];
	data: string;
	publicId: string;
	systemId: string;
	content: Node | null;
}

/** A detached node of a kind with every other field empty. */
export function createNode(kind: Node['kind']): Node {
	return {
		kind,
		parent: null,
		children: [],
		name: '',
		namespace: null,
		attributes: [],
		data: '',
		publicId: '',
		systemId: '',
		content: null,
	};
}

/** Replays into plain objects. */
export class PlainSink implements TreeSink<Node> {
	quirksMode: QuirksMode = 'no-quirks';

	createRoot(fragment: boolean): Node {
		return createNode(fragment ? 'fragment' : 'document');
	}
	createElement(name: string, namespace: ElementNamespace, attributes: readonly Attribute[]): Node {
		const n = createNode('element');
		n.name = name;
		n.namespace = namespace;
		n.attributes = [...attributes];
		return n;
	}
	createText(data: string): Node {
		return { ...createNode('text'), data };
	}
	createComment(data: string): Node {
		return { ...createNode('comment'), data };
	}
	createDoctype(name: string, publicId: string, systemId: string): Node {
		const n = createNode('doctype');
		n.name = name;
		n.publicId = publicId;
		n.systemId = systemId;
		return n;
	}
	createProcessingInstruction(target: string, data: string): Node {
		return { ...createNode('pi'), name: target, data };
	}
	templateContents(template: Node): Node {
		template.content = createNode('fragment');
		return template.content;
	}
	insert(parent: Node, child: Node, ref: Node | null): void {
		child.parent = parent;
		if (ref === null) parent.children.push(child);
		else parent.children.splice(parent.children.indexOf(ref), 0, child);
	}
	remove(child: Node): void {
		const p = child.parent;
		if (p) p.children.splice(p.children.indexOf(child), 1);
		child.parent = null;
	}
	moveChildren(from: Node, to: Node): void {
		for (const c of from.children) {
			c.parent = to;
			to.children.push(c);
		}
		from.children = [];
	}
	appendText(text: Node, data: string): void {
		text.data += data;
	}
	addAttributes(element: Node, attributes: readonly Attribute[]): void {
		element.attributes.push(...attributes);
	}
	setQuirksMode(mode: QuirksMode): void {
		this.quirksMode = mode;
	}
}

const PREFIX: Record<string, string> = {
	[Namespace.SVG]: 'svg ',
	[Namespace.MathML]: 'math ',
};
const ATTR_PREFIX: Record<string, string> = {
	[Namespace.XLink]: 'xlink ',
	[Namespace.XML]: 'xml ',
	[Namespace.XMLNS]: 'xmlns ',
};

/** The html5lib tree-construction dump of root's children. */
export function dump(root: Node): string {
	const lines: string[] = [];
	const walk = (n: Node, depth: number): void => {
		const pad = `| ${'  '.repeat(depth)}`;
		if (n.kind === 'element') {
			lines.push(`${pad}<${(n.namespace && PREFIX[n.namespace]) ?? ''}${n.name}>`);
			const attrs = n.attributes
				.map(
					(a) =>
						[`${(a.namespace && ATTR_PREFIX[a.namespace]) ?? ''}${a.localName}`, a.value] as const,
				)
				.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			for (const [name, value] of attrs) lines.push(`${pad}  ${name}="${value}"`);
			if (n.content) {
				lines.push(`${pad}  content`);
				for (const c of n.content.children) walk(c, depth + 2);
			}
		} else if (n.kind === 'text') {
			lines.push(`${pad}"${n.data}"`);
		} else if (n.kind === 'comment') {
			lines.push(`${pad}<!-- ${n.data} -->`);
		} else if (n.kind === 'pi') {
			lines.push(`${pad}<?${n.name} ${n.data}?>`);
		} else if (n.kind === 'doctype') {
			lines.push(
				n.publicId || n.systemId
					? `${pad}<!DOCTYPE ${n.name} "${n.publicId}" "${n.systemId}">`
					: `${pad}<!DOCTYPE ${n.name}>`,
			);
		}
		for (const c of n.children) walk(c, depth + 1);
	};
	for (const c of root.children) walk(c, 0);
	return lines.join('\n');
}

/** The public tree (src/tree.ts) as a test Node, so dump can print it. */
export function fromTree(n: TreeNode): Node {
	const out = createNode(n.type === 'processing-instruction' ? 'pi' : n.type);
	if (n.type === 'element') {
		out.name = n.name;
		out.namespace = n.namespace;
		out.attributes = n.attributes;
		if (n.content) out.content = fromTree(n.content);
	} else if (n.type === 'text' || n.type === 'comment') {
		out.data = n.data;
	} else if (n.type === 'processing-instruction') {
		out.name = n.target;
		out.data = n.data;
	} else if (n.type === 'doctype') {
		out.name = n.name;
		out.publicId = n.publicId;
		out.systemId = n.systemId;
	}
	if ('children' in n) out.children = n.children.map(fromTree);
	return out;
}
