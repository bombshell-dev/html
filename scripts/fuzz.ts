// Runs test/fuzz.ts for longer than the test suite does, and minimizes and saves each failure.
// Usage: node scripts/fuzz.ts [--iterations N] [--seed S] [--minutes M] [--only I] [--scale P] [--out DIR]
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rawEngine, rawParse, sameRun } from '../test/engine.ts';
import { caseAt, fuzz, minimize, type FuzzFailure, type FuzzStats } from '../test/fuzz.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback: number): number => {
	const i = args.indexOf(name);
	return i < 0 ? fallback : Number(args[i + 1]);
};
const iterations = flag('--iterations', 1_000_000);
const seed = flag('--seed', Date.now() % 1_000_000_007);
const minutes = flag('--minutes', Infinity);
const only = args.includes('--only') ? flag('--only', 0) : undefined;
const scaleRate = flag('--scale', 0.002);
const outIndex = args.indexOf('--out');
const out = outIndex < 0 ? join(tmpdir(), 'html-fuzz') : (args[outIndex + 1] as string);

const start = performance.now();
const line = (s: FuzzStats): string => {
	const sec = (performance.now() - start) / 1000;
	return `${s.iterations} inputs, ${(s.bytes / 1e6).toFixed(1)} MB in ${sec.toFixed(0)} s (${(s.iterations / sec).toFixed(0)}/s); fast path ${s.fastAccepted}, budget stops ${s.budgetStops}, memory stops ${s.memoryStops}, scale probes ${s.scaleProbes}, worst ${s.worstNsPerUnit.toFixed(0)} ns/unit`;
};
console.info(`seed ${seed}`);
const { stats, failures } = fuzz({
	seed,
	iterations,
	only,
	scaleRate,
	deadline: start + minutes * 60_000,
	onProgress: (s) => console.info(line(s)),
});
console.info(line(stats));
console.info(`kinds ${JSON.stringify(stats.kinds)}`);
if (failures.length) mkdirSync(out, { recursive: true });
// A log that differs between instances depends on an earlier parse. Finds the earliest iteration that, parsed first
// in a fresh instance (as a fragment parse or with the full builder), changes the failing input's log.
function poisoner(f: FuzzFailure): number {
	const o = { context: f.case.context, flags: f.case.flags };
	const want = rawParse(rawEngine(), f.case.input, o);
	for (let i = 0; i < f.iteration; i++) {
		const c = caseAt(seed, i);
		for (const extra of [0, 128]) {
			const x = rawEngine();
			rawParse(x, c.input, { context: c.context, flags: c.flags | extra });
			if (!sameRun(rawParse(x, f.case.input, o), want)) return i;
		}
	}
	return -1;
}

for (const f of failures) {
	console.error(`#${f.iteration} ${f.check}: ${f.detail} (minimizing ${f.case.input.length} bytes)`);
	if (f.check === 'instance' || f.check === 'seed' || f.check === 'memory') {
		const p = poisoner(f);
		if (p >= 0) {
			const file = join(out, `seed-${seed}-${f.iteration}-after-${p}.html`);
			mkdirSync(out, { recursive: true });
			writeFileSync(file, caseAt(seed, p).input);
			console.error(`  depends on iteration ${p} parsed before it (${file})`);
		}
	}
	const small = minimize(f);
	const file = join(out, `seed-${seed}-${f.iteration}.html`);
	writeFileSync(file, small.case.input);
	console.error(
		`  minimized to ${small.case.input.length} of ${f.case.input.length} bytes (${small.check}: ${small.detail}), context ${JSON.stringify(f.case.context)}, flags ${f.case.flags}\n  ${file}\n  rerun: node scripts/fuzz.ts --seed ${seed} --only ${f.iteration}`,
	);
}
process.exitCode = failures.length ? 1 : 0;
