import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
	BUDGET_GUARD_POLICY,
	BUDGET_GUARD_PROFILE,
	amountMicroUsdForReservedSeconds,
	formatMicroUsdAsUsd,
} from '../workers/limited/src/budgetPolicy.ts';
import { ADMISSION_DENIAL_REASONS } from '../workers/limited/src/limiter.ts';
import { BUDGET_DENIAL_REASONS } from '../workers/limited/src/budgetGuard.ts';

export const DEFAULT_STATE_ROOT = '.wrangler-budget-guard-state/worker';
export const DEFAULT_WORKER_NAME = 'spanish-audio-usage-limited-budget-guard-local';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const WINDOW = 60_000;
const CLIENT_KEY = 'local-demo';
const ALLOWED_DENIAL_REASONS = new Set(BUDGET_DENIAL_REASONS);
const QUOTA_REASONS = new Set(ADMISSION_DENIAL_REASONS);
const TRANSIENT_FAILURES = new Set([
	'timeout',
	'network',
	'invalid_response',
	'upstream_5xx',
	'configuration_error',
]);
const ALLOWED_ATTEMPT_OUTCOMES = new Set([
	'success',
	'timeout',
	'network',
	'invalid_response',
	'upstream_5xx',
	'throttled',
	'canceled',
	'configuration_error',
	...TRANSIENT_FAILURES,
]);
const UTC_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DENIAL_COUNT_CAP = 1_000_000;

function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readClock(now) {
	if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
		throw new Error('Invalid report clock');
	}
	return now;
}

function iso(ms) {
	return new Date(ms).toISOString();
}

function findDatabase(stateRoot, workerName) {
	const dir = path.resolve(
		stateRoot,
		'v3',
		'do',
		`${workerName}-LimitedUsageCounter`,
	);
	if (!fs.existsSync(dir)) return { dbFile: null, dirExists: false };
	const dbFile = fs
		.readdirSync(dir)
		.find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
	return { dbFile: dbFile ? path.join(dir, dbFile) : null, dirExists: true };
}

function readRows(db, query, params = []) {
	try {
		return db.prepare(query).all(...params);
	} catch {
		return null;
	}
}

function readAdmissionRows(db) {
	const table = readRows(
		db,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'demo_admissions'",
	);
	if (!table || table.length === 0) return { available: false, rows: null, reservedAvailable: false };
	const columns = readRows(db, 'PRAGMA table_info(demo_admissions)');
	const names = new Set((columns ?? []).map((row) => String(row.name)));
	const reservedAvailable = names.has('reserved_seconds');
	const raw = readRows(
		db,
		reservedAvailable
			? 'SELECT client, at_ms, reserved_seconds FROM demo_admissions ORDER BY at_ms ASC, rowid ASC'
			: 'SELECT client, at_ms FROM demo_admissions ORDER BY at_ms ASC, rowid ASC',
	);
	if (raw === null) return { available: false, rows: null, reservedAvailable: false };
	const rows = [];
	for (const row of raw) {
		const client = row.client;
		const at = Number(row.at_ms);
		const reserved = reservedAvailable ? Number(row.reserved_seconds) : null;
		if (typeof client !== 'string' || !Number.isSafeInteger(at) || at < 0) {
			return { available: false, rows: null, reservedAvailable: false };
		}
		if (reservedAvailable && (!Number.isSafeInteger(reserved) || reserved < 0)) {
			return { available: false, rows: null, reservedAvailable: false };
		}
		rows.push({ client, at, reserved });
	}
	return { available: true, rows, reservedAvailable };
}

