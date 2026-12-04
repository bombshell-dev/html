import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { InvalidLimitError, LimitError, parse } from '../src/engine.ts';
import { cases } from './adversarial.ts';
import { cappedModule, rawEngine, rawParse, sameRun } from './engine.ts';
import { rng, subsetFragment, wptFragments } from './fragments.ts';

const ST_MEMORY = 1;
const ST_NODES = 2;
const ST_LOG = 3;
const ST_INPUT = 4;
const root = new URL('../', import.meta.url);
const corpus = readdirSync(new URL('vendor/corpus/', root))
	.filter((f) => f.endsWith('.html'))
	.map((f) => readFileSync(new URL(`vendor/corpus/${f}`, root), 'utf8'));
const small =
	'<!doctype html><title>x</title><p class=a>one<b>two<i>three</b>four</p><table><td>5</table>';

describe('resource exhaustion', () => {
	it('refuses an input buffer it cannot hold', () => {
		const x = rawEngine();
		for (const cap of [0x7fffffff, 0x7ffffff0, 0x7fff0000, -1, -0x80000000])
			expect(x.inbuf(cap), String(cap)).toBe(0);
		expect(rawParse(x, { html: small }).status).toBe(0);
	});

	it('refuses a length past the input buffer', () => {
		const x = rawEngine();
		x.inbuf(16);
		expect(x.parse(0x7fff0000, 0, 0)).toBe(ST_INPUT);
		expect(x.parse(-1, 0, 0)).toBe(ST_INPUT);
		expect(rawParse(x, { html: small }).status).toBe(0);
	});

	// Each cap fails the parse at a different growth: the input buffer, the regions' layout, the node mirror, the log,
	// an index rebuild. A failed parse returns ST_MEMORY instead of trapping, and the next parse in the same instance
	// gives the same log as a fresh instance.
	it('fails a parse that runs out of memory with a status, at every cap', () => {
		const inputs = [
			...corpus.slice(0, 2),
			cases.find((c) => c.name === 'noah distinct')!.build(20_000),
			cases.find((c) => c.name === 'many attributes')!.build(20_000),
			Array.from({ length: 400 }, (_, i) => `<p><i id=${i}>x</p>`).join(''),
		];
		const expected = inputs.map((html) => rawParse(rawEngine(), { html }));
		const reference = rawParse(rawEngine(), { html: small });
		let failed = 0;
		let passed = 0;
		for (let extra = 1; extra <= 160; extra += 3) {
			const x = rawEngine(undefined, cappedModule(extra));
			inputs.forEach((html, i) => {
				const base = x.inbuf(html.length * 3);
				if (base === 0) return;
				const run = rawParse(x, { html });
				if (run.status === 0) {
					expect(sameRun(run, expected[i]!), `cap +${extra} input ${i}`).toBe(true);
					passed++;
				} else {
					expect(run.status, `cap +${extra} input ${i}`).toBe(ST_MEMORY);
					failed++;
				}
				const after = rawParse(x, { html: small });
				if (after.status === 0)
					expect(sameRun(after, reference), `after cap +${extra} input ${i}`).toBe(true);
			});
		}
		expect(failed).toBeGreaterThan(20);
		expect(passed).toBeGreaterThan(20);
	});
});

// n paragraphs that each reopen every earlier i: about n²/2 elements from 17n bytes.
const quadratic = (n: number): string =>
	Array.from({ length: n }, (_, i) => `<p><i id=${i}>x</p>`).join('');

function thrown(f: () => unknown): unknown {
	try {
		f();
	} catch (e) {
		return e;
	}
	return undefined;
}

describe('parse budget', () => {
	it('stops the quadratic case with a LimitError', () => {
		const html = quadratic(4000);
		const t = performance.now();
		const nodes = thrown(() => parse(html, { limits: { nodes: 100_000 } }));
		const log = thrown(() => parse(html, { limits: { logBytes: 1 << 20 } }));
		expect(performance.now() - t).toBeLessThan(2000);
		expect(nodes).toBeInstanceOf(LimitError);
		expect(nodes).toMatchObject({
			limit: 'nodes',
			max: 100_000,
			message: 'parse exceeded its limit of 100000 nodes',
		});
		expect(log).toBeInstanceOf(LimitError);
		expect(log).toMatchObject({ limit: 'logBytes', max: 1 << 20 });
		expect(parse('<p>a</p>', { context: 'div' }).nodeCount).toBe(3);
	});

	it('rejects a limit that is not a positive integer', () => {
		for (const nodes of [0, -1, 1.5, 2 ** 31, Number.NaN]) {
			expect(() => parse('x', { limits: { nodes } }), String(nodes)).toThrow(InvalidLimitError);
		}
	});

	// A budget equal to what a parse uses lets it finish with the same log; one less stops it. So the budget never
	// changes the output of a parse that completes, through the fast path as through the full builder.
	it('is exact and never changes a completed log', () => {
		const { fragment, body } = wptFragments();
		const r = rng(3);
		const inputs = [
			...corpus.map((html) => ({ html, context: '' })),
			...fragment.slice(0, 150),
			...body.slice(0, 300),
			...Array.from({ length: 100 }, () => ({ html: subsetFragment(r), context: 'div' })),
			{ html: quadratic(60), context: '' },
		];
		const x = rawEngine();
		for (const { html, context } of inputs) {
			for (const flags of [0, 128]) {
				const at = `${JSON.stringify(html.slice(0, 80))} in ${context || 'document'} flags ${flags}`;
				const full = rawParse(x, { html, context, flags });
				expect(full.status, at).toBe(0);
				const nodes = full.nodeCount - 1;
				const bytes = full.ops.length * 4;
				expect(
					sameRun(rawParse(x, { html, context, flags, maxNodes: nodes, maxLog: bytes }), full),
					at,
				).toBe(true);
				// 0 means no limit, so a limit of 0 nodes is not expressible.
				if (nodes > 1)
					expect(rawParse(x, { html, context, flags, maxNodes: nodes - 1 }).status, at).toBe(
						ST_NODES,
					);
				if (bytes > 0)
					expect(rawParse(x, { html, context, flags, maxLog: bytes - 1 }).status, at).toBe(ST_LOG);
				expect(sameRun(rawParse(x, { html, context, flags }), full), `${at} after`).toBe(true);
			}
		}
	});
});
