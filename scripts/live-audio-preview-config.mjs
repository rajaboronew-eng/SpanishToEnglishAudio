import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	LIVE_AUDIO_LIVE_PROFILE,
	LIVE_AUDIO_TEST_PROFILE,
	inspectLiveAudioEnv,
} from '../workers/limited/src/liveAudioPolicy.ts';
import {
	TURNSTILE_AUDIO_ACTION,
	isOfficialTurnstileTestSecret,
} from '../src/shared/turnstileConstants.ts';
import {
	TURNSTILE_PREVIEW_HOST,
	TURNSTILE_TEST_SITEKEY,
	loadTurnstileEnvFile,
	parseEnvFile,
} from './turnstile-preview-config.mjs';

export const LIVE_AUDIO_PREVIEW_PORTS = Object.freeze({
	test: Object.freeze({ pages: 8799, worker: 8800, pagesInspector: 9241, workerInspector: 9242 }),
	live: Object.freeze({ pages: 8801, worker: 8802, pagesInspector: 9243, workerInspector: 9244 }),
});
export const LIVE_AUDIO_TEST_DIST = 'dist-live-audio-test';
export const LIVE_AUDIO_LIVE_DIST = 'dist-live-audio';
export const LIVE_AUDIO_TEST_STATE_ROOT = '.wrangler-live-audio-test-state';
export const LIVE_AUDIO_LIVE_STATE_ROOT = '.wrangler-live-audio-state';
export const LIVE_AUDIO_TEST_WORKER_NAME = 'spanish-audio-usage-limited-live-audio-test-local';
export const LIVE_AUDIO_LIVE_WORKER_NAME = 'spanish-audio-usage-limited-live-audio-local';
export const LIVE_AUDIO_TEST_ENV_FILE = '.turnstile.local.env';
export const LIVE_AUDIO_LIVE_ENV_FILE = '.live-audio.local.env';

export const REQUIRED_LIVE_AUDIO_ROUTES = Object.freeze([
	'index.html',
	'about/index.html',
	'contact/index.html',
	'methodology/index.html',
	'privacy/index.html',
	'terms/index.html',
	'guides/translate-spanish-voicemail/index.html',
	'guides/translate-spanish-voice-messages/index.html',
]);

const PUBLIC_TURNSTILE_SITEKEY = TURNSTILE_TEST_SITEKEY;

export function previewConfigFor(profile) {
	if (profile === 'test') {
		return {
			profile,
			label: LIVE_AUDIO_TEST_PROFILE,
			distDir: LIVE_AUDIO_TEST_DIST,
			stateRoot: LIVE_AUDIO_TEST_STATE_ROOT,
			workerName: LIVE_AUDIO_TEST_WORKER_NAME,
			ports: LIVE_AUDIO_PREVIEW_PORTS.test,
			envFile: LIVE_AUDIO_TEST_ENV_FILE,
			publicFlag: 'PUBLIC_ENABLE_LIVE_AUDIO_TEST',
		};
	}
	if (profile === 'live') {
		return {
			profile,
			label: LIVE_AUDIO_LIVE_PROFILE,
			distDir: LIVE_AUDIO_LIVE_DIST,
			stateRoot: LIVE_AUDIO_LIVE_STATE_ROOT,
			workerName: LIVE_AUDIO_LIVE_WORKER_NAME,
			ports: LIVE_AUDIO_PREVIEW_PORTS.live,
			envFile: LIVE_AUDIO_LIVE_ENV_FILE,
			publicFlag: 'PUBLIC_ENABLE_LIVE_AUDIO',
		};
	}
	throw new Error('Profile must be test or live.');
}

export function buildTestServerConfig(env) {
	const config = {
		...env,
		TURNSTILE_PROTECTED: '1',
		TURNSTILE_TEST_MODE: '1',
		LIMIT_MOCK_ADMISSIONS: '1',
		TURNSTILE_EXPECTED_ACTION: TURNSTILE_AUDIO_ACTION,
		TURNSTILE_EXPECTED_HOSTNAME: TURNSTILE_PREVIEW_HOST,
		LIVE_AUDIO_TEST: '1',
		LIVE_AUDIO_EXPECTED_HOST: `${TURNSTILE_PREVIEW_HOST}:${LIVE_AUDIO_PREVIEW_PORTS.test.pages}`,
		LIVE_AUDIO_EMERGENCY_STOP: env.LIVE_AUDIO_EMERGENCY_STOP ?? '0',
		LIVE_AUDIO_DISPATCH_CAP: env.LIVE_AUDIO_DISPATCH_CAP ?? '1',
	};
	delete config.LIVE_AUDIO_ENABLED;
	delete config.GROQ_API_KEY;
	delete config.LIVE_AUDIO_FREE_PLAN_CONFIRMED;
	return config;
}