function readAttemptRows(db) {
	const table = readRows(
		db,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'provider_attempts'",
	);
	if (!table || table.length === 0) return { available: false, rows: null };
	const raw = readRows(
		db,
		'SELECT at_ms, kind, generation, outcome, reported_at_ms FROM provider_attempts ORDER BY at_ms ASC, rowid ASC',
	);
	if (raw === null) return { available: false, rows: null };
	const rows = [];
	for (const row of raw) {
		const at = Number(row.at_ms);
		const generation = Number(row.generation);
		const reportedAt =
			row.reported_at_ms === null || row.reported_at_ms === undefined
				? null
				: Number(row.reported_at_ms);
		const outcome = row.outcome === null || row.outcome === undefined ? null : String(row.outcome);
		if (
			!Number.isSafeInteger(at) ||
			at < 0 ||
			(row.kind !== 'normal' && row.kind !== 'probe') ||
			!Number.isSafeInteger(generation) ||
			generation < 1 ||
			(reportedAt !== null && (!Number.isSafeInteger(reportedAt) || reportedAt < 0)) ||
			(outcome === null) !== (reportedAt === null) ||
			(outcome !== null && !ALLOWED_ATTEMPT_OUTCOMES.has(outcome))
		) {
			return { available: false, rows: null };
		}
		rows.push({ at, reportedAt, outcome });
	}
	return { available: true, rows };
}

function readCircuit(db, now) {
	const state = readRows(
		db,
		'SELECT state, generation, failure_count, retry_after_ms, probe_attempt_id, probe_lease_until_ms FROM provider_circuit_state WHERE id = 1',
	);
	if (!state || state.length === 0) {
		return { circuitState: null, generation: null, failureCount: null, probeActive: null, retryAfterSeconds: null };
	}
	const row = state[0];
	const allowed = row.state === 'closed' || row.state === 'open' || row.state === 'configuration_error';
	const generation = Number(row.generation);
	const failureCount = Number(row.failure_count);
	const retryAfterMs = Number(row.retry_after_ms);
	const probeLeaseUntilMs =
		row.probe_lease_until_ms === null || row.probe_lease_until_ms === undefined
			? null
			: Number(row.probe_lease_until_ms);
	if (
		!allowed ||
		!Number.isSafeInteger(generation) ||
		generation < 1 ||
		!Number.isSafeInteger(failureCount) ||
		failureCount < 0 ||
		!Number.isSafeInteger(retryAfterMs) ||
		retryAfterMs < 0 ||
		(probeLeaseUntilMs !== null && (!Number.isSafeInteger(probeLeaseUntilMs) || probeLeaseUntilMs < 0))
	) {
		return { circuitState: null, generation: null, failureCount: null, probeActive: null, retryAfterSeconds: null };
	}
	return {
		circuitState: row.state,
		generation,
		failureCount,
		probeActive: probeLeaseUntilMs !== null && probeLeaseUntilMs > now,
		retryAfterSeconds:
			row.state === 'open' ? Math.max(0, Math.ceil((retryAfterMs - now) / 1000)) : null,
	};
}

function readBudgetState(db) {
	const rows = readRows(
		db,
		'SELECT emergency_stop, updated_at_ms FROM budget_guard_state WHERE id = 1',
	);
	if (!rows || rows.length === 0) return { emergencyStop: null, updatedAt: null };
	const row = rows[0];
	const stop = Number(row.emergency_stop);
	const updated = Number(row.updated_at_ms);
	if ((stop !== 0 && stop !== 1) || !Number.isSafeInteger(updated) || updated < 0) {
		return { emergencyStop: null, updatedAt: null };
	}
	return { emergencyStop: stop === 1, updatedAt: iso(updated) };
}

