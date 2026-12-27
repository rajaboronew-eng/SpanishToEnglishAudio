import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { collectUsageReport, formatUsageReport } from '../scripts/read-budget-guard-usage.mjs';
import { MOCK_TRANSLATION_FIXTURE } from '../src/shared/mockProvider.ts';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const RESULTS_PATH =
	process.env.PHASE3C6_HARNESS_RESULTS ||
	path.join(os.tmpdir(), 'phase3c6-budget-guard-harness-results.json');
const OBJECT_NAME = 'limited-demo-admissions:local:v1';
const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const FAKE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const EXPECTED_BODY = '{"mode":"mock"}';

const results = {
	checks: [],
	failures: [],
	notes: { sections: [], records: {}, statuses: [] },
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

function section(name) {
	currentSection = name;
	results.notes.sections.push(name);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
	for (let index = 0; index < count; index += 1) ports.push(await freePort());
	return ports;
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
			const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
			if (predicate(response)) return response;
			last = `HTTP ${response.status}`;
		} catch (error) {
			last = String(error?.message || error);
		}
		await sleep(200);
	}
	throw new Error(`Timed out waiting for ${url}: ${last}\n${logs.slice(-100).join('')}`);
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

function workerSource() {
	const lines = [
		"import { LimitedUsageCounter } from '../../workers/limited/src/index.ts';",
		"import { onRequest } from '../../functions/api/translate.ts';",
		"import { mockProviderAdapter } from '../../workers/limited/src/mockProviderAdapter.ts';",
		"import { TURNSTILE_ACTION, TURNSTILE_SITEVERIFY_URL } from '../../src/shared/turnstileConstants.ts';",
		'export { LimitedUsageCounter };',
		`const OBJECT_NAME = ${JSON.stringify(OBJECT_NAME)};`,
		`const TEST_SECRET = ${JSON.stringify(TEST_SECRET)};`,
		`const EXPECTED_BODY = ${JSON.stringify(EXPECTED_BODY)};`,
		'function json(data, status = 200, headers = {}) {',
		"\treturn new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });",
		'}',
		'export default {',
		'\tasync fetch(request, env) {',
		'\t\tconst url = new URL(request.url);',
		"\t\tif (request.method === 'GET' && url.pathname === '/') return json({ error: 'not_found' }, 404);",
		"\t\tif (request.method === 'POST' && url.pathname === '/api/translate') {",
		'\t\t\tconst originalFetch = globalThis.fetch;',
		'\t\t\tlet verifyCalls = 0;',
		'\t\t\tglobalThis.fetch = async (input, init) => {',
		"\t\t\t\tconst target = typeof input === 'string' ? input : String(input && input.url ? input.url : input);",
		'\t\t\t\tif (target === TURNSTILE_SITEVERIFY_URL) {',
		'\t\t\t\t\tverifyCalls += 1;',
		"\t\t\t\t\tconst fail = url.searchParams.get('verify') === 'fail';",
		'\t\t\t\t\treturn new Response(JSON.stringify(fail ? { success: false, "error-codes": ["invalid-input-response"] } : { success: true, "error-codes": [] }), {',
		'\t\t\t\t\t\tstatus: 200,',
		"\t\t\t\t\t\theaders: { 'Content-Type': 'application/json' },",
		'\t\t\t\t\t});',
		'\t\t\t\t}',
		'\t\t\t\treturn originalFetch(input, init);',
		'\t\t\t};',
		'\t\t\tconst budgetEnv = {',
		'\t\t\t\tUSAGE: env.USAGE,',
		"\t\t\t\tTURNSTILE_PROTECTED: '1',",
		"\t\t\t\tTURNSTILE_TEST_MODE: '1',",
		"\t\t\t\tLIMIT_MOCK_ADMISSIONS: '1',",
		'\t\t\t\tTURNSTILE_EXPECTED_ACTION: TURNSTILE_ACTION,',
		"\t\t\t\tTURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',",
		'\t\t\t\tTURNSTILE_SECRET: TEST_SECRET,',
		"\t\t\t\tPROVIDER_CIRCUIT_TEST: '1',",
		"\t\t\t\tBUDGET_GUARD_TEST: '1',",
		'\t\t\t\t...(url.searchParams.get(\'stop\') === \'1\' ? { BUDGET_EMERGENCY_STOP: \'1\' } : {}),',
		'\t\t\t};',
		'\t\t\ttry {',
		'\t\t\t\tconst response = await onRequest({ request, env: budgetEnv, providerAdapter: mockProviderAdapter });',
		'\t\t\t\tconst headers = new Headers(response.headers);',
		"\t\t\t\theaders.set('X-Harness-Verify-Calls', String(verifyCalls));",
		'\t\t\t\treturn new Response(response.body, { status: response.status, headers });',
		'\t\t\t} finally {',
		'\t\t\t\tglobalThis.fetch = originalFetch;',
		'\t\t\t}',
		'\t\t}',
		"\t\tif (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);",
		'\t\tlet body;',
		'\t\ttry {',
		'\t\t\tbody = await request.json();',
		'\t\t} catch {',
		"\t\t\treturn json({ error: 'invalid_request' }, 400);",
		'\t\t}',
		'\t\ttry {',
		'\t\t\tconst id = env.USAGE.idFromName(OBJECT_NAME);',
		'\t\t\tconst stub = env.USAGE.get(id);',
		"\t\t\tif (url.pathname === '/reserve') {",
		'\t\t\t\treturn json(await stub.reserveBudgetAttempt(String(body.client), body.options ?? {}));',
		'\t\t\t}',
		"\t\t\tif (url.pathname === '/report') {",
		'\t\t\t\treturn json(await stub.reportProviderAttempt({ attemptId: body.attemptId, generation: body.generation, outcome: body.outcome }));',
		'\t\t\t}',
		"\t\t\tif (url.pathname === '/denial') {",
		'\t\t\t\treturn json(await stub.recordBudgetDenial(String(body.reason)));',
		'\t\t\t}',
		'\t\t} catch {',
		"\t\t\treturn json({ error: 'internal' }, 500);",
		'\t\t}',
		"\t\treturn json({ error: 'not_found' }, 404);",
		'\t},',
		'};',
		`void EXPECTED_BODY;`,
	];
	return lines.join('\n');
}

