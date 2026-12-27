import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const PAGES_DIST_DIR = process.env.PHASE3C_USAGE_DIST || 'dist-mock';
const RESULTS_PATH =
	process.env.PHASE3C_USAGE_RESULTS || path.join(os.tmpdir(), 'phase3c-usage-results.json');

const EXPECTED_FIXTURE = {
	mode: 'mock',
	sourceLanguage: 'es',
	targetLanguage: 'en',
	text: 'Please leave the package at the front desk.',
};
const EXPECTED_BODY = '{"mode":"mock"}';

const results = {
	checks: [],
	failures: [],
	notes: {
		baselineCounter: null,
		statuses: [],
		counters: {},
	},
};

let currentSection = '';
const logs = [];

function check(name, pass, detail) {
	const ok = Boolean(pass);
	const entry = { section: currentSection, name, pass: ok };
	if (detail !== undefined) entry.detail = detail;
	results.checks.push(entry);
	if (!ok) results.failures.push(entry);
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			const port = typeof address === 'object' && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

async function allocatePorts(count) {
	const ports = [];
	for (let i = 0; i < count; i += 1) ports.push(await freePort());
	return ports;
}

function startWrangler(args, label, registryPath) {
	const proc = spawn(process.execPath, [WRANGLER_BIN, ...args], {
		cwd: PROJECT_ROOT,
		env: {
			...process.env,
			WRANGLER_HIDE_BANNER: 'true',
			WRANGLER_REGISTRY_PATH: registryPath,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	proc.stdout.on('data', (chunk) => logs.push(`[${label}] ${chunk}`));
	proc.stderr.on('data', (chunk) => logs.push(`[${label}] ${chunk}`));
	return proc;
}

function stopTree(proc) {
	if (!proc || !proc.pid) return;
	if (proc.exitCode !== null) return;
	if (process.platform === 'win32') {
		spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		try {
			proc.kill('SIGTERM');
		} catch {}
	}
}

async function waitForHttp(url, predicate, timeout = 45000) {
	const start = Date.now();
	let last = '';
	while (Date.now() - start < timeout) {
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
			if (predicate(res)) return res;
			last = `HTTP ${res.status}`;
		} catch (error) {
			last = String(error?.message || error);
		}
		await sleep(200);
	}
	throw new Error(`Timed out waiting for ${url}: ${last}\n${logs.slice(-80).join('')}`);
}

async function waitForPortFree(port, timeout = 15000) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try {
			await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(700) });
		} catch {
			return;
		}
		await sleep(200);
	}
	throw new Error(`Port ${port} did not become free`);
}

async function startWorker({ stateDir, name, port, inspectorPort }) {
	const proc = startWrangler(
		[
			'dev',
			'--config',
			'workers/usage/wrangler.jsonc',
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
		'worker',
		path.join(stateDir, 'registry'),
	);
	await waitForHttp(`http://127.0.0.1:${port}/`, (res) => res.status === 404);
	return proc;
}

async function startPages({
	stateDir,
	port,
	inspectorPort,
	track = false,
	workerName = null,
}) {
	const args = [
		'pages',
		'dev',
		PAGES_DIST_DIR,
		'--ip',
		'127.0.0.1',
		'--port',
		String(port),
		'--inspector-port',
		String(inspectorPort),
		'--compatibility-date=2026-12-17',
		'--persist-to',
		path.join(stateDir, 'pages'),
		'--show-interactive-dev-session=false',
	];
	if (track) args.push('--binding', 'TRACK_MOCK_USAGE=1');
	if (workerName) args.push('--do', `USAGE=UsageCounter@${workerName}`);
	const proc = startWrangler(args, 'pages', path.join(stateDir, 'registry'));
	await waitForHttp(`http://127.0.0.1:${port}/`, (res) => res.status === 200);
	return proc;
}

function clearRegistryEntry(stateDir, name) {
	const entry = path.join(stateDir, 'registry', name);
	try {
		fs.rmSync(entry, { force: true });
	} catch {}
}

function counterDbPath(stateDir, workerName) {
	const dir = path.join(stateDir, 'worker', 'v3', 'do', `${workerName}-UsageCounter`);
	if (!fs.existsSync(dir)) return null;
	const file = fs.readdirSync(dir).find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
	return file ? path.join(dir, file) : null;
}

function readCounter(stateDir, workerName) {
	const dbPath = counterDbPath(stateDir, workerName);
	if (!dbPath) return { exists: false, row: false, id: null, utcDay: null, acceptedCount: 0 };
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		let row;
		try {
			row = db
				.prepare('SELECT id, utc_day, accepted_count FROM mock_demo_accepted_daily WHERE id = 1')
				.get();
		} catch {
			return { exists: true, row: false, id: null, utcDay: null, acceptedCount: 0 };
		}
		if (!row) return { exists: true, row: false, id: null, utcDay: null, acceptedCount: 0 };
		return {
			exists: true,
			row: true,
			id: Number(row.id),
			utcDay: String(row.utc_day),
			acceptedCount: Number(row.accepted_count),
		};
	} finally {
		db.close();
	}
}