function readDenials(db, utcDay) {
	const table = readRows(
		db,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'budget_denial_counters'",
	);
	if (!table || table.length === 0) {
		return { available: false, counts: null, byCategory: null, total: null };
	}
	const raw = readRows(
		db,
		'SELECT reason, utc_day, count FROM budget_denial_counters ORDER BY reason ASC',
	);
	if (raw === null) {
		return { available: false, counts: null, byCategory: null, total: null };
	}
	const counts = {};
	const byCategory = { quota: 0, emergencyStop: 0, verification: 0, provider: 0, other: 0 };
	let total = 0;
	for (const row of raw) {
		const reason = row.reason;
		const day = row.utc_day;
		const count = Number(row.count);
		if (
			typeof reason !== 'string' ||
			typeof day !== 'string' ||
			!UTC_DAY_PATTERN.test(day) ||
			!Number.isSafeInteger(count) ||
			count < 0 ||
			count > DENIAL_COUNT_CAP ||
			!ALLOWED_DENIAL_REASONS.has(reason)
		) {
			return { available: false, counts: null, byCategory: null, total: null };
		}
		if (day !== utcDay || count === 0) continue;
		counts[reason] = count;
		total += count;
		if (QUOTA_REASONS.has(reason)) byCategory.quota += count;
		else if (reason === 'emergency_stop') byCategory.emergencyStop += count;
		else if (reason.startsWith('verification_')) byCategory.verification += count;
		else if (reason.startsWith('provider_')) byCategory.provider += count;
		else byCategory.other += count;
	}
	return { available: true, counts, byCategory, total };
}

function summarizeAttempts(attempts) {
	if (!attempts.available) {
		return {
			available: false,
			total: null,
			successes: null,
			failures: null,
			throttled: null,
			canceled: null,
			unresolved: null,
			meanCompletedLatencyMs: null,
		};
	}
	let successes = 0;
	let failures = 0;
	let throttled = 0;
	let canceled = 0;
	let unresolved = 0;
	let latencySum = 0;
	let latencyCount = 0;
	for (const row of attempts.rows) {
		if (row.outcome === null) {
			unresolved += 1;
			continue;
		}
		if (row.outcome === 'success') successes += 1;
		else if (TRANSIENT_FAILURES.has(row.outcome)) failures += 1;
		else if (row.outcome === 'throttled') throttled += 1;
		else if (row.outcome === 'canceled') canceled += 1;
		if (row.reportedAt !== null) {
			const latency = row.reportedAt - row.at;
			if (latency >= 0) {
				latencySum += latency;
				latencyCount += 1;
			}
		}
	}
	return {
		available: true,
		total: attempts.rows.length,
		successes,
		failures,
		throttled,
		canceled,
		unresolved,
		meanCompletedLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : null,
	};
}

function emptyLimit(key, label, limit, unit, used = null) {
	return {
		key,
		label,
		unit,
		limit,
		used,
		remaining: used === null ? null : Math.max(0, limit - used),
	};
}

function buildLimits(admissions, windows) {
	const policy = BUDGET_GUARD_POLICY;
	if (!admissions.available) {
		return [
			emptyLimit('client_minute', 'Client requests in rolling minute', policy.minute, 'requests'),
			emptyLimit('site_minute', 'Site-wide requests in rolling minute', policy.siteMinute, 'requests'),
			emptyLimit('client_day', 'Client requests per UTC day', policy.daily, 'requests'),
			emptyLimit('site_day', 'Site-wide requests per UTC day', policy.site, 'requests'),
			emptyLimit('starts_24h', 'Site-wide starts in rolling 24 hours', policy.starts24h, 'requests'),
			emptyLimit('audio_hour', 'Reserved audio in rolling hour', policy.audioHourSeconds, 'seconds'),
			emptyLimit('audio_day', 'Reserved audio per UTC day', policy.audioDaySeconds, 'seconds'),
			emptyLimit('audio_24h', 'Reserved audio in rolling 24 hours', policy.audio24hSeconds, 'seconds'),
		].map((entry) => ({
			...entry,
			...(entry.unit === 'seconds' && !windows.reservedAvailable ? { used: null, remaining: null } : {}),
		}));
	}
	return [
		emptyLimit('client_minute', 'Client requests in rolling minute', policy.minute, 'requests', windows.clientMinute),
		emptyLimit('site_minute', 'Site-wide requests in rolling minute', policy.siteMinute, 'requests', windows.siteMinute),
		emptyLimit('client_day', 'Client requests per UTC day', policy.daily, 'requests', admissions.clientToday),
		emptyLimit('site_day', 'Site-wide requests per UTC day', policy.site, 'requests', admissions.siteToday),
		emptyLimit('starts_24h', 'Site-wide starts in rolling 24 hours', policy.starts24h, 'requests', windows.starts24h),
		emptyLimit('audio_hour', 'Reserved audio in rolling hour', policy.audioHourSeconds, 'seconds', windows.audioHourSeconds),
		emptyLimit('audio_day', 'Reserved audio per UTC day', policy.audioDaySeconds, 'seconds', admissions.audioDaySeconds),
		emptyLimit('audio_24h', 'Reserved audio in rolling 24 hours', policy.audio24hSeconds, 'seconds', windows.audio24hSeconds),
	];
}

