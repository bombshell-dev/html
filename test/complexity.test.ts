import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.ts';
import { cases } from './adversarial.ts';

// Each case parses in under 15 ms at this size on a laptop, and each quadratic path this suite caught took over a
// second, so the bound fails a reintroduced quadratic without flaking on a slow runner.
const N = 50_000;
const BOUND_MS = 500;

describe('adversarial input parses in linear time', () => {
	for (const c of cases) {
		it(c.name, () => {
			const html = c.build(N);
			const options = c.context === undefined ? {} : { context: c.context };
			let best = Infinity;
			let nodes = 0;
			for (let run = 0; run < 3 && best > BOUND_MS / 4; run++) {
				const t = performance.now();
				nodes = parse(html, options).nodeCount;
				best = Math.min(best, performance.now() - t);
			}
			expect(nodes).toBeGreaterThan(1);
			expect(best).toBeLessThan(BOUND_MS);
		});
	}
});
