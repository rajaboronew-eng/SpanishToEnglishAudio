import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const RESULTS_PATH =
	process.env.PHASE3C2_LIMITED_RESULTS || path.join(os.tmpdir(), 'phase3c2-limited-results.json');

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
		statuses: [],
		records: {},
	},
};
const logs = [];
let currentSection = '';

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
	if (!proc || !proc.pid || proc.exitCode !== null) return;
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

async function startLimitedWorker({ stateDir, name, port, inspectorPort }) {
	const proc = startWrangler(
		[
			'dev',
			'--config',
			'workers/limited/wrangler.jsonc',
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
		'limited-worker',
		path.join(stateDir, 'registry'),
	);
	await waitForHttp(`http://127.0.0.1:${port}/`, (res) => res.status === 404);
	return proc;
}

async function startLimitedPages({
	stateDir,
	port,
	inspectorPort,
	workerName = null,
	limitFlag = '1',
}) {
	const args = [
		'pages',
		'dev',
		'dist-limited',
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
	if (limitFlag !== null) args.push('--binding', `LIMIT_MOCK_ADMISSIONS=${limitFlag}`);
	if (workerName) args.push('--do', `USAGE=LimitedUsageCounter@${workerName}`);
	const proc = startWrangler(args, 'limited-pages', path.join(stateDir, 'registry'));
	await waitForHttp(`http://127.0.0.1:${port}/`, (res) => res.status === 200);
	return proc;
}

async function startDecisionWorker({ stateDir, name, port, inspectorPort, admitBody }) {
	const sourceDir = fs.mkdtempSync(path.join(stateDir, 'decision-worker-'));
	const scriptPath = path.join(sourceDir, 'worker.mjs');
	const configPath = path.join(sourceDir, 'wrangler.jsonc');
	fs.writeFileSync(
		scriptPath,
		`import { DurableObject } from 'cloudflare:workers';
export class LimitedUsageCounter extends DurableObject {
	admit(client) {
		${admitBody}
	}
}
export default {
	async fetch() {
		return new Response(JSON.stringify({ error: 'not_found' }), {
			status: 404,
			headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
		});
	},
};
`,
	);
	fs.writeFileSync(
		configPath,
		JSON.stringify({
			name,
			main: scriptPath,
			compatibility_date: '2026-12-17',
			durable_objects: {
				bindings: [{ name: 'USAGE', class_name: 'LimitedUsageCounter' }],
			},
			migrations: [{ tag: 'v1', new_sqlite_classes: ['LimitedUsageCounter'] }],
		}),
	);
	const proc = startWrangler(
		[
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
			path.join(stateDir, 'decision-worker-state'),
			'--show-interactive-dev-session=false',
		],
		'decision-worker',
		path.join(stateDir, 'registry'),
	);
	await waitForHttp(`http://127.0.0.1:${port}/`, (res) => res.status === 404);
	return proc;
}

function clearRegistryEntry(stateDir, name) {
	try {
		fs.rmSync(path.join(stateDir, 'registry', name), { force: true });
	} catch {}
}

function limiterDbPath(stateDir, workerName) {
	const dir = path.join(stateDir, 'worker', 'v3', 'do', `${workerName}-LimitedUsageCounter`);
	if (!fs.existsSync(dir)) return null;
	const file = fs.readdirSync(dir).find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
	return file ? path.join(dir, file) : null;
}

function readRows(stateDir, workerName) {
	const dbPath = limiterDbPath(stateDir, workerName);
	if (!dbPath) return [];
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		try {
			return db
				.prepare('SELECT client, at_ms FROM demo_admissions ORDER BY at_ms ASC')
				.all()
				.map((row) => ({ client: String(row.client), atMs: Number(row.at_ms) }));
		} catch {
			return [];
		}
	} finally {
		db.close();
	}
}

function mutateLimiter(stateDir, workerName, work) {
	const dbPath = limiterDbPath(stateDir, workerName);
	if (!dbPath) throw new Error('Limiter SQLite file not found');
	const db = new DatabaseSync(dbPath);
	try {
		return work(db);
	} finally {
		db.close();
	}
}

async function httpRequest(base, { method = 'POST', pathName = '/api/translate', headers = {}, body = EXPECTED_BODY } = {}) {
	const response = await fetch(`${base}${pathName}`, {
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

async function validRequest(base, extraHeaders = {}, pathName = '/api/translate') {
	const res = await httpRequest(base, {
		pathName,
		headers: {
			'Content-Type': 'application/json',
			Origin: base,
			...extraHeaders,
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

function isPositiveIntegerString(value) {
	return /^\d+$/.test(String(value || '')) && Number(String(value)) >= 1;
}

async function stopSession(pages, worker) {
	stopTree(pages);
	stopTree(worker);
	await sleep(350);
}

const mainState = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c2-limited-main-'));
const mainWorkerName = `spanish-audio-limited-test-${process.pid}-${Date.now()}`;
const [mainWorkerPort, mainPagesPort, mainWorkerInspector, mainPagesInspector] = await allocatePorts(4);
let worker = null;
let pages = null;

try {
	const limitedHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist-limited', 'index.html'), 'utf8');
	const mockHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist-mock', 'index.html'), 'utf8');
	const defaultHtml = fs.readFileSync(path.join(PROJECT_ROOT, 'dist', 'index.html'), 'utf8');
	check('limited build includes shared local allowance explanation', limitedHtml.includes('Shared local test allowance') && limitedHtml.includes('90 per UTC day site-wide'));
	check('existing mock build remains without limited-only explanation', !mockHtml.includes('translation-demo-limit'));
	check('default build still omits demo region', !defaultHtml.includes('translation-demo'));

	worker = await startLimitedWorker({
		stateDir: mainState,
		name: mainWorkerName,
		port: mainWorkerPort,
		inspectorPort: mainWorkerInspector,
	});
	pages = await startLimitedPages({
		stateDir: mainState,
		port: mainPagesPort,
		inspectorPort: mainPagesInspector,
		workerName: mainWorkerName,
	});
	const base = `http://127.0.0.1:${mainPagesPort}`;
	const workerBase = `http://127.0.0.1:${mainWorkerPort}`;

	currentSection = 'limited worker boundary';
	for (const [method, pathName] of [
		['GET', '/'],
		['GET', '/admit'],
		['POST', '/admit'],
		['POST', '/reset'],
		['GET', '/debug'],
	]) {
		const res = await fetch(`${workerBase}${pathName}`, {
			method,
			headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
			body: method === 'POST' ? EXPECTED_BODY : undefined,
		});
		const text = await res.text();
		check(`direct limited Worker ${method} ${pathName} is closed`, res.status === 404 && text === '{"error":"not_found"}', { status: res.status, text });
	}

	const initialRows = readRows(mainState, mainWorkerName);
	results.notes.records.mainBaselineRows = initialRows.length;
	check('limited limiter starts with zero rows', initialRows.length === 0, initialRows);

	currentSection = 'rejected requests consume zero slots';
	const invalidCases = [
		['GET method', { method: 'GET', headers: {} }, 405, 'method_not_allowed'],
		['disallowed external origin', { headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' } }, 403, 'forbidden'],
		['conflicting loopback origin', { headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:9999' } }, 403, 'forbidden'],
		['unsupported content type', { headers: { 'Content-Type': 'text/plain' } }, 415, 'unsupported_media_type'],
		['missing content type', { headers: {} }, 415, 'unsupported_media_type'],
		['malformed JSON', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":' }, 400, 'invalid_request'],
		['extra key', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":"mock","extra":1}' }, 400, 'invalid_request'],
		['duplicate key', { headers: { 'Content-Type': 'application/json' }, body: '{"mode":"mock","mode":"mock"}' }, 400, 'invalid_request'],
		['oversized body', { headers: { 'Content-Type': 'application/json' }, body: `{"mode":"mock"}${' '.repeat(1025)}` }, 413, 'payload_too_large'],
	];
	for (const [label, options, expectedStatus, expectedError] of invalidCases) {
		const res = await httpRequest(base, options);
		results.notes.statuses.push({ kind: label, status: res.status });
		check(`${label} returns ${expectedStatus}`, res.status === expectedStatus && res.json?.error === expectedError, { status: res.status, raw: res.raw });
		check(`${label} response is no-store and CORS-free`, isNoStore(res.headers) && hasNoCors(res.headers), res.headers);
		check(`${label} leaves limiter rows empty`, readRows(mainState, mainWorkerName).length === 0);
	}

	currentSection = 'spoofed identity headers and fixed shared client';
	const spoofOne = await validRequest(
		base,
		{
			'X-Forwarded-For': '203.0.113.11',
			'CF-Connecting-IP': '198.51.100.11',
			'X-Client-Id': 'spoof-one',
			Cookie: 'client=spoof-one',
		},
		'/api/translate?client=spoof-one&id=one',
	);
	check('first spoofed-header request returns 200 fixture', spoofOne.status === 200 && JSON.stringify(spoofOne.json) === JSON.stringify(EXPECTED_FIXTURE), spoofOne.raw);
	const spoofTwo = await validRequest(
		base,
		{
			'X-Forwarded-For': '203.0.113.22',
			'CF-Connecting-IP': '198.51.100.22',
			'X-Client-Id': 'spoof-two',
			Cookie: 'client=spoof-two',
		},
		'/api/translate?client=spoof-two&id=two',
	);
	check('second spoofed-header request returns 200 fixture', spoofTwo.status === 200 && JSON.stringify(spoofTwo.json) === JSON.stringify(EXPECTED_FIXTURE), spoofTwo.raw);
	const rowsAfterTwo = readRows(mainState, mainWorkerName);
	results.notes.records.afterTwoSpoofed = rowsAfterTwo;
	check('two admissions insert exactly two bounded rows', rowsAfterTwo.length === 2, rowsAfterTwo);
	check('all admissions use fixed synthetic client key local-demo', rowsAfterTwo.every((row) => row.client === 'local-demo'), rowsAfterTwo);
	check('spoofed client labels never appear in limiter rows', rowsAfterTwo.every((row) => !/spoof|203\.0\.113|198\.51\.100/.test(row.client)), rowsAfterTwo);

	const spoofThree = await validRequest(
		base,
		{
			'X-Forwarded-For': '203.0.113.33',
			'CF-Connecting-IP': '198.51.100.33',
			'X-Client-Id': 'spoof-three',
			Cookie: 'client=spoof-three',
		},
		'/api/translate?client=spoof-three&id=three',
	);
	results.notes.records.thirdSpoofed = { status: spoofThree.status, headers: spoofThree.headers, topic: spoofThree.raw };
	check('third request with spoofed headers is 429 client_minute', spoofThree.status === 429 && spoofThree.json?.error === 'client_minute', { status: spoofThree.status, raw: spoofThree.raw });
	check('429 carries positive integer Retry-After', isPositiveIntegerString(spoofThree.headers['retry-after']) && Number(spoofThree.headers['retry-after']) <= 60, spoofThree.headers['retry-after']);
	check('429 is no-store, CORS-free and nosniff JSON', isNoStore(spoofThree.headers) && hasNoCors(spoofThree.headers) && spoofThree.headers['x-content-type-options'] === 'nosniff' && String(spoofThree.headers['content-type'] || '').startsWith('application/json'), spoofThree.headers);
	check('rejected spoofed request adds no row', readRows(mainState, mainWorkerName).length === 2);

	currentSection = 'restart preserves limited admission state';
	await stopSession(pages, worker);
	pages = null;
	worker = null;
	await waitForPortFree(mainPagesPort);
	await waitForPortFree(mainWorkerPort);
	await sleep(300);
	clearRegistryEntry(mainState, mainWorkerName);
	worker = await startLimitedWorker({
		stateDir: mainState,
		name: mainWorkerName,
		port: mainWorkerPort,
		inspectorPort: mainWorkerInspector,
	});
	pages = await startLimitedPages({
		stateDir: mainState,
		port: mainPagesPort,
		inspectorPort: mainPagesInspector,
		workerName: mainWorkerName,
	});
	const rowsAfterRestart = readRows(mainState, mainWorkerName);
	check('limiter rows survive restart with same state path', rowsAfterRestart.length === 2, rowsAfterRestart);
	const afterRestart = await validRequest(base);
	check('post-restart request remains 429 client_minute', afterRestart.status === 429 && afterRestart.json?.error === 'client_minute', { status: afterRestart.status, raw: afterRestart.raw });
	check('post-restart rejection adds no row', readRows(mainState, mainWorkerName).length === 2);

	await stopSession(pages, worker);
	pages = null;
	worker = null;

	currentSection = 'fresh isolated 25-request concurrent burst';
	const burstState = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c2-limited-burst-'));
	const burstWorkerName = `spanish-audio-limited-burst-${process.pid}-${Date.now()}`;
	const [burstWorkerPort, burstPagesPort, burstWorkerInspector, burstPagesInspector] =
		await allocatePorts(4);
	let burstWorker = null;
	let burstPages = null;
	try {
		burstWorker = await startLimitedWorker({
			stateDir: burstState,
			name: burstWorkerName,
			port: burstWorkerPort,
			inspectorPort: burstWorkerInspector,
		});
		burstPages = await startLimitedPages({
			stateDir: burstState,
			port: burstPagesPort,
			inspectorPort: burstPagesInspector,
			workerName: burstWorkerName,
		});
		const burstBase = `http://127.0.0.1:${burstPagesPort}`;
		const burstResponses = await Promise.all(
			Array.from({ length: 25 }, () => validRequest(burstBase)),
		);
		const accepted = burstResponses.filter((res) => res.status === 200 && JSON.stringify(res.json) === JSON.stringify(EXPECTED_FIXTURE));
		const rejected = burstResponses.filter((res) => res.status === 429);
		const burstRows = readRows(burstState, burstWorkerName);
		results.notes.records.burst = {
			accepted: accepted.length,
			rejected: rejected.length,
			rows: burstRows.length,
			reasons: [...new Set(rejected.map((res) => res.json?.error))],
			retryAfter: [...new Set(rejected.map((res) => res.headers['retry-after']))],
		};
		check('25 concurrent limited requests yield exactly two 200 fixtures', accepted.length === 2, { statuses: burstResponses.map((r) => r.status) });
		check('remaining 23 concurrent requests return 429', rejected.length === 23 && rejected.every((res) => res.json?.error === 'client_minute'), results.notes.records.burst);
		check('all 23 limited rejections carry positive integer Retry-After', rejected.every((res) => isPositiveIntegerString(res.headers['retry-after'])), results.notes.records.burst.retryAfter);
		check('concurrent burst inserts exactly two rows, no double counting', burstRows.length === 2 && burstRows.every((row) => row.client === 'local-demo'), burstRows);
		await stopSession(burstPages, burstWorker);
		burstPages = null;
		burstWorker = null;
		await waitForPortFree(burstPagesPort);
		await waitForPortFree(burstWorkerPort);
		await sleep(250);
		clearRegistryEntry(burstState, burstWorkerName);
		burstWorker = await startLimitedWorker({
			stateDir: burstState,
			name: burstWorkerName,
			port: burstWorkerPort,
			inspectorPort: burstWorkerInspector,
		});
		burstPages = await startLimitedPages({
			stateDir: burstState,
			port: burstPagesPort,
			inspectorPort: burstPagesInspector,
			workerName: burstWorkerName,
		});
		const burstAfterRestart = readRows(burstState, burstWorkerName);
		check('concurrent burst rows persist after restart', burstAfterRestart.length === 2, burstAfterRestart);
		const postBurstRestart = await validRequest(burstBase);
		check('request after burst restart is still blocked by persisted window', postBurstRestart.status === 429 && postBurstRestart.json?.error === 'client_minute', { status: postBurstRestart.status, raw: postBurstRestart.raw });
		check('burst restart rejection adds no row', readRows(burstState, burstWorkerName).length === 2);

		await stopSession(burstPages, burstWorker);
		burstPages = null;
		burstWorker = null;
		await waitForPortFree(burstPagesPort);
		await waitForPortFree(burstWorkerPort);
		await sleep(250);

		currentSection = 'seeded site-wide limit via isolated state fixture';
		mutateLimiter(burstState, burstWorkerName, (db) => {
			db.exec('DELETE FROM demo_admissions');
			const insert = db.prepare('INSERT INTO demo_admissions(client, at_ms) VALUES(?, ?)');
			const seedTime = Date.now();
			for (let i = 0; i < 90; i += 1) insert.run(`seed${i}`, seedTime);
		});
		check('isolated fixture seeds 90 prior site admissions', readRows(burstState, burstWorkerName).length === 90);
		clearRegistryEntry(burstState, burstWorkerName);
		burstWorker = await startLimitedWorker({
			stateDir: burstState,
			name: burstWorkerName,
			port: burstWorkerPort,
			inspectorPort: burstWorkerInspector,
		});
		burstPages = await startLimitedPages({
			stateDir: burstState,
			port: burstPagesPort,
			inspectorPort: burstPagesInspector,
			workerName: burstWorkerName,
		});
		const siteDenied = await validRequest(burstBase);
		results.notes.records.siteDay = { status: siteDenied.status, headers: siteDenied.headers, body: siteDenied.raw };
		check('91st global admission returns 429 site_day', siteDenied.status === 429 && siteDenied.json?.error === 'site_day', { status: siteDenied.status, raw: siteDenied.raw });
		check('site_day 429 has positive integer Retry-After and no-store', isPositiveIntegerString(siteDenied.headers['retry-after']) && isNoStore(siteDenied.headers) && hasNoCors(siteDenied.headers), siteDenied.headers);
		const siteDeniedRows = readRows(burstState, burstWorkerName);
		check('site-wide denial leaves individual client without a new row or slot', siteDeniedRows.length === 90 && siteDeniedRows.every((row) => row.client !== 'local-demo'), { count: siteDeniedRows.length });

		await stopSession(burstPages, burstWorker);
		burstPages = null;
		burstWorker = null;
		await waitForPortFree(burstPagesPort);
		await waitForPortFree(burstWorkerPort);
		await sleep(250);
		mutateLimiter(burstState, burstWorkerName, (db) => {
			db.prepare('DELETE FROM demo_admissions WHERE rowid = (SELECT rowid FROM demo_admissions WHERE client = ? LIMIT 1)').run('seed0');
		});
		check('fixture frees one global slot without changing synthetic client rows', readRows(burstState, burstWorkerName).length === 89);
		clearRegistryEntry(burstState, burstWorkerName);
		burstWorker = await startLimitedWorker({
			stateDir: burstState,
			name: burstWorkerName,
			port: burstWorkerPort,
			inspectorPort: burstWorkerInspector,
		});
		burstPages = await startLimitedPages({
			stateDir: burstState,
			port: burstPagesPort,
			inspectorPort: burstPagesInspector,
			workerName: burstWorkerName,
		});
		const afterSlotFreed = await validRequest(burstBase);
		check('freed global slot admits previously denied synthetic client', afterSlotFreed.status === 200 && JSON.stringify(afterSlotFreed.json) === JSON.stringify(EXPECTED_FIXTURE), { status: afterSlotFreed.status, raw: afterSlotFreed.raw });
		const slotRows = readRows(burstState, burstWorkerName);
		check('admission records one row for local-demo after freeing slot', slotRows.length === 90 && slotRows.filter((row) => row.client === 'local-demo').length === 1, slotRows.filter((row) => row.client === 'local-demo'));
		results.notes.records.burstStateDir = burstState;
	} finally {
		stopTree(burstPages);
		stopTree(burstWorker);
		await sleep(300);
	}

	currentSection = 'stopped Worker returns 503 and recovers once';
	const recoveryState = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c2-limited-recovery-'));
	const recoveryWorkerName = `spanish-audio-limited-recovery-${process.pid}-${Date.now()}`;
	const [recWorkerPort, recPagesPort, recWorkerInspector, recPagesInspector] = await allocatePorts(4);
	let recWorker = null;
	let recPages = null;
	try {
		recWorker = await startLimitedWorker({ stateDir: recoveryState, name: recoveryWorkerName, port: recWorkerPort, inspectorPort: recWorkerInspector });
		recPages = await startLimitedPages({ stateDir: recoveryState, port: recPagesPort, inspectorPort: recPagesInspector, workerName: recoveryWorkerName });
		const recBase = `http://127.0.0.1:${recPagesPort}`;
		stopTree(recWorker);
		recWorker = null;
		await waitForPortFree(recWorkerPort);
		await sleep(350);
		const unavailable = await validRequest(recBase);
		results.notes.statuses.push({ kind: 'limited-worker-stopped', status: unavailable.status });
		check('limited mode with stopped Worker returns 503 JSON', unavailable.status === 503 && unavailable.json?.error === 'usage_unavailable', { status: unavailable.status, raw: unavailable.raw });
		check('limited 503 is no-store, CORS-free JSON', isNoStore(unavailable.headers) && hasNoCors(unavailable.headers) && String(unavailable.headers['content-type'] || '').startsWith('application/json'), unavailable.headers);
		const unavailableAgain = await validRequest(recBase);
		check('repeated stopped-Worker request stays failed closed', unavailableAgain.status === 503 && unavailableAgain.json?.error === 'usage_unavailable', unavailableAgain.raw);
		check('failed admissions insert no limiter rows', readRows(recoveryState, recoveryWorkerName).length === 0, readRows(recoveryState, recoveryWorkerName));
		clearRegistryEntry(recoveryState, recoveryWorkerName);
		recWorker = await startLimitedWorker({ stateDir: recoveryState, name: recoveryWorkerName, port: recWorkerPort, inspectorPort: recWorkerInspector });
		await sleep(1400);
		const recovered = await validRequest(recBase);
		results.notes.statuses.push({ kind: 'limited-recovered', status: recovered.status });
		check('limited mode recovers with a manual request after Worker restart', recovered.status === 200 && JSON.stringify(recovered.json) === JSON.stringify(EXPECTED_FIXTURE), { status: recovered.status, raw: recovered.raw });
		const recoveredRows = readRows(recoveryState, recoveryWorkerName);
		check('recovery request inserts exactly one row and no replayed failed writes', recoveredRows.length === 1 && recoveredRows[0].client === 'local-demo', recoveredRows);
	} finally {
		stopTree(recPages);
		stopTree(recWorker);
		await sleep(250);
	}

	currentSection = 'missing binding, invalid flag and malformed decisions fail closed';
	const auxState = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c2-limited-aux-'));
	const [missingPort, missingInspector] = await allocatePorts(2);
	let missingPages = null;
	try {
		missingPages = await startLimitedPages({ stateDir: auxState, port: missingPort, inspectorPort: missingInspector, workerName: null, limitFlag: '1' });
		const missingBase = `http://127.0.0.1:${missingPort}`;
		const missing = await validRequest(missingBase);
		results.notes.statuses.push({ kind: 'limited-missing-binding', status: missing.status });
		check('limited mode with missing USAGE binding returns 503 JSON', missing.status === 503 && missing.json?.error === 'usage_unavailable', { status: missing.status, raw: missing.raw });
		check('missing-binding 503 is no-store and CORS-free', isNoStore(missing.headers) && hasNoCors(missing.headers), missing.headers);
		const missingAgain = await validRequest(missingBase);
		check('missing-binding repeated request fails closed, never unrestricted', missingAgain.status === 503 && missingAgain.json?.error === 'usage_unavailable', missingAgain.raw);
	} finally {
		stopTree(missingPages);
		await sleep(250);
	}
	const [badFlagPort, badFlagInspector] = await allocatePorts(2);
	let badFlagPages = null;
	try {
		badFlagPages = await startLimitedPages({ stateDir: auxState, port: badFlagPort, inspectorPort: badFlagInspector, workerName: null, limitFlag: '0' });
		const badFlagBase = `http://127.0.0.1:${badFlagPort}`;
		const badFlag = await validRequest(badFlagBase);
		results.notes.statuses.push({ kind: 'limited-invalid-flag', status: badFlag.status });
		check('invalid limited flag value fails closed with 503', badFlag.status === 503 && badFlag.json?.error === 'usage_unavailable' && isNoStore(badFlag.headers), { status: badFlag.status, raw: badFlag.raw, headers: badFlag.headers });
	} finally {
		stopTree(badFlagPages);
		await sleep(250);
	}

	for (const [label, admitBody, expectedError] of [
		['missing decision', 'return undefined;', 'usage_unavailable'],
		['malformed decision', "return { allowed: false, reason: 'client_minute', retryAfter: 0 };", 'usage_unavailable'],
		['storage failure', "throw new Error('storage failed');", 'usage_unavailable'],
	]) {
		const decisionState = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c2-limited-decision-'));
		const decisionName = `spanish-audio-limited-decision-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
		const [dWorkerPort, dPagesPort, dWorkerInspector, dPagesInspector] = await allocatePorts(4);
		let dWorker = null;
		let dPages = null;
		try {
			dWorker = await startDecisionWorker({ stateDir: decisionState, name: decisionName, port: dWorkerPort, inspectorPort: dWorkerInspector, admitBody });
			dPages = await startLimitedPages({ stateDir: decisionState, port: dPagesPort, inspectorPort: dPagesInspector, workerName: decisionName, limitFlag: '1' });
			const dBase = `http://127.0.0.1:${dPagesPort}`;
			const res = await validRequest(dBase);
			results.notes.statuses.push({ kind: `limited-${label.replaceAll(' ', '-')}`, status: res.status });
			check(`${label} returns safe 503 JSON`, res.status === 503 && res.json?.error === expectedError, { status: res.status, raw: res.raw });
			check(`${label} 503 is no-store and CORS-free`, isNoStore(res.headers) && hasNoCors(res.headers), res.headers);
		} finally {
			stopTree(dPages);
			stopTree(dWorker);
			await sleep(250);
		}
	}

	results.notes.records.mainStateDir = mainState;
	results.notes.records.mainRows = readRows(mainState, mainWorkerName);
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'limited server test completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-120).join(''));
} finally {
	stopTree(pages);
	stopTree(worker);
	await sleep(300);
	results.notes.completedAt = new Date().toISOString();
	results.notes.mainWorkerName = mainWorkerName;
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} limited checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 12), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
