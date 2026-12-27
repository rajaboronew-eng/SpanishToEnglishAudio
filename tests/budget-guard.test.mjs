import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	BUDGET_GUARD_POLICY,
	BUDGET_GUARD_PROFILE,
	amountMicroUsdForReservedSeconds,
	budgetEstimateSeconds,
	estimateFutureAudioSpendMicroUsd,
	formatMicroUsdAsUsd,
	inspectBudgetGuardEnv,
	validateBudgetGuardEnv,
	validateBudgetGuardPolicy,
} from '../workers/limited/src/budgetPolicy.ts';
import {
	BUDGET_DENIAL_REASONS,
	createBudgetGuardCore,
	utcDayFromMs,
} from '../workers/limited/src/budgetGuard.ts';
import {
	ADMISSION_DENIAL_REASONS,
	blocked,
	createLimiterCore,
} from '../workers/limited/src/limiter.ts';
import {
	createProviderCircuit,
} from '../workers/limited/src/providerCircuit.ts';
import {
	createMockProviderAdapter,
	isMockProviderAdapter,
	MOCK_PROVIDER_ADAPTER_BRAND,
	mockProviderAdapter,
} from '../workers/limited/src/mockProviderAdapter.ts';
import { onRequest } from '../functions/api/translate.ts';
import { TURNSTILE_ACTION, TURNSTILE_SITEVERIFY_URL } from '../src/shared/turnstileConstants.ts';
import { MOCK_TRANSLATION_FIXTURE } from '../src/shared/mockProvider.ts';
import { validateBudgetGuardPreviewEnv } from '../scripts/turnstile-preview-config.mjs';
import {
	collectUsageReport,
	formatUsageReport,
} from '../scripts/read-budget-guard-usage.mjs';

const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const FAKE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const TEST_NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const OBJECT_NAME = 'limited-demo-admissions:local:v1';
const EXPECTED_BODY = '{"mode":"mock"}';
const results = { checks: [], failures: [], sections: [] };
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
	results.sections.push(name);
}

