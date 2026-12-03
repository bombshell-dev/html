// How often the fragment fast path accepts each input source of test/fast.test.ts, and why it bails otherwise.
// Usage: node scripts/fast-report.ts
import {
	corpusFragments,
	FAST_RESULT,
	mixedFragment,
	rng,
	run,
	subsetFragment,
	wptFragments,
	type Fragment,
} from '../test/fragments.ts';

function report(name: string, fragments: readonly Fragment[]): void {
	const counts = Array.from(FAST_RESULT, () => 0);
	let bytes = 0;
	let acceptedBytes = 0;
	for (const f of fragments) {
		const r = run(f).result;
		counts[r] = (counts[r] ?? 0) + 1;
		const n = Buffer.byteLength(f.html);
		bytes += n;
		if (r === 1) acceptedBytes += n;
	}
	const tried = fragments.length - (counts[0] ?? 0);
	const pct = (n: number, d: number): string => `${d ? ((100 * n) / d).toFixed(1) : '-'}%`;
	const bails = FAST_RESULT.map((label, i) => [label, counts[i] ?? 0] as const)
		.slice(2)
		.filter(([, n]) => n > 0)
		.map(([label, n]) => `${label} ${n}`)
		.join(', ');
	console.info(
		`${name.padEnd(24)} ${String(fragments.length).padStart(5)} inputs, ${String(tried).padStart(5)} eligible, ` +
			`accepted ${pct(counts[1] ?? 0, tried).padStart(6)} of eligible (${pct(acceptedBytes, bytes)} of bytes); ` +
			`bails: ${bails || 'none'}`,
	);
}

const { fragment, body } = wptFragments();
report('WPT fragment cases', fragment);
report('WPT document cases', body);
report('corpus innerHTML', corpusFragments());
const r1 = rng(1);
report(
	'generated subset',
	Array.from({ length: 3000 }, () => ({
		source: 'subset',
		html: subsetFragment(r1),
		context: 'div',
	})),
);
const r2 = rng(2);
report(
	'generated mixed',
	Array.from({ length: 5000 }, () => mixedFragment(r2)),
);
