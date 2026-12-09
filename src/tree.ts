import type {
	Attribute,
	ElementLocation,
	ElementNamespace,
	QuirksMode,
	SourceSpan,
	TreeSink,
} from './engine.ts';
import type { NodeType, TreeSource } from './serialize.ts';

export interface Document {
	type: 'document';
	mode: QuirksMode;
	children: ChildNode[];
}
export interface DocumentFragment {
	type: 'fragment';
	children: ChildNode[];
}
export interface Element {
	type: 'element';
	/** The local name, e.g. `div` or `foreignObject`. */
	name: string;
	namespace: ElementNamespace;
	/** In source order. */
	attributes: Attribute[];
	children: ChildNode[];
	/** A `template` element's contents. */
	content?: DocumentFragment;
	/** With `ParseOptions.locations`, unless the parser implied the element. */
	location?: ElementLocation;
}
export interface Text {
	type: 'text';
	data: string;
	/** With `ParseOptions.locations`. */
	location?: SourceSpan;
}
export interface Comment {
	type: 'comment';
	data: string;
	/** With `ParseOptions.locations`. */
	location?: SourceSpan;
}
export interface DocumentType {
	type: 'doctype';
	name: string;
	publicId: string;
	systemId: string;
	/** With `ParseOptions.locations`. */
	location?: SourceSpan;
}
export interface ProcessingInstruction {
	type: 'processing-instruction';
	target: string;
	data: string;
	/** With `ParseOptions.locations`. */
	location?: SourceSpan;
}
export type ParentNode = Document | DocumentFragment | Element;
export type ChildNode = Element | Text | Comment | DocumentType | ProcessingInstruction;
export type Node = ParentNode | ChildNode;

/** The sink behind `parse` and `parseFragment`: builds plain objects. Parents live here, not on the nodes. */
export class TreeBuilder implements TreeSink<Node> {
	#root: Document | DocumentFragment | undefined;
	#parents = new Map<Node, ParentNode>();

	createRoot(fragment: boolean): Node {
		this.#root = fragment
			? { type: 'fragment', children: [] }
			: { type: 'document', mode: 'no-quirks', children: [] };
		return this.#root;
	}
	createElement(name: string, namespace: ElementNamespace, attributes: readonly Attribute[]): Node {
		return {
			type: 'element',
			name,
			namespace,
			attributes: attributes as Attribute[],
			children: [],
		};
	}
	createText(data: string): Node {
		return { type: 'text', data };
	}
	createComment(data: string): Node {
		return { type: 'comment', data };
	}
	createDoctype(name: string, publicId: string, systemId: string): Node {
		return { type: 'doctype', name, publicId, systemId };
	}
	createProcessingInstruction(target: string, data: string): Node {
		return { type: 'processing-instruction', target, data };
	}
	templateContents(template: Node): Node {
		const content: DocumentFragment = { type: 'fragment', children: [] };
		(template as Element).content = content;
		return content;
	}
	insert(parent: Node, child: Node, ref: Node | null): void {
		const children = (parent as ParentNode).children;
		if (ref === null) children.push(child as ChildNode);
		else children.splice(children.indexOf(ref as ChildNode), 0, child as ChildNode);
		this.#parents.set(child, parent as ParentNode);
	}
	remove(child: Node): void {
		const parent = this.#parents.get(child);
		if (parent === undefined) return;
		parent.children.splice(parent.children.indexOf(child as ChildNode), 1);
		this.#parents.delete(child);
	}
	moveChildren(from: Node, to: Node): void {
		const source = (from as ParentNode).children;
		const target = (to as ParentNode).children;
		for (const child of source) {
			target.push(child);
			this.#parents.set(child, to as ParentNode);
		}
		source.length = 0;
	}
	appendText(text: Node, data: string): void {
		(text as Text).data += data;
	}
	addAttributes(element: Node, attributes: readonly Attribute[]): void {
		(element as Element).attributes.push(...attributes);
	}
	setQuirksMode(mode: QuirksMode): void {
		if (this.#root?.type === 'document') this.#root.mode = mode;
	}
	setLocation(node: Node, location: SourceSpan | ElementLocation): void {
		(node as ChildNode).location = location as ElementLocation;
	}
}

// DOM nodeType values, as literals so a bundle that never serializes drops the table.
const TYPE = {
	element: 1,
	text: 3,
	'processing-instruction': 7,
	comment: 8,
	document: 9,
	doctype: 10,
	fragment: 11,
} as const satisfies Record<Node['type'], NodeType>;

/** The source behind `serialize` and `serializeOuter`: reads plain objects. */
export const treeSource: TreeSource<Node> = {
	type: (n) => TYPE[n.type],
	children: (n) => (n as ParentNode).children,
	name: (n) =>
		n.type === 'processing-instruction' ? n.target : (n as Element | DocumentType).name,
	namespace: (n) => (n as Element).namespace,
	attributes: (n) => (n as Element).attributes,
	data: (n) => (n as Text | Comment | ProcessingInstruction).data,
	content: (n) => (n as Element).content ?? null,
};
