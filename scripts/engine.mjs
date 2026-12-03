// src/wasm.ts is committed so that consumers, ordinary CI jobs and the publish workflow never need Zena. This keeps it
// in step with the engine's sources (scripts/provenance.mjs).
//
//   node scripts/engine.mjs          Nothing when src/wasm.ts records the current inputs. Otherwise rebuilds it with
//                                    Zena from ZENA or PATH, and fails when there is none.
//   node scripts/engine.mjs --check  Rebuilds with Zena and fails unless the committed src/wasm.ts embeds the same raw
//                                    wasm, built from the current inputs. CI runs it with the pinned compiler.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { HTML_WASM, WASM_TS, inputsHash, readHeader, sha256, zenaTag } from './provenance.mjs';

const root = new URL('../', import.meta.url);
const check = process.argv.includes('--check');
const FIX =
	'Run `pnpm --filter @bomb.sh/html check:engine` with the pinned Zena, which rebuilds packages/html/src/wasm.ts, and commit the result.';
const GET_ZENA = `From the repo root, \`export ZENA=$(packages/html/scripts/zena.sh)\` downloads the pinned compiler, ${zenaTag()}.`;

function fail(message) {
	console.error(`engine: ${message}`);
	process.exit(1);
}

function zena() {
	const bin =
		process.env.ZENA ||
		spawnSync('sh', ['-c', 'command -v zena'], { encoding: 'utf8' }).stdout.trim();
	if (!bin) {
		fail(
			`${check ? 'checking' : 'rebuilding'} src/wasm.ts needs the Zena compiler. Put zena on PATH or set ZENA; ${GET_ZENA}`,
		);
	}
	const version = execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim();
	const pinned = zenaTag().replace(/^v/, '');
	if (!version.startsWith(`zena ${pinned} `)) {
		fail(`${bin} is ${version}, but the engine is pinned to Zena ${pinned}. ${GET_ZENA}`);
	}
	return bin;
}

function build() {
	const { status } = spawnSync('./scripts/build.sh', {
		cwd: root,
		stdio: 'inherit',
		env: { ...process.env, ZENA: zena() },
	});
	if (status !== 0) fail('scripts/build.sh failed');
}

const inputs = inputsHash();
const source = fs.existsSync(WASM_TS) ? fs.readFileSync(WASM_TS, 'utf8') : '';
const recorded = readHeader(source);

if (!check) {
	if (recorded?.inputs === inputs) {
		console.info('engine: src/wasm.ts is current');
		process.exit(0);
	}
	console.info('engine: the engine changed since src/wasm.ts was built; rebuilding');
	build();
	process.exit(0);
}

if (!recorded) fail(`src/wasm.ts is missing or has no provenance header. ${FIX}`);
// The bytes every consumer gets, through the module's own decoder. Brotli's output can differ between zlib versions,
// so this compares the raw wasm rather than the file's text.
const { wasmBytes } = await import(WASM_TS.href);
const embedded = sha256(wasmBytes());
const problems = [];
if (embedded !== recorded.wasm) {
	problems.push(
		`src/wasm.ts embeds wasm with sha256 ${embedded}, but its header says ${recorded.wasm}.`,
	);
}
if (recorded.inputs !== inputs) {
	problems.push(
		'src/wasm.ts was built from different inputs: an engine source, build script or pinned tool changed since.',
	);
}
build();
const built = sha256(fs.readFileSync(HTML_WASM));
if (built !== embedded) {
	problems.push(
		`the pinned compiler builds html.wasm with sha256 ${built}, but src/wasm.ts embeds ${embedded}.`,
	);
}
if (problems.length > 0) fail(`src/wasm.ts is stale.\n  ${problems.join('\n  ')}\n${FIX}`);
console.info(`engine: src/wasm.ts embeds the html.wasm its inputs build (sha256 ${built})`);
