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
	process.env.PHASE3C5_HARNESS_RESULTS ||
	path.join(os.tmpdir(), 'phase3c5-provider-circuit-harness-results.json');
const OBJECT_NAME = 'limited-demo-admissions:local:v1';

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
	for (let i = 0; i < count; i += 1) ports.push(await freePort());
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

function createHarnessFiles(stateDir, name) {
	const scriptDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.wrangler', 'phase3c5-harness-'));
	const scriptPath = path.join(scriptDir, 'worker.mjs');
	const configPath = path.join(scriptDir, 'wrangler.jsonc');
	fs.writeFileSync(
		scriptPath,
		`import { LimitedUsageCounter } from '../../workers/limited/src/index.ts';
export { LimitedUsageCounter };
const OBJECT_NAME = ${JSON.stringify(OBJECT_NAME)};
export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (request.method === 'GET' && url.pathname === '/') {
			return new Response(JSON.stringify({ error: 'not_found' }), {
				status: 404,
				headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
			});
		}
		if (request.method !== 'POST') {
			return Response.json({ error: 'method_not_allowed' }, { status: 405 });
		}
		let body;
		try {
			body = await request.json();
		} catch {
			return Response.json({ error: 'invalid_request' }, { status: 400 });
		}
		try {
			const id = env.USAGE.idFromName(OBJECT_NAME);
			const stub = env.USAGE.get(id);
			if (url.pathname === '/reserve') {
				return Response.json(await stub.reserveProviderAttempt(String(body.client)));
			}
			if (url.pathname === '/report') {
				return Response.json(await stub.reportProviderAttempt({
					attemptId: body.attemptId,
					generation: body.generation,
					outcome: body.outcome,
				}));
			}
			if (url.pathname === '/recover') {
				return Response.json(await stub.recoverProviderConfiguration());
			}
		} catch {
			return Response.json({ error: 'internal' }, { status: 500 });
		}
		return Response.json({ error: 'not_found' }, { status: 404 });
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

function readState(stateDir, name) {
	const file = dbPath(stateDir, name);
	if (!file) return null;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		try {
			return db.prepare('SELECT * FROM provider_circuit_state WHERE id = 1').get() ?? null;
		} catch {
			return null;
		}
	} finally {
		db.close();
	}
}

function readAttempts(stateDir, name) {
	const file = dbPath(stateDir, name);
	if (!file) return [];
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		try {
			return db.prepare('SELECT * FROM provider_attempts ORDER BY at_ms ASC, rowid ASC').all();
		} catch {
			return [];
		}
	} finally {
		db.close();
	}
}

function readAdmissions(stateDir, name) {
	const file = dbPath(stateDir, name);
	if (!file) return [];
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		try {
			return db.prepare('SELECT client, at_ms FROM demo_admissions ORDER BY at_ms ASC, rowid ASC').all();
		} catch {
			return [];
		}
	} finally {
		db.close();
	}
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
	const stateDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.wrangler', 'phase3c5-state-'));
	const name = `spanish-audio-provider-harness-${process.pid}-${Date.now()}`;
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
	const post = async (pathName, body) => {
		const response = await fetch(`${base}${pathName}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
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
	const reserve = (client) => post('/reserve', { client });
	const report = (attemptId, generation, outcome) =>
		post('/report', { attemptId, generation, outcome });
	const recover = () => post('/recover', {});

	const SUCCESS = { status: 'success' };
	const TIMEOUT = { status: 'transient', reason: 'timeout' };
	const NETWORK = { status: 'transient', reason: 'network' };
	const UPSTREAM = { status: 'transient', reason: 'upstream_5xx' };
	const CONFIG = { status: 'configuration_error' };

	try {
		await start();

		section('actual Durable Object worker starts with closed state and schema');
		check('harness worker root remains closed 404', (await fetch(`${base}/`)).status === 404);
		check('provider tables start without admissions or attempts', counts(stateDir, name).admissions === 0 && counts(stateDir, name).attempts === 0, counts(stateDir, name));
		check('circuit state row is initialized after first reservation only', readState(stateDir, name) === null);

		section('real SQLite success path, schema separation and fixed object name');
		const first = await reserve('setup-a');
		check('first real reservation is admitted generation 1', first.status === 'admitted' && first.generation === 1 && typeof first.attemptId === 'string', first);
		const firstReport = await report(first.attemptId, first.generation, SUCCESS);
		check('real success report applies closed state and no retry wait', firstReport.applied === true && firstReport.state === 'closed' && firstReport.generation === 1 && firstReport.retryAfter === null, firstReport);
		const initialCounts = counts(stateDir, name);
		const state0 = readState(stateDir, name);
		const attempts0 = readAttempts(stateDir, name);
		const admissions0 = readAdmissions(stateDir, name);
		check('real SQLite has one admission and one successful normal attempt', initialCounts.admissions === 1 && initialCounts.attempts === 1 && admissions0[0].client === 'setup-a' && attempts0[0].kind === 'normal' && attempts0[0].generation === 1 && attempts0[0].outcome === 'success' && attempts0[0].client === 'setup-a', { initialCounts, state0, attempts0, admissions0 });
		check('real circuit table is separate from demo_admissions and starts closed', state0.id === 1 && state0.state === 'closed' && state0.failure_count === 0 && state0.generation === 1 && state0.cooldown_ms === 0 && state0.probe_attempt_id === null && state0.probe_lease_until_ms === null, state0);
		const admissionColumnsReal = (() => {
			const file = dbPath(stateDir, name);
			const db = new DatabaseSync(file, { readOnly: true });
			try {
				return db.prepare('PRAGMA table_info(demo_admissions)').all().map((row) => row.name);
			} finally {
				db.close();
			}
		})();
		check('real admission table retains original two-column shape', JSON.stringify(admissionColumnsReal) === JSON.stringify(['client', 'at_ms']), admissionColumnsReal);

		section('real circuit opens on three transient failures and rejects with zero rows');
		const failureResults = [];
		for (const [client, outcome] of [
			['fail-1', TIMEOUT],
			['fail-2', NETWORK],
			['fail-3', UPSTREAM],
		]) {
			const reservation = await reserve(client);
			const outcomeReport = await report(reservation.attemptId, reservation.generation, outcome);
			failureResults.push({ client, reservation, outcomeReport });
		}
		const openedState = readState(stateDir, name);
		const openedCounts = counts(stateDir, name);
		check('real third failure opens circuit generation 2 with 30 second cooldown', failureResults[2].outcomeReport.applied === true && failureResults[2].outcomeReport.state === 'open' && failureResults[2].outcomeReport.retryAfter >= 1 && failureResults[2].outcomeReport.retryAfter <= 30 && openedState.state === 'open' && openedState.generation === 2 && openedState.failure_count === 3 && openedState.cooldown_ms === 30_000 && openedState.probe_attempt_id === null && openedState.probe_lease_until_ms === null, { report: failureResults[2].outcomeReport, openedState });
		check('real open state deadline is approximately 30 seconds ahead', openedState.retry_after_ms >= Date.now() && openedState.retry_after_ms <= Date.now() + 30_000, openedState.retry_after_ms);
		check('real attempts store expected outcomes and one admission per call', openedCounts.admissions === 4 && openedCounts.attempts === 4 && readAttempts(stateDir, name).map((row) => row.outcome).join(',') === 'success,timeout,network,upstream_5xx', { openedCounts, attempts: readAttempts(stateDir, name) });
		const openDeadline = openedState.retry_after_ms;
		const rejected = await reserve('blocked-client');
		check('real open circuit rejection returns positive Retry-After without extending deadline', rejected.status === 'provider_unavailable' && Number.isSafeInteger(rejected.retryAfter) && rejected.retryAfter >= 1 && rejected.retryAfter <= 30 && counts(stateDir, name).admissions === openedCounts.admissions && counts(stateDir, name).attempts === openedCounts.attempts && readState(stateDir, name).retry_after_ms === openDeadline, { rejected, state: readState(stateDir, name), counts: counts(stateDir, name) });

		section('real SQLite circuit state survives Worker restart');
		await restart();
		const restartedState = readState(stateDir, name);
		const restartedReject = await reserve('blocked-after-restart');
		check('open circuit state persists across actual Worker restart', restartedState.state === 'open' && restartedState.generation === 2 && restartedState.failure_count === 3 && restartedState.cooldown_ms === 30_000 && restartedState.probe_attempt_id === null, restartedState);
		check('post-restart open rejection still consumes zero rows and preserves persisted deadline', restartedReject.status === 'provider_unavailable' && restartedReject.retryAfter >= 1 && restartedReject.retryAfter <= 30 && counts(stateDir, name).admissions === openedCounts.admissions && counts(stateDir, name).attempts === openedCounts.attempts && readState(stateDir, name).retry_after_ms === restartedState.retry_after_ms, { restartedReject, state: readState(stateDir, name) });

		section('cooldown expiry admits exactly one half-open probe across concurrent real requests');
		await stop();
		mutateDb(stateDir, name, (db) => {
			db.prepare('UPDATE provider_circuit_state SET retry_after_ms = ?, updated_at_ms = ? WHERE id = 1').run(Date.now() - 1, Date.now() - 1);
		});
		clearRegistryEntry(stateDir, name);
		await start();
		const beforeRace = counts(stateDir, name);
		const raceClients = Array.from({ length: 12 }, (_, index) => `race-${index}`);
		const raceResults = await Promise.all(raceClients.map((client) => reserve(client)));
		const winners = raceResults.map((result, index) => ({ result, client: raceClients[index] })).filter((entry) => entry.result.status === 'admitted');
		const losers = raceResults.filter((result) => result.status === 'provider_unavailable');
		const afterRaceState = readState(stateDir, name);
		const afterRaceAttempts = readAttempts(stateDir, name);
		const afterRaceCounts = counts(stateDir, name);
		const winnerAttempt = afterRaceAttempts.at(-1);
		check('12 concurrent real reservations admit exactly one recovery probe', winners.length === 1 && losers.length === 11 && winners[0].result.generation === 3, { winners, losercount: losers.length, statuses: raceResults.map((result) => result.status) });
		check('all concurrent losers receive positive Retry-After within probe lease', losers.every((result) => Number.isSafeInteger(result.retryAfter) && result.retryAfter >= 1 && result.retryAfter <= 15), losers.map((result) => result.retryAfter));
		check('probe race inserts exactly one admission and one probe attempt row', afterRaceCounts.admissions === beforeRace.admissions + 1 && afterRaceCounts.attempts === beforeRace.attempts + 1 && winnerAttempt.kind === 'probe' && winnerAttempt.generation === 3 && winnerAttempt.outcome === null && winnerAttempt.client === winners[0].client, { beforeRace, afterRaceCounts, winnerAttempt, winner: winners[0] });
		check('real probe lease is stored as reservation time plus 15 seconds', afterRaceState.state === 'open' && afterRaceState.generation === 3 && afterRaceState.probe_attempt_id === winners[0].result.attemptId && afterRaceState.probe_lease_until_ms - Number(winnerAttempt.at_ms) === 15_000 && afterRaceState.probe_lease_until_ms > Date.now(), afterRaceState);
		const probeBusyReject = await reserve('probe-busy-client');
		check('reservation during active real probe lease is rejected with zero new rows', probeBusyReject.status === 'provider_unavailable' && probeBusyReject.retryAfter >= 1 && probeBusyReject.retryAfter <= 15 && counts(stateDir, name).admissions === afterRaceCounts.admissions && counts(stateDir, name).attempts === afterRaceCounts.attempts && readState(stateDir, name).probe_attempt_id === winners[0].result.attemptId, { probeBusyReject, counts: counts(stateDir, name) });

		section('real probe success closes, duplicate is ignored, and stale generation stays ignored');
		const probeSuccess = await report(winners[0].result.attemptId, winners[0].result.generation, SUCCESS);
		const closedAfterProbe = readState(stateDir, name);
		check('real probe success closes and resets circuit generation 4', probeSuccess.applied === true && probeSuccess.state === 'closed' && probeSuccess.generation === 4 && closedAfterProbe.state === 'closed' && closedAfterProbe.failure_count === 0 && closedAfterProbe.cooldown_ms === 0 && closedAfterProbe.retry_after_ms === 0 && closedAfterProbe.probe_attempt_id === null && closedAfterProbe.probe_lease_until_ms === null, { probeSuccess, closedAfterProbe });
		const duplicateReport = await report(winners[0].result.attemptId, winners[0].result.generation, TIMEOUT);
		check('real duplicate report is ignored and cannot reopen closed circuit', duplicateReport.applied === false && readState(stateDir, name).state === 'closed' && readState(stateDir, name).generation === 4 && counts(stateDir, name).admissions === afterRaceCounts.admissions && counts(stateDir, name).attempts === afterRaceCounts.attempts, duplicateReport);
		const stalePending = await reserve('stale-pending-real');
		check('real stale-pending attempt admitted at generation 4', stalePending.status === 'admitted' && stalePending.generation === 4, stalePending);
		const closedFailures = [];
		for (const [client, outcome] of [
			['stale-fail-1', TIMEOUT],
			['stale-fail-2', NETWORK],
			['stale-fail-3', UPSTREAM],
		]) {
			const reservation = await reserve(client);
			const outcomeReport = await report(reservation.attemptId, reservation.generation, outcome);
			closedFailures.push(outcomeReport);
		}
		const openedAgainState = readState(stateDir, name);
		check('three new failures reopen circuit generation 5 with initial cooldown', closedFailures[2].state === 'open' && openedAgainState.state === 'open' && openedAgainState.generation === 5 && openedAgainState.failure_count === 3 && openedAgainState.cooldown_ms === 30_000, { report: closedFailures[2], openedAgainState });
		const staleOldSuccess = await report(stalePending.attemptId, stalePending.generation, SUCCESS);
		check('real older-generation late success is ignored and cannot close newly opened circuit', staleOldSuccess.applied === false && staleOldSuccess.state === 'open' && readState(stateDir, name).state === 'open' && readState(stateDir, name).generation === 5 && readState(stateDir, name).failure_count === 3, { staleOldSuccess, state: readState(stateDir, name) });

		section('real failed probe doubles cooldown and persists across restart');
		await stop();
		mutateDb(stateDir, name, (db) => {
			db.prepare('UPDATE provider_circuit_state SET retry_after_ms = ?, updated_at_ms = ? WHERE id = 1').run(Date.now() - 1, Date.now() - 1);
		});
		clearRegistryEntry(stateDir, name);
		await start();
		const failedProbe = await reserve('probe-fails-real');
		check('real recovery probe is admitted at generation 6', failedProbe.status === 'admitted' && failedProbe.generation === 6, failedProbe);
		const failedProbeReport = await report(failedProbe.attemptId, failedProbe.generation, NETWORK);
		const reopenedState = readState(stateDir, name);
		check('real failed probe reopens circuit generation 7 with 60 second cooldown', failedProbeReport.applied === true && failedProbeReport.state === 'open' && failedProbeReport.retryAfter >= 1 && failedProbeReport.retryAfter <= 60 && reopenedState.state === 'open' && reopenedState.generation === 7 && reopenedState.cooldown_ms === 60_000 && reopenedState.probe_attempt_id === null && reopenedState.probe_lease_until_ms === null, { failedProbeReport, reopenedState });
		await restart();
		const persistedCooldownState = readState(stateDir, name);
		const persistedReject = await reserve('blocked-after-failed-probe-restart');
		check('failed probe 60 second cooldown persists across real restart', persistedCooldownState.state === 'open' && persistedCooldownState.generation === 7 && persistedCooldownState.cooldown_ms === 60_000 && persistedCooldownState.failure_count === 3 && persistedReject.status === 'provider_unavailable' && persistedReject.retryAfter >= 1 && persistedReject.retryAfter <= 60, { persistedCooldownState, persistedReject });

		section('real expired probe lease ignores late success and allows a replacement probe');
		await stop();
		mutateDb(stateDir, name, (db) => {
			db.prepare('UPDATE provider_circuit_state SET retry_after_ms = ?, updated_at_ms = ? WHERE id = 1').run(Date.now() - 1, Date.now() - 1);
		});
		clearRegistryEntry(stateDir, name);
		await start();
		const leaseProbe = await reserve('probe-lease-real');
		const leaseStateAtReserve = readState(stateDir, name);
		check('real probe for lease expiry is admitted at generation 8', leaseProbe.status === 'admitted' && leaseProbe.generation === 8 && leaseStateAtReserve.probe_attempt_id === leaseProbe.attemptId, { leaseProbe, leaseState: leaseStateAtReserve });
		await stop();
		const beforeExpiredReport = counts(stateDir, name);
		mutateDb(stateDir, name, (db) => {
			db.prepare('UPDATE provider_circuit_state SET probe_lease_until_ms = ?, updated_at_ms = ? WHERE id = 1').run(Date.now() - 1, Date.now() - 1);
		});
		clearRegistryEntry(stateDir, name);
		await start();
		const expiredSuccess = await report(leaseProbe.attemptId, leaseProbe.generation, SUCCESS);
		check('real expired-lease success report is ignored and keeps circuit open', expiredSuccess.applied === false && expiredSuccess.state === 'open' && readState(stateDir, name).state === 'open' && readState(stateDir, name).generation === 8 && counts(stateDir, name).admissions === beforeExpiredReport.admissions && counts(stateDir, name).attempts === beforeExpiredReport.attempts, { expiredSuccess, state: readState(stateDir, name), counts: counts(stateDir, name) });
		const replacementProbe = await reserve('probe-replacement-real');
		check('real replacement probe is admitted after lease expiry at generation 9', replacementProbe.status === 'admitted' && replacementProbe.generation === 9 && readState(stateDir, name).probe_attempt_id === replacementProbe.attemptId, replacementProbe);
		const lateSuccessAfterReplacement = await report(leaseProbe.attemptId, leaseProbe.generation, SUCCESS);
		check('real late success for old lease probe remains ignored after replacement starts', lateSuccessAfterReplacement.applied === false && readState(stateDir, name).state === 'open' && readState(stateDir, name).probe_attempt_id === replacementProbe.attemptId, lateSuccessAfterReplacement);
		const replacementSuccess = await report(replacementProbe.attemptId, replacementProbe.generation, SUCCESS);
		check('real replacement probe success closes circuit generation 10', replacementSuccess.applied === true && replacementSuccess.state === 'closed' && readState(stateDir, name).state === 'closed' && readState(stateDir, name).generation === 10 && readState(stateDir, name).failure_count === 0, replacementSuccess);

		section('real configuration error locks calls until operator recovery persists across restart');
		const configAttempt = await reserve('config-real');
		check('real configuration scenario starts with admitted attempt at generation 10', configAttempt.status === 'admitted' && configAttempt.generation === 10, configAttempt);
		const configReport = await report(configAttempt.attemptId, configAttempt.generation, CONFIG);
		const configState = readState(stateDir, name);
		const beforeConfigBlock = counts(stateDir, name);
		check('real configuration outcome locks state at generation 11 with no retry header', configReport.applied === true && configReport.state === 'configuration_error' && configReport.retryAfter === null && configState.state === 'configuration_error' && configState.generation === 11 && configState.failure_count === 0 && configState.probe_attempt_id === null, { configReport, configState });
		const configBlocked = await reserve('config-blocked-real');
		check('real locked configuration blocks reservation with zero new rows', configBlocked.status === 'provider_configuration_error' && counts(stateDir, name).admissions === beforeConfigBlock.admissions && counts(stateDir, name).attempts === beforeConfigBlock.attempts, { configBlocked, beforeConfigBlock, after: counts(stateDir, name) });
		await restart();
		const persistedConfig = readState(stateDir, name);
		const configBlockedAfterRestart = await reserve('config-blocked-restart-real');
		check('real configuration lock persists across restart and still blocks', persistedConfig.state === 'configuration_error' && persistedConfig.generation === 11 && configBlockedAfterRestart.status === 'provider_configuration_error' && counts(stateDir, name).admissions === beforeConfigBlock.admissions && counts(stateDir, name).attempts === beforeConfigBlock.attempts, { persistedConfig, configBlockedAfterRestart });
		const recovered = await recover();
		const recoveredState = readState(stateDir, name);
		check('operator recovery method resets real circuit to closed generation 12', recovered.applied === true && recovered.state === 'closed' && recovered.generation === 12 && recovered.retryAfter === null && recoveredState.state === 'closed' && recoveredState.generation === 12 && recoveredState.failure_count === 0, { recovered, recoveredState });
		const afterRecoveryReserve = await reserve('after-recovery-real');
		check('real reservation works again after explicit operator recovery', afterRecoveryReserve.status === 'admitted' && afterRecoveryReserve.generation === 12, afterRecoveryReserve);
		const afterRecoveryReport = await report(afterRecoveryReserve.attemptId, afterRecoveryReserve.generation, SUCCESS);
		check('post-recovery success report closes normally at generation 12', afterRecoveryReport.applied === true && afterRecoveryReport.state === 'closed' && afterRecoveryReport.generation === 12, afterRecoveryReport);

		const finalState = readState(stateDir, name);
		const finalCounts = counts(stateDir, name);
		results.notes.records.final = {
			state: finalState,
			counts: finalCounts,
			attempts: readAttempts(stateDir, name).map((row) => ({
				client: row.client,
				kind: row.kind,
				generation: row.generation,
				outcome: row.outcome,
			})),
		};
		check('real harness leaves one circuit row and bounded compact attempt rows', finalState.id === 1 && finalCounts.attempts >= 1 && finalCounts.attempts <= 512, finalCounts);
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
		name: 'provider circuit real harness completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-100).join(''));
} finally {
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} provider circuit harness checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 20), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