function createHarnessFiles(stateDir, name) {
	const scriptDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.wrangler', 'phase3c6-budget-harness-'));
	const scriptPath = path.join(scriptDir, 'worker.mjs');
	const configPath = path.join(scriptDir, 'wrangler.jsonc');
	fs.writeFileSync(scriptPath, workerSource());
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
	return { scriptDir, scriptPath, configPath };
}

function startHarnessWorker({ stateDir, name, port, inspectorPort, configPath }) {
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
			env: {
				...process.env,
				WRANGLER_HIDE_BANNER: 'true',
				WRANGLER_REGISTRY_PATH: path.join(stateDir, 'registry'),
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
	);
	proc.stdout.on('data', (chunk) => logs.push(`[harness] ${chunk}`));
	proc.stderr.on('data', (chunk) => logs.push(`[harness] ${chunk}`));
	return proc;
}

function dbPath(stateDir, name) {
	const dir = path.join(stateDir, 'worker', 'v3', 'do', `${name}-LimitedUsageCounter`);
	if (!fs.existsSync(dir)) return null;
	const file = fs.readdirSync(dir).find((entry) => entry.endsWith('.sqlite') && entry !== 'metadata.sqlite');
	return file ? path.join(dir, file) : null;
}

function queryDb(stateDir, name, query, params = []) {
	const file = dbPath(stateDir, name);
	if (!file) return null;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		try {
			return db.prepare(query).all(...params);
		} catch {
			return null;
		}
	} finally {
		db.close();
	}
}

function tableExists(stateDir, name, table) {
	return queryDb(stateDir, name, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table])?.length === 1;
}

function admissionColumns(stateDir, name) {
	return queryDb(stateDir, name, 'PRAGMA table_info(demo_admissions)')?.map((row) => row.name) ?? null;
}

