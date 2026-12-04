// Run by test/memory.test.ts in its own process: caps the memory of every module compiled here, so the wrapper's
// engine (which src/engine.ts caches) runs out of memory without affecting other test files.
import { readdirSync, readFileSync } from 'node:fs';
import { capMemory } from './engine.ts';

const Module = WebAssembly.Module;
WebAssembly.Module = function (bytes: BufferSource) {
	return new Module(capMemory(new Uint8Array(bytes as ArrayBuffer), 40));
} as unknown as typeof WebAssembly.Module;

const { parse, ResourceError } = await import('../src/engine.ts');

const root = new URL('../', import.meta.url);
// ASCII, so the input buffer needs one byte per character and fits; the arena and the tree do not.
const largest = readdirSync(new URL('vendor/corpus/', root))
	.filter((f) => f.endsWith('.html'))
	.map((f) => readFileSync(new URL(`vendor/corpus/${f}`, root), 'utf8'))
	.toSorted((a, b) => b.length - a.length)[0]!
	.replace(/[^\0-\x7f]/g, '?');

function attempt(html: string): string {
	try {
		parse(html);
		return 'parsed';
	} catch (e) {
		return e instanceof ResourceError ? `ResourceError ${e.reason}: ${e.message}` : String(e);
	}
}

const small = (): string => JSON.stringify([...parse('<p>a<b>b</b></p>', { context: 'div' }).ops]);
const before = small();
const results = [
	attempt(largest),
	attempt('<p>x</p>'.repeat(200_000)),
	attempt('é'.repeat(3_000_000)),
];
console.info(JSON.stringify({ results, recovered: small() === before }));
