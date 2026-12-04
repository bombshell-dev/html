import { parseInput, type OpLog, type ParseOptions } from './engine.ts';
import { withInput, type AsyncInput, type Input, type SyncInput } from './input.ts';
import type { FragmentOptions } from './shared.ts';

export * from './shared.ts';
export { OpLogError, replay, type OpLog, type TreeSink } from './engine.ts';

/** Parses an HTML document into an op log (docs/op-log.md). The engine compiles on the first call. */
export function parse(input: SyncInput, options?: ParseOptions): OpLog;
/** Parses an HTML document from an async iterable or stream into an op log. */
export function parse(input: AsyncInput, options?: ParseOptions): Promise<OpLog>;
export function parse(input: Input, options: ParseOptions = {}): OpLog | Promise<OpLog> {
	return withInput(input, (html) => parseInput(html, options));
}

/** Parses an HTML fragment in `options.context`, as `innerHTML` does, into an op log. */
export function parseFragment(input: SyncInput, options: FragmentOptions): OpLog;
/** Parses an HTML fragment from an async iterable or stream into an op log. */
export function parseFragment(input: AsyncInput, options: FragmentOptions): Promise<OpLog>;
export function parseFragment(input: Input, options: FragmentOptions): OpLog | Promise<OpLog> {
	return withInput(input, (html) => parseInput(html, options));
}
