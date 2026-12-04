// The main thread's CPU time in ms: unlike wall time, it does not count the time other processes take the core.
// Node before 23.9 lacks threadCpuUsage; the process's CPU time also counts V8's helper threads.
export const cpu = (): number => {
	const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
	return (user + system) / 1000;
};

// GitHub's Linux runners count CPU time in whole milliseconds, so a single sub-millisecond parse reads 0 or 1.
const MIN_SAMPLE_MS = 10;

/** CPU time of one call of fn in ms, averaged over as many calls as it takes to spend MIN_SAMPLE_MS. */
export function perCall(fn: () => void): number {
	const start = cpu();
	let calls = 0;
	let elapsed: number;
	do {
		fn();
		calls++;
		elapsed = cpu() - start;
	} while (elapsed < MIN_SAMPLE_MS);
	return elapsed / calls;
}
