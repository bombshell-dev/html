import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Namespace, parse, replay, type FragmentContext } from '../src/engine.ts';
import * as api from '../src/index.ts';
import { dump, fromTree, PlainSink, type Node } from './dom.ts';

const root = new URL('../', import.meta.url);
const suite = new URL('vendor/wpt/html/syntax/parsing/resources/', root);
// Known failures as "<file>#<index>", plus " script-on" for the scripting run, one per line, grouped by cause. The
// list may only shrink: a listed case that passes fails the run until its line is removed.
const baseline = new Set(
	readFileSync(new URL('test/tree-baseline.txt', root), 'utf8')
		.split('\n')
		.filter((l) => l && !l.startsWith('#')),
);

interface Case {
	data: string;
	document: string;
	fragment?: string;
	/** Scripting flags to run under: a case with neither #script-on nor #script-off holds under both. */
	scripting: boolean[];
}

/** Splits a .dat file into cases (https://github.com/html5lib/html5lib-tests/blob/master/tree-construction/README.md). */
export function parseDat(source: string): Case[] {
	const cases: Case[] = [];
	let sections: Record<string, string[]> | null = null;
	let current: string[] = [];
	const finish = (): void => {
		if (!sections) return;
		const doc = sections['document'] ?? [];
		while (doc.length && doc.at(-1) === '') doc.pop();
		const frag = sections['document-fragment'];
		cases.push({
			data: (sections['data'] ?? []).join('\n'),
			document: doc.join('\n'),
			fragment: frag?.[0],
			scripting:
				'script-on' in sections ? [true] : 'script-off' in sections ? [false] : [false, true],
		});
	};
	for (const line of source.split('\n')) {
		const header =
			/^#(data|errors|new-errors|document-fragment|script-off|script-on|document|description)$/.exec(
				line,
			);
		if (header) {
			const name = header[1] as string;
			if (name === 'data') {
				finish();
				sections = {};
			}
			current = [];
			if (sections) sections[name] = current;
			continue;
		}
		current.push(line);
	}
	finish();
	return cases;
}

function context(spec: string): FragmentContext {
	const [a, b] = spec.split(' ');
	if (b === undefined) return { name: a as string };
	return { name: b, namespace: a === 'svg' ? Namespace.SVG : Namespace.MathML };
}

/** The html5lib dump of the tree a case's input parses to. */
export function treeDump(test: Case, scripting: boolean): string {
	const log = parse(test.data, {
		context: test.fragment === undefined ? undefined : context(test.fragment),
		scripting,
	});
	return dump(replay(log, new PlainSink())[0] as Node);
}

/** The same dump through the public API's default tree, which must match replaying into PlainSink. */
function apiDump(test: Case, scripting: boolean): string {
	const tree =
		test.fragment === undefined
			? api.parse(test.data, { scripting })
			: api.parseFragment(test.data, { context: context(test.fragment), scripting });
	return dump(fromTree(tree));
}

const files = readdirSync(suite).filter((f) => f.endsWith('.dat'));

describe('WPT tree construction', () => {
	it('finds the suite', () => {
		expect(files.length).toBeGreaterThan(50);
	});
	for (const file of files) {
		const cases = parseDat(readFileSync(new URL(file, suite), 'utf8'));
		describe(file, () => {
			cases.forEach((test, index) => {
				for (const scripting of test.scripting) {
					const id = `${file}#${index}${scripting ? ' script-on' : ''}`;
					const run = baseline.has(id) ? it.fails : it;
					run(`${id}: ${JSON.stringify(test.data)}`, () => {
						const tree = treeDump(test, scripting);
						expect(apiDump(test, scripting)).toBe(tree);
						expect(tree).toBe(test.document);
					});
				}
			});
		});
	}
});
