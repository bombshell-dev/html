// Times every test/adversarial.ts case at two sizes and flags growth well past linear.
// Usage: node scripts/adversarial.ts [--parse5] [--small N] [--large N] [name filter]
import { parse as parse5, parseFragment as parse5Fragment } from 'parse5';
import { parse } from '../src/engine.ts';
import { cases, type AdversarialCase } from '../test/adversarial.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback: number): number => {
	const i = args.indexOf(name);
	if (i < 0) return fallback;
	const [value] = args.splice(i, 2).slice(1);
	return Number(value);
};
const withParse5 = args.includes('--parse5');
if (withParse5) args.splice(args.indexOf('--parse5'), 1);
const small = flag('--small', 10_000);
const large = flag('--large', 100_000);
const filter = args[0] ?? '';
// A small run slower than this is not repeated at the large size, which would take 100x as long if quadratic.
const SKIP_MS = 200;

type Parser = (c: AdversarialCase, html: string) => void;
const ours: Parser = (c, html) => {
	parse(html, c.context === undefined ? {} : { context: c.context });
};
const theirs: Parser = (c, html) => {
	if (c.context === undefined) parse5(html);
	else parse5Fragment(parse5(`<${c.context}>`), html);
};

function time(run: (html: string) => void, html: string): number {
	const t = performance.now();
	run(html);
	return performance.now() - t;
}

function measure(run: Parser, c: AdversarialCase): string {
	try {
		return grow(run, c);
	} catch (e) {
		return `${String(e).slice(0, 40).padEnd(33)} failed`;
	}
}

function grow(run: Parser, c: AdversarialCase): string {
	const once = (html: string): void => run(c, html);
	time(once, c.build(1000));
	const a = time(once, c.build(small));
	if (a > SKIP_MS) return `${a.toFixed(0).padStart(7)} ms ${'skipped'.padStart(10)}    quadratic?`;
	const b = time(once, c.build(large));
	const ratio = b / Math.max(a, 0.5);
	const flagged = ratio > (3 * large) / small ? '  superlinear' : '';
	return `${a.toFixed(1).padStart(7)} ms ${b.toFixed(1).padStart(7)} ms ${ratio.toFixed(1).padStart(6)}x${flagged}`;
}

console.info(`n = ${small} and ${large}; linear growth is about ${large / small}x`);
for (const c of cases) {
	if (!c.name.includes(filter)) continue;
	let line = `${c.name.padEnd(26)} ${measure(ours, c)}`;
	if (withParse5) line += ` | parse5 ${measure(theirs, c)}`;
	console.info(line);
}