function createNodeStore(db, onTransaction = () => {}) {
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
			onTransaction();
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

function createLimiter({ db = new DatabaseSync(':memory:'), config = BUDGET_GUARD_POLICY, now = TEST_NOW } = {}) {
	let current = now;
	const store = createNodeStore(db);
	const limiter = createLimiterCore(store, config, () => current);
	return {
		db,
		store,
		limiter,
		get now() {
			return current;
		},
		at(value) {
			current = value;
		},
		close() {
			db.close();
		},
	};
}

function createGuardedCore({
	db = new DatabaseSync(':memory:'),
	config = BUDGET_GUARD_POLICY,
	now = TEST_NOW,
} = {}) {
	let current = now;
	let transactions = 0;
	const store = createNodeStore(db, () => {
		transactions += 1;
	});
	const limiter = createLimiterCore(store, config, () => current);
	const guard = createBudgetGuardCore(store, () => current);
	const circuit = createProviderCircuit(store, {
		limiter,
		clock: () => current,
		admissionGuard: {
			beforeAdmissionInTransaction: (at, emergencyStop) =>
				guard.prepareInTransaction(at, emergencyStop),
			recordDenial: (reason) => {
				guard.recordDenial(reason);
			},
		},
	});
	return {
		db,
		store,
		limiter,
		guard,
		circuit,
		get now() {
			return current;
		},
		at(value) {
			current = value;
		},
		transactions() {
			return transactions;
		},
		admissions() {
			return db.prepare('SELECT * FROM demo_admissions ORDER BY at_ms ASC, rowid ASC').all();
		},
		attempts() {
			return db.prepare('SELECT * FROM provider_attempts ORDER BY at_ms ASC, rowid ASC').all();
		},
		circuitState() {
			return db.prepare('SELECT * FROM provider_circuit_state WHERE id = 1').get();
		},
		budgetState() {
			return db.prepare('SELECT * FROM budget_guard_state WHERE id = 1').get();
		},
		denial(reason) {
			return db
				.prepare('SELECT * FROM budget_denial_counters WHERE reason = ?')
				.get(reason);
		},
		denialTotal() {
			return Number(
				db.prepare('SELECT COALESCE(SUM(count), 0) AS total FROM budget_denial_counters').get()
					.total,
			);
		},
		close() {
			db.close();
		},
	};
}

function seedAdmission(db, client, at, reserved) {
	db.prepare(
		'INSERT INTO demo_admissions (client, at_ms, reserved_seconds) VALUES (?, ?, ?)',
	).run(client, at, reserved);
}

function reserveAndReport(core, client, outcome = { status: 'success' }, reserveOptions = undefined) {
	const reservation = core.circuit.reserveAttempt(client, reserveOptions);
	if (reservation.status !== 'admitted') return { reservation, report: null };
	const report = core.circuit.reportAttempt({
		attemptId: reservation.attemptId,
		generation: reservation.generation,
		outcome,
	});
	return { reservation, report };
}

const baseServerEnv = Object.freeze({
	TURNSTILE_PROTECTED: '1',
	TURNSTILE_TEST_MODE: '1',
	LIMIT_MOCK_ADMISSIONS: '1',
	TURNSTILE_EXPECTED_ACTION: TURNSTILE_ACTION,
	TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
	TURNSTILE_SECRET: TEST_SECRET,
	PROVIDER_CIRCUIT_TEST: '1',
	BUDGET_GUARD_TEST: '1',
});

function makeJsonResponse(data, status = 200) {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

async function withTurnstileFetch(responseFactory, work) {
	const calls = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		if (String(url) !== TURNSTILE_SITEVERIFY_URL) {
			throw new Error(`Unexpected external fetch ${url}`);
		}
		return responseFactory(calls.length);
	};
	try {
		return await work(calls);
	} finally {
		globalThis.fetch = original;
	}
}

function makeRequest(overrides = {}) {
	const headers = {
		Origin: 'http://127.0.0.1:8797',
		'Content-Type': 'application/json',
		'X-Turnstile-Token': FAKE_TOKEN,
	};
	for (const [name, value] of Object.entries(overrides.headers ?? {})) {
		if (value === undefined) delete headers[name];
		else headers[name] = value;
	}
	return new Request(overrides.url ?? 'http://127.0.0.1:8797/api/translate', {
		method: 'POST',
		headers,
		body: overrides.body ?? EXPECTED_BODY,
	});
}

function makeBudgetStub(core, { reserveOverride = null, reportOverride = null, denialOverride = null } = {}) {
	const calls = { reserve: [], report: [], denial: [], oldAdmit: 0, oldRecord: 0 };
	const stub = {
		async admit() {
			calls.oldAdmit += 1;
			return { allowed: true };
		},
		async recordAccepted() {
			calls.oldRecord += 1;
			return { utcDay: '2026-01-01', acceptedCount: 1 };
		},
		async reserveBudgetAttempt(client, options) {
			calls.reserve.push({ client, options });
			if (reserveOverride) return reserveOverride(client, options);
			return core.circuit.reserveAttempt(client, options);
		},
		async reportProviderAttempt(report) {
			calls.report.push(report);
			if (reportOverride) return reportOverride(report);
			return core.circuit.reportAttempt(report);
		},
		async recordBudgetDenial(reason) {
			calls.denial.push(reason);
			if (denialOverride) return denialOverride(reason);
			return core.guard.recordDenial(reason);
		},
	};
	return { stub, calls };
}

function makeServerEnv(stub, overrides = {}) {
	return {
		...baseServerEnv,
		USAGE: {
			idFromName(name) {
				check('Pages resolves only the fixed budget guard object name', name === OBJECT_NAME, name);
				return `id:${name}`;
			},
			get(id) {
				if (id !== `id:${OBJECT_NAME}`) throw new Error('unexpected object id');
				return stub;
			},
		},
		...overrides,
	};
}

async function main() {
	section('budget policy, arithmetic, env guards and preview config');
	check(
		'budget guard profile and policy constants match Phase 3C.6',
		BUDGET_GUARD_PROFILE === 'budget-guard-test' &&
			BUDGET_GUARD_POLICY.providerMode === 'mock' &&
			BUDGET_GUARD_POLICY.paidExecutionEnabled === false &&
			BUDGET_GUARD_POLICY.dailyPaidBudgetMicroUsd === 0 &&
			BUDGET_GUARD_POLICY.monthlyPaidBudgetMicroUsd === 0 &&
			BUDGET_GUARD_POLICY.referenceRateMicroUsdPerAudioHour === 111000 &&
			BUDGET_GUARD_POLICY.minimumEstimateSeconds === 10 &&
			BUDGET_GUARD_POLICY.minute === 2 &&
			BUDGET_GUARD_POLICY.daily === 5 &&
			BUDGET_GUARD_POLICY.site === 90 &&
			BUDGET_GUARD_POLICY.siteMinute === 8 &&
			BUDGET_GUARD_POLICY.starts24h === 90 &&
			BUDGET_GUARD_POLICY.audioHourSeconds === 1620 &&
			BUDGET_GUARD_POLICY.audioDaySeconds === 5400 &&
			BUDGET_GUARD_POLICY.audio24hSeconds === 5400 &&
			BUDGET_GUARD_POLICY.reservationSeconds === 60,
		BUDGET_GUARD_POLICY,
	);
	check('default budget policy validates as zero-paid mock only', validateBudgetGuardPolicy(BUDGET_GUARD_POLICY));
	for (const [label, mutation] of [
		['paid mode', { providerMode: 'live' }],
		['paid execution', { paidExecutionEnabled: true }],
		['nonzero daily paid budget', { dailyPaidBudgetMicroUsd: 1 }],
		['nonzero monthly paid budget', { monthlyPaidBudgetMicroUsd: 1 }],
		['zero reservation', { reservationSeconds: 0 }],
		['reservation above hour cap', { reservationSeconds: 1621 }],
		['non-integer rate', { referenceRateMicroUsdPerAudioHour: 1.5 }],
		['zero minimum estimate', { minimumEstimateSeconds: 0 }],
		['excessive minimum estimate', { minimumEstimateSeconds: 86401 }],
	]) {
		check(
			`invalid budget policy fails closed: ${label}`,
			!validateBudgetGuardPolicy({ ...BUDGET_GUARD_POLICY, ...mutation }),
		);
	}
	check(
		'budget estimate floors at 10 seconds and rounds duration up',
		budgetEstimateSeconds(0) === 10 &&
			budgetEstimateSeconds(9.1) === 10 &&
			budgetEstimateSeconds(10.1) === 11 &&
			budgetEstimateSeconds(1800.2) === 1801,
	);
	let estimateInvalid = false;
	try {
		budgetEstimateSeconds(-1);
	} catch {
		estimateInvalid = true;
	}
	check('invalid estimate duration throws', estimateInvalid);
	check(
		'future estimates round up and minimum is 10 seconds',
		estimateFutureAudioSpendMicroUsd(0) === 309 &&
			estimateFutureAudioSpendMicroUsd(10) === 309 &&
			estimateFutureAudioSpendMicroUsd(10.1) === 340 &&
			estimateFutureAudioSpendMicroUsd(60) === 1850,
	);
	check(
		'reserved-second reference amounts match fixed rate',
		amountMicroUsdForReservedSeconds(0) === 0 &&
			amountMicroUsdForReservedSeconds(60) === 1850 &&
			amountMicroUsdForReservedSeconds(5400) === 166500,
		amountMicroUsdForReservedSeconds(5400),
	);
	check(
		'micro-USD formatting is exact without floating point',
		formatMicroUsdAsUsd(0) === '$0.00' &&
			formatMicroUsdAsUsd(1) === '$0.000001' &&
			formatMicroUsdAsUsd(1850) === '$0.00185' &&
			formatMicroUsdAsUsd(166500) === '$0.1665',
		[
			formatMicroUsdAsUsd(0),
			formatMicroUsdAsUsd(1),
			formatMicroUsdAsUsd(1850),
			formatMicroUsdAsUsd(166500),
		],
	);
	let amountInvalid = false;
	for (const value of [-1, 1.5, Number.NaN]) {
		try {
			amountMicroUsdForReservedSeconds(value);
		} catch {
			amountInvalid = true;
		}
	}
	check('invalid reserved seconds and micro-USD formats throw', amountInvalid && (() => {
		try {
			formatMicroUsdAsUsd(-1);
			return false;
		} catch {
			return true;
		}
	})());

	const freshEnv = inspectBudgetGuardEnv({});
	check('budget guard stays off when flag is absent', freshEnv.mode === 'off');
	const goodEnv = inspectBudgetGuardEnv(baseServerEnv);
	check(
		'isolated budget guard env enables mock profile with emergency stop off',
		goodEnv.mode === 'test' &&
			goodEnv.config.emergencyStop === false &&
			goodEnv.config.policy === BUDGET_GUARD_POLICY,
		goodEnv,
	);
	const stopEnv = inspectBudgetGuardEnv({ ...baseServerEnv, BUDGET_EMERGENCY_STOP: '1' });
	const clearEnv = inspectBudgetGuardEnv({ ...baseServerEnv, BUDGET_EMERGENCY_STOP: '0' });
	check(
		'emergency stop env accepts only explicit 0 or 1',
		stopEnv.mode === 'test' &&
			stopEnv.config.emergencyStop === true &&
			clearEnv.mode === 'test' &&
			clearEnv.config.emergencyStop === false,
	);
	check(
		'emergency stop without budget guard flag is invalid',
		inspectBudgetGuardEnv({ BUDGET_EMERGENCY_STOP: '1' }).mode === 'invalid' &&
			inspectBudgetGuardEnv({ BUDGET_EMERGENCY_STOP: '0' }).mode === 'invalid',
	);
	for (const [label, overrides] of [
		['flag value', { BUDGET_GUARD_TEST: 'true' }],
		['missing protected mode', { TURNSTILE_PROTECTED: '0' }],
		['missing Test Mode', { TURNSTILE_TEST_MODE: '0' }],
		['missing local limiter', { LIMIT_MOCK_ADMISSIONS: '0' }],
		['missing provider circuit', { PROVIDER_CIRCUIT_TEST: '0' }],
		['invalid emergency stop', { BUDGET_EMERGENCY_STOP: 'yes' }],
		['non-mock provider mode', { PROVIDER_MODE: 'live' }],
		['enabled paid execution', { PAID_EXECUTION_ENABLED: '1' }],
		['nonzero paid budget key', { DAILY_PAID_BUDGET_USD: '1.00' }],
		['suspicious provider credential key', { GROQ_API_KEY: 'secret-value-that-must-not-leak' }],
		['suspicious live endpoint key', { LIVE_PROVIDER_ENDPOINT: 'https://example.invalid' }],
	]) {
		const inspected = inspectBudgetGuardEnv({ ...baseServerEnv, ...overrides });
		const errorText = inspected.mode === 'invalid' ? inspected.errors.join(' ') : '';
		check(
			`budget guard env fails closed: ${label}`,
			inspected.mode === 'invalid' && !errorText.includes('secret-value-that-must-not-leak'),
			inspected,
		);
	}
	const zeroPaidEnv = inspectBudgetGuardEnv({
		...baseServerEnv,
		PROVIDER_MODE: 'mock',
		PAID_EXECUTION_ENABLED: '0',
		DAILY_PAID_BUDGET_USD: '0.00',
		MONTHLY_PAID_BUDGET_MICRO_USD: '0',
	});
	check('explicit mock mode, disabled paid execution and zero paid budgets are accepted', zeroPaidEnv.mode === 'test', zeroPaidEnv);
	check(
		'validateBudgetGuardEnv requires active isolated test profile',
		validateBudgetGuardEnv(baseServerEnv).ok === true &&
			validateBudgetGuardEnv({}).ok === false &&
			validateBudgetGuardEnv({ ...baseServerEnv, BUDGET_EMERGENCY_STOP: 'bad' }).ok === false,
	);
	check(
		'preview env validation requires budget flag and strict provider-circuit/Turnstile settings',
		validateBudgetGuardPreviewEnv({ ...baseServerEnv, BUDGET_GUARD_TEST: '1' }).ok === true &&
			validateBudgetGuardPreviewEnv({ ...baseServerEnv, BUDGET_GUARD_TEST: '0' }).ok === false &&
			validateBudgetGuardPreviewEnv({ ...baseServerEnv, BUDGET_EMERGENCY_STOP: '1' }).ok === true &&
			validateBudgetGuardPreviewEnv({ ...baseServerEnv, TURNSTILE_SECRET: 'bad' }).ok === false,
	);

	section('extended limiter windows, exact audio caps, retention and UTC rollover');
	check(
		'admission denial allowlist keeps legacy order and adds extended reasons',
		JSON.stringify(ADMISSION_DENIAL_REASONS) ===
			JSON.stringify([
				'site_day',
				'client_day',
				'site_minute',
				'client_minute',
				'starts_24h',
				'audio_day',
				'audio_hour',
				'audio_24h',
			]),
		ADMISSION_DENIAL_REASONS,
	);
	{
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE demo_admissions (client TEXT NOT NULL, at_ms INTEGER NOT NULL)');
		db.prepare('INSERT INTO demo_admissions (client, at_ms) VALUES (?, ?)').run('legacy', TEST_NOW - 1000);
		db.prepare('INSERT INTO demo_admissions (client, at_ms) VALUES (?, ?)').run('legacy-expired', TEST_NOW - DAY);
		const core = createLimiter({ db });
		const columns = db.prepare('PRAGMA table_info(demo_admissions)').all().map((row) => row.name);
		const decision = core.limiter.admit('local-demo', 60);
		const rows = db.prepare('SELECT client, at_ms, reserved_seconds FROM demo_admissions').all();
		check(
			'extended limiter lazily adds reserved_seconds with zero default to legacy rows',
			JSON.stringify(columns) === JSON.stringify(['client', 'at_ms', 'reserved_seconds']) &&
				decision.allowed === true &&
				rows.length === 2 &&
				rows.find((row) => row.client === 'legacy')?.reserved_seconds === 0 &&
				rows.some((row) => row.client === 'local-demo' && row.reserved_seconds === 60),
			{ columns, decision, rows },
		);
		core.close();
	}
	{
		const core = createLimiter();
		const first = core.limiter.admit('local-demo', 60);
		core.at(TEST_NOW + 1);
		const second = core.limiter.admit('local-demo', 60);
		core.at(TEST_NOW + 2);
		const third = core.limiter.admit('local-demo', 60);
		const rows = core.db.prepare('SELECT reserved_seconds FROM demo_admissions').all();
		check(
			'budget limiter records 60 simulated seconds and denies third same-minute client start',
			first.allowed &&
				second.allowed &&
				!third.allowed &&
				third.reason === 'client_minute' &&
				third.retryAfter === 60 &&
				rows.length === 2 &&
				rows.every((row) => row.reserved_seconds === 60),
			{ first, second, third, rows },
		);
		core.close();
	}
	{
		const core = createLimiter({
			config: {
				minute: 100,
				daily: 100,
				site: 100,
				siteMinute: 8,
				starts24h: 100,
				audioHourSeconds: 100000,
				audioDaySeconds: 100000,
				audio24hSeconds: 100000,
				reservationSeconds: 60,
			},
		});
		let allAllowed = true;
		for (let index = 0; index < 8; index += 1) {
			if (!core.limiter.admit(`site-client-${index}`, 60).allowed) allAllowed = false;
		}
		const ninth = core.limiter.admit('site-client-8', 60);
		const count = Number(core.db.prepare('SELECT COUNT(*) AS total FROM demo_admissions').get().total);
		check(
			'site-minute guard allows eight rolling starts then denies the ninth with Retry-After',
			allAllowed && !ninth.allowed && ninth.reason === 'site_minute' && ninth.retryAfter === 60 && count === 8,
			{ ninth, count },
		);
		core.close();
	}
	{
		const core = createLimiter({
			config: {
				minute: 100,
				daily: 100,
				site: 100,
				starts24h: 90,
				audioHourSeconds: 100000,
				audioDaySeconds: 100000,
				audio24hSeconds: 100000,
				reservationSeconds: 60,
			},
		});
		for (let index = 1; index <= 90; index += 1) {
			seedAdmission(core.db, `seed-24h-${index}`, TEST_NOW - index * 61_000, 0);
		}
		const denied = core.limiter.admit('fresh-24h', 60);
		check(
			'rolling 24-hour start guard denies after 90 starts and waits for oldest expiry',
			!denied.allowed && denied.reason === 'starts_24h' && denied.retryAfter === 80910,
			denied,
		);
		core.close();
	}
	{
		const core = createLimiter({
			config: {
				...BUDGET_GUARD_POLICY,
				minute: 100,
				daily: 100,
				site: 100,
			},
		});
		for (let index = 0; index < 27; index += 1) {
			seedAdmission(core.db, `audio-hour-${index}`, TEST_NOW - 54_000 + index * 2000, 60);
		}
		const denied = core.limiter.admit('fresh-audio-hour', 60);
		check(
			'standard 1,620-second rolling-hour cap denies 28th reservation and selects longest audio_hour wait',
			!denied.allowed && denied.reason === 'audio_hour' && denied.retryAfter === 3546,
			denied,
		);
		core.close();
	}
	{
		const core = createLimiter({
			config: {
				minute: 100,
				daily: 100,
				site: 100,
				starts24h: 100,
				audioHourSeconds: 100000,
				audioDaySeconds: 120,
				audio24hSeconds: 100000,
				reservationSeconds: 60,
			},
		});
		seedAdmission(core.db, 'audio-day-a', TEST_NOW - 2 * HOUR, 60);
		seedAdmission(core.db, 'audio-day-b', TEST_NOW - HOUR, 60);
		const denied = core.limiter.admit('fresh-audio-day', 60);
		check(
			'UTC-day audio guard denies beyond configured cap and resets at UTC midnight',
			!denied.allowed && denied.reason === 'audio_day' && denied.retryAfter === 43200,
			denied,
		);
		core.close();
	}
	{
		const core = createLimiter({
			config: {
				minute: 100,
				daily: 100,
				site: 100,
				starts24h: 100,
				audioHourSeconds: 100000,
				audioDaySeconds: 100000,
				audio24hSeconds: 120,
				reservationSeconds: 60,
			},
		});
		seedAdmission(core.db, 'audio-24h-a', TEST_NOW - 2 * HOUR, 60);
		seedAdmission(core.db, 'audio-24h-b', TEST_NOW - HOUR, 60);
		const denied = core.limiter.admit('fresh-audio-24h', 60);
		check(
			'rolling 24-hour audio guard denies beyond configured cap with oldest-expiry wait',
			!denied.allowed && denied.reason === 'audio_24h' && denied.retryAfter === 79200,
			denied,
		);
		core.close();
	}
	{
		const core = createLimiter({
			config: {
				minute: 100,
				daily: 100,
				site: 100,
				audioHourSeconds: 100000,
				audioDaySeconds: 100000,
				audio24hSeconds: 100000,
				reservationSeconds: 60,
			},
		});
		seedAdmission(core.db, 'expired-exact', TEST_NOW - DAY, 60);
		seedAdmission(core.db, 'expired-older', TEST_NOW - DAY - 1, 60);
		seedAdmission(core.db, 'retained-younger', TEST_NOW - DAY + 1000, 60);
		core.limiter.admit('fresh-retention', 60);
		const rows = core.db.prepare('SELECT client, reserved_seconds FROM demo_admissions ORDER BY at_ms').all();
		check(
			'extended retention prunes rows at or beyond 24 hours but keeps younger rolling rows',
			rows.some((row) => row.client === 'retained-younger') &&
				!rows.some((row) => row.client === 'expired-exact') &&
				!rows.some((row) => row.client === 'expired-older') &&
				rows.length === 2,
			rows,
		);
		core.close();
	}
	{
		const midnight = Date.UTC(2026, 0, 2, 0, 0, 10);
		const previousDay = Date.UTC(2026, 0, 1, 23, 30, 0);
		const core = createLimiter({
			config: {
				minute: 100,
				daily: 100,
				site: 100,
				starts24h: 100,
				audioHourSeconds: 100000,
				audioDaySeconds: 100000,
				audio24hSeconds: 100000,
				reservationSeconds: 60,
			},
			now: midnight,
		});
		for (let index = 0; index < 90; index += 1) {
			seedAdmission(core.db, `yesterday-${index}`, previousDay + index * 1000, 0);
		}
		const decision = core.limiter.admit('local-demo', 0);
		const previousRows = Number(
			core.db.prepare('SELECT COUNT(*) AS total FROM demo_admissions WHERE at_ms < ?').get(Date.UTC(2026, 0, 2)).total,
		);
		check(
			'UTC midnight resets daily site counters while retaining rolling 24-hour rows',
			decision.allowed === true && previousRows === 90 && core.limiter.admit('second-client', 0).allowed === true,
			{ decision, previousRows },
		);
		core.close();
	}
	{
		const response = blocked({ allowed: false, reason: 'audio_hour', retryAfter: 42 });
		const body = await response.json();
		check(
			'blocked helper keeps stable no-store reason and integer Retry-After',
			response.status === 429 &&
				body.error === 'audio_hour' &&
				response.headers.get('retry-after') === '42' &&
				response.headers.get('cache-control') === 'no-store',
			{ status: response.status, body },
		);
	}

	section('budget guard state, denial counters and circuit admission integration');
	check(
		'budget denial allowlist combines admission reasons with emergency, verification and provider reasons',
		BUDGET_DENIAL_REASONS.length === 14 &&
			[...ADMISSION_DENIAL_REASONS].every((reason) => BUDGET_DENIAL_REASONS.includes(reason)) &&
			['emergency_stop', 'verification_token_invalid', 'verification_failed', 'verification_unavailable', 'provider_unavailable', 'provider_configuration_error'].every((reason) => BUDGET_DENIAL_REASONS.includes(reason)),
		BUDGET_DENIAL_REASONS,
	);
	{
		const core = createGuardedCore();
		const first = core.circuit.reserveAttempt('local-demo');
		const firstRow = core.admissions()[0];
		const firstState = core.budgetState();
		check(
			'guarded reservation persists budget state in the same transaction and reserves 60 seconds once',
			first.status === 'admitted' &&
				core.transactions() === 1 &&
				firstRow.reserved_seconds === 60 &&
				core.budgetState().emergency_stop === 0 &&
				firstState.updated_at_ms === TEST_NOW &&
				core.attempts().length === 1 &&
				core.denialTotal() === 0,
			{ first, firstRow, firstState, transactions: core.transactions() },
		);
		const report = core.circuit.reportAttempt({
			attemptId: first.attemptId,
			generation: first.generation,
			outcome: { status: 'success' },
		});
		check(
			'guarded provider success reports normally with zero mock spend',
			report.applied === true &&
				report.state === 'closed' &&
				core.attempts()[0].outcome === 'success' &&
				BUDGET_GUARD_POLICY.dailyPaidBudgetMicroUsd === 0,
			report,
		);
		core.close();
	}
	{
		const core = createGuardedCore();
		const stopped = core.circuit.reserveAttempt('local-demo', { emergencyStop: true });
		const state = core.budgetState();
		const denial = core.denial('emergency_stop');
		check(
			'emergency stop rejects before admission, persists state, adds no rows and records denial in a separate transaction',
			stopped.status === 'emergency_stop' &&
				state.emergency_stop === 1 &&
				state.updated_at_ms === TEST_NOW &&
				core.admissions().length === 0 &&
				core.attempts().length === 0 &&
				denial?.count === 1 &&
				core.transactions() === 2,
			{ stopped, state, denial, transactions: core.transactions() },
		);
		const reopenedGuard = createBudgetGuardCore(core.store, () => TEST_NOW + 1000);
		check(
			'persisted emergency stop is still active when budget guard is reconstructed',
			reopenedGuard.prepareInTransaction(TEST_NOW + 1000, true) === 'emergency_stop' &&
				core.budgetState().emergency_stop === 1,
			core.budgetState(),
		);
		core.at(TEST_NOW + 2000);
		const cleared = core.circuit.reserveAttempt('local-demo', { emergencyStop: false });
		check(
			'clearing emergency stop persists inactive state on the next admitted reservation',
			cleared.status === 'admitted' &&
				core.budgetState().emergency_stop === 0 &&
				core.budgetState().updated_at_ms === TEST_NOW + 2000 &&
				core.admissions()[0].reserved_seconds === 60,
			{ cleared, state: core.budgetState() },
		);
		core.close();
	}
	{
		const core = createGuardedCore();
		const first = core.circuit.reserveAttempt('local-demo');
		const second = core.circuit.reserveAttempt('local-demo');
		core.at(TEST_NOW + 1000);
		const third = core.circuit.reserveAttempt('local-demo');
		const denial = core.denial('client_minute');
		check(
			'extended quota denial records denial once without consuming an admission or attempt row',
			first.status === 'admitted' &&
				second.status === 'admitted' &&
				third.status === 'limited' &&
				third.reason === 'client_minute' &&
				core.admissions().length === 2 &&
				core.attempts().length === 2 &&
				denial?.count === 1 &&
				core.budgetState().updated_at_ms === TEST_NOW + 1000,
			{ third, denial, state: core.budgetState() },
		);
		core.close();
	}
	{
		const core = createGuardedCore();
		for (const client of ['fail-a', 'fail-b', 'fail-c']) {
			reserveAndReport(core, client, { status: 'transient', reason: 'timeout' });
		}
		seedAdmission(core.db, 'blocked-probe', TEST_NOW + 29_000, 0);
		seedAdmission(core.db, 'blocked-probe', TEST_NOW + 29_500, 0);
		core.at(TEST_NOW + 30_000);
		const denied = core.circuit.reserveAttempt('blocked-probe');
		const stateAfterDenial = core.circuitState();
		const denial = core.denial('client_minute');
		check(
			'locally limited client cannot receive a half-open probe lease or extra rows',
			denied.status === 'limited' &&
				denied.reason === 'client_minute' &&
				stateAfterDenial.state === 'open' &&
				stateAfterDenial.probe_attempt_id === null &&
				stateAfterDenial.probe_lease_until_ms === null &&
				core.attempts().length === 3 &&
				denial?.count === 1,
			{ denied, stateAfterDenial, denial },
		);
		const probe = core.circuit.reserveAttempt('eligible-probe');
		const leaseState = core.circuitState();
		check(
			'eligible client still receives the recovery probe after guarded local denial',
			probe.status === 'admitted' &&
				leaseState.probe_attempt_id === probe.attemptId &&
				leaseState.generation === 3,
			{ probe, leaseState },
		);
		core.close();
	}
	{
		const core = createGuardedCore();
		const configAttempt = core.circuit.reserveAttempt('config-client');
		core.circuit.reportAttempt({
			attemptId: configAttempt.attemptId,
			generation: configAttempt.generation,
			outcome: { status: 'configuration_error' },
		});
		core.at(TEST_NOW + 1000);
		const stopped = core.circuit.reserveAttempt('config-client', { emergencyStop: true });
		check(
			'emergency stop check and persistence precede provider configuration lock',
			stopped.status === 'emergency_stop' &&
				core.circuitState().state === 'configuration_error' &&
				core.budgetState().emergency_stop === 1 &&
				core.denial('emergency_stop')?.count === 1,
			{ stopped, circuit: core.circuitState(), budget: core.budgetState() },
		);
		core.at(TEST_NOW + 2000);
		const configBlocked = core.circuit.reserveAttempt('config-client', { emergencyStop: false });
		check(
			'after stop clears, configuration lock still blocks without new admission or attempt',
			configBlocked.status === 'provider_configuration_error' &&
				core.budgetState().emergency_stop === 0 &&
				core.admissions().length === 1 &&
				core.attempts().length === 1 &&
				core.denial('provider_configuration_error')?.count === 1,
			{ configBlocked, state: core.circuitState(), budget: core.budgetState() },
		);
		core.close();
	}
	{
		const db = new DatabaseSync(':memory:');
		const store = createNodeStore(db);
		const guard = createBudgetGuardCore(store, () => TEST_NOW);
		db.prepare(
			'INSERT INTO budget_denial_counters (reason, utc_day, count, updated_at_ms) VALUES (?, ?, ?, ?)',
		).run('client_minute', utcDayFromMs(TEST_NOW), 1_000_000, TEST_NOW);
		const capped = guard.recordDenial('client_minute');
		db.prepare(
			'INSERT INTO budget_denial_counters (reason, utc_day, count, updated_at_ms) VALUES (?, ?, ?, ?)',
		).run('client_day', '2025-12-31', 5, TEST_NOW);
		const rolled = guard.recordDenial('client_day');
		let rejected = false;
		try {
			guard.recordDenial('not_allowed');
		} catch {
			rejected = true;
		}
		check(
			'denial counters are bounded, reset on UTC day rollover and reject unknown reasons',
			capped.count === 1_000_000 &&
				rolled.count === 1 &&
				rolled.utcDay === '2026-01-01' &&
				rejected &&
				db.prepare("SELECT COUNT(*) AS total FROM budget_denial_counters WHERE reason = 'not_allowed'").get().total === 0,
			{ capped, rolled, rejected },
		);
		db.close();
	}

	section('provider adapter branding and Pages budget flow');
	check(
		'default and custom mock adapters carry the internal brand while plain adapters are rejected',
		isMockProviderAdapter(mockProviderAdapter) &&
			isMockProviderAdapter(createMockProviderAdapter()) &&
			!isMockProviderAdapter({ execute: async () => ({ status: 'canceled' }) }) &&
			!isMockProviderAdapter(null) &&
			typeof MOCK_PROVIDER_ADAPTER_BRAND === 'symbol',
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core);
			const env = makeServerEnv(stub);
			const response = await onRequest({
				request: makeRequest(),
				env,
				providerAdapter: mockProviderAdapter,
			});
			const body = await response.json();
			check(
				'budget success verifies Turnstile once, reserves once, reports once and returns exact fixture',
				response.status === 200 &&
					JSON.stringify(body) === JSON.stringify(MOCK_TRANSLATION_FIXTURE) &&
					response.headers.get('cache-control') === 'no-store' &&
					fetchCalls.length === 1 &&
					calls.reserve.length === 1 &&
					calls.reserve[0].client === 'local-demo' &&
					calls.reserve[0].options.emergencyStop === false &&
					calls.report.length === 1 &&
					calls.denial.length === 0 &&
					calls.oldAdmit === 0 &&
					calls.oldRecord === 0 &&
					core.admissions().length === 1 &&
					core.admissions()[0].reserved_seconds === 60 &&
					core.attempts().length === 1 &&
					core.attempts()[0].outcome === 'success',
				{ status: response.status, fetch: fetchCalls.length, calls, admissions: core.admissions(), attempts: core.attempts() },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core);
			const env = makeServerEnv(stub, { BUDGET_EMERGENCY_STOP: '1' });
			let adapterCalls = 0;
			const brandedSpy = createMockProviderAdapter(() => {
				adapterCalls += 1;
				return { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } };
			});
			const response = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			const body = await response.json();
			const denial = core.denial('emergency_stop');
			check(
				'budget emergency stop verifies then returns stable 503 emergency_stop without dispatch or reservation rows',
				response.status === 503 &&
					body.error === 'emergency_stop' &&
					response.headers.get('cache-control') === 'no-store' &&
					response.headers.get('x-content-type-options') === 'nosniff' &&
					fetchCalls.length === 1 &&
					calls.reserve.length === 1 &&
					calls.reserve[0].options.emergencyStop === true &&
					calls.report.length === 0 &&
					calls.denial.length === 0 &&
					adapterCalls === 0 &&
					core.admissions().length === 0 &&
					core.attempts().length === 0 &&
					denial?.count === 1 &&
					core.budgetState().emergency_stop === 1,
				{ status: response.status, body, calls, adapterCalls, denial },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core);
			const env = makeServerEnv(stub);
			let adapterCalls = 0;
			const brandedSpy = createMockProviderAdapter(() => {
				adapterCalls += 1;
				return { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } };
			});
			const first = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			await first.text();
			const second = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			await second.text();
			const third = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			const thirdBody = await third.json();
			const retry = third.headers.get('retry-after');
			const fourth = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			const fourthBody = await fourth.json();
			const denial = core.denial('client_minute');
			check(
				'budget quota denial returns stable 429 with fresh verification and no extra dispatch',
				first.status === 200 &&
					second.status === 200 &&
					third.status === 429 &&
					thirdBody.error === 'client_minute' &&
					retry === '60' &&
					third.headers.get('cache-control') === 'no-store' &&
					fourth.status === 429 &&
					fourthBody.error === 'client_minute' &&
					fetchCalls.length === 4 &&
					calls.reserve.length === 4 &&
					calls.report.length === 2 &&
					adapterCalls === 2 &&
					core.admissions().length === 2 &&
					denial?.count === 2,
				{ statuses: [first.status, second.status, third.status, fourth.status], thirdBody, fourthBody, retry, fetch: fetchCalls.length, calls, adapterCalls, denial },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: false, 'error-codes': ['invalid-input-response'] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core, {
				denialOverride: async () => {
					throw new Error('denial store unavailable');
				},
			});
			const env = makeServerEnv(stub);
			let adapterCalls = 0;
			const brandedSpy = createMockProviderAdapter(() => {
				adapterCalls += 1;
				return { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } };
			});
			const response = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			const body = await response.json();
			check(
				'failed verification makes no reservation or dispatch and best-effort denial failure preserves original error',
				response.status === 403 &&
					body.error === 'verification_failed' &&
					response.headers.get('cache-control') === 'no-store' &&
					fetchCalls.length === 1 &&
					calls.reserve.length === 0 &&
					calls.report.length === 0 &&
					calls.denial.length === 1 &&
					calls.denial[0] === 'verification_failed' &&
					adapterCalls === 0 &&
					core.admissions().length === 0 &&
					core.attempts().length === 0,
				{ status: response.status, body, calls, adapterCalls },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core);
			const env = makeServerEnv(stub);
			let adapterCalls = 0;
			const unbrandedAdapter = {
				async execute() {
					adapterCalls += 1;
					return { status: 'canceled' };
				},
			};
			const response = await onRequest({ request: makeRequest(), env, providerAdapter: unbrandedAdapter });
			const body = await response.json();
			const missingToken = await onRequest({
				request: makeRequest({ headers: { 'X-Turnstile-Token': undefined } }),
				env,
				providerAdapter: mockProviderAdapter,
			});
			const missingBody = await missingToken.json();
			check(
				'injected unbranded adapter fails closed before verification or reservation',
				response.status === 503 &&
					body.error === 'budget_guard_unavailable' &&
					response.headers.get('cache-control') === 'no-store' &&
					fetchCalls.length === 0 &&
					calls.reserve.length === 0 &&
					adapterCalls === 0,
				{ status: response.status, body, fetch: fetchCalls.length, calls, adapterCalls },
			);
			check(
				'missing token records verification_token_invalid without reservation and still requires a fresh token',
				missingToken.status === 400 &&
					missingBody.error === 'verification_token_invalid' &&
					calls.denial.length === 1 &&
					calls.denial[0] === 'verification_token_invalid' &&
					calls.reserve.length === 0 &&
					fetchCalls.length === 0,
				{ status: missingToken.status, body: missingBody, calls, fetch: fetchCalls.length },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const complete = makeBudgetStub(core);
			const missingReport = {
				reserveBudgetAttempt: complete.stub.reserveBudgetAttempt,
				reportProviderAttempt: undefined,
				recordBudgetDenial: complete.stub.recordBudgetDenial,
			};
			const response = await onRequest({
				request: makeRequest(),
				env: makeServerEnv(missingReport),
				providerAdapter: mockProviderAdapter,
			});
			const body = await response.json();
			const malformedStub = makeBudgetStub(core, {
				reserveOverride: async () => ({ status: 'admitted' }),
			});
			const malformed = await onRequest({
				request: makeRequest(),
				env: makeServerEnv(malformedStub.stub),
				providerAdapter: mockProviderAdapter,
			});
			const malformedBody = await malformed.json();
			check(
				'budget flow rejects missing telemetry methods before verification and malformed reservation before dispatch',
				response.status === 503 &&
					body.error === 'usage_unavailable' &&
					fetchCalls.length === 1 &&
					malformed.status === 503 &&
					malformedBody.error === 'usage_unavailable' &&
					malformedStub.calls.reserve.length === 1 &&
					malformedStub.calls.report.length === 0 &&
					malformedStub.calls.denial.length === 0 &&
					core.admissions().length === 0 &&
					core.attempts().length === 0,
				{ status: response.status, body, malformedStatus: malformed.status, malformedBody, fetch: fetchCalls.length, malformedCalls: malformedStub.calls },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core);
			const env = makeServerEnv(stub, { BUDGET_EMERGENCY_STOP: 'true' });
			let adapterCalls = 0;
			const brandedSpy = createMockProviderAdapter(() => {
				adapterCalls += 1;
				return { status: 200, body: { ...MOCK_TRANSLATION_FIXTURE } };
			});
			const response = await onRequest({ request: makeRequest(), env, providerAdapter: brandedSpy });
			const body = await response.json();
			check(
				'invalid budget env value returns stable 503 before verification or dispatch',
				response.status === 503 &&
					body.error === 'budget_guard_unavailable' &&
					response.headers.get('cache-control') === 'no-store' &&
					fetchCalls.length === 0 &&
					calls.reserve.length === 0 &&
					adapterCalls === 0,
				{ status: response.status, body, fetch: fetchCalls.length, calls, adapterCalls },
			);
			core.close();
		},
	);
	await withTurnstileFetch(
		() => makeJsonResponse({ success: true, 'error-codes': [] }),
		async (fetchCalls) => {
			const core = createGuardedCore();
			const { stub, calls } = makeBudgetStub(core);
			const env = makeServerEnv(stub);
			let adapterCalls = 0;
			const brandedFailure = createMockProviderAdapter(() => {
				adapterCalls += 1;
				throw new Error('simulated transport failure');
			});
			const response = await onRequest({
				request: makeRequest(),
				env,
				providerAdapter: brandedFailure,
			});
			const body = await response.json();
			check(
				'ambiguous provider dispatch consumes one reservation, reports network failure once and never retries automatically',
				response.status === 503 &&
					body.error === 'provider_unavailable' &&
					fetchCalls.length === 1 &&
					calls.reserve.length === 1 &&
					calls.report.length === 1 &&
					calls.report[0].outcome.status === 'transient' &&
					calls.report[0].outcome.reason === 'network' &&
					adapterCalls === 1 &&
					core.admissions().length === 1 &&
					core.admissions()[0].reserved_seconds === 60 &&
					core.attempts().length === 1 &&
					core.attempts()[0].outcome === 'network' &&
					core.circuitState().failure_count === 1,
				{ status: response.status, body, fetch: fetchCalls.length, calls, adapterCalls, attempts: core.attempts(), state: core.circuitState() },
			);
			core.close();
		},
	);

	section('read-only report, 90-admission simulation and persistence');
	const absentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-guard-absent-'));
	const absentReport = collectUsageReport({
		stateRoot: absentRoot,
		workerName: 'missing-budget-worker',
		now: TEST_NOW,
	});
	const absentText = formatUsageReport(absentReport);
	check(
		'absent state reports unavailable and null observations rather than false or zero usage',
		absentReport.source.databaseFound === false &&
			absentReport.emergencyStop === null &&
			absentReport.provider.circuitState === null &&
			absentReport.admissions.available === false &&
			absentReport.admissions.siteToday === null &&
			absentReport.windows.available === false &&
			absentReport.attempts.total === null &&
			absentReport.denials.available === false &&
			absentReport.denials.total === null &&
			absentReport.limits.every((limit) => limit.used === null && limit.remaining === null) &&
			absentReport.spend.actualMockSpendUsd === '$0.00' &&
			absentText.includes('Emergency stop: unavailable') &&
			!absentText.includes('NaN') &&
			!absentText.includes('undefined'),
		absentReport,
	);
	fs.rmSync(absentRoot, { recursive: true, force: true });

	const simulationRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-guard-report-'));
	const workerName = 'budget-guard-simulation-worker';
	const doDir = path.join(simulationRoot, 'v3', 'do', `${workerName}-LimitedUsageCounter`);
	fs.mkdirSync(doDir, { recursive: true });
	const dbFile = path.join(doDir, 'simulation.sqlite');
	const db = new DatabaseSync(dbFile);
	const simCore = createGuardedCore({ db });
	const simulationDayStart = Date.UTC(2026, 0, 1);
	let simulationOk = true;
	let lastAt = simulationDayStart;
	for (let index = 0; index < 90; index += 1) {
		const at = simulationDayStart + 1000 + index * 960_000;
		lastAt = at;
		simCore.at(at);
		const client = index < 5 ? 'local-demo' : `budget-sim-${index}`;
		const reservation = simCore.circuit.reserveAttempt(client);
		if (reservation.status !== 'admitted') {
			simulationOk = false;
			check(`simulation admission ${index} expected admitted`, false, reservation);
			break;
		}
		simCore.at(at + 500);
		const reportResult = simCore.circuit.reportAttempt({
			attemptId: reservation.attemptId,
			generation: reservation.generation,
			outcome: { status: 'success' },
		});
		if (reportResult.applied !== true) {
			simulationOk = false;
			check(`simulation success report ${index} expected applied`, false, reportResult);
			break;
		}
	}
	const simRows = simCore.admissions();
	const reservedSum = simRows.reduce((sum, row) => sum + row.reserved_seconds, 0);
	const simAttempts = simCore.attempts();
	const simGuardState = simCore.budgetState();
	check(
		'90 simulated one-minute admissions reserve 5,400 seconds with 90 success reports and zero failures',
		simulationOk === true &&
			simRows.length === 90 &&
			reservedSum === 5400 &&
			simAttempts.length === 90 &&
			simAttempts.every((row) => row.outcome === 'success') &&
			simGuardState.emergency_stop === 0,
		{ simulationOk, rows: simRows.length, reservedSum, attempts: simAttempts.length, state: simGuardState },
	);
	simCore.close();

	const reportAt = lastAt + 1000;
	const report = collectUsageReport({ stateRoot: simulationRoot, workerName, now: reportAt });
	const reportText = formatUsageReport(report);
	check(
		'report identifies profile, UTC day/month and rollover boundaries',
		report.profile === 'budget-guard-test' &&
			report.utcDay === '2026-01-01' &&
			report.utcMonth === '2026-01' &&
			report.rollover.nextUtcDayAt === '2026-01-02T00:00:00.000Z' &&
			report.rollover.nextUtcMonthAt === '2026-02-01T00:00:00.000Z' &&
			report.generatedAt === new Date(reportAt).toISOString(),
		{ profile: report.profile, rollover: report.rollover, generatedAt: report.generatedAt },
	);
	check(
		'report shows mock provider mode, paid ceilings at $0.00, inactive stop and closed circuit',
		report.configured.providerMode === 'mock' &&
			report.configured.paidExecutionEnabled === false &&
			report.provider.mode === 'mock' &&
			report.provider.circuitState === 'closed' &&
			report.provider.generation === 1 &&
			report.provider.failureCount === 0 &&
			report.provider.probeActive === false &&
			report.provider.retryAfterSeconds === null &&
			report.emergencyStop === false &&
			report.emergencyStopUpdatedAt === new Date(lastAt).toISOString() &&
			report.spend.actualMockSpendMicroUsd === 0 &&
			report.spend.actualMockSpendUsd === '$0.00' &&
			report.spend.dailyPaidCeilingMicroUsd === 0 &&
			report.spend.dailyPaidCeilingUsd === '$0.00' &&
			report.spend.monthlyPaidCeilingMicroUsd === 0 &&
			report.spend.monthlyPaidCeilingUsd === '$0.00',
		{
			provider: report.provider,
			emergency: [report.emergencyStop, report.emergencyStopUpdatedAt],
			spend: report.spend,
		},
	);
	check(
		'report derives shared and per-client daily admissions and remaining allowances',
		report.admissions.available === true &&
			report.admissions.siteToday === 90 &&
			report.admissions.clientToday === 5 &&
			report.admissions.siteRemaining === 0 &&
			report.admissions.clientRemaining === 0 &&
			report.admissions.audioDaySeconds === 5400,
		report.admissions,
	);
	check(
		'report derives rolling minute, 24-hour starts and reserved audio windows',
		report.windows.available === true &&
			report.windows.reservedAvailable === true &&
			report.windows.clientMinute === 0 &&
			report.windows.siteMinute === 1 &&
			report.windows.starts24h === 90 &&
			report.windows.audioHourSeconds === 240 &&
			report.windows.audio24hSeconds === 5400,
		report.windows,
	);
	check(
		'report computes hypothetical paid equivalent and $0.00 actual mock spend',
		report.spend.hypotheticalPaidEquivalentMicroUsd === 166500 &&
			report.spend.hypotheticalPaidEquivalentUsd === '$0.1665' &&
			report.spend.hypotheticalPaidEquivalent24hMicroUsd === 166500 &&
			report.spend.hypotheticalPaidEquivalent24hUsd === '$0.1665' &&
			report.spend.actualMockSpendMicroUsd === 0,
		report.spend,
	);
	check(
		'report summarizes completed attempts, mean latency and zero unresolved work',
		report.attempts.available === true &&
			report.attempts.total === 90 &&
			report.attempts.successes === 90 &&
			report.attempts.failures === 0 &&
			report.attempts.throttled === 0 &&
			report.attempts.canceled === 0 &&
			report.attempts.unresolved === 0 &&
			report.attempts.meanCompletedLatencyMs === 500,
		report.attempts,
	);
	check(
		'report shows an observed empty denial table as zero totals',
		report.denials.available === true &&
			report.denials.total === 0 &&
			JSON.stringify(report.denials.counts) === '{}' &&
			JSON.stringify(report.denials.byCategory) ===
				JSON.stringify({ quota: 0, emergencyStop: 0, verification: 0, provider: 0, other: 0 }),
		report.denials,
	);
	const limitByKey = Object.fromEntries(report.limits.map((limit) => [limit.key, limit]));
	check(
		'report emits every configured limit with used, limit and remaining values',
		limitByKey.client_minute.used === 0 &&
			limitByKey.client_minute.limit === 2 &&
			limitByKey.site_minute.used === 1 &&
			limitByKey.site_minute.limit === 8 &&
			limitByKey.client_day.used === 5 &&
			limitByKey.client_day.limit === 5 &&
			limitByKey.site_day.used === 90 &&
			limitByKey.site_day.limit === 90 &&
			limitByKey.starts_24h.used === 90 &&
			limitByKey.starts_24h.limit === 90 &&
			limitByKey.audio_hour.used === 240 &&
			limitByKey.audio_hour.limit === 1620 &&
			limitByKey.audio_day.used === 5400 &&
			limitByKey.audio_day.limit === 5400 &&
			limitByKey.audio_24h.used === 5400 &&
			limitByKey.audio_24h.limit === 5400,
		report.limits,
	);
	check(
		'report raises capacity warnings including capacity_reached for every saturated limit',
		report.warnings.length > 0 &&
			['client_day', 'site_day', 'starts_24h', 'audio_day', 'audio_24h'].every((key) =>
				report.warnings.some((warning) => warning.code === 'capacity_reached' && warning.limit === key),
			) &&
			report.warnings.some((warning) => warning.code === 'capacity_50' && warning.limit === 'site_day') &&
			!report.warnings.some((warning) => warning.limit === 'audio_hour'),
		report.warnings,
	);
	check(
		'human report is readable, redacted and free of placeholders or local paths',
		reportText.includes('Budget guard usage report (budget-guard-test)') &&
			reportText.includes('Emergency stop: inactive') &&
			reportText.includes('Actual mock provider spend: $0.00') &&
			reportText.includes('$0.1665') &&
			reportText.includes('capacity_reached: site_day at 100%') &&
			!reportText.includes('undefined') &&
			!reportText.includes('NaN') &&
			!reportText.includes(simulationRoot) &&
			!reportText.includes(TEST_SECRET) &&
			!JSON.stringify(report).includes(simulationRoot),
		reportText,
	);

	const reopenedDb = new DatabaseSync(dbFile);
	const reopened = createGuardedCore({ db: reopenedDb, now: lastAt + 1000 });
	const overflow = reopened.circuit.reserveAttempt('overflow-client');
	const overflowDenial = reopened.denial('starts_24h');
	const overflowAttempts = reopened.attempts().length;
	const overflowAdmissions = reopened.admissions().length;
	const reopenedStop = reopened.budgetState();
	check(
		'after reopening persisted state, request 91 is denied with no new reservation rows and records quota denial',
		overflow.status === 'limited' &&
			overflow.reason === 'starts_24h' &&
			overflow.retryAfter === 959 &&
			overflowAttempts === 90 &&
			overflowAdmissions === 90 &&
			overflowDenial?.count === 1 &&
			reopenedStop.emergency_stop === 0,
		{ overflow, overflowAttempts, overflowAdmissions, overflowDenial, reopenedStop },
	);
	reopened.close();
	const afterDenialReport = collectUsageReport({
		stateRoot: simulationRoot,
		workerName,
		now: lastAt + 1000,
	});
	check(
		'report exposes persisted quota denial counters by reason and category without changing admissions',
		afterDenialReport.denials.available === true &&
			afterDenialReport.denials.total === 1 &&
			afterDenialReport.denials.counts.starts_24h === 1 &&
			afterDenialReport.denials.byCategory.quota === 1 &&
			afterDenialReport.denials.byCategory.emergencyStop === 0 &&
			afterDenialReport.admissions.siteToday === 90 &&
			afterDenialReport.attempts.total === 90,
		afterDenialReport.denials,
	);
	fs.rmSync(simulationRoot, { recursive: true, force: true });

	console.log(`\n${results.checks.length - results.failures.length}/${results.checks.length} budget guard checks passed`);
	if (results.failures.length) {
		console.log(JSON.stringify(results.failures.slice(0, 20), null, 2));
		process.exitCode = 1;
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
