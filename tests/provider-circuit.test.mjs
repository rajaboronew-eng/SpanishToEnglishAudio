import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createLimiterCore } from '../workers/limited/src/limiter.ts';
import {
	createProviderCircuit,
	normalizeProviderOutcome,
} from '../workers/limited/src/providerCircuit.ts';
import {
	PROVIDER_CIRCUIT_POLICY,
} from '../workers/limited/src/providerPolicy.ts';
import {
	createMockProviderAdapter,
	defaultMockProviderTransport,
	mockProviderAdapter,
} from '../workers/limited/src/mockProviderAdapter.ts';
import { LIMITED_ADMISSION_POLICY } from '../workers/limited/src/policy.ts';
import {
	MOCK_PROVIDER_FALLBACK_RETRY_AFTER_SECONDS,
	MOCK_PROVIDER_TIMEOUT_MS,
	MOCK_TRANSLATION_FIXTURE,
	MOCK_TRANSLATION_TEXT,
	parseRetryAfterSeconds,
	providerRetryAfterSeconds,
} from '../src/shared/mockProvider.ts';
import {
	inspectTurnstileProtection,
} from '../src/shared/turnstileServer.ts';
import { TURNSTILE_ACTION, TURNSTILE_SITEVERIFY_URL } from '../src/shared/turnstileConstants.ts';
import { onRequest } from '../functions/api/translate.ts';
import {
	validateProviderCircuitEnv,
	validateTurnstileEnv,
} from '../scripts/turnstile-preview-config.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_PATH =
	process.env.PHASE3C5_RESULTS || path.join(os.tmpdir(), 'phase3c5-provider-circuit-results.json');
const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const FAKE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const EXPECTED_BODY = '{"mode":"mock"}';
const TEST_NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

const results = {
	checks: [],
	failures: [],
	notes: { sections: [], statuses: [], records: {} },
};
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

