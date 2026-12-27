import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const astroEntry = join(projectRoot, 'node_modules', 'astro', 'bin', 'astro.mjs');

const result = spawnSync(process.execPath, [astroEntry, 'build', '--outDir', 'dist-mock'], {
	cwd: projectRoot,
	env: { ...process.env, PUBLIC_ENABLE_MOCK_API: 'true' },
	stdio: 'inherit',
});

if (result.error) {
	console.error(result.error.message);
	process.exit(1);
}

process.exit(result.status ?? 1);
