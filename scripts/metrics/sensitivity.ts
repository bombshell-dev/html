// Checks that scripts/metrics.ts's A/B mode resolves known differences and finds none between identical engines,
// under whatever load the machine has now (docs/benchmarks.md#sensitivity). Builds its variants in a temporary
// directory from build/ and src/engine.ts: the wrapper forced onto the full tree builder, html.wasm optimized with -O3
// instead of -Oz, and the wrapper with a spin loop in parse() that adds about 1.2% to fragment parse() time per 0.01.
// Usage: node scripts/metrics/sensitivity.ts [spin factors, default 0.0125 0.025 0.05]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../../', import.meta.url);
const spins = process.argv.length > 2 ? process.argv.slice(2) : ['0.0125', '0.025', '0.05'];
const dir = pathToFileURL(`${mkdtempSync(`${tmpdir()}/html-sensitivity-`)}/`);
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

/** src/engine.ts no longer has the line a variant rewrites. */
class VariantError extends Error {
	constructor(anchor: string) {
		super(
			`src/engine.ts has no ${JSON.stringify(anchor)} to rewrite; update scripts/metrics/sensitivity.ts`,
		);
	}
}

const index = readFileSync(new URL('src/engine.ts', root), 'utf8');
function variant(name: string, edit: { anchor: string; replacement: string }): string {
	if (!index.includes(edit.anchor)) throw new VariantError(edit.anchor);
	const file = new URL(`${name}.ts`, dir);
	writeFileSync(file, index.replace(edit.anchor, edit.replacement));
	return fileURLToPath(file);
}

const PARSE = 'export function parse(html: string, options: ParseOptions = {}): OpLog {\n';
const full = variant('index-full', {
	anchor: 'if (options.fastPath === false) flags |= FLAG.full;',
	replacement: 'flags |= FLAG.full;',
});
const spin = (k: string): string =>
	variant(`index-spin-${k}`, {
		anchor: PARSE,
		replacement:
			`let spin = 0;\nexport const spun = (): number => spin;\n${PARSE}` +
			`\tfor (let i = 0, n = (html.length * ${k}) | 0; i < n; i++) spin = (spin * 31 + i) | 0;\n`,
	});

// scripts/build.sh's last wasm-opt step, with -O3 for -Oz.
const o3 = fileURLToPath(new URL('html-O3.wasm', dir));
const features =
	'--enable-exception-handling --enable-simd --enable-tail-call --enable-gc --enable-reference-types ' +
	'--enable-bulk-memory --enable-sign-ext --enable-mutable-globals --enable-nontrapping-float-to-int';
execFileSync(
	fileURLToPath(new URL('node_modules/.bin/wasm-opt', root)),
	[
		fileURLToPath(new URL('build/html.merged.wasm', root)),
		...features.split(' '),
		'--low-memory-unused',
		'--closed-world',
		'--gufa-optimizing',
		'--one-caller-inline-max-function-size=150',
		'-O3',
		'--converge',
		'-o',
		o3,
	],
	{ stdio: 'inherit' },
);

interface Delta {
	ratio: number;
	low: number;
	high: number;
	verdict: string;
}

const runs: [string, string[]][] = [
	['identical engines', []],
	['forced full builder', ['--candidate-index', full]],
	['-O3 instead of -Oz', ['--candidate', o3]],
	...spins.map((k): [string, string[]] => [`spin ${k}`, ['--candidate-index', spin(k)]]),
	['identical engines, again', []],
];
const pct = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
for (const [name, extra] of runs) {
	const out = execFileSync(
		'node',
		[
			'scripts/metrics.ts',
			'--only',
			'speed',
			'--compare',
			'build/html.wasm',
			'--suite',
			'fragment',
			...extra,
		],
		{ cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 },
	);
	const report = JSON.parse(out) as { compare: { aggregates: Record<string, Delta> } };
	const line = Object.entries(report.compare.aggregates)
		.map(([id, d]) => `${id} ${pct(d.ratio - 1)} [${pct(d.low - 1)}, ${pct(d.high - 1)}]`)
		.join('; ');
	console.info(`${name.padEnd(26)} ${line}`);
}