function seedCounter(stateDir, workerName, utcDay, count) {
	const dbPath = counterDbPath(stateDir, workerName);
	if (!dbPath) throw new Error('Counter SQLite file not found for seeding');
	const db = new DatabaseSync(dbPath);
	try {
		db.prepare('UPDATE mock_demo_accepted_daily SET utc_day = ?, accepted_count = ? WHERE id = 1').run(
			utcDay,
			count,
		);
	} finally {
		db.close();
	}
}

async function httpJson(base, { method = 'POST', headers = {}, body = EXPECTED_BODY } = {}) {
	const response = await fetch(`${base}/api/translate`, {
		method,
		headers,
		body: method === 'GET' || method === 'HEAD' ? undefined : body,
	});
	const raw = await response.text();
	let json = null;
	try {
		json = raw ? JSON.parse(raw) : null;
	} catch {}
	return {
		status: response.status,
		headers: Object.fromEntries(response.headers.entries()),
		raw,
		json,
	};
}

async function validRequest(base) {
	const res = await httpJson(base, {
		headers: {
			'Content-Type': 'application/json',
			Origin: base,
		},
	});
	results.notes.statuses.push({ kind: 'valid', status: res.status });
	return res;
}

function isNoStore(headers) {
	return /no-store/i.test(String(headers['cache-control'] || ''));
}

function hasNoCors(headers) {
	return !Object.keys(headers).some((name) => name.toLowerCase().startsWith('access-control-'));
}

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c-usage-test-'));
const workerName = `spanish-audio-usage-test-${process.pid}-${Date.now()}`;
const [workerPort, pagesPort, workerInspectorPort, pagesInspectorPort] = await allocatePorts(4);
let worker = null;
let pages = null;
let auxWorker = null;
let auxPages = null;
let missingPages = null;
let ordinaryPages = null;

