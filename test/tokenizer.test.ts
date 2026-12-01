import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { errorNames } from '../src/errors.ts';
import { Tokenizer, TokenizerState, type Token } from '../src/tokens.ts';

const root = new URL('../', import.meta.url);
const suite = new URL('vendor/html5lib-tests/tokenizer/', root);
const tokenizer = new Tokenizer(
	new WebAssembly.Module(readFileSync(new URL('build/tokens.wasm', root))),
	wtf8Decode,
);
// Known failures as "<file>#<index> <state>", one per line. The list may only shrink: a listed case that passes
// fails the run until its line is removed.
const baseline = new Set(
	readFileSync(new URL('test/tokenizer-baseline.txt', root), 'utf8')
		.split('\n')
		.filter((l) => l && !l.startsWith('#')),
);

const STATES: Record<string, TokenizerState> = {
	'Data state': TokenizerState.Data,
	'PLAINTEXT state': TokenizerState.PLAINTEXT,
	'RCDATA state': TokenizerState.RCDATA,
	'RAWTEXT state': TokenizerState.RAWTEXT,
	'Script data state': TokenizerState.ScriptData,
	'CDATA section state': TokenizerState.CDATA,
};

interface Case {
	description: string;
	input: string;
	output: Token[];
	initialStates?: string[];
	lastStartTag?: string;
	doubleEscaped?: boolean;
	errors?: { code: string; line: number; col: number }[];
}

// xmlViolation.test expects the infoset coercions of a different consumer, not tokenizer output.
const files = readdirSync(suite).filter((f) => f.endsWith('.test') && f !== 'xmlViolation.test');

describe('html5lib tokenizer', () => {
	it('finds the suite', () => {
		expect(files.length).toBeGreaterThan(10);
	});
	for (const file of files) {
		const { tests } = JSON.parse(readFileSync(new URL(file, suite), 'utf8')) as { tests: Case[] };
		describe(file, () => {
			tests.forEach((test, index) => {
				for (const state of test.initialStates ?? ['Data state']) {
					const id = `${file}#${index} ${state}`;
					const run = baseline.has(id) ? it.fails : it;
					run(`${id}: ${JSON.stringify(test.description)}`, () => {
						const unescape = test.doubleEscaped ? unescapeU : (s: string) => s;
						const input = wtf8Encode(unescape(test.input));
						expect(STATES).toHaveProperty([state]);
						const result = tokenizer.tokenize(input, {
							state: STATES[state],
							lastStartTag: test.lastStartTag,
						});
						expect({
							tokens: coalesce(result.tokens),
							errors: result.errors.map((e) => errorNames[e.code - 1]),
						}).toEqual({
							tokens: test.output.map((t) => mapStrings(t, unescape)),
							errors: (test.errors ?? []).map((e) => e.code),
						});
					});
				}
			});
		});
	}
});

// Cases whose expected error columns contradict the spec: html5lib-tests generated the "<?x x" processing
// instruction cases with the column of "<?x" (and some with an input that lost the description's trailing "?").
const POSITION_ERRATA = [
	1167, 1168, 1169, 1170, 1171, 1172, 1173, 1174, 1175, 1176, 1177, 1178, 1179, 1180, 1181, 1182,
].map((i) => `test3.test#${i} Data state`);

describe('error positions', () => {
	it('match html5lib line and column for every case', () => {
		const wrong: string[] = [];
		for (const file of files) {
			const { tests } = JSON.parse(readFileSync(new URL(file, suite), 'utf8')) as { tests: Case[] };
			tests.forEach((test, index) => {
				const input = wtf8Encode(test.doubleEscaped ? unescapeU(test.input) : test.input);
				for (const state of test.initialStates ?? ['Data state']) {
					const result = tokenizer.tokenize(input, {
						state: STATES[state],
						lastStartTag: test.lastStartTag,
					});
					const got = result.errors.map((e) => lineCol(input, e.offset));
					const want = (test.errors ?? []).map((e) => `${e.line}:${e.col}`);
					if (got.join() !== want.join()) wrong.push(`${file}#${index} ${state}`);
				}
			});
		}
		expect(wrong).toEqual(POSITION_ERRATA);
	});
});

describe('atoms', () => {
	const names = JSON.parse(readFileSync(new URL('test/atoms.json', root), 'utf8')) as string[];
	it('interns every lowercase atom name to its id', () => {
		const wrong = names.flatMap((name, i) => {
			const lower = name === name.toLowerCase();
			const id = tokenizer.atom(name);
			return (lower ? id === i + 1 : id === 0) && tokenizer.atomName(i + 1) === name ? [] : [name];
		});
		expect(wrong).toEqual([]);
	});
	it('returns 0 for names outside the table', () => {
		expect([
			tokenizer.atom('divx'),
			tokenizer.atom('dIv'),
			tokenizer.atom('x-foo'),
			tokenizer.atom(''),
		]).toEqual([0, 0, 0, 0]);
	});
	it('interns tag names the tokenizer emits', () => {
		const { atoms } = tokenizer.tokenize(
			new TextEncoder().encode('<DIV><svg:foo></Table><clipPath>'),
		);
		expect(atoms.map((id) => (id ? tokenizer.atomName(id) : 0))).toEqual([
			'div',
			0,
			'table',
			'clippath',
		]);
	});
});

// html5lib's one-based line and column (in UTF-16 code units, after newline normalization) of a byte offset.
function lineCol(input: Uint8Array, offset: number): string {
	const lines = wtf8Decode(input.subarray(0, offset)).replace(/\r\n?/g, '\n').split('\n');
	return `${lines.length}:${(lines[lines.length - 1] ?? '').length + 1}`;
}

function coalesce(tokens: Token[]): Token[] {
	const out: Token[] = [];
	for (const t of tokens) {
		const prev = out[out.length - 1];
		if (t[0] === 'Character' && prev?.[0] === 'Character') prev[1] += t[1];
		else out.push(t);
	}
	return out;
}

function mapStrings(token: Token, f: (s: string) => string): Token {
	return token.map((v) => {
		if (typeof v === 'string') return f(v);
		if (v && typeof v === 'object')
			return Object.fromEntries(Object.entries(v).map(([k, s]) => [f(k), f(s)]));
		return v;
	}) as Token;
}

function unescapeU(s: string): string {
	return s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

// UTF-8 that also encodes lone surrogates (as 0xED 0xA0..0xBF ..), which some tests feed the tokenizer.
function wtf8Encode(s: string): Uint8Array {
	const out: number[] = [];
	for (let i = 0; i < s.length; i++) {
		let c = s.charCodeAt(i);
		const next = s.charCodeAt(i + 1);
		if (c >= 0xd800 && c < 0xdc00 && next >= 0xdc00 && next < 0xe000) {
			c = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
			i++;
		}
		if (c < 0x80) out.push(c);
		else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
		else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
		else
			out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
	}
	return new Uint8Array(out);
}

function wtf8Decode(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length;) {
		const b = bytes[i] ?? 0;
		const cont = (k: number): number => (bytes[i + k] ?? 0) & 63;
		let c: number;
		if (b < 0x80) {
			c = b;
			i += 1;
		} else if (b < 0xe0) {
			c = ((b & 31) << 6) | cont(1);
			i += 2;
		} else if (b < 0xf0) {
			c = ((b & 15) << 12) | (cont(1) << 6) | cont(2);
			i += 3;
		} else {
			c = ((b & 7) << 18) | (cont(1) << 12) | (cont(2) << 6) | cont(3);
			i += 4;
		}
		s += String.fromCodePoint(c);
	}
	return s;
}
