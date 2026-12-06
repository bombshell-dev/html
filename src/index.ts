import { parseInput, replay, type EngineOptions, type ParseOptions } from './engine.ts';
import { withInput, type AsyncInput, type Input, type SyncInput } from './input.ts';
import type { FragmentOptions } from './shared.ts';
import { serializeChildren, serializeNode, type SerializeOptions } from './serialize.ts';
import {
	TreeBuilder,
	treeSource,
	type Document,
	type DocumentFragment,
	type Node,
} from './tree.ts';

export * from './shared.ts';
export type { SerializeOptions } from './serialize.ts';
export type {
	ChildNode,
	Comment,
	Document,
	DocumentFragment,
	DocumentType,
	Element,
	Node,
	ParentNode,
	ProcessingInstruction,
	Text,
} from './tree.ts';

/** Parses an HTML document into a tree of plain objects. The engine compiles on the first call. */
export function parse(input: SyncInput, options?: ParseOptions): Document;
/** Parses an HTML document from an async iterable or stream into a tree of plain objects. */
export function parse(input: AsyncInput, options?: ParseOptions): Promise<Document>;
export function parse(input: Input, options?: ParseOptions): Document | Promise<Document> {
	return withInput(input, (html) => build(html, options) as Document);
}

/** Parses an HTML fragment in `options.context`, as `innerHTML` does, into a tree of plain objects. */
export function parseFragment(input: SyncInput, options: FragmentOptions): DocumentFragment;
/** Parses an HTML fragment from an async iterable or stream into a tree of plain objects. */
export function parseFragment(
	input: AsyncInput,
	options: FragmentOptions,
): Promise<DocumentFragment>;
export function parseFragment(
	input: Input,
	options: FragmentOptions,
): DocumentFragment | Promise<DocumentFragment> {
	return withInput(input, (html) => build(html, options) as DocumentFragment);
}

const build = (html: string | Uint8Array, options: EngineOptions = {}): Node =>
	replay(parseInput(html, options), new TreeBuilder())[0]!;

/** Serializes the children of `node`, as the `innerHTML` getter does. A template serializes its contents. */
export function serialize(node: Node, options?: SerializeOptions): string {
	return serializeChildren(node, { ...options, source: treeSource });
}

/** Serializes `node` and its descendants, as the `outerHTML` getter does. */
export function serializeOuter(node: Node, options?: SerializeOptions): string {
	return serializeNode(node, { ...options, source: treeSource });
}