try {
	worker = await startWorker({
		stateDir,
		name: workerName,
		port: workerPort,
		inspectorPort: workerInspectorPort,
	});
	pages = await startPages({
		stateDir,
		port: pagesPort,
		inspectorPort: pagesInspectorPort,
		track: true,
		workerName,
	});
	const pagesBase = `http://127.0.0.1:${pagesPort}`;
	const workerBase = `http://127.0.0.1:${workerPort}`;

	currentSection = 'direct worker boundary';
	for (const [method, pathName] of [
		['GET', '/'],
		['GET', '/increment'],
		['POST', '/increment'],
		['POST', '/reset'],
		['GET', '/debug'],
	]) {
		const res = await fetch(`${workerBase}${pathName}`, {
			method,
			headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
			body: method === 'POST' ? EXPECTED_BODY : undefined,
		});
		const text = await res.text();
		check(`direct Worker ${method} ${pathName} is closed`, res.status === 404 && text === '{"error":"not_found"}', { status: res.status, text });
		check(`direct Worker ${method} ${pathName} is no-store JSON`, isNoStore(Object.fromEntries(res.headers.entries())) && String(res.headers.get('content-type')).startsWith('application/json'));
	}

	const baseline = readCounter(stateDir, workerName);
	results.notes.baselineCounter = baseline.acceptedCount;
	results.notes.counters.baseline = baseline;
	check('isolated baseline counter is zero before any accepted request', baseline.acceptedCount === 0, baseline);

	currentSection = 'valid request and unchanged fixture';
	const valid = await validRequest(pagesBase);
	check('valid POST returns HTTP 200', valid.status === 200, valid.status);
	check('valid POST returns unchanged fixture', JSON.stringify(valid.json) === JSON.stringify(EXPECTED_FIXTURE), valid.raw);
	check('valid POST keeps JSON no-store headers', String(valid.headers['content-type'] || '').startsWith('application/json') && isNoStore(valid.headers) && valid.headers['x-content-type-options'] === 'nosniff' && hasNoCors(valid.headers), valid.headers);
	const afterOne = readCounter(stateDir, workerName);
	results.notes.counters.afterOne = afterOne;
	check('first valid POST increments SQLite counter to one', afterOne.row && afterOne.id === 1 && afterOne.acceptedCount === 1, afterOne);
	check('counter stores server-computed UTC day', /^\d{4}-\d{2}-\d{2}$/.test(afterOne.utcDay || ''), afterOne.utcDay);

	currentSection = 'rejected inputs leave counter unchanged';
	const invalidCases = [
		['GET method', { method: 'GET', headers: {} }, 405, 'method_not_allowed'],
		['missing content type', { headers: {} }, 415, 'unsupported_media_type'],
		['text/plain content type', { headers: { 'Content-Type': 'text/plain' } }, 415, 'unsupported_media_type'],
		['malformed JSON', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":' }, 400, 'invalid_request'],
		['extra key', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":"mock","extra":true}' }, 400, 'invalid_request'],
		['duplicate mode key', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":"mock","mode":"mock"}' }, 400, 'invalid_request'],
		['wrong mode value', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":"real"}' }, 400, 'invalid_request'],
		['oversized body', { headers: { 'Content-Type': 'application/json' }, body: `{"mode":"mock"}${' '.repeat(1025)}` }, 413, 'payload_too_large'],
		['disallowed external origin', { headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' } }, 403, 'forbidden'],
		['conflicting loopback origin', { headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:9999' } }, 403, 'forbidden'],
	];
	for (const [label, options, expectedStatus, expectedError] of invalidCases) {
		const res = await httpJson(pagesBase, options);
		results.notes.statuses.push({ kind: label, status: res.status });
		check(`${label} returns ${expectedStatus}`, res.status === expectedStatus && res.json?.error === expectedError, { status: res.status, raw: res.raw });
		check(`${label} error is no-store and CORS-free`, isNoStore(res.headers) && hasNoCors(res.headers), res.headers);
		const counter = readCounter(stateDir, workerName);
		check(`${label} leaves counter unchanged`, counter.acceptedCount === 1, counter);
	}

	currentSection = 'concurrent burst of 25 valid requests';
	const beforeBurst = readCounter(stateDir, workerName).acceptedCount;
	const burst = await Promise.all(
		Array.from({ length: 25 }, () => validRequest(pagesBase)),
	);
	const burstOk = burst.filter(
		(res) => res.status === 200 && JSON.stringify(res.json) === JSON.stringify(EXPECTED_FIXTURE),
	);
	const afterBurst = readCounter(stateDir, workerName);
	results.notes.counters.beforeBurst = beforeBurst;
	results.notes.counters.afterBurst = afterBurst;
	check('all 25 concurrent valid requests return 200 fixture', burstOk.length === 25, { statuses: burst.map((r) => r.status) });
	check('concurrent burst counter delta is exactly 25', afterBurst.acceptedCount - beforeBurst === 25, { beforeBurst, afterBurst: afterBurst.acceptedCount });
	check('only one SQLite counter row exists after burst', afterBurst.row && afterBurst.id === 1, afterBurst);

	currentSection = 'restart persistence';
	const beforeRestart = afterBurst.acceptedCount;
	stopTree(pages);
	stopTree(worker);
	pages = null;
	worker = null;
	await waitForPortFree(pagesPort);
	await waitForPortFree(workerPort);
	await sleep(400);
	clearRegistryEntry(stateDir, workerName);
	worker = await startWorker({
		stateDir,
		name: workerName,
		port: workerPort,
		inspectorPort: workerInspectorPort,
	});
	pages = await startPages({
		stateDir,
		port: pagesPort,
		inspectorPort: pagesInspectorPort,
		track: true,
		workerName,
	});
	const afterRestartRead = readCounter(stateDir, workerName);
	check('counter value survives Worker restart with same state path', afterRestartRead.acceptedCount === beforeRestart, { beforeRestart, afterRestart: afterRestartRead.acceptedCount });
	const postRestart = await validRequest(pagesBase);
	check('valid POST after restart returns 200 fixture', postRestart.status === 200 && JSON.stringify(postRestart.json) === JSON.stringify(EXPECTED_FIXTURE), postRestart.raw);
	const afterRestartPost = readCounter(stateDir, workerName);
	results.notes.counters.afterRestart = afterRestartPost;
	check('next valid request after restart adds exactly one', afterRestartPost.acceptedCount === beforeRestart + 1, { beforeRestart, after: afterRestartPost.acceptedCount });

	currentSection = 'UTC rollover fixture';
	stopTree(pages);
	stopTree(worker);
	pages = null;
	worker = null;
	await waitForPortFree(pagesPort);
	await waitForPortFree(workerPort);
	await sleep(250);
	clearRegistryEntry(stateDir, workerName);
	seedCounter(stateDir, workerName, '2000-01-01', 9);
	const seeded = readCounter(stateDir, workerName);
	results.notes.counters.seededPreviousDay = seeded;
	check('isolated fixture seeds a previous UTC day with count 9', seeded.utcDay === '2000-01-01' && seeded.acceptedCount === 9, seeded);
	worker = await startWorker({
		stateDir,
		name: workerName,
		port: workerPort,
		inspectorPort: workerInspectorPort,
	});
	pages = await startPages({
		stateDir,
		port: pagesPort,
		inspectorPort: pagesInspectorPort,
		track: true,
		workerName,
	});
	const rolloverResponse = await validRequest(pagesBase);
	check('first valid request of new UTC day returns 200 fixture', rolloverResponse.status === 200 && JSON.stringify(rolloverResponse.json) === JSON.stringify(EXPECTED_FIXTURE), rolloverResponse.raw);
	const rollover = readCounter(stateDir, workerName);
	const expectedUtcDay = new Date().toISOString().slice(0, 10);
	results.notes.counters.afterRollover = rollover;
	check('new UTC day replaces previous day and starts at one', rollover.utcDay === expectedUtcDay && rollover.acceptedCount === 1, { rollover, expectedUtcDay });

	currentSection = 'tracked Worker stopped and recovery';
	stopTree(worker);
	worker = null;
	await waitForPortFree(workerPort);
	await sleep(400);
	const unavailable = await validRequest(pagesBase);
	results.notes.statuses.push({ kind: 'tracked-worker-stopped', status: unavailable.status });
	check('tracked request with Worker stopped returns safe 503 JSON', unavailable.status === 503 && unavailable.json?.error === 'usage_unavailable', { status: unavailable.status, raw: unavailable.raw });
	check('503 response is no-store, CORS-free and JSON', isNoStore(unavailable.headers) && hasNoCors(unavailable.headers) && String(unavailable.headers['content-type'] || '').startsWith('application/json'), unavailable.headers);
	const whileStopped = readCounter(stateDir, workerName);
	check('failed tracked request does not increment counter', whileStopped.acceptedCount === 1, whileStopped);
	const unavailableAgain = await validRequest(pagesBase);
	results.notes.statuses.push({ kind: 'tracked-worker-stopped-repeat', status: unavailableAgain.status });
	check('repeat while Worker stopped still returns 503 without fallback', unavailableAgain.status === 503 && unavailableAgain.json?.error === 'usage_unavailable', unavailableAgain.raw);
	const stillStopped = readCounter(stateDir, workerName);
	check('repeat failed request does not increment or retry counter', stillStopped.acceptedCount === 1, stillStopped);
	clearRegistryEntry(stateDir, workerName);
	worker = await startWorker({
		stateDir,
		name: workerName,
		port: workerPort,
		inspectorPort: workerInspectorPort,
	});
	await sleep(1500);
	const recovered = await validRequest(pagesBase);
	results.notes.statuses.push({ kind: 'recovered-worker', status: recovered.status });
	check('tracked Pages recovers after Worker restart', recovered.status === 200 && JSON.stringify(recovered.json) === JSON.stringify(EXPECTED_FIXTURE), { status: recovered.status, raw: recovered.raw });
	const afterRecovery = readCounter(stateDir, workerName);
	results.notes.counters.afterRecovery = afterRecovery;
	check('recovery request increments exactly once, no replayed failed writes', afterRecovery.acceptedCount === 2, afterRecovery);

	currentSection = 'missing binding and ordinary Phase 3B mode';
	stopTree(pages);
	stopTree(worker);
	pages = null;
	worker = null;
	await waitForPortFree(pagesPort);
	await waitForPortFree(workerPort);
	const [missingPort, ordinaryPort, missingInspector, ordinaryInspector] = await allocatePorts(4);
	const auxState = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c-failure-test-'));
	missingPages = await startPages({
		stateDir: auxState,
		port: missingPort,
		inspectorPort: missingInspector,
		track: true,
		workerName: null,
	});
	const missingBase = `http://127.0.0.1:${missingPort}`;
	const missingOne = await validRequest(missingBase);
	results.notes.statuses.push({ kind: 'missing-binding', status: missingOne.status });
	check('tracking enabled without USAGE binding returns safe 503 JSON', missingOne.status === 503 && missingOne.json?.error === 'usage_unavailable', { status: missingOne.status, raw: missingOne.raw });
	check('missing-binding 503 is no-store, CORS-free JSON', isNoStore(missingOne.headers) && hasNoCors(missingOne.headers) && String(missingOne.headers['content-type'] || '').startsWith('application/json'), missingOne.headers);
	const missingTwo = await validRequest(missingBase);
	check('missing-binding retry remains 503 with no success fallback', missingTwo.status === 503 && missingTwo.json?.error === 'usage_unavailable', missingTwo.raw);
	stopTree(missingPages);
	missingPages = null;
	await waitForPortFree(missingPort);

	ordinaryPages = await startPages({
		stateDir: auxState,
		port: ordinaryPort,
		inspectorPort: ordinaryInspector,
		track: false,
		workerName: null,
	});
	const ordinaryBase = `http://127.0.0.1:${ordinaryPort}`;
	const ordinary = await validRequest(ordinaryBase);
	results.notes.statuses.push({ kind: 'ordinary-phase3b', status: ordinary.status });
	check('ordinary Phase 3B mode works without usage flag or Worker', ordinary.status === 200 && JSON.stringify(ordinary.json) === JSON.stringify(EXPECTED_FIXTURE), { status: ordinary.status, raw: ordinary.raw });
	check('ordinary Phase 3B response keeps JSON no-store fixture headers', isNoStore(ordinary.headers) && hasNoCors(ordinary.headers), ordinary.headers);
	const mainAfterOrdinary = readCounter(stateDir, workerName);
	check('ordinary mode does not affect tracked counter', mainAfterOrdinary.acceptedCount === 2, mainAfterOrdinary);

	currentSection = 'fresh isolated 25-request burst';
	const burstStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c-burst-test-'));
	const burstWorkerName = `spanish-audio-usage-burst-${process.pid}-${Date.now()}`;
	const [burstWorkerPort, burstPagesPort, burstWorkerInspector, burstPagesInspector] =
		await allocatePorts(4);
	let burstWorker = null;
	let burstPages = null;
	try {
		burstWorker = await startWorker({
			stateDir: burstStateDir,
			name: burstWorkerName,
			port: burstWorkerPort,
			inspectorPort: burstWorkerInspector,
		});
		burstPages = await startPages({
			stateDir: burstStateDir,
			port: burstPagesPort,
			inspectorPort: burstPagesInspector,
			track: true,
			workerName: burstWorkerName,
		});
		const burstBase = `http://127.0.0.1:${burstPagesPort}`;
		const burstBaseline = readCounter(burstStateDir, burstWorkerName);
		check('fresh burst baseline is zero', burstBaseline.acceptedCount === 0, burstBaseline);
		const burstResponses = await Promise.all(
			Array.from({ length: 25 }, () => validRequest(burstBase)),
		);
		const burstSuccesses = burstResponses.filter(
			(res) => res.status === 200 && JSON.stringify(res.json) === JSON.stringify(EXPECTED_FIXTURE),
		);
		const burstFinal = readCounter(burstStateDir, burstWorkerName);
		results.notes.isolatedBurst = {
			baseline: burstBaseline.acceptedCount,
			successResponses: burstSuccesses.length,
			final: burstFinal.acceptedCount,
			delta: burstFinal.acceptedCount - burstBaseline.acceptedCount,
			utcDay: burstFinal.utcDay,
		};
		check('isolated burst gets 25 successful 200 fixture responses', burstSuccesses.length === 25, { statuses: burstResponses.map((res) => res.status) });
		check('isolated burst baseline 0 becomes exactly 25', burstBaseline.acceptedCount === 0 && burstFinal.acceptedCount === 25, results.notes.isolatedBurst);
		check('isolated burst stores one fixed row at day and count 25', burstFinal.row && burstFinal.id === 1 && /^\d{4}-\d{2}-\d{2}$/.test(burstFinal.utcDay || ''), burstFinal);
	} finally {
		stopTree(burstPages);
		stopTree(burstWorker);
		await sleep(250);
		results.notes.burstStateDir = burstStateDir;
	}

	results.notes.finalCounter = readCounter(stateDir, workerName);
	results.notes.tempStateDir = stateDir;
	results.notes.auxStateDir = auxState;
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'test harness completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-120).join(''));
} finally {
	stopTree(missingPages);
	stopTree(ordinaryPages);
	stopTree(auxPages);
	stopTree(auxWorker);
	stopTree(pages);
	stopTree(worker);
	await sleep(400);
	results.notes.completedAt = new Date().toISOString();
	results.notes.workerName = workerName;
	results.notes.ports = {
		worker: workerPort,
		pages: pagesPort,
		workerInspector: workerInspectorPort,
		pagesInspector: pagesInspectorPort,
	};
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) {
		console.log(JSON.stringify(results.failures.slice(0, 12), null, 2));
		process.exitCode = 1;
	}
	process.exit(results.failures.length ? 1 : 0);
}