function createNodeStore(db) {
	return {
		sql: {
			exec(query, ...params) {
				const statement = db.prepare(query);
				if (statement.columns().length) {
					return { toArray: () => statement.all(...params) };
				}
				statement.run(...params);
				return { toArray: () => [] };
			},
		},
		transactionSync(work) {
			db.exec('BEGIN IMMEDIATE');
			try {
				const result = work();
				db.exec('COMMIT');
				return result;
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},
	};
}

function createCore({
	db = new DatabaseSync(':memory:'),
	limitConfig = { minute: 1000, daily: 1000, site: 10_000 },
	policy = PROVIDER_CIRCUIT_POLICY,
	start = TEST_NOW,
} = {}) {
	let now = start;
	const store = createNodeStore(db);
	const limiter = createLimiterCore(store, limitConfig, () => now);
	const circuit = createProviderCircuit(store, { limiter, policy, clock: () => now });
	return {
		db,
		store,
		limiter,
		circuit,
		policy,
		get now() {
			return now;
		},
		at(value) {
			now = value;
		},
		advance(ms) {
			now += ms;
		},
		admissions() {
			return Number(db.prepare('SELECT COUNT(*) AS total FROM demo_admissions').get().total);
		},
		attempts() {
			return db.prepare('SELECT * FROM provider_attempts ORDER BY at_ms ASC, rowid ASC').all();
		},
		state() {
			return db.prepare('SELECT * FROM provider_circuit_state WHERE id = 1').get();
		},
		close() {
			db.close();
		},
	};
}

const SUCCESS = { status: 'success' };
const TIMEOUT = { status: 'transient', reason: 'timeout' };
const NETWORK = { status: 'transient', reason: 'network' };
const INVALID = { status: 'transient', reason: 'invalid_response' };
const UPSTREAM = { status: 'transient', reason: 'upstream_5xx' };
const THROTTLED = { status: 'throttled', retryAfter: 30 };
const CONFIG = { status: 'configuration_error' };
const CANCELED = { status: 'canceled' };

function reserveAndReport(core, client, outcome, generationOverrides = {}) {
	const reservation = core.circuit.reserveAttempt(client);
	if (reservation.status !== 'admitted') return { reservation, report: null };
	const report = core.circuit.reportAttempt({
		attemptId: reservation.attemptId,
		generation: generationOverrides.generation ?? reservation.generation,
		outcome: outcome ?? SUCCESS,
	});
	return { reservation, report };
}

function openCircuit(core, clients = ['fail-1', 'fail-2', 'fail-3'], outcomes = [TIMEOUT, NETWORK, UPSTREAM]) {
	let last = null;
	for (let index = 0; index < clients.length; index += 1) {
		last = reserveAndReport(core, clients[index], outcomes[index] ?? TIMEOUT);
	}
	return last;
}

async function main() {
	section('provider policy and strict contract');
	check('provider policy defaults match Phase 3C.5', JSON.stringify(PROVIDER_CIRCUIT_POLICY) === JSON.stringify({
		failureThreshold: 3,
		initialCooldownMs: 30_000,
		maxCooldownMs: 300_000,
		providerTimeoutMs: 8_000,
		probeLeaseMs: 15_000,
		retryAfterFallbackSeconds: 30,
		maxAttemptRows: 512,
	}), PROVIDER_CIRCUIT_POLICY);
	check('provider timeout constant matches shared client contract', MOCK_PROVIDER_TIMEOUT_MS === 8_000 && PROVIDER_CIRCUIT_POLICY.providerTimeoutMs === MOCK_PROVIDER_TIMEOUT_MS);
	check('probe lease is longer than provider deadline', PROVIDER_CIRCUIT_POLICY.probeLeaseMs > PROVIDER_CIRCUIT_POLICY.providerTimeoutMs);
	check('fallback Retry-After constant matches policy', MOCK_PROVIDER_FALLBACK_RETRY_AFTER_SECONDS === PROVIDER_CIRCUIT_POLICY.retryAfterFallbackSeconds);
	check('exact fixture text remains unchanged', MOCK_TRANSLATION_FIXTURE.text === MOCK_TRANSLATION_TEXT && MOCK_TRANSLATION_TEXT === 'Please leave the package at the front desk.');
	for (const [label, policy] of [
		['zero threshold', { ...PROVIDER_CIRCUIT_POLICY, failureThreshold: 0 }],
		['lease shorter than deadline', { ...PROVIDER_CIRCUIT_POLICY, probeLeaseMs: 7_999 }],
		['lease equal to deadline', { ...PROVIDER_CIRCUIT_POLICY, probeLeaseMs: 8_000 }],
		['initial cooldown above cap', { ...PROVIDER_CIRCUIT_POLICY, initialCooldownMs: 300_001 }],
	]) {
		const db = new DatabaseSync(':memory:');
		try {
			const store = createNodeStore(db);
			const limiter = createLimiterCore(store, { minute: 10, daily: 10, site: 10 }, () => 0);
			let threw = false;
			try {
				createProviderCircuit(store, { limiter, policy, clock: () => 0 });
			} catch {
				threw = true;
			}
			check(`invalid provider policy fails closed: ${label}`, threw);
		} finally {
			db.close();
		}
	}
	check('normalizeProviderOutcome rejects malformed shapes', normalizeProviderOutcome({ status: 'success', extra: 1 }) === null && normalizeProviderOutcome({ status: 'transient', reason: 'other' }) === null && normalizeProviderOutcome({ status: 'throttled', retryAfter: 0 }) === null);
	check('parseRetryAfterSeconds honors seconds and HTTP dates', parseRetryAfterSeconds('120', TEST_NOW) === 120 && parseRetryAfterSeconds(new Date(TEST_NOW + 120_000).toUTCString(), TEST_NOW) === 120);
	check('providerRetryAfterSeconds falls back only for invalid or missing values', providerRetryAfterSeconds('9999', TEST_NOW) === 9999 && providerRetryAfterSeconds('0', TEST_NOW) === 30 && providerRetryAfterSeconds(null, TEST_NOW) === 30);

	section('fresh state, success, schema separation and bounded rows');
	{
		const core = createCore();
		const initial = core.circuit.reserveAttempt('local-demo');
		check('first normal reservation is admitted at generation 1', initial.status === 'admitted' && initial.generation === 1 && /^[a-zA-Z0-9_-]{1,128}$/.test(initial.attemptId), initial);
		const report = core.circuit.reportAttempt({ attemptId: initial.attemptId, generation: initial.generation, outcome: SUCCESS });
		check('normal success report applies and leaves closed state', report.applied === true && report.state === 'closed' && report.generation === 1 && report.retryAfter === null, report);
		const state = core.state();
		const attempts = core.attempts();
		check('provider state is stored in its own single bounded row', state.id === 1 && state.state === 'closed' && state.failure_count === 0 && state.generation === 1 && state.cooldown_ms === 0 && state.probe_attempt_id === null && state.probe_lease_until_ms === null, state);
		check('admission table is separate from provider state tables', core.admissions() === 1 && attempts.length === 1 && attempts[0].kind === 'normal' && attempts[0].generation === 1 && attempts[0].outcome === 'success' && attempts[0].client === 'local-demo', { admissions: core.admissions(), attempts });
		const attemptColumns = core.db.prepare('PRAGMA table_info(provider_attempts)').all().map((row) => row.name);
		check('provider attempts store no audio, text, headers or visitor identifiers', JSON.stringify(attemptColumns) === JSON.stringify(['attempt_id', 'client', 'at_ms', 'kind', 'generation', 'outcome', 'reported_at_ms']), attemptColumns);
		const stateColumns = core.db.prepare('PRAGMA table_info(provider_circuit_state)').all().map((row) => row.name);
		check('provider circuit state stores only circuit metadata', JSON.stringify(stateColumns) === JSON.stringify(['id', 'state', 'generation', 'failure_count', 'cooldown_ms', 'retry_after_ms', 'probe_attempt_id', 'probe_lease_until_ms', 'updated_at_ms']), stateColumns);
		core.close();
	}

	section('three transient failures open, rejections consume zero rows, and one probe wins');
	{
		const core = createCore();
		const first = reserveAndReport(core, 'fail-1', TIMEOUT);
		const second = reserveAndReport(core, 'fail-2', NETWORK);
		check('first and second transient failures stay closed with incrementing count', first.report.state === 'closed' && second.report.state === 'closed' && core.state().failure_count === 2 && core.state().state === 'closed');
		const third = reserveAndReport(core, 'fail-3', UPSTREAM);
		check('third consecutive failure opens circuit with 30 second cooldown', third.report.applied === true && third.report.state === 'open' && third.report.generation === 2 && third.report.retryAfter === 30, third.report);
		const opened = core.state();
		check('open state records threshold, initial cooldown, generation and cleared lease', opened.state === 'open' && opened.failure_count === 3 && opened.cooldown_ms === 30_000 && opened.retry_after_ms === TEST_NOW + 30_000 && opened.generation === 2 && opened.probe_attempt_id === null && opened.probe_lease_until_ms === null, opened);
		const beforeAdmissions = core.admissions();
		const beforeAttempts = core.attempts().length;
		const blockedEarly = core.circuit.reserveAttempt('blocked-early');
		check('open rejection returns provider_unavailable with positive integer Retry-After', blockedEarly.status === 'provider_unavailable' && blockedEarly.retryAfter === 30, blockedEarly);
		const blockedLate = (() => { core.at(TEST_NOW + 29_999); return core.circuit.reserveAttempt('blocked-late'); })();
		check('open rejection near expiry uses ceil wait and never extends cooldown', blockedLate.status === 'provider_unavailable' && blockedLate.retryAfter === 1 && core.state().retry_after_ms === TEST_NOW + 30_000 && core.state().generation === 2, { blockedLate, state: core.state() });
		check('open rejections insert zero admission and zero attempt rows', core.admissions() === beforeAdmissions && core.attempts().length === beforeAttempts && beforeAdmissions === 3, { admissions: core.admissions(), attempts: core.attempts().length });
		core.at(TEST_NOW + 30_000);
		const probe = core.circuit.reserveAttempt('probe-race-a');
		check('exactly at cooldown expiry the next eligible request becomes probe', probe.status === 'admitted' && probe.generation === 3, probe);
		const probeState = core.state();
		check('probe assignment increments generation and sets a 15 second lease', probeState.generation === 3 && probeState.probe_attempt_id === probe.attemptId && probeState.probe_lease_until_ms === TEST_NOW + 45_000, probeState);
		const probeRow = core.attempts().at(-1);
		check('probe reservation inserts one admission and one probe attempt row', probeRow.kind === 'probe' && probeRow.generation === 3 && probeRow.outcome === null && core.admissions() === 4 && core.attempts().length === 4, probeRow);
		const contenders = ['probe-race-b', 'probe-race-c', 'probe-race-d'].map((client) => core.circuit.reserveAttempt(client));
		check('concurrent contenders receive provider_unavailable while probe lease is active', contenders.every((entry) => entry.status === 'provider_unavailable' && entry.retryAfter === 15), contenders);
		check('contenders add zero rows and do not change probe assignment', core.admissions() === 4 && core.attempts().length === 4 && core.state().probe_attempt_id === probe.attemptId && core.state().generation === 3, core.state());
		const probeReport = core.circuit.reportAttempt({ attemptId: probe.attemptId, generation: probe.generation, outcome: SUCCESS });
		const closed = core.state();
		check('probe success closes circuit, resets failure count and clears lease', probeReport.applied === true && probeReport.state === 'closed' && closed.state === 'closed' && closed.failure_count === 0 && closed.cooldown_ms === 0 && closed.retry_after_ms === 0 && closed.probe_attempt_id === null && closed.generation === 4, { probeReport, closed });
		const next = core.circuit.reserveAttempt('normal-after-close');
		check('normal request after probe success is admitted immediately', next.status === 'admitted' && next.generation === 4, next);
		core.close();
	}

	section('success resets consecutive failures and next outage restarts at initial cooldown');
	{
		const core = createCore();
		reserveAndReport(core, 'c1', TIMEOUT);
		reserveAndReport(core, 'c2', NETWORK);
		const success = reserveAndReport(core, 'c3', SUCCESS);
		check('valid success resets accumulated failure count while staying closed', success.report.state === 'closed' && core.state().failure_count === 0 && core.state().state === 'closed');
		reserveAndReport(core, 'c4', TIMEOUT);
		reserveAndReport(core, 'c5', INVALID);
		check('two failures after reset keep circuit closed', core.state().state === 'closed' && core.state().failure_count === 2);
		const third = reserveAndReport(core, 'c6', UPSTREAM);
		check('third failure after reset opens with initial cooldown, not doubled cooldown', third.report.state === 'open' && core.state().cooldown_ms === 30_000 && core.state().retry_after_ms === TEST_NOW + 30_000 && core.state().generation === 2, core.state());
		core.close();
	}

	section('failed recovery probes use exponential cooldown capped at five minutes');
	{
		const core = createCore();
		openCircuit(core);
		const cooldowns = [];
		const retries = [];
		let expectedRetry = TEST_NOW + 30_000;
		for (let round = 0; round < 5; round += 1) {
			core.at(expectedRetry - 1);
			const before = core.circuit.reserveAttempt(`before-${round}`);
			const stateBefore = core.state();
			check(`round ${round + 1} pre-expiry rejection is positive and does not extend cooldown`, before.status === 'provider_unavailable' && before.retryAfter === 1 && stateBefore.retry_after_ms === expectedRetry, { before, stateBefore });
			core.at(expectedRetry);
			const probe = core.circuit.reserveAttempt(`probe-fail-${round}`);
			const report = core.circuit.reportAttempt({ attemptId: probe.attemptId, generation: probe.generation, outcome: round % 2 === 0 ? TIMEOUT : NETWORK });
			const state = core.state();
			cooldowns.push(state.cooldown_ms);
			retries.push(state.retry_after_ms);
			check(`round ${round + 1} failed probe reopens with increasing cooldown`, report.applied === true && report.state === 'open' && state.probe_attempt_id === null && state.probe_lease_until_ms === null && state.retry_after_ms === expectedRetry + state.cooldown_ms, { report, state });
			expectedRetry += state.cooldown_ms;
		}
		check('probe cooldowns double from 30s to the 5 minute cap', JSON.stringify(cooldowns) === JSON.stringify([60_000, 120_000, 240_000, 300_000, 300_000]), cooldowns);
		check('retry deadlines accumulate without shortening', retries[0] === TEST_NOW + 90_000 && retries[4] === TEST_NOW + 1_050_000, retries);
		core.close();
	}

	section('probe lease expiry, late outcomes, duplicates and stale generations are ignored');
	{
		const core = createCore();
		openCircuit(core);
		core.at(TEST_NOW + 30_000);
		const expiredProbe = core.circuit.reserveAttempt('probe-expired');
		const leaseUntil = Number(core.state().probe_lease_until_ms);
		core.at(leaseUntil + 1);
		const late = core.circuit.reportAttempt({ attemptId: expiredProbe.attemptId, generation: expiredProbe.generation, outcome: SUCCESS });
		check('expired-lease probe success report is ignored and cannot close circuit', late.applied === false && late.state === 'open' && core.state().state === 'open' && core.state().probe_attempt_id === expiredProbe.attemptId, { late, state: core.state() });
		const newProbe = core.circuit.reserveAttempt('probe-replacement');
		check('after lease expiry a fresh probe is admitted with a newer generation', newProbe.status === 'admitted' && newProbe.generation === expiredProbe.generation + 1 && core.state().probe_attempt_id === newProbe.attemptId, newProbe);
		const lateAgain = core.circuit.reportAttempt({ attemptId: expiredProbe.attemptId, generation: expiredProbe.generation, outcome: SUCCESS });
		check('late old probe report remains ignored after replacement probe starts', lateAgain.applied === false && core.state().state === 'open' && core.state().probe_attempt_id === newProbe.attemptId);
		const newProbeSuccess = core.circuit.reportAttempt({ attemptId: newProbe.attemptId, generation: newProbe.generation, outcome: SUCCESS });
		check('current replacement probe success closes circuit', newProbeSuccess.applied === true && newProbeSuccess.state === 'closed' && core.state().state === 'closed');
		const duplicate = core.circuit.reportAttempt({ attemptId: newProbe.attemptId, generation: newProbe.generation, outcome: TIMEOUT });
		check('duplicate outcome for already-reported attempt is ignored', duplicate.applied === false && core.state().state === 'closed');
		const unknown = core.circuit.reportAttempt({ attemptId: 'unknown-attempt-id', generation: newProbe.generation, outcome: SUCCESS });
		check('unknown attempt outcome is ignored', unknown.applied === false && core.state().state === 'closed');
		let malformedThrew = false;
		try {
			core.circuit.reportAttempt({ attemptId: 'bad', generation: 1, outcome: { status: 'success', extra: true } });
		} catch {
			malformedThrew = true;
		}
		check('malformed report input fails closed', malformedThrew);

		const stale = core.circuit.reserveAttempt('stale-pending');
		check('stale scenario starts with a pending older-generation attempt', stale.status === 'admitted');
		reserveAndReport(core, 'open-1', TIMEOUT);
		reserveAndReport(core, 'open-2', NETWORK);
		reserveAndReport(core, 'open-3', UPSTREAM);
		const openedState = core.state();
		check('three other failures open circuit while older attempt is still pending', openedState.state === 'open' && openedState.failure_count === 3 && openedState.generation === stale.generation + 1, { openedState, staleGeneration: stale.generation });
		const lateSuccess = core.circuit.reportAttempt({ attemptId: stale.attemptId, generation: stale.generation, outcome: SUCCESS });
		check('pending attempt admitted before opening is rejected as stale and cannot close circuit', lateSuccess.applied === false && lateSuccess.state === 'open' && core.state().state === 'open' && core.state().generation === openedState.generation && core.state().failure_count === 3, { lateSuccess, openedState, state: core.state() });
		core.close();
	}

	section('throttling and cancellation are neutral; probe lease is released');
	{
		const core = createCore();
		for (const [index, client] of ['throttle-1', 'throttle-2', 'throttle-3'].entries()) {
			const entry = reserveAndReport(core, client, { status: 'throttled', retryAfter: 100 + index });
			check(`normal throttled outcome ${index + 1} stays closed without incrementing failures`, entry.report.applied === true && entry.report.state === 'closed' && core.state().failure_count === 0, entry.report);
		}
		reserveAndReport(core, 'failure-before-throttle', TIMEOUT);
		reserveAndReport(core, 'failure-two', NETWORK);
		const neutralThrottle = reserveAndReport(core, 'neutral-throttle', { status: 'throttled', retryAfter: 5 });
		const neutralCancel = reserveAndReport(core, 'neutral-cancel', CANCELED);
		check('throttled and canceled outcomes neither trip nor reset accumulated failures', neutralThrottle.report.state === 'closed' && neutralCancel.report.state === 'closed' && core.state().failure_count === 2 && core.state().state === 'closed', core.state());
		reserveAndReport(core, 'failure-opens', UPSTREAM);
		core.at(TEST_NOW + 30_000);
		const probeThrottle = core.circuit.reserveAttempt('probe-throttle');
		const throttleReport = core.circuit.reportAttempt({ attemptId: probeThrottle.attemptId, generation: probeThrottle.generation, outcome: { status: 'throttled', retryAfter: 120 } });
		const afterThrottle = core.state();
		check('throttled probe releases lease and keeps open deadline unextended', throttleReport.applied === true && afterThrottle.state === 'open' && afterThrottle.probe_attempt_id === null && afterThrottle.probe_lease_until_ms === null && afterThrottle.retry_after_ms === TEST_NOW + 30_000, { throttleReport, afterThrottle });
		const immediateProbe = core.circuit.reserveAttempt('probe-after-throttle');
		check('released probe lease allows another probe immediately', immediateProbe.status === 'admitted' && immediateProbe.generation === afterThrottle.generation + 1, immediateProbe);
		const cancelReport = core.circuit.reportAttempt({ attemptId: immediateProbe.attemptId, generation: immediateProbe.generation, outcome: CANCELED });
		const afterCancel = core.state();
		check('canceled probe releases lease without counting as failure', cancelReport.applied === true && afterCancel.state === 'open' && afterCancel.probe_attempt_id === null && afterCancel.probe_lease_until_ms === null && afterCancel.retry_after_ms === TEST_NOW + 30_000, { cancelReport, afterCancel });
		const nextProbe = core.circuit.reserveAttempt('probe-after-cancel');
		check('request after canceled probe can become the next probe', nextProbe.status === 'admitted');
		core.close();
	}

	section('configuration failure stops calls until explicit operator recovery');
	{
		const core = createCore();
		const initial = reserveAndReport(core, 'config-client', CONFIG);
		check('configuration error outcome enters locked configuration_error state', initial.report.applied === true && initial.report.state === 'configuration_error' && initial.report.retryAfter === null && core.state().state === 'configuration_error' && core.state().generation === 2 && core.state().failure_count === 0, initial.report);
		const beforeAdmissions = core.admissions();
		const beforeAttempts = core.attempts().length;
		const blocked = core.circuit.reserveAttempt('another-client');
		check('subsequent request receives provider_configuration_error without admission or attempt', blocked.status === 'provider_configuration_error' && core.admissions() === beforeAdmissions && core.attempts().length === beforeAttempts, { blocked, admissions: core.admissions(), attempts: core.attempts().length });
		const noopRecovery = core.circuit.recoverConfiguration();
		check('operator recovery resets configuration lock to closed generation', noopRecovery.applied === true && noopRecovery.state === 'closed' && noopRecovery.retryAfter === null && core.state().state === 'closed' && core.state().generation === 3, noopRecovery);
		const secondRecovery = core.circuit.recoverConfiguration();
		check('operator recovery is a no-op when already closed', secondRecovery.applied === false && core.state().generation === 3);
		const afterRecovery = core.circuit.reserveAttempt('recovered-client');
		check('reservation works again only after explicit recovery', afterRecovery.status === 'admitted' && afterRecovery.generation === 3, afterRecovery);
		core.close();
	}
	{
		const core = createCore();
		openCircuit(core);
		core.at(TEST_NOW + 30_000);
		const probe = core.circuit.reserveAttempt('probe-config');
		const report = core.circuit.reportAttempt({ attemptId: probe.attemptId, generation: probe.generation, outcome: CONFIG });
		check('probe configuration failure locks configuration state and clears lease', report.applied === true && report.state === 'configuration_error' && core.state().probe_attempt_id === null && core.state().state === 'configuration_error', { report, state: core.state() });
		core.close();
	}

	section('atomic limiter and circuit reservation');
	{
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		check('default limited policy matches shared server policy', JSON.stringify({ ...LIMITED_ADMISSION_POLICY }) === JSON.stringify({ minute: 2, daily: 5, site: 90 }));
		reserveAndReport(core, 'local-demo', SUCCESS);
		reserveAndReport(core, 'local-demo', SUCCESS);
		const beforeAdmission = core.admissions();
		const beforeAttempts = core.attempts().length;
		const locallyDenied = core.circuit.reserveAttempt('local-demo');
		check('local client limit denial is returned before reserving any provider attempt', locallyDenied.status === 'limited' && locallyDenied.reason === 'client_minute' && locallyDenied.retryAfter > 0 && core.admissions() === beforeAdmission && core.attempts().length === beforeAttempts && core.state().state === 'closed', locallyDenied);
		reserveAndReport(core, 'fail-open-1', TIMEOUT);
		reserveAndReport(core, 'fail-open-2', NETWORK);
		reserveAndReport(core, 'fail-open-3', UPSTREAM);
		check('other eligible clients can reach threshold and open shared circuit', core.state().state === 'open' && core.state().generation === 2);
		const globalBefore = { admissions: core.admissions(), attempts: core.attempts().length };
		const openDenied = core.circuit.reserveAttempt('open-denied-client');
		check('open circuit rejection precedes limiter checks and adds no row', openDenied.status === 'provider_unavailable' && openDenied.retryAfter === 30 && core.admissions() === globalBefore.admissions && core.attempts().length === globalBefore.attempts, openDenied);
		core.at(TEST_NOW + 30_000);
		const deniedProbe = core.circuit.reserveAttempt('local-demo');
		const afterDeniedProbe = core.state();
		check('locally limited client cannot occupy half-open recovery probe', deniedProbe.status === 'limited' && deniedProbe.reason === 'client_minute' && afterDeniedProbe.state === 'open' && afterDeniedProbe.probe_attempt_id === null && afterDeniedProbe.probe_lease_until_ms === null && afterDeniedProbe.generation === 2, { deniedProbe, state: afterDeniedProbe });
		check('local denial during half-open adds no admission or attempt row', core.admissions() === globalBefore.admissions && core.attempts().length === globalBefore.attempts);
		const probe = core.circuit.reserveAttempt('eligible-probe');
		check('eligible client still gets the recovery probe after local denial', probe.status === 'admitted' && probe.generation === 3 && core.state().probe_attempt_id === probe.attemptId, probe);
		core.close();
	}

	section('attempt table is bounded and pending rows are pruned after lease age');
	{
		const policy = { ...PROVIDER_CIRCUIT_POLICY, maxAttemptRows: 5 };
		const core = createCore({ policy });
		for (let index = 0; index < 10; index += 1) {
			core.at(TEST_NOW + index * 100);
			reserveAndReport(core, `bounded-${index}`, SUCCESS);
		}
		const rows = core.attempts();
		check('attempt table never exceeds configured bound', rows.length === 5 && rows.every((row) => row.outcome === 'success'), rows.length);
		check('oldest attempt rows are pruned first', rows.map((row) => row.client).join(',') === 'bounded-5,bounded-6,bounded-7,bounded-8,bounded-9', rows.map((row) => row.client));

		const pendingCore = createCore({ policy });
		const oldPending = pendingCore.circuit.reserveAttempt('old-pending');
		pendingCore.at(TEST_NOW + policy.probeLeaseMs + 1);
		const fresh = pendingCore.circuit.reserveAttempt('fresh-pending');
		const lateOld = pendingCore.circuit.reportAttempt({ attemptId: oldPending.attemptId, generation: oldPending.generation, outcome: SUCCESS });
		const rowsAfter = pendingCore.attempts();
		check('stale pending attempt is pruned and late outcome is ignored', lateOld.applied === false && fresh.status === 'admitted' && rowsAfter.length === 1 && rowsAfter[0].client === 'fresh-pending' && rowsAfter[0].outcome === null, { lateOld, rowsAfter });
		pendingCore.close();
		core.close();
	}

	section('malformed persisted state fails closed');
	{
		const core = createCore();
		reserveAndReport(core, 'seed-state', SUCCESS);
		core.db.exec('UPDATE provider_circuit_state SET generation = 0 WHERE id = 1');
		let reserveThrew = false;
		let reportThrew = false;
		try {
			core.circuit.reserveAttempt('after-bad-state');
		} catch {
			reserveThrew = true;
		}
		try {
			core.circuit.reportAttempt({ attemptId: 'attempt-unknown', generation: 1, outcome: SUCCESS });
		} catch {
			reportThrew = true;
		}
		check('malformed persisted circuit state makes reserve fail closed', reserveThrew);
		check('malformed persisted circuit state makes report fail closed', reportThrew);
		core.close();
	}

	section('provider adapter default and deterministic outcome mapping');
	check('default internal transport returns exact fixture without network', JSON.stringify(defaultMockProviderTransport({ attemptId: 'a', generation: 1 }, { signal: new AbortController().signal })) === JSON.stringify({ status: 200, headers: { 'Content-Type': 'application/json' }, body: MOCK_TRANSLATION_FIXTURE }));
	{
		const started = Date.now();
		const result = await mockProviderAdapter.execute({ attemptId: 'default-attempt', generation: 1 });
		check('default mock provider adapter succeeds immediately with exact fixture', result.status === 'success' && JSON.stringify(result.response) === JSON.stringify(MOCK_TRANSLATION_FIXTURE) && Date.now() - started < 500, result);
		const invalidRequestThrew = await mockProviderAdapter.execute({ attemptId: '', generation: 1 }).then(() => false, () => true);
		check('adapter rejects invalid internal attempt identifiers', invalidRequestThrew);
		const invalidTimeoutThrew = await mockProviderAdapter.execute({ attemptId: 'valid-attempt', generation: 1 }, { timeoutMs: 0 }).then(() => false, () => true);
		check('adapter rejects nonpositive internal timeout', invalidTimeoutThrew);
	}
	{
		const fixedNow = Date.UTC(2026, 0, 1, 0, 0, 0);
		const cases = [];
		const runCase = async (label, response, expected, options = {}) => {
			const calls = [];
			const adapter = createMockProviderAdapter(async (request, init) => {
				calls.push({ request, init });
				if (typeof response === 'function') return response(request, init);
				return response;
			}, () => fixedNow);
			const result = await adapter.execute({ attemptId: 'attempt-case', generation: 2 }, options);
			cases.push({ label, expected, result, calls });
			check(`adapter maps ${label}`, JSON.stringify(result) === JSON.stringify(expected), { result, expected });
			return calls;
		};
		await runCase('exact 200 success', { status: 200, headers: { 'content-type': 'application/json' }, body: { ...MOCK_TRANSLATION_FIXTURE } }, { status: 'success', response: { ...MOCK_TRANSLATION_FIXTURE } });
		await runCase('changed 200 sample', { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE, text: 'Different sample.' } }, { status: 'transient', reason: 'invalid_response' });
		await runCase('extra-key 200 body', { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE, extra: true } }, { status: 'transient', reason: 'invalid_response' });
		await runCase('non-200 success status', { status: 201, body: { ...MOCK_TRANSLATION_FIXTURE } }, { status: 'transient', reason: 'invalid_response' });
		await runCase('non-object body', { status: 200, body: 'not json' }, { status: 'transient', reason: 'invalid_response' });
		await runCase('500 upstream', { status: 500, body: {} }, { status: 'transient', reason: 'upstream_5xx' });
		await runCase('503 upstream', { status: 503, body: {} }, { status: 'transient', reason: 'upstream_5xx' });
		await runCase('401 credential failure', { status: 401, body: {} }, { status: 'configuration_error' });
		await runCase('403 credential failure', { status: 403, body: {} }, { status: 'configuration_error' });
		await runCase('429 with 120 second Retry-After', { status: 429, headers: { 'Retry-After': '120' }, body: {} }, { status: 'throttled', retryAfter: 120 });
		await runCase('429 with lowercase header', { status: 429, headers: { 'retry-after': '45' }, body: {} }, { status: 'throttled', retryAfter: 45 });
		await runCase('429 with HTTP-date Retry-After', { status: 429, headers: { 'retry-after': new Date(fixedNow + 120_000).toUTCString() }, body: {} }, { status: 'throttled', retryAfter: 120 });
		await runCase('429 with missing Retry-After fallback', { status: 429, body: {} }, { status: 'throttled', retryAfter: 30 });
		await runCase('429 with invalid Retry-After fallback', { status: 429, headers: { 'Retry-After': 'soon' }, body: {} }, { status: 'throttled', retryAfter: 30 });
		await runCase('429 with zero Retry-After fallback', { status: 429, headers: { 'Retry-After': '0' }, body: {} }, { status: 'throttled', retryAfter: 30 });
		await runCase('429 with long Retry-After not shortened', { status: 429, headers: { 'Retry-After': '9999' }, body: {} }, { status: 'throttled', retryAfter: 9999 });
		await runCase('unexpected client error status', { status: 400, body: {} }, { status: 'transient', reason: 'invalid_response' });
		await runCase('redirect status', { status: 302, body: {} }, { status: 'transient', reason: 'invalid_response' });
		await runCase('204 status', { status: 204, body: null }, { status: 'transient', reason: 'invalid_response' });
		await runCase('non-integer status', { status: '200', body: { ...MOCK_TRANSLATION_FIXTURE } }, { status: 'transient', reason: 'invalid_response' });
		await runCase('thrown network error', () => { throw new Error('network down'); }, { status: 'transient', reason: 'network' });
		await runCase('undefined transport result', undefined, { status: 'transient', reason: 'invalid_response' });
		check('adapter passes attempt id and generation to injected transport only', cases[0].calls.length === 1 && JSON.stringify(cases[0].calls[0].request) === JSON.stringify({ attemptId: 'attempt-case', generation: 2 }) && cases[0].calls[0].init.signal instanceof AbortSignal);
	}
	{
		let calls = 0;
		let observedAbort = false;
		const adapter = createMockProviderAdapter((_request, { signal }) => {
			calls += 1;
			return new Promise((_resolve, reject) => {
				signal.addEventListener('abort', () => {
					observedAbort = true;
					reject(new DOMException('Aborted', 'AbortError'));
				});
			});
		});
		const started = Date.now();
		const result = await adapter.execute({ attemptId: 'timeout-attempt', generation: 1 }, { timeoutMs: 30 });
		check('deadline aborts a hung provider call and reports timeout', result.status === 'transient' && result.reason === 'timeout' && calls === 1 && observedAbort && Date.now() - started < 800, { result, calls, observedAbort, elapsed: Date.now() - started });
	}
	{
		let calls = 0;
		let resolveTransport;
		const adapter = createMockProviderAdapter((_request, { signal }) => {
			calls += 1;
			return new Promise((resolve) => {
				resolveTransport = resolve;
				signal.addEventListener('abort', () => resolve({ status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } }));
			});
		});
		const controller = new AbortController();
		const pending = adapter.execute({ attemptId: 'cancel-attempt', generation: 1 }, { signal: controller.signal, timeoutMs: 500 });
		setTimeout(() => controller.abort(), 10);
		const result = await pending;
		check('external request cancellation reports canceled, not timeout', result.status === 'canceled' && calls === 1, result);
		const preAborted = new AbortController();
		preAborted.abort();
		let earlyCalls = 0;
		const earlyAdapter = createMockProviderAdapter(() => {
			earlyCalls += 1;
			return { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } };
		});
		const early = await earlyAdapter.execute({ attemptId: 'pre-abort', generation: 1 }, { signal: preAborted.signal });
		check('already-canceled request does not invoke transport', early.status === 'canceled' && earlyCalls === 0, { early, earlyCalls });
		await new Promise((resolve) => setTimeout(resolve, 10));
		if (resolveTransport) resolveTransport({ status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } });
	}
	{
		const adapter = createMockProviderAdapter(
			(_request, { signal }) => new Promise((resolve) => {
				setTimeout(() => resolve({ status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } }), 80);
				signal.addEventListener('abort', () => resolve({ status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } }));
			}),
		);
		const result = await adapter.execute({ attemptId: 'late-resolve', generation: 1 }, { timeoutMs: 15 });
		check('transport resolving after deadline still yields timeout at deadline', result.status === 'transient' && result.reason === 'timeout', result);
	}

	section('provider-protected configuration and startup guard');
	{
		const base = {
			TURNSTILE_PROTECTED: '1',
			TURNSTILE_TEST_MODE: '1',
			LIMIT_MOCK_ADMISSIONS: '1',
			TURNSTILE_EXPECTED_ACTION: TURNSTILE_ACTION,
			TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
			TURNSTILE_SECRET: TEST_SECRET,
		};
		const off = inspectTurnstileProtection(base);
		check('provider circuit remains off when flag is absent in existing Turnstile profile', off.mode === 'test' && off.config.providerCircuit === false, off);
		const on = inspectTurnstileProtection({ ...base, PROVIDER_CIRCUIT_TEST: '1' });
		check('provider circuit turns on only with server flag 1', on.mode === 'test' && on.config.providerCircuit === true, on);
		check('invalid provider flag values fail closed', inspectTurnstileProtection({ ...base, PROVIDER_CIRCUIT_TEST: '0' }).mode === 'invalid' && inspectTurnstileProtection({ ...base, PROVIDER_CIRCUIT_TEST: 'true' }).mode === 'invalid');
		check('provider flag without protected mode fails closed', inspectTurnstileProtection({ PROVIDER_CIRCUIT_TEST: '1' }).mode === 'invalid');
		check('provider startup env validator requires explicit flag', validateProviderCircuitEnv({ ...base, PROVIDER_CIRCUIT_TEST: '1' }).ok === true && validateProviderCircuitEnv({ ...base, PROVIDER_CIRCUIT_TEST: '0' }).ok === false && validateTurnstileEnv({ ...base, PROVIDER_CIRCUIT_TEST: '1' }).ok === true);
	}

	section('Pages provider flow with isolated Turnstile verification and injected adapter');
	const makeJsonResponse = (data, status = 200, properties = {}) => {
		const response = new Response(JSON.stringify(data), {
			status,
			headers: { 'Content-Type': 'application/json' },
		});
		for (const [key, value] of Object.entries(properties)) {
			Object.defineProperty(response, key, { configurable: true, value });
		}
		return response;
	};
	const withTurnstileFetch = async (fn) => {
		const calls = [];
		const original = globalThis.fetch;
		globalThis.fetch = async (url, init) => {
			calls.push({ url: String(url), init });
			if (String(url) !== TURNSTILE_SITEVERIFY_URL) throw new Error(`Unexpected external fetch ${url}`);
			return makeJsonResponse({ success: true, 'error-codes': [] });
		};
		try {
			return await fn(calls);
		} finally {
			globalThis.fetch = original;
		}
	};
	const makeRequest = (overrides = {}) => {
		const headers = {
			Origin: 'http://127.0.0.1:8795',
			'Content-Type': 'application/json',
			'X-Turnstile-Token': FAKE_TOKEN,
		};
		for (const [name, value] of Object.entries(overrides.headers ?? {})) {
			if (value === undefined) delete headers[name];
			else headers[name] = value;
		}
		return new Request(overrides.url ?? 'http://127.0.0.1:8795/api/translate', {
			method: overrides.method ?? 'POST',
			headers,
			body: overrides.method === 'GET' || overrides.method === 'HEAD' ? undefined : (overrides.body ?? EXPECTED_BODY),
			signal: overrides.signal,
		});
	};
	const makeStub = (core, { reportOverride = null, reserveOverride = null } = {}) => {
		const calls = { admit: 0, record: 0, reserve: 0, report: [] };
		const stub = {
			async admit() {
				calls.admit += 1;
				return { allowed: true };
			},
			async recordAccepted() {
				calls.record += 1;
				return { utcDay: '2026-01-01', acceptedCount: 1 };
			},
			async reserveProviderAttempt(client) {
				calls.reserve += 1;
				if (reserveOverride) return reserveOverride(client);
				return core.circuit.reserveAttempt(client);
			},
			async reportProviderAttempt(report) {
				calls.report.push(report);
				if (reportOverride) return reportOverride(report);
				return core.circuit.reportAttempt(report);
			},
		};
		return { stub, calls };
	};
	const makeEnv = (stub, overrides = {}) => ({
		TURNSTILE_PROTECTED: '1',
		TURNSTILE_TEST_MODE: '1',
		LIMIT_MOCK_ADMISSIONS: '1',
		TURNSTILE_EXPECTED_ACTION: TURNSTILE_ACTION,
		TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
		TURNSTILE_SECRET: TEST_SECRET,
		PROVIDER_CIRCUIT_TEST: '1',
		USAGE: {
			idFromName: (name) => {
				check('Pages resolves only the fixed limited provider object name', name === 'limited-demo-admissions:local:v1', name);
				return `id:${name}`;
			},
			get: (id) => {
				if (id !== 'id:limited-demo-admissions:local:v1') throw new Error('unexpected object id');
				return stub;
			},
		},
		...overrides,
	});
	const makeSpyAdapter = (responses) => {
		const queue = [...responses];
		const calls = [];
		return {
			calls,
			adapter: {
				async execute(request, options) {
					calls.push({ request, options });
					const next = queue.shift();
					if (next instanceof Error) throw next;
					return typeof next === 'function' ? next(request, options) : next;
				},
			},
		};
	};
	const successfulAdapterResult = { status: 'success', response: { ...MOCK_TRANSLATION_FIXTURE } };

	await withTurnstileFetch(async (fetchCalls) => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const { stub, calls } = makeStub(core);
		const env = makeEnv(stub);
		const response = await onRequest({ request: makeRequest(), env, providerAdapter: mockProviderAdapter });
		const json = await response.json();
		check('provider success returns unchanged fixture with no-store JSON headers', response.status === 200 && JSON.stringify(json) === JSON.stringify(MOCK_TRANSLATION_FIXTURE) && response.headers.get('cache-control') === 'no-store' && response.headers.get('x-content-type-options') === 'nosniff', { status: response.status, json, headers: Object.fromEntries(response.headers.entries()) });
		check('provider success verifies Turnstile once and uses default internal adapter without external provider fetch', fetchCalls.length === 1 && fetchCalls[0].url === TURNSTILE_SITEVERIFY_URL && core.admissions() === 1 && core.attempts().length === 1 && core.attempts()[0].outcome === 'success', { fetch: fetchCalls.length, admissions: core.admissions(), attempts: core.attempts() });
		check('provider flow never calls old admit, count-only record or a second admission', calls.admit === 0 && calls.record === 0 && calls.reserve === 1 && calls.report.length === 1 && core.admissions() === 1, calls);
		core.close();
	});

	await withTurnstileFetch(async (fetchCalls) => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		let now = TEST_NOW;
		core.at(now);
		const { stub, calls } = makeStub(core);
		const env = makeEnv(stub);
		const spy = makeSpyAdapter([
			{ status: 'transient', reason: 'timeout' },
			{ status: 'transient', reason: 'network' },
			{ status: 'transient', reason: 'upstream_5xx' },
			successfulAdapterResult,
		]);
		const first = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		check('first provider timeout returns 503 provider_unavailable without Retry-After and counts one admission', first.status === 503 && JSON.stringify(await first.json()) === JSON.stringify({ error: 'provider_unavailable' }) && first.headers.get('retry-after') === null && first.headers.get('cache-control') === 'no-store' && core.admissions() === 1 && core.attempts()[0].outcome === 'timeout', { status: first.status, headers: Object.fromEntries(first.headers.entries()), state: core.state() });
		now += 61_000;
		core.at(now);
		const second = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		check('second provider failure stays below threshold and remains no-store 503', second.status === 503 && second.headers.get('retry-after') === null && core.admissions() === 2 && core.attempts()[1].outcome === 'network' && core.state().state === 'closed' && core.state().failure_count === 2, core.state());
		now += 61_000;
		core.at(now);
		const third = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const thirdBody = await third.json();
		check('third provider failure opens circuit and returns Retry-After 30', third.status === 503 && JSON.stringify(thirdBody) === JSON.stringify({ error: 'provider_unavailable' }) && third.headers.get('retry-after') === '30' && core.state().state === 'open' && core.state().generation === 2 && core.state().cooldown_ms === 30_000, { status: third.status, body: thirdBody, headers: Object.fromEntries(third.headers.entries()), state: core.state() });
		const rowsBeforeOpenReject = { admissions: core.admissions(), attempts: core.attempts().length };
		const fetchBeforeOpenReject = fetchCalls.length;
		const fourth = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const fourthBody = await fourth.json();
		check('open circuit request verifies Turnstile then rejects without calling adapter or adding rows', fourth.status === 503 && JSON.stringify(fourthBody) === JSON.stringify({ error: 'provider_unavailable' }) && fourth.headers.get('retry-after') === '30' && spy.calls.length === 3 && fetchCalls.length === fetchBeforeOpenReject + 1 && core.admissions() === rowsBeforeOpenReject.admissions && core.attempts().length === rowsBeforeOpenReject.attempts, { status: fourth.status, body: fourthBody, adapterCalls: spy.calls.length, fetchCalls: fetchCalls.length, state: core.state() });
		now += 30_000;
		core.at(now);
		const fifth = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const fifthBody = await fifth.json();
		const probeRow = core.attempts().at(-1);
		check('cooldown expiry admits one recovery probe and success returns fixture', fifth.status === 200 && JSON.stringify(fifthBody) === JSON.stringify(MOCK_TRANSLATION_FIXTURE) && spy.calls.length === 4 && core.admissions() === 4 && core.attempts().length === 4 && probeRow.kind === 'probe' && probeRow.outcome === 'success' && core.state().state === 'closed' && core.state().failure_count === 0, { status: fifth.status, body: fifthBody, probeRow, state: core.state(), calls: spy.calls.length });
		check('provider response never calls old Phase 3C.1/3C.2 paths', calls.admit === 0 && calls.record === 0 && calls.reserve === 5 && calls.report.length === 4, calls);
		check('each provider-protected request performs exactly one Siteverify call', fetchCalls.length === 5, fetchCalls.length);
		core.close();
	});

	await withTurnstileFetch(async () => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const { stub, calls } = makeStub(core);
		const env = makeEnv(stub);
		const spy = makeSpyAdapter([
			{ status: 'throttled', retryAfter: 120 },
			successfulAdapterResult,
			successfulAdapterResult,
		]);
		const throttled = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const throttledBody = await throttled.json();
		check('provider throttle returns distinct 429 provider_throttled with honored Retry-After', throttled.status === 429 && JSON.stringify(throttledBody) === JSON.stringify({ error: 'provider_throttled' }) && throttled.headers.get('retry-after') === '120' && throttled.headers.get('cache-control') === 'no-store' && throttled.headers.get('x-content-type-options') === 'nosniff' && ![...throttled.headers.keys()].some((name) => name.startsWith('access-control-')), { status: throttled.status, body: throttledBody, headers: Object.fromEntries(throttled.headers.entries()) });
		check('provider throttle counts admission and neutral circuit outcome', core.admissions() === 1 && core.attempts()[0].outcome === 'throttled' && core.state().state === 'closed' && core.state().failure_count === 0, core.state());
		const second = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		check('second manual request after throttle can succeed', second.status === 200 && core.admissions() === 2);
		const localLimited = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const localBody = await localLimited.json();
		check('local 429 remains unchanged after provider integration and does not call adapter', localLimited.status === 429 && JSON.stringify(localBody) === JSON.stringify({ error: 'client_minute' }) && Number(localLimited.headers.get('retry-after')) >= 1 && localLimited.headers.get('cache-control') === 'no-store' && localLimited.headers.get('x-content-type-options') === 'nosniff' && spy.calls.length === 2 && core.admissions() === 2 && core.attempts().length === 2, { status: localLimited.status, body: localBody, headers: Object.fromEntries(localLimited.headers.entries()), adapterCalls: spy.calls.length, state: core.state() });
		check('old paths remain unused in provider throttle/local-limit scenario', calls.admit === 0 && calls.record === 0);
		core.close();
	});

	await withTurnstileFetch(async (fetchCalls) => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const { stub, calls } = makeStub(core);
		const env = makeEnv(stub);
		const spy = makeSpyAdapter([
			{ status: 'configuration_error' },
			successfulAdapterResult,
		]);
		const failed = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const failedBody = await failed.json();
		check('provider configuration error returns generic 503 and locks configuration state', failed.status === 503 && JSON.stringify(failedBody) === JSON.stringify({ error: 'provider_configuration_error' }) && failed.headers.get('cache-control') === 'no-store' && core.state().state === 'configuration_error' && core.attempts()[0].outcome === 'configuration_error' && core.admissions() === 1, { status: failed.status, body: failedBody, state: core.state() });
		const fetchBeforeBlocked = fetchCalls.length;
		const blocked = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const blockedBody = await blocked.json();
		check('configuration lock stops repeat provider calls even after successful verification', blocked.status === 503 && JSON.stringify(blockedBody) === JSON.stringify({ error: 'provider_configuration_error' }) && spy.calls.length === 1 && fetchCalls.length === fetchBeforeBlocked + 1 && core.admissions() === 1 && core.attempts().length === 1, { status: blocked.status, body: blockedBody, adapterCalls: spy.calls.length, fetchCalls: fetchCalls.length, state: core.state() });
		const recovery = core.circuit.recoverConfiguration();
		core.at(TEST_NOW + 61_000);
		const recovered = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		check('only explicit operator recovery re-enables provider calls', recovery.applied === true && recovered.status === 200 && spy.calls.length === 2 && core.admissions() === 2 && core.state().state === 'closed', { recovery, status: recovered.status, calls: spy.calls.length, state: core.state() });
		check('configuration scenario leaves old paths untouched', calls.admit === 0 && calls.record === 0);
		core.close();
	});

	await withTurnstileFetch(async () => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const { stub, calls } = makeStub(core);
		const env = makeEnv(stub);
		const spy = makeSpyAdapter([{ status: 'canceled' }]);
		const canceled = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		const body = await canceled.json();
		check('user cancellation returns request_canceled and does not count as provider failure', canceled.status === 499 && JSON.stringify(body) === JSON.stringify({ error: 'request_canceled' }) && core.admissions() === 1 && core.attempts()[0].outcome === 'canceled' && core.state().state === 'closed' && core.state().failure_count === 0, { status: canceled.status, body, state: core.state() });
		core.at(TEST_NOW + 61_000);
		const next = await onRequest({ request: makeRequest(), env, providerAdapter: makeSpyAdapter([successfulAdapterResult]).adapter });
		check('manual request after cancellation can still succeed', next.status === 200 && core.admissions() === 2 && core.state().state === 'closed');
		check('cancellation scenario leaves old paths untouched', calls.admit === 0 && calls.record === 0);
		core.close();
	});

	await withTurnstileFetch(async () => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const { stub, calls } = makeStub(core);
		const env = makeEnv(stub);
		const controller = new AbortController();
		let observedSignal = null;
		const thrownAbortAdapter = {
			async execute(_request, options) {
				observedSignal = options.signal;
				controller.abort();
				throw new DOMException('Aborted', 'AbortError');
			},
		};
		const response = await onRequest({
			request: makeRequest({ signal: controller.signal }),
			env,
			providerAdapter: thrownAbortAdapter,
		});
		check('adapter abort thrown after request cancellation is reported as canceled, not a provider outage', response.status === 499 && JSON.stringify(await response.json()) === JSON.stringify({ error: 'request_canceled' }) && observedSignal instanceof AbortSignal && observedSignal.aborted === true && controller.signal.aborted === true && core.admissions() === 1 && core.attempts()[0].outcome === 'canceled' && core.state().state === 'closed' && core.state().failure_count === 0, { status: response.status, observedAborted: observedSignal?.aborted, state: core.state(), attempts: core.attempts() });
		check('thrown cancellation keeps old paths untouched', calls.admit === 0 && calls.record === 0);
		core.close();
	});

	await withTurnstileFetch(async () => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const providerOnlyStub = {
			async reserveProviderAttempt(client) {
				return core.circuit.reserveAttempt(client);
			},
			async reportProviderAttempt(attemptReport) {
				return core.circuit.reportAttempt(attemptReport);
			},
		};
		const response = await onRequest({
			request: makeRequest(),
			env: makeEnv(providerOnlyStub),
			providerAdapter: mockProviderAdapter,
		});
		check('provider mode requires only internal reserve/report methods, not the legacy admit method', response.status === 200 && JSON.stringify(await response.json()) === JSON.stringify(MOCK_TRANSLATION_FIXTURE) && core.admissions() === 1 && core.attempts()[0].outcome === 'success', response.status);
		core.close();
	});

	await withTurnstileFetch(async () => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		core.at(TEST_NOW);
		const { stub } = makeStub(core);
		const env = makeEnv(stub);
		const spy = makeSpyAdapter([successfulAdapterResult, successfulAdapterResult]);
		const badReport = await withReportOverride(stub, () => ({ applied: true, state: 'closed', generation: 1, retryAfter: 5 }), async () => {
			return onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		});
		check('malformed report ack fails closed and never leaks fixture', badReport.status === 503 && JSON.stringify(await badReport.json()) === JSON.stringify({ error: 'usage_unavailable' }) && spy.calls.length === 1 && core.admissions() === 1, badReport.status);
		const reportThrown = await withReportOverride(stub, () => { throw new Error('storage unavailable'); }, async () => {
			return onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		});
		check('thrown report storage failure fails closed without second adapter call', reportThrown.status === 503 && JSON.stringify(await reportThrown.json()) === JSON.stringify({ error: 'usage_unavailable' }) && spy.calls.length === 2, reportThrown.status);
		core.close();
	});

	await withTurnstileFetch(async (fetchCalls) => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		const { stub } = makeStub(core, { reserveOverride: () => ({ status: 'admitted', attemptId: 'bad id', generation: 1 }) });
		const env = makeEnv(stub);
		const spy = makeSpyAdapter([successfulAdapterResult]);
		const response = await onRequest({ request: makeRequest(), env, providerAdapter: spy.adapter });
		check('malformed reservation fails closed before adapter call', response.status === 503 && JSON.stringify(await response.json()) === JSON.stringify({ error: 'usage_unavailable' }) && spy.calls.length === 0 && fetchCalls.length === 1 && core.admissions() === 0, { status: response.status, adapterCalls: spy.calls.length, fetchCalls: fetchCalls.length });
		core.close();
	});

	await withTurnstileFetch(async (fetchCalls) => {
		const core = createCore({ limitConfig: LIMITED_ADMISSION_POLICY });
		const { stub } = makeStub(core);
		const env = makeEnv(stub);
		const noReserveStub = { admit: stub.admit, recordAccepted: stub.recordAccepted };
		const missingMethods = await onRequest({ request: makeRequest(), env: makeEnv(noReserveStub), providerAdapter: mockProviderAdapter });
		check('provider mode with missing internal circuit methods fails closed before Siteverify or admission', missingMethods.status === 503 && JSON.stringify(await missingMethods.json()) === JSON.stringify({ error: 'usage_unavailable' }) && fetchCalls.length === 0 && core.admissions() === 0, { status: missingMethods.status, fetchCalls: fetchCalls.length });
		const missingToken = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': undefined } }), env, providerAdapter: mockProviderAdapter });
		check('provider mode still rejects missing Turnstile token before reservation or provider call', missingToken.status === 400 && JSON.stringify(await missingToken.json()) === JSON.stringify({ error: 'verification_token_invalid' }) && fetchCalls.length === 0 && core.admissions() === 0, { status: missingToken.status, fetchCalls: fetchCalls.length });
		const invalidFlag = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env: makeEnv(stub, { PROVIDER_CIRCUIT_TEST: '0' }), providerAdapter: mockProviderAdapter });
		check('invalid provider flag fails closed at verification configuration', invalidFlag.status === 503 && JSON.stringify(await invalidFlag.json()) === JSON.stringify({ error: 'verification_unavailable' }) && fetchCalls.length === 0 && core.admissions() === 0, { status: invalidFlag.status, fetchCalls: fetchCalls.length });
		core.close();
	});

	results.notes.records.adapterTimeoutMs = PROVIDER_CIRCUIT_POLICY.providerTimeoutMs;
	console.log(`\nProvider circuit offline checks completed.`);
}

async function withReportOverride(stub, override, fn) {
	const original = stub.reportProviderAttempt;
	stub.reportProviderAttempt = async (...args) => override(...args);
	try {
		return await fn();
	} finally {
		stub.reportProviderAttempt = original;
	}
}

try {
	await main();
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'provider circuit test completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
} finally {
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} provider circuit checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 20), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
