import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	resolve: {
		alias: {
			'n8n-containers': resolve(__dirname, '../../environments/containers/index.ts'),
		},
	},
	test: {
		globals: true,
		environment: 'node',
		include: ['src/**/*.upgrade.test.ts'],
		testTimeout: 300_000,
		hookTimeout: 180_000,
		fileParallelism: false,
	},
});
