import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LIVE_AUDIO_LIVE_DIST,
	LIVE_AUDIO_TEST_DIST,
	buildTestServerConfig,
	loadLiveAudioEnvFile,
	previewConfigFor,
	validateLiveAudioBuild,
	validateLiveProfileEnv,
} from '../scripts/live-audio-preview-config.mjs';
import { inspectLiveAudioEnv } from '../workers/limited/src/liveAudioPolicy.ts';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASTRO_BIN = path.join(PROJECT_ROOT, 'node_modules', 'astro', 'bin', 'astro.mjs');
const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const SITEKEY = '1x00000000000000000000AA';
let passed = 0;
let failed = 0;
function check(name, pass, detail) {
	if (pass) {
		passed += 1;
		console.log(`PASS ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
	}
}

function build(outDir, extraEnv) {
	const env = { ...process.env };
	for (const key of ['PUBLIC_ENABLE_MOCK_API', 'PUBLIC_ENABLE_LIMITED_DEMO', 'PUBLIC_ENABLE_TURNSTILE_TEST', 'PUBLIC_ENABLE_LIVE_AUDIO_TEST', 'PUBLIC_ENABLE_LIVE_AUDIO', 'PUBLIC_TURNSTILE_SITEKEY']) delete env[key];
	const result = spawnSync(process.execPath, [ASTRO_BIN, 'build', '--outDir', outDir], {
		cwd: PROJECT_ROOT,
		encoding: 'utf8',
		env: { ...env, ...extraEnv },
	});
	if (result.status !== 0) throw new Error(`Build failed for ${outDir}: ${result.stderr}`);
}

const liveEnv = {
	LIVE_AUDIO_ENABLED: '1',
	TURNSTILE_PROTECTED: '1',
	TURNSTILE_TEST_MODE: '1',
	TURNSTILE_SECRET: TEST_SECRET,
	TURNSTILE_EXPECTED_ACTION: 'translation_audio',
	TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
	LIVE_AUDIO_EXPECTED_HOST: '127.0.0.1:8801',
	LIVE_AUDIO_EMERGENCY_STOP: '0',
	LIVE_AUDIO_DISPATCH_CAP: '1',
	LIVE_AUDIO_FREE_PLAN_CONFIRMED: '1',
	GROQ_API_KEY: `gsk_${'t'.repeat(32)}`,
};

try {
	const testConfig = previewConfigFor('test');
	const liveConfig = previewConfigFor('live');
	check('preview profiles use isolated ignored paths, worker names and ports', testConfig.distDir === 'dist-live-audio-test' && liveConfig.distDir === 'dist-live-audio' && testConfig.stateRoot !== liveConfig.stateRoot && testConfig.workerName !== liveConfig.workerName && testConfig.ports.pages === 8799 && liveConfig.ports.pages === 8801, { testConfig, liveConfig });

	const loadedTest = loadLiveAudioEnvFile('test');
	check('official dummy Turnstile env loads a fail-closed synthetic test profile', loadedTest.ok === true && loadedTest.inspected?.mode === 'test' && loadedTest.inspected.config.expectedAction === 'translation_audio' && loadedTest.inspected.config.dispatchCap === 1 && loadedTest.env.GROQ_API_KEY === undefined, loadedTest);

	const loadedLive = loadLiveAudioEnvFile('live');
	check('live env is absent and fails closed by default', loadedLive.ok === false && /missing/i.test(loadedLive.errors.join(' ')) && !fs.existsSync(path.join(PROJECT_ROOT, '.live-audio.local.env')), loadedLive);
	check('live profile validation rejects missing or unsafe settings', validateLiveProfileEnv({}).ok === false && validateLiveProfileEnv({ ...liveEnv, LIVE_AUDIO_EMERGENCY_STOP: '1' }).ok === false && validateLiveProfileEnv({ ...liveEnv, LIVE_AUDIO_EXPECTED_HOST: '127.0.0.1:9999' }).ok === false && validateLiveProfileEnv({ ...liveEnv, GROQ_API_KEY: 'short' }).ok === false);
	check('live profile validation accepts an explicitly configured Free-plan acknowledged profile', validateLiveProfileEnv(liveEnv).ok === true, validateLiveProfileEnv(liveEnv).errors);

	const testWithKey = buildTestServerConfig({ ...loadedTest.env, GROQ_API_KEY: liveEnv.GROQ_API_KEY });
	check('synthetic test config strips any Groq key and live-only flags', inspectLiveAudioEnv(testWithKey).mode === 'test' && testWithKey.GROQ_API_KEY === undefined && testWithKey.LIVE_AUDIO_FREE_PLAN_CONFIRMED === undefined);
	check('test profile policy rejects a present Groq key directly', inspectLiveAudioEnv({ ...buildTestServerConfig(loadedTest.env), LIVE_AUDIO_TEST: '1', GROQ_API_KEY: liveEnv.GROQ_API_KEY }).mode === 'invalid');

	const defaultDir = path.join(PROJECT_ROOT, '.wrangler', 'phase3d-default-dist');
	build(defaultDir, {});
	const defaultHtml = fs.readFileSync(path.join(defaultDir, 'index.html'), 'utf8');
	check('default build has no audio upload UI and keeps the earlier preview copy', !defaultHtml.includes('live-audio-translation') && defaultHtml.includes('audio you choose or record in this preview is not translated'), defaultHtml.slice(0, 500));
	check('default build exposes no live audio profile marker or runtime endpoint strings', !defaultHtml.includes('data-live-audio-profile') && !defaultHtml.includes('/api/translate-audio'), defaultHtml.slice(0, 500));

	const bothDir = path.join(PROJECT_ROOT, '.wrangler', 'phase3d-both-flags-dist');
	build(bothDir, { PUBLIC_ENABLE_TURNSTILE_TEST: 'true', PUBLIC_TURNSTILE_SITEKEY: SITEKEY, PUBLIC_ENABLE_LIVE_AUDIO_TEST: 'true', PUBLIC_ENABLE_LIVE_AUDIO: 'true' });
	const bothHtml = fs.readFileSync(path.join(bothDir, 'index.html'), 'utf8');
	check('conflicting test and live public flags disable the opt-in section', !bothHtml.includes('id="live-audio-translation"'), bothHtml.slice(0, 500));

	build(LIVE_AUDIO_LIVE_DIST, { PUBLIC_ENABLE_TURNSTILE_TEST: 'true', PUBLIC_TURNSTILE_SITEKEY: SITEKEY, PUBLIC_ENABLE_LIVE_AUDIO: 'true' });
	const liveInspect = validateLiveProfileEnv(liveEnv).inspected;
	const liveCheck = validateLiveAudioBuild(path.join(PROJECT_ROOT, LIVE_AUDIO_LIVE_DIST), 'live', liveInspect);
	check('live build contains all eight routes, live profile and no inspected secrets', liveCheck.ok === true && !fs.readFileSync(path.join(PROJECT_ROOT, LIVE_AUDIO_LIVE_DIST, 'index.html'), 'utf8').includes(liveEnv.GROQ_API_KEY), liveCheck.errors);
	const liveHtml = fs.readFileSync(path.join(PROJECT_ROOT, LIVE_AUDIO_LIVE_DIST, 'index.html'), 'utf8');
	check('live build states that audio leaves the device and that cancellation cannot recall a sent recording', /leaves? (this|your) device|uploaded? to Groq|sends? .*Groq/i.test(liveHtml) && /cancel/i.test(liveHtml) && /cannot (recall|undo)|cannot be recalled/i.test(liveHtml), liveHtml.slice(0, 1000));
	check('live build still labels the fixed example separately from real output', /fixed example/i.test(liveHtml) && /authored|example/i.test(liveHtml));

	const testDistDir = path.join(PROJECT_ROOT, LIVE_AUDIO_TEST_DIST);
	if (fs.existsSync(testDistDir)) {
		const wrong = validateLiveAudioBuild(testDistDir, 'live', liveInspect);
		check('build validator rejects a test-profile build for live use', wrong.ok === false && wrong.errors.some((error) => error.includes('data-live-audio-profile')), wrong.errors);
	}

	const gitignore = fs.readFileSync(path.join(PROJECT_ROOT, '.gitignore'), 'utf8');
	check('isolated build/state paths and live local env are ignored', ['.live-audio.local.env', 'dist-live-audio-test/', 'dist-live-audio/', '.wrangler-live-audio-test-state/', '.wrangler-live-audio-state/'].every((line) => gitignore.split(/\r?\n/).includes(line)), gitignore);
	const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
	check('README documents live enablement, offline test preview, report and stop commands', /run-live-audio-pages\.mjs test/.test(readme) && /run-live-audio-pages\.mjs live/.test(readme) && /usage:report:live-audio/.test(readme) && /read-live-audio-usage/.test(readme) && /GROQ_API_KEY/.test(readme) && /Nos vemos mañana a las tres/.test(readme), { hasLive: /run-live-audio-pages\.mjs live/.test(readme) });
} catch (error) {
	check('live audio config checks completed without unexpected exception', false, { message: String(error?.stack || error) });
}
console.log(`\n${passed}/${passed + failed} live audio config checks passed.`);
process.exit(failed ? 1 : 0);