function readState(stateDir, name) {
	return (
		queryDb(stateDir, name, 'SELECT * FROM provider_circuit_state WHERE id = 1')?.[0] ?? null
	);
}

function readBudgetState(stateDir, name) {
	return queryDb(stateDir, name, 'SELECT * FROM budget_guard_state WHERE id = 1')?.[0] ?? null;
}

function readAttempts(stateDir, name) {
	return queryDb(stateDir, name, 'SELECT * FROM provider_attempts ORDER BY at_ms ASC, rowid ASC') ?? [];
}

function readAdmissions(stateDir, name) {
	return queryDb(stateDir, name, 'SELECT * FROM demo_admissions ORDER BY at_ms ASC, rowid ASC') ?? [];
}

function readDenials(stateDir, name) {
	return queryDb(stateDir, name, 'SELECT * FROM budget_denial_counters ORDER BY reason ASC') ?? [];
}

function mutateDb(stateDir, name, work) {
	const file = dbPath(stateDir, name);
	if (!file) throw new Error('Harness SQLite database not found');
	const db = new DatabaseSync(file);
	try {
		return work(db);
	} finally {
		db.close();
	}
}

function clearRegistryEntry(stateDir, name) {
	try {
		fs.rmSync(path.join(stateDir, 'registry', name), { force: true });
	} catch {}
}

function counts(stateDir, name) {
	return {
		admissions: readAdmissions(stateDir, name).length,
		attempts: readAttempts(stateDir, name).length,
	};
}

