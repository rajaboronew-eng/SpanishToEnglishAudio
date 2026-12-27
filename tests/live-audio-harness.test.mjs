import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { encodeCanonicalWav } from '../src/shared/canonicalWav.ts';
import { collectLiveAudioUsageReport, formatLiveAudioUsageReport } from '../scripts/read-live-audio-usage.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

function stopTree(proc) {
	if (!proc || !proc.pid || proc.exitCode !== null) return;
	if (process.platform === 'win32') {
		spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		try {
			proc.kill('SIGTERM');
		} catch {}
	}
}

async function waitForHttp(url, timeout = 45000) {
	const start = Date.now();
	let last = '';
	while (Date.now() - start < timeout) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
			if (response.status === 200) return response;
			last = `HTTP ${response.status}`;
		} catch (error) {
			last = String(error?.message || error);
		}
		await sleep(200);
	}
	throw new Error(`Timed out waiting for ${url}: ${last}`);
}

function createWav(seconds = 1) {
	const frames = Math.round(16_000 * seconds);
	const samples = new Float32Array(frames);
	for (let index = 0; index < frames; index += 1) {
		samples[index] = Math.sin((index / 16_000) * 2 * Math.PI * 440) * 0.25;
	}
	return encodeCanonicalWav(samples);
}

function workerSource() {
	return `
import { LimitedUsageCounter } from '../../workers/limited/src/index.ts';
import { onRequest } from '../../functions/api/translate-audio.ts';
import { TURNSTILE_SITEVERIFY_URL } from '../../src/shared/turnstileConstants.ts';
export { LimitedUsageCounter };
export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (request.method === 'GET' && url.pathname === '/') return new Response('harness', { status: 200 });
		if (url.pathname !== '/api/translate-audio') return new Response('not_found', { status: 404 });
		if (request.method !== 'POST') return onRequest({ request, env });
		const originalFetch = globalThis.fetch;
		let verifyCalls = 0;
		let tokenPresent = false;
		globalThis.fetch = async (input, init) => {
			const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (target === TURNSTILE_SITEVERIFY_URL) {
				verifyCalls += 1;
				const form = new URLSearchParams(String(init && init.body ? init.body : ''));
				const token = String(form.get('response') ?? '');
				const secret = String(form.get('secret') ?? '');
				tokenPresent = token.length > 0 && secret.length > 0;
				const fail = token.startsWith('FAIL');
				return new Response(JSON.stringify(fail ? { success: false, 'error-codes': ['invalid-input-response'] } : { success: true }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			}
			throw new Error('unexpected outbound request');
		};
		try {
			const response = await onRequest({ request, env });
			const headers = new Headers(response.headers);
			headers.set('X-Harness-Verify-Calls', String(verifyCalls));
			headers.set('X-Harness-Token-Present', tokenPresent ? '1' : '0');
			return new Response(response.body, { status: response.status, headers });
		} finally {
			globalThis.fetch = originalFetch;
		}
	},
};
`;
}

function writeConfig(configPath, name, port, cap) {
	fs.writeFileSync(
		configPath,
		JSON.stringify({
			name,
			main: path.join(path.dirname(configPath), 'worker.mjs'),
			compatibility_date: '2026-12-17',
			durable_objects: { bindings: [{ name: 'USAGE', class_name: 'LimitedUsageCounter' }] },
			migrations: [{ tag: 'v1', new_sqlite_classes: ['LimitedUsageCounter'] }],
			vars: {
				LIVE_AUDIO_TEST: '1',
				TURNSTILE_PROTECTED: '1',
				TURNSTILE_TEST_MODE: '1',
				TURNSTILE_SECRET: TEST_SECRET,
				TURNSTILE_EXPECTED_ACTION: 'translation_audio',
				TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
				LIVE_AUDIO_EXPECTED_HOST: `127.0.0.1:${port}`,
				LIVE_AUDIO_EMERGENCY_STOP: '0',
				LIVE_AUDIO_DISPATCH_CAP: String(cap),
			},
		}),
	);
}

function startWorker({ stateDir, name, port, inspectorPort, configPath, logs }) {
	const proc = spawn(
		process.execPath,
		[
			WRANGLER_BIN,
			'dev',
			'--config',
			configPath,
			'--name',
			name,
			'--ip',
			'127.0.0.1',
			'--port',
			String(port),
			'--inspector-port',
			String(inspectorPort),
			'--persist-to',
			path.join(stateDir, 'worker'),
			'--show-interactive-dev-session=false',
		],
		{
			cwd: PROJECT_ROOT,
			env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_REGISTRY_PATH: path.join(stateDir, 'registry') },
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	);
	proc.stdout.on('data', (chunk) => logs.push(String(chunk)));
	proc.stderr.on('data', (chunk) => logs.push(String(chunk)));
	return proc;
}

