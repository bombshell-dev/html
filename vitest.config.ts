import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		experimental: { viteModuleRunner: false },
		maxWorkers: 1,
		isolate: false,
	},
});
