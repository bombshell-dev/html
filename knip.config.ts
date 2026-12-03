export default {
	entry: ['scripts/**/*.{ts,mjs}', 'test/**/*.test.ts'],
	// scripts/build.sh runs binaryen's wasm-as, wasm-merge and wasm-opt.
	ignoreDependencies: ['binaryen'],
};