export function validateTestPreviewEnv(env) {
	return inspectLiveAudioEnv(buildTestServerConfig(env));
}

export function loadLiveAudioEnvFile(profile) {
	const config = previewConfigFor(profile);
	const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	const envPath = path.join(projectRoot, config.envFile);
	if (!fs.existsSync(envPath)) {
		return {
			ok: false,
			errors: [
				profile === 'test'
					? 'Server local config file .turnstile.local.env is missing.'
					: 'Server local config file .live-audio.local.env is missing. Create it privately from the documented template; never commit it.',
			],
		};
	}
	const env = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
	if (profile === 'test') {
		const built = buildTestServerConfig(env);
		const inspected = inspectLiveAudioEnv(built);
		return inspected.mode === 'invalid'
			? { ok: false, errors: inspected.errors, env: built }
			: { ok: true, env: built, inspected };
	}
	return { ok: true, env };
}

export function validateLiveProfileEnv(env) {
	const inspected = inspectLiveAudioEnv(env);
	if (inspected.mode === 'invalid') return { ok: false, errors: inspected.errors, inspected };
	if (inspected.mode !== 'live') {
		return {
			ok: false,
			errors: ['Server config must explicitly enable the live audio profile with LIVE_AUDIO_ENABLED=1.'],
			inspected,
		};
	}
	const expectedHost = `${TURNSTILE_PREVIEW_HOST}:${LIVE_AUDIO_PREVIEW_PORTS.live.pages}`;
	if (inspected.config.expectedHost !== expectedHost) {
		return {
			ok: false,
			errors: [`LIVE_AUDIO_EXPECTED_HOST must be ${expectedHost} for the local live preview.`],
			inspected,
		};
	}
	if (!isOfficialTurnstileTestSecret(inspected.config.turnstileSecret)) {
		return { ok: false, errors: ['TURNSTILE_SECRET must be the official local test secret.'], inspected };
	}
	if (inspected.config.emergencyStop) {
		return { ok: false, errors: ['LIVE_AUDIO_EMERGENCY_STOP=1; keep the live profile stopped until ready.'], inspected };
	}
	return { ok: true, errors: [], inspected };
}

function collectDistFiles(dir) {
	const files = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...collectDistFiles(entryPath));
		else files.push(entryPath);
	}
	return files;
}

export function validateLiveAudioBuild(distDir, profile, inspected) {
	const errors = [];
	const config = previewConfigFor(profile);
	const resolvedDist = path.resolve(distDir);
	if (!fs.existsSync(resolvedDist)) {
		return { ok: false, errors: [`Live audio build output ${config.distDir} is missing.`] };
	}
	for (const routeFile of REQUIRED_LIVE_AUDIO_ROUTES) {
		if (!fs.existsSync(path.join(resolvedDist, routeFile))) {
			errors.push(`Live audio build is missing route output ${routeFile}.`);
		}
	}
	const indexPath = path.join(resolvedDist, 'index.html');
	if (fs.existsSync(indexPath)) {
		const html = fs.readFileSync(indexPath, 'utf8');
		if (!html.includes('id="live-audio-translation"')) {
			errors.push('Built UI is missing the live audio translation section.');
		}
		if (!html.includes(`data-live-audio-profile="${profile}"`)) {
			errors.push(`Built UI is missing data-live-audio-profile=${profile}.`);
		}
		const otherProfile = profile === 'test' ? 'live' : 'test';
		if (html.includes(`data-live-audio-profile="${otherProfile}"`)) {
			errors.push('Built UI contains the other live audio profile marker.');
		}
		if (!html.includes(`data-live-audio-sitekey="${PUBLIC_TURNSTILE_SITEKEY}"`)) {
			errors.push('Built UI is missing the official public Turnstile test sitekey.');
		}
		if (!html.includes('id="live-audio-translate"')) {
			errors.push('Built UI is missing the live audio translate control.');
		}
	}
	const inspectedConfig =
		typeof inspected === 'object' && inspected !== null && 'config' in inspected
			? inspected.config
			: inspected;
	const secret =
		typeof inspectedConfig === 'object' && inspectedConfig !== null ? inspectedConfig.turnstileSecret : '';
	const apiKey = typeof inspectedConfig === 'object' && inspectedConfig !== null ? inspectedConfig.apiKey : '';
	const secrets = [secret, apiKey].filter((value) => typeof value === 'string' && value.length > 0);
	for (const file of collectDistFiles(resolvedDist)) {
		let content = '';
		try {
			content = fs.readFileSync(file, 'utf8');
		} catch {
			continue;
		}
		if (content.includes('GROQ_API_KEY')) {
			errors.push('Build output references the server-only GROQ_API_KEY variable.');
			break;
		}
		if (secrets.some((value) => content.includes(value))) {
			errors.push('Build output contains a configured secret value.');
			break;
		}
	}
	return { ok: errors.length === 0, errors };
}
