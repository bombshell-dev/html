import { describe, expect, it } from 'vitest';
import { parse } from '../src/engine.ts';
import { cases, growth, SCALE } from './adversarial.ts';

// Each case is timed at n and 8n and must grow well under quadratically: linear time gives about 8x, a quadratic
// path 64x. Comparing two sizes on the same machine, alternated and best of several runs, holds on a loaded runner
// where a fixed bound in milliseconds did not. The ceiling only catches a path that is catastrophically slow.
const N = 4000;
const MAX_RATIO = 3 * SCALE;
const CEILING_MS = 2000;

describe('adversarial input parses in linear time', () => {
	for (const c of cases) {
		it(c.name, () => {
			const g = growth(c, {
				n: N,
				run: (html, context) => {
					parse(html, context === undefined ? {} : { context });
				},
			});
			const at = `${g.small.toFixed(2)} ms at ${N}, ${g.large.toFixed(2)} ms at ${N * SCALE}`;
			expect(g.ratio, at).toBeLessThan(MAX_RATIO);
			expect(g.large, at).toBeLessThan(CEILING_MS);
		});
	}
});
