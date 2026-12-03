import { describe, expect, it } from 'vitest';
import { fuzz } from './fuzz.ts';

// A few seconds of test/fuzz.ts on every run; scripts/fuzz.ts runs it for longer.
describe('fuzz', () => {
	it('survives 4,000 generated inputs', () => {
		const { stats, failures } = fuzz({ seed: 20261130, iterations: 4000, scaleRate: 0.01 });
		expect(failures.map((f) => `#${f.iteration} ${f.check}: ${f.detail}`)).toEqual([]);
		expect(stats.iterations).toBe(4000);
		expect(stats.fastAccepted).toBeGreaterThan(100);
		expect(stats.budgetStops).toBeGreaterThan(100);
	});
});
