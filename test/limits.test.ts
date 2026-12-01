import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cases } from './adversarial.ts';
import { cappedModule, rawEngine, rawParse, sameRun } from './engine.ts';

const ST_MEMORY = 1;
const ST_INPUT = 4;
const root = new URL('../', import.meta.url);
const corpus = readdirSync(new URL('vendor/corpus/', root))
	.filter((f) => f.endsWith('.html'))
	.map((f) => readFileSync(new URL(`vendor/corpus/${f}`, root), 'utf8'));
const small = '<!doctype html><title>x</title><p class=a>one<b>two<i>three</b>four</p><table><td>5</table>';

describe('resource exhaustion', () => {
	it('refuses an input buffer it cannot hold', () => {
		const x = rawEngine();
		for (const cap of [0x7fffffff, 0x7ffffff0, 0x7fff0000, -1, -0x80000000]) expect(x.inbuf(cap), String(cap)).toBe(0);
		expect(rawParse(x, small).status).toBe(0);
	});

	it('refuses a length past the input buffer', () => {
		const x = rawEngine();
		x.inbuf(16);
		expect(x.parse(0x7fff0000, 0, 0)).toBe(ST_INPUT);
		expect(x.parse(-1, 0, 0)).toBe(ST_INPUT);
		expect(rawParse(x, small).status).toBe(0);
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
		const expected = inputs.map((html) => rawParse(rawEngine(), html));
		const reference = rawParse(rawEngine(), small);
		let failed = 0;
		let passed = 0;
		for (let extra = 1; extra <= 160; extra += 3) {
			const x = rawEngine(undefined, cappedModule(extra));
			inputs.forEach((html, i) => {
				const base = x.inbuf(html.length * 3);
				if (base === 0) return;
				const run = rawParse(x, html);
				if (run.status === 0) {
					expect(sameRun(run, expected[i]!), `cap +${extra} input ${i}`).toBe(true);
					passed++;
				} else {
					expect(run.status, `cap +${extra} input ${i}`).toBe(ST_MEMORY);
					failed++;
				}
				const after = rawParse(x, small);
				if (after.status === 0) expect(sameRun(after, reference), `after cap +${extra} input ${i}`).toBe(true);
			});
		}
		expect(failed).toBeGreaterThan(20);
		expect(passed).toBeGreaterThan(20);
	});
});
