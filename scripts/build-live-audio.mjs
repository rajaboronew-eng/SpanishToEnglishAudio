import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LIVE_AUDIO_LIVE_DIST,
	LIVE_AUDIO_TEST_DIST,
} from './live-audio-preview-config.mjs';
import { TURNSTILE_TEST_SITEKEY } from './turnstile-preview-config.mjs';

const profile = process.argv[2];
if (profile !== 'test' && profile !== 'live') {
	console.error('Usage: node scripts/build-live-audio.mjs test|live');
	process.exit(1);
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const astroEntry = join(projectRoot, 'node_modules', 'astro', 'bin', 'astro.mjs');
const outDir = profile === 'test' ? LIVE_AUDIO_TEST_DIST : LIVE_AUDIO_LIVE_DIST;
const env = {
	...process.env,
	PUBLIC_ENABLE_TURNSTILE_TEST: 'true',
	PUBLIC_TURNSTILE_SITEKEY: TURNSTILE_TEST_SITEKEY,
};
delete env.PUBLIC_ENABLE_MOCK_API;
delete env.PUBLIC_ENABLE_LIMITED_DEMO;
delete env.PUBLIC_ENABLE_TURNSTILE_TEST;
delete env.PUBLIC_ENABLE_LIVE_AUDIO_TEST;
delete env.PUBLIC_ENABLE_LIVE_AUDIO;
env.PUBLIC_ENABLE_TURNSTILE_TEST = 'true';
env.PUBLIC_TURNSTILE_SITEKEY = TURNSTILE_TEST_SITEKEY;
if (profile === 'test') env.PUBLIC_ENABLE_LIVE_AUDIO_TEST = 'true';
else env.PUBLIC_ENABLE_LIVE_AUDIO = 'true';

const result = spawnSync(process.execPath, [astroEntry, 'build', '--outDir', outDir], {
	cwd: projectRoot,
	env,
	stdio: 'inherit',
});

if (result.error) {
	console.error(result.error.message);
	process.exit(1);
}
process.exit(result.status ?? 1);
