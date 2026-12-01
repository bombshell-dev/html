import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cases } from './adversarial.ts';
import { rawEngine, rawParse, sameRun, type RawExports } from './engine.ts';
import { rng, subsetFragment, wptFragments } from './fragments.ts';
import { sip } from './sip.ts';

const root = new URL('../', import.meta.url);
const encoder = new TextEncoder();
const SEED_A = new Int32Array([0x01234567, -0x76543211, 0x0badf00d, 42]);
const SEED_B = new Int32Array([-1, 7, 0x5eed5eed, -0x2468ace0]);

interface Input {
	at: string;
	html: string;
	context: string;
	flags: number;
}

function inputs(): Input[] {
	const out: Input[] = [];
	const corpus = new URL('vendor/corpus/', root);
	for (const f of readdirSync(corpus).filter((name) => name.endsWith('.html'))) {
		const html = readFileSync(new URL(f, corpus), 'utf8');
		out.push(
			{ at: f, html, context: '', flags: 1 },
			{ at: `${f} in body`, html, context: 'body', flags: 0 },
		);
	}
	const { fragment, body } = wptFragments();
	for (const f of [...fragment, ...body]) {
		out.push({
			at: `${f.source} in ${f.context}`,
			html: f.html,
			context: f.context,
			flags: f.scripting ? 1 : 0,
		});
		out.push({ at: f.source, html: f.html, context: '', flags: 0 });
	}
	for (const c of cases)
		out.push({ at: c.name, html: c.build(3000), context: c.context ?? '', flags: 0 });
	const r = rng(7);
	for (let i = 0; i < 300; i++)
		out.push({ at: `subset ${i}`, html: subsetFragment(r), context: 'div', flags: 0 });
	return out;
}

function expectSameLogs([a, b]: [RawExports, RawExports], list: readonly Input[]): void {
	for (const input of list) {
		const o = { context: input.context, flags: input.flags };
		const x = rawParse(a, { html: input.html, ...o });
		const y = rawParse(b, { html: input.html, ...o });
		expect(x.status, input.at).toBe(0);
		expect(sameRun(x, y), input.at).toBe(true);
	}
}

// n names whose hash agrees in the low `bits` bits: what an attacker who learned the seed can build.
function slotColliding(
	{ n, bits }: { n: number; bits: number },
	hash: (s: string) => number,
): string[] {
	const mask = (1 << bits) - 1;
	const out: string[] = [];
	for (let i = 0; out.length < n; i++) {
		const s = `y${i.toString(36)}`;
		if ((hash(s) & mask) === 0) out.push(s);
	}
	return out;
}

describe('hash seed', () => {
	it('two seeds and no seed give identical logs', () => {
		const list = inputs();
		expectSameLogs([rawEngine(SEED_A), rawEngine(SEED_B)], list);
		expectSameLogs([rawEngine(SEED_A), rawEngine()], list);
	});

	// 200 names that share their low 10 bits fill every probe sequence of the names table (1,024 slots at most), so
	// records past the probe limit go to the overflow tree; lookups and duplicate checks must still find them.
	it('a leaked seed overflows the names table and keeps the log', () => {
		const names = slotColliding(
			{ n: 200, bits: 10 },
			(s) => sip(SEED_A, { bytes: encoder.encode(s) })[0],
		);
		const html =
			names.map((s) => `<${s}>`).join('') +
			names
				.toReversed()
				.map((s) => `</${s}>`)
				.join('') +
			`<div ${names.join(' ')} ${names[150]} ${names[3]}>` +
			names.map((s) => `<html ${s}>`).join('');
		expectSameLogs(
			[rawEngine(SEED_A), rawEngine(SEED_B)],
			[{ at: 'names', html, context: '', flags: 0 }],
		);
	});

	it('a leaked seed overflows the Noah’s Ark index and keeps the log', () => {
		const x = rawEngine(SEED_A);
		new Uint8Array(x.memory.buffer, x.scratch(), 1).set([98]);
		const b = x.atom(x.scratch(), 1);
		const id = sip(SEED_A, { bytes: encoder.encode('id') });
		const values = slotColliding({ n: 200, bits: 10 }, (v) => {
			const sum = sip(SEED_A, { bytes: encoder.encode(v), tweak: id });
			return sip(SEED_A, { bytes: new Uint8Array(0), tweak: [sum[0], (sum[1] ^ b) >>> 0] })[0];
		});
		const html =
			values.map((v) => `<b id=${v}>x`).join('') + values.map((v) => `<b id=${v}>`).join('');
		expectSameLogs([x, rawEngine(SEED_B)], [{ at: 'arks', html, context: '', flags: 0 }]);
	});
});
