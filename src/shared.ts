export {
	InvalidLimitError,
	LimitError,
	Namespace,
	ResourceError,
	type Attribute,
	type AttributeNamespace,
	type ElementNamespace,
	type FragmentContext,
	type ParseLimits,
	type ParseOptions,
	type QuirksMode,
} from './engine.ts';
export { InputError, type AsyncInput, type Input, type SyncInput } from './input.ts';

import type { FragmentContext, ParseOptions } from './engine.ts';

/** Options for parsing a fragment: the element it is parsed in, as for `innerHTML`. */
export interface FragmentOptions extends ParseOptions {
	/** A local name such as `div`, or a FragmentContext for SVG, MathML, forms and quirks. */
	context: string | FragmentContext;
}
