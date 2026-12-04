import { parseInput, replay, type ParseOptions, type TreeSink } from './engine.ts';
import { withInput, type AsyncInput, type Input, type SyncInput } from './input.ts';
import type { FragmentOptions } from './shared.ts';

export * from './shared.ts';
export type { TreeSink } from './engine.ts';

// The whole input parses before the sink sees its first call, so a LimitError or ResourceError leaves the sink's
// tree untouched. A future incremental engine may call the sink before an async input ends (docs/api-sketch.md).

/** Options for parsing into a sink: the TreeSink that builds the host's nodes. */
export interface SinkOptions<N> extends ParseOptions {
	sink: TreeSink<N>;
}

/** Options for parsing a fragment into a sink. */
export interface SinkFragmentOptions<N> extends FragmentOptions {
	sink: TreeSink<N>;
}

/** Parses an HTML document into `options.sink`, and returns the root it created. The engine compiles on the first call. */
export function parse<N>(input: SyncInput, options: SinkOptions<N>): N;
/** Parses an HTML document from an async iterable or stream into `options.sink`. */
export function parse<N>(input: AsyncInput, options: SinkOptions<N>): Promise<N>;
export function parse<N>(input: Input, options: SinkOptions<N>): N | Promise<N> {
	return withInput(input, (html) => replay(parseInput(html, options), options.sink)[0]!);
}

/** Parses an HTML fragment in `options.context`, as `innerHTML` does, into `options.sink`, and returns the fragment root. */
export function parseFragment<N>(input: SyncInput, options: SinkFragmentOptions<N>): N;
/** Parses an HTML fragment from an async iterable or stream into `options.sink`. */
export function parseFragment<N>(input: AsyncInput, options: SinkFragmentOptions<N>): Promise<N>;
export function parseFragment<N>(input: Input, options: SinkFragmentOptions<N>): N | Promise<N> {
	return withInput(input, (html) => replay(parseInput(html, options), options.sink)[0]!);
}
