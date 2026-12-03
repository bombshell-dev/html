// What src/wasm.ts was built from. Its header records a SHA-256 over every input of scripts/build.sh and one over the
// raw html.wasm it embeds, so scripts/engine.mjs can tell whether the committed file is current without a compiler.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { GeneratorError } from './gen/layout.mjs';

const root = new URL('../', import.meta.url);
export const WASM_TS = new URL('src/wasm.ts', root);
export const HTML_WASM = new URL('build/html.wasm', root);

// scripts/build.sh writes engine/hooks.zena for each compile and deletes it after.
const TRANSIENT = new Set(['hooks.zena']);
const SCRIPTS = [
	'scripts/build.sh',
	'scripts/bundle.mjs',
	'scripts/provenance.mjs',
	'scripts/gen/hooks.mjs',
	'scripts/gen/layout.mjs',
];

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The Zena release scripts/zena.sh pins, e.g. `v0.0.2-preview.1`. */
export function zenaTag() {
	const tag = /^TAG=(\S+)$/m.exec(fs.readFileSync(new URL('scripts/zena.sh', root), 'utf8'))?.[1];
	if (!tag) throw new GeneratorError('provenance.mjs', 'no TAG= line in scripts/zena.sh');
	return tag;
}

/** The engine's inputs: one `<sha256>  <path>` line per file, sorted, then the pinned tool versions. */
export function manifest() {
	const engine = fs
		.readdirSync(new URL('engine/', root))
		.filter((name) => !TRANSIENT.has(name))
		.map((name) => `engine/${name}`);
	const lines = [...engine, ...SCRIPTS].toSorted().map((path) => {
		// A checkout with CRLF line endings builds the same engine, so it hashes the same.
		const text = fs.readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n');
		return `${sha256(text)}  ${path}`;
	});
	const pkg = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'));
	lines.push(`zena ${zenaTag()}`, `binaryen ${pkg.devDependencies.binaryen}`);
	return `${lines.join('\n')}\n`;
}

export const inputsHash = () => sha256(manifest());

/** The hashes a src/wasm.ts header records, or null when it has none. */
export function readHeader(source) {
	const inputs = /^\/\/ inputs: sha256 ([0-9a-f]{64})$/m.exec(source)?.[1];
	const wasm = /^\/\/ html\.wasm: sha256 ([0-9a-f]{64})/m.exec(source)?.[1];
	return inputs && wasm ? { inputs, wasm } : null;
}

/** The header lines for wasm built from inputs. */
export function header(inputs, wasm) {
	return `// inputs: sha256 ${inputs}\n// html.wasm: sha256 ${sha256(wasm)}, ${wasm.length} bytes\n`;
}
