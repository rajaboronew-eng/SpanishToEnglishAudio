import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TURNSTILE_TEST_SITEKEY } from './turnstile-preview-config.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const astroEntry = join(projectRoot, 'node_modules', 'astro', 'bin', 'astro.mjs');

const result = spawnSync(process.execPath, [astroEntry, 'build', '--outDir', 'dist-provider-circuit'], {
	cwd: projectRoot,
	env: {
		...process.env,
		PUBLIC_ENABLE_MOCK_API: 'true',
		PUBLIC_ENABLE_LIMITED_DEMO: 'true',
		PUBLIC_ENABLE_TURNSTILE_TEST: 'true',
		PUBLIC_TURNSTILE_SITEKEY: TURNSTILE_TEST_SITEKEY,
	},
	stdio: 'inherit',
});

if (result.error) {
	console.error(result.error.message);
	process.exit(1);
}

process.exit(result.status ?? 1);