function findDb(stateDir, name) {
	const dirs = [path.join(stateDir, 'worker'), path.join(stateDir, 'pages'), stateDir];
	for (const root of dirs) {
		const dir = path.join(root, 'v3', 'do', `${name}-LimitedUsageCounter`);
		if (!fs.existsSync(dir)) continue;
		const file = fs.readdirSync(dir).find((entry) => entry.endsWith('.sqlite') && entry !== 'metadata.sqlite');
		if (file) return path.join(dir, file);
	}
	return null;
}

async function send(base, wav, token = TOKEN, headers = {}) {
	const response = await fetch(`${base}/api/translate-audio`, {
		method: 'POST',
		headers: {
			Origin: base,
			'Content-Type': 'audio/wav',
			'X-Turnstile-Token': token,
			...headers,
		},
		body: wav,
		signal: AbortSignal.timeout(20_000),
	});
	const text = await response.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {}
	return { response, status: response.status, text, json };
}

const stateDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.wrangler', 'live-audio-harness-'));
const scriptDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.wrangler', 'live-audio-harness-scripts-'));
const name = `spanish-audio-live-harness-${process.pid}-${Date.now()}`;
const [port, inspectorPort, unusedPort] = [await freePort(), await freePort(), await freePort()];
const base = `http://127.0.0.1:${port}`;
const configPath = path.join(scriptDir, 'wrangler.jsonc');
fs.writeFileSync(path.join(scriptDir, 'worker.mjs'), workerSource());
let worker = null;
let logs = [];

