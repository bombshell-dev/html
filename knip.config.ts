export default {
	entry: ['scripts/**/*.{ts,mjs}', 'test/**/*.test.ts'],
	// scripts/build.sh runs binaryen's wasm-opt and wasm-dis.
	ignoreDependencies: ['binaryen'],
};