async function main() {
	fs.mkdirSync(path.join(PROJECT_ROOT, '.wrangler'), { recursive: true });
	const stateDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.wrangler', 'phase3c6-budget-state-'));
	const name = `spanish-audio-budget-harness-${process.pid}-${Date.now()}`;
	const [workerPort, inspectorPort] = await allocatePorts(2);
	const { scriptDir, configPath } = createHarnessFiles(stateDir, name);
	const base = `http://127.0.0.1:${workerPort}`;
	let worker = null;

	const start = async () => {
		worker = startHarnessWorker({ stateDir, name, port: workerPort, inspectorPort, configPath });
		await waitForHttp(`${base}/`, (response) => response.status === 404);
	};
	const stop = async () => {
		stopTree(worker);
		worker = null;
		await waitForPortFree(workerPort);
		await sleep(350);
	};
	const restart = async () => {
		await stop();
		clearRegistryEntry(stateDir, name);
		await start();
	};
	const postJson = async (pathName, body, headers = {}) => {
		const response = await fetch(`${base}${pathName}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify(body),
		});
		const text = await response.text();
		let json = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {}
		results.notes.statuses.push({ path: pathName, status: response.status });
		if (response.status !== 200) throw new Error(`Harness ${pathName} returned ${response.status}: ${text}`);
		return json;
	};
	const translate = async ({ token = FAKE_TOKEN, verify = 'pass', stop: emergency = false } = {}) => {
		const headers = { Origin: base };
		if (token !== null) headers['X-Turnstile-Token'] = token;
		const query = new URLSearchParams();
		if (verify === 'fail') query.set('verify', 'fail');
		if (emergency) query.set('stop', '1');
		const queryText = query.toString();
		const suffix = queryText ? `?${queryText}` : '';
		const response = await fetch(`${base}/api/translate${suffix}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: EXPECTED_BODY,
			signal: AbortSignal.timeout(20000),
		});
		const text = await response.text();
		let json = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {}
		results.notes.statuses.push({ path: '/api/translate', status: response.status });
		return {
			status: response.status,
			body: json,
			text,
			verifyCalls: response.headers.get('x-harness-verify-calls'),
			cacheControl: response.headers.get('cache-control'),
			contentType: response.headers.get('content-type'),
			nosniff: response.headers.get('x-content-type-options'),
		};
	};
	const reserve = (client, options = {}) => postJson('/reserve', { client, options });
	const report = (attemptId, generation, outcome) =>
		postJson('/report', { attemptId, generation, outcome });

	try {
		await start();

		section('real lazy schema and failed verification requests consume zero reservations');
		check(
			'fresh real DO has no budget, admission or provider tables before requests',
			!tableExists(stateDir, name, 'budget_guard_state') &&
				!tableExists(stateDir, name, 'demo_admissions') &&
				!tableExists(stateDir, name, 'provider_attempts'),
			queryDb(stateDir, name, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
		);
		const failedVerification = await translate({ token: FAKE_TOKEN, verify: 'fail' });
		const failedState = readBudgetState(stateDir, name);
		const failedDenials = readDenials(stateDir, name);
		check(
			'real failed Siteverify returns stable 403 with no reservation, admission, attempt or emergency state',
			failedVerification.status === 403 &&
				failedVerification.body?.error === 'verification_failed' &&
				failedVerification.verifyCalls === '1' &&
				failedVerification.cacheControl === 'no-store' &&
				failedVerification.contentType?.startsWith('application/json') &&
				failedVerification.nosniff === 'nosniff' &&
				counts(stateDir, name).admissions === 0 &&
				counts(stateDir, name).attempts === 0 &&
				failedState === null &&
				failedDenials.length === 1 &&
				failedDenials[0].reason === 'verification_failed' &&
				failedDenials[0].count === 1,
			{ response: failedVerification, state: failedState, denials: failedDenials },
		);
		const missingToken = await translate({ token: null });
		const invalidDenials = readDenials(stateDir, name);
		check(
			'real missing verification token returns 400 with only denial telemetry and no reservation',
			missingToken.status === 400 &&
				missingToken.body?.error === 'verification_token_invalid' &&
				missingToken.verifyCalls === '0' &&
				missingToken.cacheControl === 'no-store' &&
				counts(stateDir, name).admissions === 0 &&
				counts(stateDir, name).attempts === 0 &&
				readBudgetState(stateDir, name) === null &&
				invalidDenials.length === 2 &&
				invalidDenials.some((row) => row.reason === 'verification_token_invalid' && row.count === 1),
			{ response: missingToken, denials: invalidDenials },
		);
		const earlyReport = collectUsageReport({
			stateRoot: path.join(stateDir, 'worker'),
			workerName: name,
			now: Date.now(),
		});
		check(
			'real report shows absent reservations/emergency state as unavailable while preserving denial counters',
			earlyReport.source.databaseFound === true &&
				earlyReport.emergencyStop === null &&
				earlyReport.admissions.siteToday === 0 &&
				earlyReport.attempts.total === 0 &&
				earlyReport.denials.available === true &&
				earlyReport.denials.total === 2 &&
				earlyReport.denials.byCategory.verification === 2,
			{ emergencyStop: earlyReport.emergencyStop, admissions: earlyReport.admissions, attempts: earlyReport.attempts, denials: earlyReport.denials },
		);

		section('real budget Pages flow success, circuit failure, emergency stop and restart persistence');
		const realSuccess = await translate();
		const firstAdmissions = readAdmissions(stateDir, name);
		const firstAttempts = readAttempts(stateDir, name);
		const firstBudgetState = readBudgetState(stateDir, name);
		const firstAdmissionColumns = admissionColumns(stateDir, name);
		check(
			'real budget success verifies once, reserves 60 seconds, reports success and returns exact fixture',
			realSuccess.status === 200 &&
				JSON.stringify(realSuccess.body) === JSON.stringify(MOCK_TRANSLATION_FIXTURE) &&
				realSuccess.verifyCalls === '1' &&
				realSuccess.cacheControl === 'no-store' &&
				firstAdmissions.length === 1 &&
				firstAdmissions[0].client === 'local-demo' &&
				firstAdmissions[0].reserved_seconds === 60 &&
				JSON.stringify(firstAdmissionColumns) === JSON.stringify(['client', 'at_ms', 'reserved_seconds']) &&
				firstAttempts.length === 1 &&
				firstAttempts[0].kind === 'normal' &&
				firstAttempts[0].generation === 1 &&
				firstAttempts[0].outcome === 'success' &&
				firstBudgetState.emergency_stop === 0 &&
				readDenials(stateDir, name).length === 2,
			{ response: realSuccess, admissions: firstAdmissions, attempts: firstAttempts, budgetState: firstBudgetState, columns: firstAdmissionColumns },
		);
		const failureReports = [];
		for (const [client, outcome] of [
			['real-fail-1', { status: 'transient', reason: 'timeout' }],
			['real-fail-2', { status: 'transient', reason: 'network' }],
			['real-fail-3', { status: 'transient', reason: 'upstream_5xx' }],
		]) {
			const reservation = await reserve(client);
			if (reservation.status !== 'admitted') throw new Error(`Expected admitted failure setup: ${JSON.stringify(reservation)}`);
			failureReports.push(
				await report(reservation.attemptId, reservation.generation, outcome),
			);
		}
		const openedState = readState(stateDir, name);
		const openedCounts = counts(stateDir, name);
		check(
			'real three transient reports open circuit with bounded state and consume one admission each',
			failureReports[2].applied === true &&
				failureReports[2].state === 'open' &&
				openedState.state === 'open' &&
				openedState.generation === 2 &&
				openedState.failure_count === 3 &&
				openedState.cooldown_ms === 30_000 &&
				openedState.probe_attempt_id === null &&
				openedCounts.admissions === 4 &&
				openedCounts.attempts === 4 &&
				readAttempts(stateDir, name).map((row) => row.outcome).join(',') === 'success,timeout,network,upstream_5xx',
			{ failureReports, openedState, openedCounts },
		);
		const openRejected = await reserve('real-open-rejected');
		const beforeStopCounts = counts(stateDir, name);
		const stopDecision = await reserve('real-stop-client', { emergencyStop: true });
		const stopState = readBudgetState(stateDir, name);
		const stopDenials = readDenials(stateDir, name);
		check(
			'real open rejection and emergency stop add zero rows and record provider/emergency denials',
			openRejected.status === 'provider_unavailable' &&
				Number.isSafeInteger(openRejected.retryAfter) &&
				openRejected.retryAfter >= 1 &&
				openRejected.retryAfter <= 30 &&
				stopDecision.status === 'emergency_stop' &&
				stopState.emergency_stop === 1 &&
				counts(stateDir, name).admissions === beforeStopCounts.admissions &&
				counts(stateDir, name).attempts === beforeStopCounts.attempts &&
				readState(stateDir, name).probe_attempt_id === null &&
				stopDenials.find((row) => row.reason === 'provider_unavailable')?.count === 1 &&
				stopDenials.find((row) => row.reason === 'emergency_stop')?.count === 1,
			{ openRejected, stopDecision, stopState, stopDenials, beforeStopCounts, after: counts(stateDir, name) },
		);
		await restart();
		const persistedStopState = readBudgetState(stateDir, name);
		const persistedCircuitState = readState(stateDir, name);
		const reportAfterRestart = collectUsageReport({
			stateRoot: path.join(stateDir, 'worker'),
			workerName: name,
			now: Date.now(),
		});
		const stoppedAgain = await reserve('real-stop-after-restart', { emergencyStop: true });
		check(
			'real emergency stop and open circuit persist across restart and report active stop',
			persistedStopState.emergency_stop === 1 &&
				persistedCircuitState.state === 'open' &&
				persistedCircuitState.generation === 2 &&
				reportAfterRestart.emergencyStop === true &&
				reportAfterRestart.provider.circuitState === 'open' &&
				stoppedAgain.status === 'emergency_stop' &&
				readDenials(stateDir, name).find((row) => row.reason === 'emergency_stop')?.count === 2 &&
				counts(stateDir, name).admissions === beforeStopCounts.admissions &&
				counts(stateDir, name).attempts === beforeStopCounts.attempts,
			{ persistedStopState, persistedCircuitState, reportEmergency: reportAfterRestart.emergencyStop, stoppedAgain, counts: counts(stateDir, name) },
		);

		section('real concurrent half-open probe race with emergency stop cleared inside guarded transaction');
		await stop();
		mutateDb(stateDir, name, (db) => {
			db.prepare('UPDATE provider_circuit_state SET retry_after_ms = ?, updated_at_ms = ? WHERE id = 1').run(
				Date.now() - 1,
				Date.now() - 1,
			);
		});
		clearRegistryEntry(stateDir, name);
		await start();
		const raceClients = Array.from({ length: 12 }, (_, index) => `real-probe-race-${index}`);
		const raceResults = await Promise.all(
			raceClients.map((client) => reserve(client, { emergencyStop: false })),
		);
		const winners = raceResults
			.map((result, index) => ({ result, client: raceClients[index] }))
			.filter((entry) => entry.result.status === 'admitted');
		const losers = raceResults.filter((result) => result.status === 'provider_unavailable');
		const afterRaceState = readState(stateDir, name);
		const afterRaceCounts = counts(stateDir, name);
		const probeAttempt = readAttempts(stateDir, name).at(-1);
		check(
			'real 12-way concurrent guarded race admits exactly one recovery probe and rejects other 11',
			winners.length === 1 &&
				losers.length === 11 &&
				losers.every((result) => Number.isSafeInteger(result.retryAfter) && result.retryAfter >= 1 && result.retryAfter <= 15) &&
				winners[0].result.generation === 3 &&
				afterRaceState.state === 'open' &&
				afterRaceState.generation === 3 &&
				afterRaceState.probe_attempt_id === winners[0].result.attemptId &&
				afterRaceState.probe_lease_until_ms - Number(probeAttempt.at_ms) === 15_000 &&
				afterRaceCounts.admissions === beforeStopCounts.admissions + 1 &&
				afterRaceCounts.attempts === beforeStopCounts.attempts + 1 &&
				probeAttempt.kind === 'probe' &&
				probeAttempt.outcome === null &&
				readBudgetState(stateDir, name).emergency_stop === 0 &&
				readDenials(stateDir, name).find((row) => row.reason === 'provider_unavailable')?.count === 12,
			{ winners, loserStatuses: raceResults.map((result) => result.status), afterRaceState, afterRaceCounts, probeAttempt, budgetState: readBudgetState(stateDir, name), denials: readDenials(stateDir, name) },
		);
		const probeClosed = await report(
			winners[0].result.attemptId,
			winners[0].result.generation,
			{ status: 'success' },
		);
		check(
			'real probe success closes circuit generation 4 and clears lease',
			probeClosed.applied === true &&
				probeClosed.state === 'closed' &&
				probeClosed.generation === 4 &&
				readState(stateDir, name).state === 'closed' &&
				readState(stateDir, name).probe_attempt_id === null,
			{ probeClosed, state: readState(stateDir, name) },
		);

		section('real 12-way concurrent quota race and restart persistence');
		await stop();
		mutateDb(stateDir, name, (db) => {
			db.exec('DELETE FROM demo_admissions');
			db.exec('DELETE FROM provider_attempts');
			db.exec('DELETE FROM budget_denial_counters');
		});
		clearRegistryEntry(stateDir, name);
		await start();
		const quotaClients = Array.from({ length: 12 }, (_, index) => `real-quota-race-${index}`);
		const quotaResults = await Promise.all(
			quotaClients.map((client) => reserve(client, { emergencyStop: false })),
		);
		const quotaWinners = quotaResults.filter((result) => result.status === 'admitted');
		const quotaLosers = quotaResults.filter((result) => result.status === 'limited');
		const quotaCounts = counts(stateDir, name);
		const quotaDenials = readDenials(stateDir, name);
		const quotaAdmissions = readAdmissions(stateDir, name);
		check(
			'real 12-way quota race admits exactly 8 and denies 4 on shared minute cap with zero denied rows',
			quotaWinners.length === 8 &&
				quotaLosers.length === 4 &&
				quotaLosers.every((result) => result.reason === 'site_minute' && result.retryAfter >= 1 && result.retryAfter <= 60) &&
				quotaCounts.admissions === 8 &&
				quotaCounts.attempts === 8 &&
				quotaAdmissions.every((row) => row.reserved_seconds === 60) &&
				readAttempts(stateDir, name).every((row) => row.kind === 'normal' && row.outcome === null) &&
				readState(stateDir, name).probe_attempt_id === null &&
				quotaDenials.length === 1 &&
				quotaDenials[0].reason === 'site_minute' &&
				quotaDenials[0].count === 4,
			{ winnerCount: quotaWinners.length, losers: quotaLosers, quotaCounts, quotaAdmissions, attempts: readAttempts(stateDir, name), quotaDenials, quotaDenialsState: readState(stateDir, name) },
		);
		const quotaReport = collectUsageReport({
			stateRoot: path.join(stateDir, 'worker'),
			workerName: name,
			now: Date.now() + 1000,
		});
		const quotaReportText = formatUsageReport(quotaReport);
		check(
			'real report reflects 8 admissions, 480 reserved seconds, 4 quota denials and 8 unresolved pending attempts',
			quotaReport.admissions.siteToday === 8 &&
				quotaReport.admissions.audioDaySeconds === 480 &&
				quotaReport.windows.siteMinute === 8 &&
				quotaReport.windows.audioHourSeconds === 480 &&
				quotaReport.attempts.total === 8 &&
				quotaReport.attempts.unresolved === 8 &&
				quotaReport.attempts.successes === 0 &&
				quotaReport.denials.total === 4 &&
				quotaReport.denials.counts.site_minute === 4 &&
				quotaReport.denials.byCategory.quota === 4 &&
				quotaReport.spend.hypotheticalPaidEquivalentMicroUsd === 14800 &&
				quotaReport.spend.hypotheticalPaidEquivalentUsd === '$0.0148' &&
				quotaReport.spend.actualMockSpendUsd === '$0.00' &&
				quotaReport.emergencyStop === false &&
				quotaReport.provider.circuitState === 'closed' &&
				quotaReport.warnings.some((warning) => warning.code === 'capacity_reached' && warning.limit === 'site_minute') &&
				quotaReportText.includes('Site-wide rolling minute: 8 / 8') &&
				quotaReportText.includes('$0.0148') &&
				!quotaReportText.includes(stateDir) &&
				!quotaReportText.includes(TEST_SECRET),
			{ admissions: quotaReport.admissions, windows: quotaReport.windows, attempts: quotaReport.attempts, denials: quotaReport.denials, spend: quotaReport.spend, warnings: quotaReport.warnings },
		);
		await restart();
		const quotaReportAfterRestart = collectUsageReport({
			stateRoot: path.join(stateDir, 'worker'),
			workerName: name,
			now: Date.now() + 1000,
		});
		const overflow = await reserve('real-quota-overflow', { emergencyStop: false });
		check(
			'real admissions and denial counters persist across restart and next request is denied without rows',
			quotaReportAfterRestart.admissions.siteToday === 8 &&
				quotaReportAfterRestart.denials.counts.site_minute === 4 &&
				overflow.status === 'limited' &&
				overflow.reason === 'site_minute' &&
				counts(stateDir, name).admissions === 8 &&
				counts(stateDir, name).attempts === 8 &&
				readDenials(stateDir, name).find((row) => row.reason === 'site_minute')?.count === 5,
			{ reportAfterRestart: { admissions: quotaReportAfterRestart.admissions, denials: quotaReportAfterRestart.denials }, overflow, counts: counts(stateDir, name), denials: readDenials(stateDir, name) },
		);

		results.notes.records.final = {
			state: readState(stateDir, name),
			budgetState: readBudgetState(stateDir, name),
			counts: counts(stateDir, name),
			denials: readDenials(stateDir, name),
		};
	} finally {
		await stop();
		fs.rmSync(scriptDir, { recursive: true, force: true });
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
}

try {
	await main();
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'budget guard real harness completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-120).join(''));
} finally {
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} budget guard harness checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 20), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
