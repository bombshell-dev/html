// Robust summaries for scripts/metrics.ts: medians and their spread for one subject, and a paired comparison of two.

/** The middle value, or the mean of the middle two. */
export function median(xs: readonly number[]): number {
	const s = xs.toSorted((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** The geometric mean, for averaging ratios and times across workloads of different sizes. */
export function geomean(xs: readonly number[]): number {
	return Math.exp(xs.reduce((n, x) => n + Math.log(x), 0) / xs.length);
}

export interface Spread {
	median: number;
	/** Median absolute deviation over the median: a robust relative noise figure. */
	noise: number;
	n: number;
}

/** The median of samples and their relative noise. */
export function spread(xs: readonly number[]): Spread {
	const m = median(xs);
	return { median: m, noise: median(xs.map((x) => Math.abs(x - m))) / m, n: xs.length };
}

export const Verdict = { faster: 'faster', slower: 'slower', same: 'no difference' } as const;
export type Verdict = (typeof Verdict)[keyof typeof Verdict];

export interface Delta {
	/** Candidate over base: the geometric mean over lanes of each lane's median paired ratio. Below 1 is faster. */
	ratio: number;
	/** 95% confidence interval for that ratio. */
	low: number;
	high: number;
	/** Lanes, the independent observations the interval rests on. */
	n: number;
	verdict: Verdict;
}

// The 97.5% quantile of Student's t with df degrees of freedom, for a two-sided 95% interval: exact to two decimals
// in the table, then a Cornish-Fisher expansion.
const T975 = [12.71, 4.3, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23];
function t975(df: number): number {
	const exact = T975[df - 1];
	if (exact !== undefined) return exact;
	const z = 1.96;
	return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2);
}

/**
 * Compares paired samples: base[i] and candidate[i] were taken back to back in processes of lane lanes[i]. A pair of
 * processes keeps a small offset of its own for its whole life, so rounds within a lane are not independent: each
 * lane contributes its median log ratio, and the interval is a t interval over the lanes.
 */
export function pairedDelta({
	base,
	candidate,
	lanes,
}: {
	base: readonly number[];
	candidate: readonly number[];
	lanes: readonly number[];
}): Delta {
	const byLane = new Map<number, number[]>();
	base.forEach((b, i) => {
		const lane = byLane.get(lanes[i]!) ?? [];
		lane.push(Math.log(candidate[i]! / b));
		byLane.set(lanes[i]!, lane);
	});
	const xs = [...byLane.values()].map(median);
	const n = xs.length;
	const mean = xs.reduce((a, x) => a + x, 0) / n;
	const sd = Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
	const half = (t975(n - 1) * sd) / Math.sqrt(n);
	const low = Math.exp(mean - half);
	const high = Math.exp(mean + half);
	const verdict = high < 1 ? Verdict.faster : low > 1 ? Verdict.slower : Verdict.same;
	return { ratio: Math.exp(mean), low, high, n, verdict };
}