function buildWarnings(limits) {
	const thresholds = [
		{ percent: 50, code: 'capacity_50' },
		{ percent: 75, code: 'capacity_75' },
		{ percent: 90, code: 'capacity_90' },
		{ percent: 100, code: 'capacity_reached' },
	];
	const warnings = [];
	for (const limit of limits) {
		if (limit.used === null || limit.limit <= 0) continue;
		for (const threshold of thresholds) {
			if (limit.used * 100 >= limit.limit * threshold.percent) {
				warnings.push({
					code: threshold.code,
					limit: limit.key,
					used: limit.used,
					limitValue: limit.limit,
					unit: limit.unit,
					percent: Number(((limit.used / limit.limit) * 100).toFixed(1)),
				});
			}
		}
	}
	return warnings;
}

export function collectUsageReport({
	stateRoot = DEFAULT_STATE_ROOT,
	workerName = DEFAULT_WORKER_NAME,
	now = Date.now(),
} = {}) {
	readClock(now);
	const dayStart = Math.floor(now / DAY) * DAY;
	const dayEnd = dayStart + DAY;
	const utcDay = iso(dayStart).slice(0, 10);
	const utcMonth = utcDay.slice(0, 7);
	const nextMonthAt = Date.UTC(
		Number(utcDay.slice(0, 4)),
		Number(utcDay.slice(5, 7)),
		1,
	);
	const minuteCutoff = now - WINDOW;
	const hourCutoff = now - HOUR;
	const dayCutoff = now - DAY;

	const source = {
		workerName,
		databaseFound: false,
	};
	const base = {
		schemaVersion: 1,
		profile: BUDGET_GUARD_PROFILE,
		generatedAt: iso(now),
		nowMs: now,
		utcDay,
		utcMonth,
		rollover: {
			nextUtcDayAt: iso(dayEnd),
			nextUtcMonthAt: iso(nextMonthAt),
		},
		configured: {
			providerMode: BUDGET_GUARD_POLICY.providerMode,
			paidExecutionEnabled: BUDGET_GUARD_POLICY.paidExecutionEnabled,
			dailyPaidCeilingMicroUsd: BUDGET_GUARD_POLICY.dailyPaidBudgetMicroUsd,
			monthlyPaidCeilingMicroUsd: BUDGET_GUARD_POLICY.monthlyPaidBudgetMicroUsd,
			reservationSeconds: BUDGET_GUARD_POLICY.reservationSeconds,
			referenceRateMicroUsdPerAudioHour:
				BUDGET_GUARD_POLICY.referenceRateMicroUsdPerAudioHour,
		},
		source,
		emergencyStop: null,
		emergencyStopUpdatedAt: null,
		provider: {
			mode: BUDGET_GUARD_POLICY.providerMode,
			paidExecutionEnabled: BUDGET_GUARD_POLICY.paidExecutionEnabled,
			circuitState: null,
			generation: null,
			failureCount: null,
			probeActive: null,
			retryAfterSeconds: null,
		},
		admissions: {
			available: false,
			siteToday: null,
			clientToday: null,
			siteRemaining: null,
			clientRemaining: null,
			audioDaySeconds: null,
		},
		windows: {
			available: false,
			reservedAvailable: false,
			clientMinute: null,
			siteMinute: null,
			starts24h: null,
			audioHourSeconds: null,
			audio24hSeconds: null,
		},
		spend: {
			actualMockSpendMicroUsd: 0,
			actualMockSpendUsd: formatMicroUsdAsUsd(0),
			dailyPaidCeilingMicroUsd: BUDGET_GUARD_POLICY.dailyPaidBudgetMicroUsd,
			dailyPaidCeilingUsd: formatMicroUsdAsUsd(BUDGET_GUARD_POLICY.dailyPaidBudgetMicroUsd),
			monthlyPaidCeilingMicroUsd: BUDGET_GUARD_POLICY.monthlyPaidBudgetMicroUsd,
			monthlyPaidCeilingUsd: formatMicroUsdAsUsd(BUDGET_GUARD_POLICY.monthlyPaidBudgetMicroUsd),
			hypotheticalPaidEquivalentMicroUsd: null,
			hypotheticalPaidEquivalentUsd: null,
			hypotheticalPaidEquivalent24hMicroUsd: null,
			hypotheticalPaidEquivalent24hUsd: null,
		},
		attempts: {
			available: false,
			total: null,
			successes: null,
			failures: null,
			throttled: null,
			canceled: null,
			unresolved: null,
			meanCompletedLatencyMs: null,
		},
		denials: {
			available: false,
			utcDay,
			total: null,
			byCategory: null,
			counts: null,
		},
		limits: [],
		warnings: [],
	};

	const { dbFile } = findDatabase(stateRoot, workerName);
	if (!dbFile) {
		base.limits = buildLimits(base.admissions, base.windows);
		return base;
	}
	source.databaseFound = true;

	let db;
	try {
		db = new DatabaseSync(dbFile, { readOnly: true });
	} catch {
		base.limits = buildLimits(base.admissions, base.windows);
		return base;
	}

	try {
		const admissions = readAdmissionRows(db);
		const attempts = readAttemptRows(db);
		const budgetState = readBudgetState(db);
		const circuit = readCircuit(db, now);
		const denials = readDenials(db, utcDay);

		base.emergencyStop = budgetState.emergencyStop;
		base.emergencyStopUpdatedAt = budgetState.updatedAt;
		Object.assign(base.provider, circuit);
		base.attempts = summarizeAttempts(attempts);
		base.denials = { ...denials, utcDay };

		if (admissions.available) {
			const rows = admissions.rows.filter((row) => row.at <= now);
			const rowsToday = rows.filter((row) => row.at >= dayStart && row.at < dayEnd);
			const rowsMinute = rows.filter((row) => row.at > minuteCutoff);
			const rows24h = rows.filter((row) => row.at > dayCutoff);
			const siteToday = rowsToday.length;
			const clientToday = rowsToday.filter((row) => row.client === CLIENT_KEY).length;
			const clientMinute = rowsMinute.filter((row) => row.client === CLIENT_KEY).length;
			const siteMinute = rowsMinute.length;
			const starts24h = rows24h.length;

			const reservedToday = admissions.reservedAvailable
				? rowsToday.reduce((sum, row) => sum + row.reserved, 0)
				: null;
			const reservedHour = admissions.reservedAvailable
				? rows
						.filter((row) => row.at > hourCutoff)
						.reduce((sum, row) => sum + row.reserved, 0)
				: null;
			const reserved24h = admissions.reservedAvailable
				? rows24h.reduce((sum, row) => sum + row.reserved, 0)
				: null;

			base.admissions = {
				available: true,
				siteToday,
				clientToday,
				siteRemaining: Math.max(0, BUDGET_GUARD_POLICY.site - siteToday),
				clientRemaining: Math.max(0, BUDGET_GUARD_POLICY.daily - clientToday),
				audioDaySeconds: reservedToday,
			};
			base.windows = {
				available: true,
				reservedAvailable: admissions.reservedAvailable,
				clientMinute,
				siteMinute,
				starts24h,
				audioHourSeconds: reservedHour,
				audio24hSeconds: reserved24h,
			};
			if (reservedToday !== null) {
				base.spend.hypotheticalPaidEquivalentMicroUsd =
					amountMicroUsdForReservedSeconds(reservedToday);
				base.spend.hypotheticalPaidEquivalentUsd = formatMicroUsdAsUsd(
					base.spend.hypotheticalPaidEquivalentMicroUsd,
				);
			}
			if (reserved24h !== null) {
				base.spend.hypotheticalPaidEquivalent24hMicroUsd =
					amountMicroUsdForReservedSeconds(reserved24h);
				base.spend.hypotheticalPaidEquivalent24hUsd = formatMicroUsdAsUsd(
					base.spend.hypotheticalPaidEquivalent24hMicroUsd,
				);
			}
		}

		base.limits = buildLimits(base.admissions, base.windows);
		base.warnings = buildWarnings(base.limits);
		return base;
	} finally {
		db.close();
	}
}

