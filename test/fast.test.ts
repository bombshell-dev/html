import { describe, expect, it } from 'vitest';
import { parse, replay } from '../src/engine.ts';
import { dump, PlainSink, type Node } from './dom.ts';
import {
	corpusFragments,
	FULL,
	mixedFragment,
	rng,
	run,
	subsetFragment,
	wptFragments,
	type Fragment,
} from './fragments.ts';

// Parses each fragment with the default routing and with the full builder forced, and requires the same log, text
// and node count. Returns how many the fast path accepted.
function differential(fragments: readonly Fragment[]): number {
	let accepted = 0;
	for (const f of fragments) {
		const auto = run(f);
		const full = run(f, FULL);
		const at = `${f.source} in <${f.context}>: ${JSON.stringify(f.html.slice(0, 200))}`;
		expect(full.result, at).toBe(0);
		expect(auto.nodeCount, at).toBe(full.nodeCount);
		expect(Buffer.from(auto.ops.buffer).equals(Buffer.from(full.ops.buffer)), at).toBe(true);
		expect(Buffer.from(auto.text).equals(Buffer.from(full.text)), at).toBe(true);
		if (auto.result === 1) accepted++;
	}
	return accepted;
}

const tree = (html: string, options: { context: string; fastPath?: boolean }): string =>
	dump(replay(parse(html, options), new PlainSink())[0] as Node);

describe('fragment fast path', () => {
	it('accepts ordinary markup and builds the full tree', () => {
		const f: Fragment = {
			source: 'literal',
			html: '<div class="row"><span>a &amp; b</span><ul><li>one<li>two</ul><p>x<p>y<hr><!-- c --></div>',
			context: 'div',
		};
		expect(run(f).result).toBe(1);
		expect(tree(f.html, { context: 'div' })).toBe(
			[
				'| <div>',
				'|   class="row"',
				'|   <span>',
				'|     "a & b"',
				'|   <ul>',
				'|     <li>',
				'|       "one"',
				'|     <li>',
				'|       "two"',
				'|   <p>',
				'|     "x"',
				'|   <p>',
				'|     "y"',
				'|   <hr>',
				'|   <!--  c  -->',
			].join('\n'),
		);
	});

	it('hands misnested and out-of-subset input to the full builder', () => {
		const cases: [string, number][] = [
			['<b><i>x</b>y</i>', 3],
			['<table><td>x</table>', 2],
			['<p><span><div>x</div>', 4],
			['<a>1<a>2', 5],
			['<!DOCTYPE html>x', 6],
			['x</span>', 3],
		];
		for (const [html, why] of cases) {
			expect(run({ source: 'literal', html, context: 'div' }).result, html).toBe(why);
			expect(tree(html, { context: 'div' }), html).toBe(
				tree(html, { context: 'div', fastPath: false }),
			);
		}
	});

	it('is not tried for documents or contexts with other rules', () => {
		for (const context of ['table', 'tr', 'select', 'template', 'textarea', 'html', 'svg svg']) {
			expect(run({ source: 'literal', html: '<b>x</b>', context }).result, context).toBe(0);
		}
		expect(
			run({ source: 'literal', html: '<b>x</b>', context: 'noscript', scripting: true }).result,
		).toBe(0);
		expect(run({ source: 'literal', html: '<b>x</b>', context: 'x-host' }).result).toBe(1);
	});

	it('matches the full builder on every WPT fragment and document case', () => {
		const { fragment, body } = wptFragments();
		expect(fragment.length + body.length).toBeGreaterThan(3000);
		differential(fragment);
		differential(body);
	});

	it('matches the full builder on corpus elements parsed as innerHTML', () => {
		const corpus = corpusFragments();
		expect(corpus.length).toBeGreaterThan(1000);
		expect(differential(corpus)).toBeGreaterThan(corpus.length / 2);
	});

	it('accepts all generated subset markup, with the same log', () => {
		const r = rng(1);
		const contexts = ['div', 'span', 'li', 'body', 'x-host'];
		const fragments = Array.from({ length: 3000 }, (_, i) => ({
			source: 'subset',
			html: subsetFragment(r),
			context: contexts[i % contexts.length] as string,
		}));
		expect(differential(fragments)).toBe(fragments.length);
	});

	it('matches the full builder on subset markup with other constructs spliced in', () => {
		const r = rng(2);
		const fragments = Array.from({ length: 5000 }, () => mixedFragment(r));
		const accepted = differential(fragments);
		expect(accepted).toBeGreaterThan(0);
		expect(accepted).toBeLessThan(fragments.length);
	});
});
