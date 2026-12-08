import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

// workerd imports a .wasm file as a compiled module; node gets the same value built by hand
const wasmModule = (): Plugin => ({
	name: 'wasm-module',
	enforce: 'pre',
	load(id) {
		if (!id.endsWith('.wasm')) return null;
		const path = JSON.stringify(id);
		return (
			"import { readFileSync } from 'node:fs';\n" +
			`export default new WebAssembly.Module(readFileSync(${path}));`
		);
	}
});

export default defineConfig({
	plugins: [wasmModule()],
	test: {
		name: 'unit',
		environment: 'node',
		include: ['tests/**/*.spec.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'lcov', 'clover'],
			reportsDirectory: './coverage',
			include: ['src/**'],
			exclude: ['tests/**', '**/*.d.ts']
		}
	}
});