function formatValue(value, suffix = '') {
	if (value === null || value === undefined) return 'unavailable';
	return `${value}${suffix}`;
}

function formatPercentWarning(warning) {
	return `${warning.code}: ${warning.limit} at ${warning.percent}% (${warning.used}/${warning.limitValue} ${warning.unit})`;
}

export function formatUsageReport(report) {
	const lines = [];
	lines.push(`Budget guard usage report (${report.profile})`);
	lines.push(`Generated: ${report.generatedAt}`);
	lines.push(`UTC day: ${report.utcDay}; UTC month: ${report.utcMonth}`);
	lines.push(
		`Rollover: next UTC day ${report.rollover.nextUtcDayAt}; next UTC month ${report.rollover.nextUtcMonthAt}`,
	);
	lines.push(
		`Source: ${report.source.databaseFound ? 'read-only state found' : 'state unavailable'} (worker ${report.source.workerName})`,
	);
	lines.push('');
	lines.push('Budget status');
	lines.push(
		`  Emergency stop: ${
			report.emergencyStop === null
				? 'unavailable'
				: report.emergencyStop
					? 'active'
					: 'inactive'
		}${report.emergencyStopUpdatedAt ? ` (updated ${report.emergencyStopUpdatedAt})` : ''}`,
	);
	lines.push(
		`  Configured provider mode: ${report.provider.mode}; paid execution: ${report.provider.paidExecutionEnabled ? 'enabled' : 'disabled'}`,
	);
	lines.push(
		`  Paid ceilings: daily ${report.spend.dailyPaidCeilingUsd}, monthly ${report.spend.monthlyPaidCeilingUsd}`,
	);
	lines.push(`  Actual mock provider spend: ${report.spend.actualMockSpendUsd}`);
	lines.push(
		`  Hypothetical paid equivalent (reference only): ${
			report.spend.hypotheticalPaidEquivalentUsd ?? 'unavailable'
		} today${
			report.spend.hypotheticalPaidEquivalent24hUsd !== null
				? `; ${report.spend.hypotheticalPaidEquivalent24hUsd} in the last 24 hours`
				: ''
		}`,
	);
	lines.push(
		`  Circuit: ${
			report.provider.circuitState === null
				? 'unavailable'
				: `${report.provider.circuitState} (generation ${report.provider.generation}, failures ${report.provider.failureCount}, probe ${
						report.provider.probeActive ? 'active' : 'inactive'
					}${report.provider.retryAfterSeconds !== null ? `, retry after ${report.provider.retryAfterSeconds}s` : ''})`
		}`,
	);
	lines.push('');
	lines.push(`Admissions (UTC day ${report.utcDay})`);
	lines.push(
		`  Client ${CLIENT_KEY} daily: ${formatValue(report.admissions.clientToday)} used / ${BUDGET_GUARD_POLICY.daily} limit / ${formatValue(report.admissions.clientRemaining)} remaining`,
	);
	lines.push(
		`  Site-wide daily: ${formatValue(report.admissions.siteToday)} used / ${BUDGET_GUARD_POLICY.site} limit / ${formatValue(report.admissions.siteRemaining)} remaining`,
	);
	lines.push('Rolling windows');
	lines.push(
		`  Client rolling minute: ${formatValue(report.windows.clientMinute)} / ${BUDGET_GUARD_POLICY.minute}`,
	);
	lines.push(
		`  Site-wide rolling minute: ${formatValue(report.windows.siteMinute)} / ${BUDGET_GUARD_POLICY.siteMinute}`,
	);
	lines.push(
		`  Site-wide rolling 24-hour starts: ${formatValue(report.windows.starts24h)} / ${BUDGET_GUARD_POLICY.starts24h}`,
	);
	lines.push(
		`  Reserved audio seconds: today ${formatValue(report.admissions.audioDaySeconds)} / ${BUDGET_GUARD_POLICY.audioDaySeconds}; rolling hour ${formatValue(report.windows.audioHourSeconds)} / ${BUDGET_GUARD_POLICY.audioHourSeconds}; rolling 24 hours ${formatValue(report.windows.audio24hSeconds)} / ${BUDGET_GUARD_POLICY.audio24hSeconds}`,
	);
	lines.push('');
	lines.push(`Provider attempts (UTC day ${report.utcDay})`);
	lines.push(
		`  Total: ${formatValue(report.attempts.total)}; successes ${formatValue(report.attempts.successes)}; failures ${formatValue(report.attempts.failures)}; throttled ${formatValue(report.attempts.throttled)}; canceled ${formatValue(report.attempts.canceled)}; unresolved ${formatValue(report.attempts.unresolved)}`,
	);
	lines.push(
		`  Mean completed provider latency: ${
			report.attempts.meanCompletedLatencyMs === null
				? 'unavailable'
				: `${report.attempts.meanCompletedLatencyMs} ms`
		}`,
	);
	lines.push('');
	lines.push(`Denial counters (UTC day ${report.denials.utcDay})`);
	if (!report.denials.available) {
		lines.push('  Denial counters: unavailable');
	} else {
		lines.push(
			`  Total: ${report.denials.total}; quota ${report.denials.byCategory.quota}; emergency stop ${report.denials.byCategory.emergencyStop}; verification ${report.denials.byCategory.verification}; provider ${report.denials.byCategory.provider}; other ${report.denials.byCategory.other}`,
		);
		const entries = Object.entries(report.denials.counts);
		if (entries.length === 0) lines.push('  No denials recorded today.');
		else for (const [reason, count] of entries) lines.push(`  ${reason}: ${count}`);
	}
	lines.push('');
	lines.push('Configured limits and capacity warnings');
	for (const limit of report.limits) {
		lines.push(
			`  ${limit.key}: ${formatValue(limit.used)} / ${limit.limit} ${limit.unit}${
				limit.remaining === null ? '' : ` (${limit.remaining} remaining)`
			}`,
		);
	}
	if (report.warnings.length === 0) lines.push('  Warnings: none');
	else for (const warning of report.warnings) lines.push(`  Warning ${formatPercentWarning(warning)}`);
	return lines.join('\n');
}

function parseCliArgs(argv) {
	const options = {
		json: false,
		stateRoot: process.env.BUDGET_GUARD_STATE_ROOT || DEFAULT_STATE_ROOT,
		workerName: process.env.BUDGET_GUARD_WORKER_NAME || DEFAULT_WORKER_NAME,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--json') options.json = true;
		else if (arg === '--state-root') {
			const value = argv[index + 1];
			if (!value) throw new Error('--state-root requires a path');
			options.stateRoot = value;
			index += 1;
		} else if (arg === '--worker-name') {
			const value = argv[index + 1];
			if (!value) throw new Error('--worker-name requires a value');
			options.workerName = value;
			index += 1;
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return options;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
	try {
		const options = parseCliArgs(process.argv.slice(2));
		const report = collectUsageReport({
			stateRoot: options.stateRoot,
			workerName: options.workerName,
		});
		process.stdout.write(
			`${options.json ? JSON.stringify(report, null, 2) : formatUsageReport(report)}\n`,
		);
	} catch (error) {
		console.error(error?.message || String(error));
		process.exit(1);
	}
}