try {
	fs.mkdirSync(path.join(PROJECT_ROOT, '.wrangler'), { recursive: true });
	writeConfig(configPath, name, port, 1);
	worker = startWorker({ stateDir, name, port, inspectorPort, configPath, logs });
	await waitForHttp(`${base}/`);

	const wav = createWav(1);
	let result = await send(base, wav);
	check('synthetic test profile returns 200 with fixed text', result.status === 200 && result.json?.mode === 'test' && result.json?.text === 'See you tomorrow at three.', { status: result.status, text: result.text, verify: result.response.headers.get('x-harness-verify-calls'), token: result.response.headers.get('x-harness-token-present') });
	check('success response is no-store and nosniff', result.response.headers.get('cache-control') === 'no-store' && result.response.headers.get('x-content-type-options') === 'nosniff');
	check('verification called once with token and secret', result.response.headers.get('x-harness-verify-calls') === '1' && result.response.headers.get('x-harness-token-present') === '1');
	check('only declared minimal result fields are returned', result.json && Object.keys(result.json).sort().join(',') === 'mode,text');

	result = await send(base, wav);
	check('default dispatch cap blocks the second synthetic dispatch', result.status === 503 && result.json?.error === 'local_dispatch_cap_reached', { status: result.status, text: result.text });
	check('capped request performed no provider work after verification', result.response.headers.get('x-harness-verify-calls') === '1');

	stopTree(worker);
	worker = null;
	await sleep(500);
	let db = findDb(stateDir, name);
	check('real Wrangler SQLite state was created', Boolean(db), { stateDir, name });
	const report = collectLiveAudioUsageReport({ profile: 'test', stateRoot: stateDir, workerName: name, dispatchCap: 1 });
	check('private aggregate report finds guard usage', report.guard.available === true && report.guard.dispatchCount === 1, report.guard);
	check('private report finds guarded admissions', report.admissions.available === true && report.admissions.rollingDayRows === 1, report.admissions);
	check('private report does not expose client identifiers or text', !JSON.stringify(report).includes('See you tomorrow') && !JSON.stringify(report).includes(TOKEN));
	const formatted = formatLiveAudioUsageReport(report);
	check('formatted report renders aggregate sections', formatted.includes('Aggregate admissions') && formatted.includes('Live safety controls'), formatted.slice(0, 200));

	writeConfig(configPath, name, port, 2);
	logs = [];
	worker = startWorker({ stateDir, name, port, inspectorPort, configPath, logs });
	await waitForHttp(`${base}/`);
	result = await send(base, wav);
	check('deliberately raised cap permits one more dispatch after restart', result.status === 200 && result.json?.mode === 'test', { status: result.status, text: result.text });
	result = await send(base, wav);
	check('raised cap still blocks once reached', result.status === 503 && result.json?.error === 'local_dispatch_cap_reached');

	writeConfig(configPath, name, port, 10);
	stopTree(worker);
	worker = null;
	await sleep(500);
	logs = [];
	worker = startWorker({ stateDir, name, port, inspectorPort, configPath, logs });
	await waitForHttp(`${base}/`);

	result = await send(base, wav.subarray(0, 20));
	check('truncated audio is rejected before verification', result.status === 400 && result.response.headers.get('x-harness-verify-calls') === '0', { status: result.status, text: result.text });
	result = await send(base, wav, 'FAIL-token');
	check('failed verification is rejected before admission', result.status >= 400 && result.json?.error === 'verification_failed', { status: result.status, text: result.text });
	const padded = new Uint8Array([...wav, 0]);
	result = await send(base, padded);
	check('trailing byte beyond declared audio is rejected before verification', result.status === 400 && result.response.headers.get('x-harness-verify-calls') === '0', { status: result.status, text: result.text });
	result = await send(base, wav, TOKEN, { Origin: 'http://127.0.0.1:1' });
	check('cross-origin request is rejected before verification', result.status === 403 && result.response.headers.get('x-harness-verify-calls') === '0', { status: result.status, text: result.text });
	result = await send(base, wav, TOKEN, { 'Content-Type': 'audio/mpeg' });
	check('wrong content type is rejected before verification', result.status === 415 && result.response.headers.get('x-harness-verify-calls') === '0', { status: result.status, text: result.text });
	result = await send(base, new Uint8Array(0));
	check('empty body is rejected before verification', result.status === 400 && result.response.headers.get('x-harness-verify-calls') === '0', { status: result.status, text: result.text });

	stopTree(worker);
	worker = null;
	await sleep(500);
	db = findDb(stateDir, name);
	const raw = new DatabaseSync(db, { readOnly: true });
	const guard = raw.prepare('SELECT dispatch_count FROM live_audio_guard_state WHERE id = 1').get();
	const admissions = raw.prepare('SELECT COUNT(*) AS count FROM demo_admissions').get();
	const attempts = raw.prepare('SELECT COUNT(*) AS count FROM provider_attempts').get();
	const denials = raw.prepare('SELECT SUM(count) AS total FROM live_audio_denial_counters').get();
	raw.close();
	check('rejected requests did not create admissions or provider attempts', Number(admissions.count) === 2 && Number(attempts.count) === 2 && Number(guard.dispatch_count) === 2, { admissions, attempts, guard });
	check('rejected verification and bad requests are counted as denials', Number(denials.total) === 3, denials);

	const rewind = new DatabaseSync(db);
	rewind.prepare('UPDATE demo_admissions SET at_ms = at_ms - ?').run(2 * 86_400_000);
	rewind.close();
	logs = [];
	worker = startWorker({ stateDir, name, port, inspectorPort, configPath, logs });
	await waitForHttp(`${base}/`);
	const race = await Promise.all(Array.from({ length: 12 }, () => send(base, wav)));
	const raceSuccesses = race.filter((item) => item.status === 200 && item.json?.mode === 'test').length;
	const raceLimited = race.filter((item) => item.status === 429).length;
	check('12 concurrent fresh-client admissions serialize under the real Durable Object', raceSuccesses === 2 && raceLimited === 10, { statuses: race.map((item) => item.status), raceSuccesses, raceLimited });
	stopTree(worker);
	worker = null;
	await sleep(500);
	db = findDb(stateDir, name);
	const finalDb = new DatabaseSync(db, { readOnly: true });
	const finalAdmissions = finalDb.prepare('SELECT COUNT(*) AS count FROM demo_admissions').get();
	const finalAttempts = finalDb.prepare('SELECT COUNT(*) AS count FROM provider_attempts').get();
	const finalGuard = finalDb.prepare('SELECT dispatch_count FROM live_audio_guard_state WHERE id = 1').get();
	finalDb.close();
	check('quota race persisted exactly two admitted rows after stale retention pruning and four total provider attempts', Number(finalAdmissions.count) === 2 && Number(finalAttempts.count) === 4 && Number(finalGuard.dispatch_count) === 4, { finalAdmissions, finalAttempts, finalGuard });
} catch (error) {
	check('harness completed without unexpected exception', false, { message: String(error?.stack || error), tail: logs.slice(-15).join('') });
} finally {
	stopTree(worker);
}

console.log(`\n${passed}/${passed + failed} live audio harness checks passed.`);
process.exit(failed ? 1 : 0);
