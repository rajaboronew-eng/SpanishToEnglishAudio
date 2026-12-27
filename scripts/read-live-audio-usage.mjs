import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
	LIVE_AUDIO_ADMISSION_POLICY,
	LIVE_AUDIO_LIVE_PROFILE,
	LIVE_AUDIO_TEST_PROFILE,
} from '../workers/limited/src/liveAudioPolicy.ts';
import { LIVE_AUDIO_DENIAL_REASONS } from '../workers/limited/src/liveAudioGuard.ts';

export const DEFAULT_PROFILE = 'test';
export const DEFAULT_STATE_ROOTS = Object.freeze({
	test: '.wrangler-live-audio-test-state',
	live: '.wrangler-live-audio-state',
});
export const DEFAULT_WORKER_NAMES = Object.freeze({
	test: 'spanish-audio-usage-limited-live-audio-test-local',
	live: 'spanish-audio-usage-limited-live-audio-local',
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const OUTCOMES = new Set([
	'success',
	'timeout',
	'network',
	'invalid_response',
	'upstream_5xx',
	'throttled',
	'canceled',
	'configuration_error',
]);
const DENIAL_REASONS = new Set(LIVE_AUDIO_DENIAL_REASONS);
const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/;

function readClock(now) {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid report clock');
	return now;
}

function iso(ms) {
	return new Date(ms).toISOString();
}

function profileInfo(profile) {
	if (profile === 'test') {
		return { profile: LIVE_AUDIO_TEST_PROFILE, stateRoot: DEFAULT_STATE_ROOTS.test, workerName: DEFAULT_WORKER_NAMES.test };
	}
	if (profile === 'live') {
		return { profile: LIVE_AUDIO_LIVE_PROFILE, stateRoot: DEFAULT_STATE_ROOTS.live, workerName: DEFAULT_WORKER_NAMES.live };
	}
	throw new Error('Profile must be test or live');
}

function candidateStateRoots(stateRoot) {
	const resolved = path.resolve(stateRoot);
	return [path.join(resolved, 'worker'), path.join(resolved, 'pages'), resolved];
}

function findDatabase(stateRoot, workerName) {
	for (const root of candidateStateRoots(stateRoot)) {
		const dir = path.join(root, 'v3', 'do', `${workerName}-LimitedUsageCounter`);
		if (!fs.existsSync(dir)) continue;
		const dbFile = fs.readdirSync(dir).find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
		if (dbFile) return path.join(dir, dbFile);
	}
	return null;
}

function readRows(db, query, params = []) {
	try {
		return db.prepare(query).all(...params);
	} catch {
		return null;
	}
}

function tableExists(db, name) {
	const rows = readRows(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
	return Boolean(rows && rows.length === 1);
}

function readGuard(db, now) {
	if (!tableExists(db, 'live_audio_guard_state')) {
		return { available: false, dispatchCount: null, dispatchCap: null, updatedAt: null };
	}
	const rows = readRows(db, 'SELECT dispatch_count, updated_at_ms FROM live_audio_guard_state WHERE id = 1');
	if (rows === null || rows.length > 1) return { available: false, dispatchCount: null, dispatchCap: null, updatedAt: null };
	if (rows.length === 0) {
		return {
			available: true,
			dispatchCount: 0,
			dispatchCap: null,
			updatedAt: null,
		};
	}
	const row = rows[0];
	const count = Number(row.dispatch_count);
	const updated = Number(row.updated_at_ms);
	if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(updated) || updated < 0) {
		return { available: false, dispatchCount: null, dispatchCap: null, updatedAt: null };
	}
	return {
		available: true,
		dispatchCount: count,
		dispatchCap: null,
		updatedAt: iso(updated),
		nowMs: now,
	};
}

function readAdmissions(db, now) {
	if (!tableExists(db, 'demo_admissions')) return { available: false, rows: null };
	const raw = readRows(db, 'SELECT client, at_ms, reserved_seconds FROM demo_admissions ORDER BY at_ms ASC, rowid ASC');
	if (raw === null) return { available: false, rows: null };
	const rows = [];
	for (const row of raw) {
		const at = Number(row.at_ms);
		const reserved = Number(row.reserved_seconds);
		if (
			typeof row.client !== 'string' ||
			!Number.isSafeInteger(at) ||
			at < 0 ||
			!Number.isSafeInteger(reserved) ||
			reserved < 0
		) {
			return { available: false, rows: null };
		}
		rows.push({ at, reserved, isLocalDemo: row.client === 'local-demo' });
	}
	return { available: true, rows };
}

function readCircuit(db, now) {
	if (!tableExists(db, 'provider_circuit_state')) {
		return { circuitState: null, generation: null, failureCount: null, probeActive: null, retryAfterSeconds: null };
	}
	const rows = readRows(
		db,
		'SELECT state, generation, failure_count, retry_after_ms, probe_lease_until_ms FROM provider_circuit_state WHERE id = 1',
	);
	if (rows === null || rows.length === 0) {
		return { circuitState: null, generation: null, failureCount: null, probeActive: null, retryAfterSeconds: null };
	}
	const row = rows[0];
	const stateOk = row.state === 'closed' || row.state === 'open' || row.state === 'configuration_error';
	const generation = Number(row.generation);
	const failureCount = Number(row.failure_count);
	const retryAfterMs = Number(row.retry_after_ms);
	const probeLease = row.probe_lease_until_ms === null || row.probe_lease_until_ms === undefined
		? null
		: Number(row.probe_lease_until_ms);
	if (
		!stateOk ||
		!Number.isSafeInteger(generation) ||
		generation < 1 ||
		!Number.isSafeInteger(failureCount) ||
		failureCount < 0 ||
		!Number.isSafeInteger(retryAfterMs) ||
		retryAfterMs < 0 ||
		(probeLease !== null && (!Number.isSafeInteger(probeLease) || probeLease < 0))
	) {
		return { circuitState: null, generation: null, failureCount: null, probeActive: null, retryAfterSeconds: null };
	}
	return {
		circuitState: row.state,
		generation,
		failureCount,
		probeActive: probeLease !== null && probeLease > now,
		retryAfterSeconds: row.state === 'open' ? Math.max(0, Math.ceil((retryAfterMs - now) / 1000)) : null,
	};
}

function readAttempts(db) {
	if (!tableExists(db, 'provider_attempts')) return { available: false, rows: null };
	const raw = readRows(db, 'SELECT at_ms, outcome, reported_at_ms FROM provider_attempts ORDER BY at_ms ASC, rowid ASC');
	if (raw === null) return { available: false, rows: null };
	const rows = [];
	for (const row of raw) {
		const at = Number(row.at_ms);
		const reportedAt = row.reported_at_ms === null || row.reported_at_ms === undefined ? null : Number(row.reported_at_ms);
		const outcome = row.outcome === null || row.outcome === undefined ? null : String(row.outcome);
		if (
			!Number.isSafeInteger(at) ||
			at < 0 ||
			(reportedAt !== null && (!Number.isSafeInteger(reportedAt) || reportedAt < 0)) ||
			(outcome === null) !== (reportedAt === null) ||
			(outcome !== null && !OUTCOMES.has(outcome))
		) {
			return { available: false, rows: null };
		}
		rows.push({ at, outcome, reportedAt });
	}
	return { available: true, rows };
}

function readDenials(db, utcDay) {
	if (!tableExists(db, 'live_audio_denial_counters')) return { available: false, utcDay, total: null, counts: null };
	const raw = readRows(db, 'SELECT reason, utc_day, count FROM live_audio_denial_counters ORDER BY reason ASC');
	if (raw === null) return { available: false, utcDay, total: null, counts: null };
	const counts = {};
	let total = 0;
	for (const row of raw) {
		const reason = row.reason;
		const day = row.utc_day;
		const count = Number(row.count);
		if (
			typeof reason !== 'string' ||
			!DENIAL_REASONS.has(reason) ||
			typeof day !== 'string' ||
			!UTC_DAY.test(day) ||
			!Number.isSafeInteger(count) ||
			count < 0 ||
			count > 1_000_000
		) {
			return { available: false, utcDay, total: null, counts: null };
		}
		if (day !== utcDay || count === 0) continue;
		counts[reason] = count;
		total += count;
	}
	return { available: true, utcDay, total, counts };
}

function buildLimits(now, admissions) {
	const policy = LIVE_AUDIO_ADMISSION_POLICY;
	const limits = [
		{ key: 'client_minute', label: 'Client requests in rolling minute', limit: policy.minute, unit: 'requests', used: null },
		{ key: 'client_day', label: 'Client requests per UTC day', limit: policy.daily, unit: 'requests', used: null },
		{ key: 'site_minute', label: 'Site-wide requests in rolling minute', limit: policy.siteMinute, unit: 'requests', used: null },
		{ key: 'site_day', label: 'Site-wide requests per UTC day', limit: policy.site, unit: 'requests', used: null },
		{ key: 'starts_24h', label: 'Site-wide starts in rolling 24 hours', limit: policy.starts24h, unit: 'requests', used: null },
		{ key: 'audio_hour', label: 'Reserved audio in rolling hour', limit: policy.audioHourSeconds, unit: 'seconds', used: null },
		{ key: 'audio_day', label: 'Reserved audio per UTC day', limit: policy.audioDaySeconds, unit: 'seconds', used: null },
		{ key: 'audio_24h', label: 'Reserved audio in rolling 24 hours', limit: policy.audio24hSeconds, unit: 'seconds', used: null },
	];
	if (!admissions.available) return limits;
	const dayStart = Math.floor(now / DAY) * DAY;
	const rows = admissions.rows.filter((row) => row.at <= now);
	const today = rows.filter((row) => row.at >= dayStart && row.at < dayStart + DAY);
	const minute = rows.filter((row) => row.at > now - MINUTE);
	const clientToday = today.filter((row) => row.isLocalDemo);
	const clientMinute = minute.filter((row) => row.isLocalDemo);
	const hour = rows.filter((row) => row.at > now - HOUR);
	const day = rows.filter((row) => row.at > now - DAY);
	const sum = (list) => list.reduce((total, row) => total + row.reserved, 0);
	const values = {
		client_minute: clientMinute.length,
		client_day: clientToday.length,
		site_minute: minute.length,
		site_day: today.length,
		starts_24h: day.length,
		audio_hour: sum(hour),
		audio_day: sum(today),
		audio_24h: sum(day),
	};
	return limits.map((entry) => {
		const used = values[entry.key];
		return { ...entry, used, remaining: Math.max(0, entry.limit - used) };
	});
}

function summarizeAttempts(attempts) {
	const result = {
		available: false,
		total: null,
		successes: null,
		failures: null,
		throttled: null,
		canceled: null,
		unresolved: null,
		meanCompletedLatencyMs: null,
	};
	if (!attempts.available) return result;
	let successes = 0;
	let failures = 0;
	let throttled = 0;
	let canceled = 0;
	let unresolved = 0;
	let latencySum = 0;
	let latencyCount = 0;
	for (const row of attempts.rows) {
		if (row.outcome === null) unresolved += 1;
		else if (row.outcome === 'success') successes += 1;
		else if (row.outcome === 'throttled') throttled += 1;
		else if (row.outcome === 'canceled') canceled += 1;
		else failures += 1;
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

export function collectLiveAudioUsageReport({
	profile = DEFAULT_PROFILE,
	stateRoot,
	workerName,
	now = Date.now(),
	dispatchCap = null,
} = {}) {
	readClock(now);
	const info = profileInfo(profile);
	const root = stateRoot ?? info.stateRoot;
	const name = workerName ?? info.workerName;
	const dayStart = Math.floor(now / DAY) * DAY;
	const utcDay = iso(dayStart).slice(0, 10);
	const report = {
		schemaVersion: 1,
		profile: info.profile,
		generatedAt: iso(now),
		utcDay,
		source: { databaseFound: false, workerName: name },
		guard: { available: false, dispatchCount: null, dispatchCap, updatedAt: null },
		admissions: { available: false },
		attempts: summarizeAttempts({ available: false }),
		circuit: { state: null, generation: null, failureCount: null, probeActive: null, retryAfterSeconds: null },
		denials: { available: false, utcDay, total: null, counts: null },
		limits: [],
	};
	const dbFile = findDatabase(root, name);
	if (!dbFile) {
		report.limits = buildLimits(now, report.admissions);
		return report;
	}
	report.source.databaseFound = true;
	let db;
	try {
		db = new DatabaseSync(dbFile, { readOnly: true });
	} catch {
		report.limits = buildLimits(now, report.admissions);
		return report;
	}
	try {
		const guard = readGuard(db, now);
		const admissions = readAdmissions(db, now);
		const attempts = readAttempts(db);
		const circuit = readCircuit(db, now);
		const denials = readDenials(db, utcDay);
		report.guard = { ...guard, dispatchCap };
		report.admissions = {
			available: admissions.available,
			rollingDayRows: admissions.available ? admissions.rows.filter((row) => row.at > now - DAY).length : null,
			rollingDayReservedSeconds: admissions.available
				? admissions.rows.filter((row) => row.at > now - DAY).reduce((sum, row) => sum + row.reserved, 0)
				: null,
		};
		report.attempts = summarizeAttempts(attempts);
		report.circuit = circuit;
		report.denials = denials;
		report.limits = buildLimits(now, admissions);
		return report;
	} finally {
		db.close();
	}
}

function formatValue(value) {
	return value === null || value === undefined ? 'unavailable' : String(value);
}

export function formatLiveAudioUsageReport(report) {
	const lines = [];
	lines.push(`Live audio usage report (${report.profile})`);
	lines.push(`Generated: ${report.generatedAt}`);
	lines.push(`UTC day: ${report.utcDay}`);
	lines.push(
		`Source: ${report.source.databaseFound ? 'read-only isolated state found' : 'isolated state unavailable'} (worker ${report.source.workerName})`,
	);
	lines.push('');
	lines.push('Live safety controls');
	lines.push(
		`  Dispatch guard: ${formatValue(report.guard.dispatchCount)} dispatches used${
			report.guard.dispatchCap === null
				? ' (cap is configured in the local server env and not stored)'
				: ` / ${report.guard.dispatchCap} cap`
		}${report.guard.updatedAt ? ` (updated ${report.guard.updatedAt})` : ''}`,
	);
	lines.push(
		`  Circuit: ${
			report.circuit.state === null
				? 'unavailable'
				: `${report.circuit.state} (generation ${report.circuit.generation}, failures ${report.circuit.failureCount}, probe ${
						report.circuit.probeActive ? 'active' : 'inactive'
					}${
						report.circuit.retryAfterSeconds !== null
							? `, retry after ${report.circuit.retryAfterSeconds}s`
							: ''
					})`
		}`,
	);
	lines.push('');
	lines.push('Aggregate admissions (no client identifiers, audio, filenames, or transcript text)');
	if (!report.admissions.available) {
		lines.push('  Admissions: unavailable');
	} else {
		lines.push(`  Rolling 24-hour rows: ${formatValue(report.admissions.rollingDayRows)}`);
		lines.push(`  Rolling 24-hour reserved seconds: ${formatValue(report.admissions.rollingDayReservedSeconds)}`);
	}
	lines.push('Counters and limits');
	for (const limit of report.limits) {
		lines.push(
			`  ${limit.key}: ${formatValue(limit.used)} / ${limit.limit} ${limit.unit}${
				limit.remaining === null ? '' : ` (${limit.remaining} remaining)`
			}`,
		);
	}
	lines.push('');
	lines.push('Provider attempts');
	lines.push(
		`  Total: ${formatValue(report.attempts.total)}; successes ${formatValue(report.attempts.successes)}; failures ${formatValue(
			report.attempts.failures,
		)}; throttled ${formatValue(report.attempts.throttled)}; canceled ${formatValue(report.attempts.canceled)}; unresolved ${formatValue(
			report.attempts.unresolved,
		)}`,
	);
	lines.push(
		`  Mean completed provider latency: ${
			report.attempts.meanCompletedLatencyMs === null ? 'unavailable' : `${report.attempts.meanCompletedLatencyMs} ms`
		}`,
	);
	lines.push('');
	lines.push(`Denial counters (UTC day ${report.denials.utcDay})`);
	if (!report.denials.available) {
		lines.push('  Denials: unavailable');
	} else if (report.denials.total === 0) {
		lines.push('  No denials recorded today.');
	} else {
		lines.push(`  Total: ${report.denials.total}`);
		for (const [reason, count] of Object.entries(report.denials.counts ?? {})) {
			lines.push(`  ${reason}: ${count}`);
		}
	}
	return lines.join('\n');
}

function parseCliArgs(argv) {
	const options = { json: false, profile: DEFAULT_PROFILE, stateRoot: undefined, workerName: undefined, dispatchCap: null };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === '--json') options.json = true;
		else if (arg === '--profile') {
			const value = argv[index + 1];
			if (!value) throw new Error('--profile requires test or live');
			options.profile = value;
			index += 1;
		} else if (arg === '--dispatch-cap') {
			const value = argv[index + 1];
			if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 1000) {
				throw new Error('--dispatch-cap requires an integer from 1 to 1000');
			}
			options.dispatchCap = Number(value);
			index += 1;
		} else if (arg === '--state-root') {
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
		const report = collectLiveAudioUsageReport(options);
		process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatLiveAudioUsageReport(report)}\n`);
	} catch (error) {
		console.error(error?.message || String(error));
		process.exit(1);
	}
}
