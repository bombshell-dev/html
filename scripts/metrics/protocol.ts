// What scripts/metrics.ts and its sampling workers (scripts/metrics/worker.ts) exchange.

/** An engine is a build of html.wasm with the src/engine.ts that drives it; a library is a comparison parser. */
export type Subject =
	| { kind: 'engine'; label: string; wasm: string; index: string }
	| { kind: 'library'; label: string; name: LibraryName };

export type EngineSubject = Extract<Subject, { kind: 'engine' }>;

export const LIBRARIES = ['parse5', 'htmlparser2', 'ultrahtml', 'node-html-parser'] as const;
export type LibraryName = (typeof LIBRARIES)[number];

/**
 * - `parse`: parse() alone, which returns the op log.
 * - `e2e`: parse() and replay() into plain objects; a library's own parse to its tree.
 * - `engine`: html.wasm's exports alone, UTF-8 in and op log out.
 * - `innerHTML`: setting innerHTML on a @clack/ui element, through the real DOM.
 */
export type Op = 'parse' | 'e2e' | 'engine' | 'innerHTML';

export interface Workload {
	id: string;
	/** A fragment band (fragments parsed in a div), or the corpus documents. */
	input: { kind: 'band'; band: number } | { kind: 'corpus' };
	op: Op;
	/** The fragment fast path; off forces the full tree builder. */
	fast: boolean;
}

export interface WorkerData {
	subject: Subject;
	bands: string[][];
	corpus: string[];
	/** src/engine.ts as a file URL: imports of it resolve to the subject's index instead. */
	realIndex: string;
	/** packages/ui/src/dom.ts as a file URL, when innerHTML workloads run. */
	ui: string | null;
}

export type Request =
	| { type: 'prepare'; workloads: Workload[] }
	| { type: 'run'; id: string; reps: number };

/**
 * Per workload the subject supports: a fingerprint of its output, the input bytes one pass parses, and how many
 * fast-path parses it accepted.
 */
export type Prepared = Record<string, { fingerprint: string; bytes: number; accepted?: number }>;

/** Main-thread CPU microseconds for reps passes over the workload's inputs, and the operations they made. */
export interface Sample {
	cpu: number;
	ops: number;
}
