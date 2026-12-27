import type { AdmissionDenialReason, LimiterCore, StoragePort } from './limiter.ts';
import { PROVIDER_CIRCUIT_POLICY, type ProviderCircuitPolicy } from './providerPolicy.ts';

export type ProviderTransientReason =
	| 'timeout'
	| 'network'
	| 'invalid_response'
	| 'upstream_5xx';

export type ProviderAttemptOutcome =
	| { status: 'success' }
	| { status: 'transient'; reason: ProviderTransientReason }
	| { status: 'throttled'; retryAfter: number }
	| { status: 'configuration_error' }
	| { status: 'canceled' };

export type ProviderCircuitStateName = 'closed' | 'open' | 'configuration_error';

export type ProviderReservationResult =
	| { status: 'admitted'; attemptId: string; generation: number }
	| { status: 'limited'; reason: AdmissionDenialReason; retryAfter: number }
	| { status: 'provider_unavailable'; retryAfter: number }
	| { status: 'provider_configuration_error' }
	| { status: 'emergency_stop' }
	| { status: 'dispatch_cap_reached' };

export type ProviderDenialReason =
	| AdmissionDenialReason
	| 'emergency_stop'
	| 'provider_unavailable'
	| 'provider_configuration_error'
	| 'dispatch_cap_reached';

export type ProviderAdmissionGuardDecision =
	| 'allowed'
	| 'emergency_stop'
	| 'dispatch_cap_reached';

export type ProviderAdmissionGuard = {
	beforeAdmissionInTransaction(
		now: number,
		emergencyStop: boolean,
	): ProviderAdmissionGuardDecision;
	afterAdmissionInTransaction?(now: number): void;
	recordDenial?(reason: ProviderDenialReason): void;
};

export type ProviderReportInput = {
	attemptId: string;
	generation: number;
	outcome: ProviderAttemptOutcome;
};

export type ProviderReportResult = {
	applied: boolean;
	state: ProviderCircuitStateName;
	generation: number;
	retryAfter: number | null;
};

type StoredProviderState = {
	state: ProviderCircuitStateName;
	generation: number;
	failureCount: number;
	cooldownMs: number;
	retryAfterMs: number;
	probeAttemptId: string | null;
	probeLeaseUntilMs: number | null;
	updatedAtMs: number;
};

const ATTEMPT_RETENTION_MS = 86_400_000;
const ATTEMPT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const TRANSIENT_REASONS = new Set<ProviderTransientReason>([
	'timeout',
	'network',
	'invalid_response',
	'upstream_5xx',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
	return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validatePositiveInteger(value: unknown): number {
	const number = Number(value);
	if (!Number.isSafeInteger(number) || number < 0) throw Error('Invalid provider circuit state');
	return number;
}

function validatePolicy(policy: ProviderCircuitPolicy): void {
	const positive = [
		policy.failureThreshold,
		policy.initialCooldownMs,
		policy.maxCooldownMs,
		policy.providerTimeoutMs,
		policy.probeLeaseMs,
		policy.retryAfterFallbackSeconds,
		policy.maxAttemptRows,
	];
	if (!positive.every((value) => Number.isSafeInteger(value) && value >= 1)) {
		throw Error('Invalid provider circuit policy');
	}
	if (policy.initialCooldownMs > policy.maxCooldownMs) {
		throw Error('Invalid provider circuit cooldown policy');
	}
	if (policy.probeLeaseMs <= policy.providerTimeoutMs) {
		throw Error('Provider probe lease must exceed provider timeout');
	}
}

export function normalizeProviderOutcome(value: unknown): ProviderAttemptOutcome | null {
	if (!isPlainObject(value)) return null;
	if (value.status === 'success') {
		return hasExactKeys(value, ['status']) ? { status: 'success' } : null;
	}
	if (value.status === 'transient') {
		if (!hasExactKeys(value, ['status', 'reason'])) return null;
		const reason = value.reason;
		if (typeof reason !== 'string' || !TRANSIENT_REASONS.has(reason as ProviderTransientReason)) {
			return null;
		}
		return { status: 'transient', reason: reason as ProviderTransientReason };
	}
	if (value.status === 'throttled') {
		if (!hasExactKeys(value, ['status', 'retryAfter'])) return null;
		const retryAfter = value.retryAfter;
		if (
			typeof retryAfter !== 'number' ||
			!Number.isSafeInteger(retryAfter) ||
			retryAfter < 1
		) {
			return null;
		}
		return { status: 'throttled', retryAfter };
	}
	if (value.status === 'configuration_error') {
		return hasExactKeys(value, ['status']) ? { status: 'configuration_error' } : null;
	}
	if (value.status === 'canceled') {
		return hasExactKeys(value, ['status']) ? { status: 'canceled' } : null;
	}
	return null;
}

function storedOutcome(outcome: ProviderAttemptOutcome): string {
	switch (outcome.status) {
		case 'success':
		case 'throttled':
		case 'configuration_error':
		case 'canceled':
			return outcome.status;
		case 'transient':
			return outcome.reason;
	}
}

function generateAttemptId(): string {
	if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
		return globalThis.crypto.randomUUID();
	}
	const random = Math.random().toString(36).slice(2);
	return `attempt-${Date.now()}-${random}`;
}

function normalizeReserveOptions(value: unknown): {
	emergencyStop: boolean;
	reservedSeconds?: number;
} {
	if (!isPlainObject(value)) throw Error('Invalid provider reservation options');
	const keys = Object.keys(value);
	if (keys.some((key) => key !== 'emergencyStop' && key !== 'reservedSeconds')) {
		throw Error('Invalid provider reservation options');
	}
	let emergencyStop = false;
	if (value.emergencyStop !== undefined) {
		if (typeof value.emergencyStop !== 'boolean') {
			throw Error('Invalid provider reservation options');
		}
		emergencyStop = value.emergencyStop;
	}
	let reservedSeconds: number | undefined;
	if (value.reservedSeconds !== undefined) {
		if (
			typeof value.reservedSeconds !== 'number' ||
			!Number.isSafeInteger(value.reservedSeconds) ||
			value.reservedSeconds < 1
		) {
			throw Error('Invalid provider reservation options');
		}
		reservedSeconds = value.reservedSeconds;
	}
	return reservedSeconds === undefined
		? { emergencyStop }
		: { emergencyStop, reservedSeconds };
}

function denialReasonFor(
	result: Exclude<ProviderReservationResult, { status: 'admitted' }>,
): ProviderDenialReason {
	if (result.status === 'limited') return result.reason;
	return result.status;
}

export function createProviderCircuit(
	store: StoragePort,
	options: {
		limiter: LimiterCore;
		policy?: ProviderCircuitPolicy;
		clock?: () => number;
		admissionGuard?: ProviderAdmissionGuard;
	},
) {
	const limiter = options?.limiter;
	if (!limiter) throw Error('Provider circuit requires a limiter core');
	const admissionGuard = options.admissionGuard;
	if (
		admissionGuard !== undefined &&
		(!isPlainObject(admissionGuard) ||
			typeof admissionGuard.beforeAdmissionInTransaction !== 'function' ||
			(admissionGuard.afterAdmissionInTransaction !== undefined &&
				typeof admissionGuard.afterAdmissionInTransaction !== 'function') ||
			(admissionGuard.recordDenial !== undefined && typeof admissionGuard.recordDenial !== 'function'))
	) {
		throw Error('Invalid provider admission guard');
	}
	const policy = options.policy ?? PROVIDER_CIRCUIT_POLICY;
	validatePolicy(policy);
	const clock = options.clock ?? Date.now;
	const sql = store.sql;

	sql.exec(
		'CREATE TABLE IF NOT EXISTS provider_circuit_state (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN (\'closed\', \'open\', \'configuration_error\')), generation INTEGER NOT NULL, failure_count INTEGER NOT NULL, cooldown_ms INTEGER NOT NULL, retry_after_ms INTEGER NOT NULL, probe_attempt_id TEXT, probe_lease_until_ms INTEGER, updated_at_ms INTEGER NOT NULL)',
	);
	sql.exec(
		'CREATE TABLE IF NOT EXISTS provider_attempts (attempt_id TEXT PRIMARY KEY, client TEXT NOT NULL, at_ms INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN (\'normal\', \'probe\')), generation INTEGER NOT NULL, outcome TEXT, reported_at_ms INTEGER)',
	);
	sql.exec('CREATE INDEX IF NOT EXISTS provider_attempts_at_ms ON provider_attempts (at_ms)');

	function readClock(): number {
		const now = clock();
		if (!Number.isSafeInteger(now) || now < 0) throw Error('Invalid server clock');
		return now;
	}

	function ensureState(now: number): StoredProviderState {
		sql.exec(
			'INSERT OR IGNORE INTO provider_circuit_state (id, state, generation, failure_count, cooldown_ms, retry_after_ms, probe_attempt_id, probe_lease_until_ms, updated_at_ms) VALUES (1, \'closed\', 1, 0, 0, 0, NULL, NULL, ?)',
			now,
		);
		const rows = sql
			.exec(
				'SELECT state, generation, failure_count, cooldown_ms, retry_after_ms, probe_attempt_id, probe_lease_until_ms, updated_at_ms FROM provider_circuit_state WHERE id = 1',
			)
			.toArray();
		if (rows.length !== 1) throw Error('Invalid provider circuit state');
		const row = rows[0];
		const state = row.state;
		if (state !== 'closed' && state !== 'open' && state !== 'configuration_error') {
			throw Error('Invalid provider circuit state');
		}
		const generation = validatePositiveInteger(row.generation);
		const failureCount = validatePositiveInteger(row.failure_count);
		const cooldownMs = validatePositiveInteger(row.cooldown_ms);
		const retryAfterMs = validatePositiveInteger(row.retry_after_ms);
		const probeAttemptId = row.probe_attempt_id;
		const probeLeaseUntilMsRaw = row.probe_lease_until_ms;
		const updatedAtMs = validatePositiveInteger(row.updated_at_ms);
		if (generation < 1) throw Error('Invalid provider circuit state');
		if (probeAttemptId !== null && (typeof probeAttemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(probeAttemptId))) {
			throw Error('Invalid provider circuit state');
		}
		let probeLeaseUntilMs: number | null = null;
		if (probeLeaseUntilMsRaw !== null) {
			probeLeaseUntilMs = validatePositiveInteger(probeLeaseUntilMsRaw);
		}
		if ((probeAttemptId === null) !== (probeLeaseUntilMs === null)) {
			throw Error('Invalid provider circuit state');
		}
		if (state !== 'open' && probeAttemptId !== null) {
			throw Error('Invalid provider circuit state');
		}
		return {
			state,
			generation,
			failureCount,
			cooldownMs,
			retryAfterMs,
			probeAttemptId,
			probeLeaseUntilMs,
			updatedAtMs,
		};
	}

	function writeState(state: StoredProviderState): void {
		sql.exec(
			'UPDATE provider_circuit_state SET state = ?, generation = ?, failure_count = ?, cooldown_ms = ?, retry_after_ms = ?, probe_attempt_id = ?, probe_lease_until_ms = ?, updated_at_ms = ? WHERE id = 1',
			state.state,
			state.generation,
			state.failureCount,
			state.cooldownMs,
			state.retryAfterMs,
			state.probeAttemptId,
			state.probeLeaseUntilMs,
			state.updatedAtMs,
		);
	}

	function pruneAttempts(now: number): void {
		const retentionCutoff = Math.max(0, now - ATTEMPT_RETENTION_MS);
		sql.exec('DELETE FROM provider_attempts WHERE outcome IS NOT NULL AND at_ms < ?', retentionCutoff);
		const pendingCutoff = Math.max(0, now - policy.probeLeaseMs);
		sql.exec('DELETE FROM provider_attempts WHERE outcome IS NULL AND at_ms < ?', pendingCutoff);
		const [countRow] = sql
			.exec('SELECT COUNT(*) AS total FROM provider_attempts')
			.toArray();
		const total = Number(countRow?.total);
		if (!Number.isSafeInteger(total) || total < 0) throw Error('Invalid provider attempt count');
		if (total > policy.maxAttemptRows) {
			sql.exec(
				'DELETE FROM provider_attempts WHERE rowid IN (SELECT rowid FROM provider_attempts ORDER BY at_ms ASC, rowid ASC LIMIT ?)',
				total - policy.maxAttemptRows,
			);
		}
	}

	function retryAfterFromMs(deadlineMs: number, now: number): number {
		return Math.max(1, Math.ceil((deadlineMs - now) / 1000));
	}

	function reportResult(
		applied: boolean,
		state: StoredProviderState,
		now: number,
	): ProviderReportResult {
		return {
			applied,
			state: state.state,
			generation: state.generation,
			retryAfter: state.state === 'open' ? retryAfterFromMs(state.retryAfterMs, now) : null,
		};
	}

	return {
		reserveAttempt(
			client: string,
			reserveOptions: { emergencyStop?: boolean; reservedSeconds?: number } = {},
		): ProviderReservationResult {
			const options = normalizeReserveOptions(reserveOptions);
			const { emergencyStop, reservedSeconds } = options;
			const result = store.transactionSync<ProviderReservationResult>(() => {
				const now = readClock();
				if (admissionGuard) {
					const guardDecision = admissionGuard.beforeAdmissionInTransaction(
						now,
						emergencyStop,
					);
					if (
						guardDecision !== 'allowed' &&
						guardDecision !== 'emergency_stop' &&
						guardDecision !== 'dispatch_cap_reached'
					) {
						throw Error('Invalid provider admission guard decision');
					}
					if (guardDecision === 'emergency_stop') return { status: 'emergency_stop' };
					if (guardDecision === 'dispatch_cap_reached') {
						return { status: 'dispatch_cap_reached' };
					}
				}
				const state = ensureState(now);

				if (state.state === 'configuration_error') {
					return { status: 'provider_configuration_error' };
				}

				let provisionalProbe = false;
				if (state.state === 'open') {
					if (now < state.retryAfterMs) {
						return {
							status: 'provider_unavailable',
							retryAfter: retryAfterFromMs(state.retryAfterMs, now),
						};
					}
					if (
						state.probeAttemptId !== null &&
						state.probeLeaseUntilMs !== null &&
						state.probeLeaseUntilMs > now
					) {
						return {
							status: 'provider_unavailable',
							retryAfter: retryAfterFromMs(state.probeLeaseUntilMs, now),
						};
					}
					provisionalProbe = true;
				}

				const decision = limiter.evaluateInTransaction(client, now, reservedSeconds);
				if (!decision.allowed) {
					return {
						status: 'limited',
						reason: decision.reason,
						retryAfter: decision.retryAfter,
					};
				}

				const attemptId = generateAttemptId();
				if (!ATTEMPT_ID_PATTERN.test(attemptId)) throw Error('Invalid provider attempt id');
				const generation = provisionalProbe ? state.generation + 1 : state.generation;
				const leaseUntil = now + policy.probeLeaseMs;
				if (!Number.isSafeInteger(leaseUntil)) throw Error('Invalid provider lease');

				if (provisionalProbe) {
					state.generation = generation;
					state.probeAttemptId = attemptId;
					state.probeLeaseUntilMs = leaseUntil;
					state.updatedAtMs = now;
					writeState(state);
				}

				limiter.recordInTransaction(client, now, reservedSeconds);
				sql.exec(
					'INSERT INTO provider_attempts (attempt_id, client, at_ms, kind, generation, outcome, reported_at_ms) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
					attemptId,
					client,
					now,
					provisionalProbe ? 'probe' : 'normal',
					generation,
				);
				pruneAttempts(now);
				admissionGuard?.afterAdmissionInTransaction?.(now);

				return { status: 'admitted', attemptId, generation };
			});
			if (result.status !== 'admitted' && admissionGuard?.recordDenial) {
				try {
					admissionGuard.recordDenial(denialReasonFor(result));
				} catch {}
			}
			return result;
		},

		reportAttempt(input: ProviderReportInput): ProviderReportResult {
			if (!isPlainObject(input) || !hasExactKeys(input, ['attemptId', 'generation', 'outcome'])) {
				throw Error('Invalid provider report');
			}
			const attemptId = input.attemptId;
			const generation = input.generation;
			if (typeof attemptId !== 'string' || !ATTEMPT_ID_PATTERN.test(attemptId)) {
				throw Error('Invalid provider report');
			}
			if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
				throw Error('Invalid provider report');
			}
			const outcome = normalizeProviderOutcome(input.outcome);
			if (!outcome) throw Error('Invalid provider report');

			return store.transactionSync<ProviderReportResult>(() => {
				const now = readClock();
				const state = ensureState(now);
				const rows = sql
					.exec(
						'SELECT client, at_ms, kind, generation, outcome FROM provider_attempts WHERE attempt_id = ?',
						attemptId,
					)
					.toArray();
				if (rows.length !== 1) return reportResult(false, state, now);
				const row = rows[0];
				if (row.outcome !== null) return reportResult(false, state, now);

				const rowGeneration = Number(row.generation);
				const kind = row.kind;
				if (rowGeneration !== generation || rowGeneration !== state.generation) {
					return reportResult(false, state, now);
				}
				if (kind !== 'normal' && kind !== 'probe') throw Error('Invalid provider attempt');
				if (kind === 'normal') {
					if (state.state !== 'closed') return reportResult(false, state, now);
				} else if (
					state.state !== 'open' ||
					state.probeAttemptId !== attemptId ||
					state.probeLeaseUntilMs === null ||
					state.probeLeaseUntilMs <= now
				) {
					return reportResult(false, state, now);
				}

				sql.exec(
					'UPDATE provider_attempts SET outcome = ?, reported_at_ms = ? WHERE attempt_id = ?',
					storedOutcome(outcome),
					now,
					attemptId,
				);

				if (outcome.status === 'success') {
					if (kind === 'probe') {
						state.state = 'closed';
						state.generation += 1;
						state.failureCount = 0;
						state.cooldownMs = 0;
						state.retryAfterMs = 0;
						state.probeAttemptId = null;
						state.probeLeaseUntilMs = null;
						state.updatedAtMs = now;
						writeState(state);
					} else {
						state.failureCount = 0;
						state.updatedAtMs = now;
						writeState(state);
					}
				} else if (outcome.status === 'transient') {
					if (kind === 'probe') {
						const nextCooldown = Math.min(
							Math.max(state.cooldownMs * 2, policy.initialCooldownMs),
							policy.maxCooldownMs,
						);
						state.state = 'open';
						state.generation += 1;
						state.cooldownMs = nextCooldown;
						state.retryAfterMs = now + nextCooldown;
						state.probeAttemptId = null;
						state.probeLeaseUntilMs = null;
						state.updatedAtMs = now;
						writeState(state);
					} else {
						const nextFailureCount = state.failureCount + 1;
						if (nextFailureCount >= policy.failureThreshold) {
							state.state = 'open';
							state.generation += 1;
							state.failureCount = nextFailureCount;
							state.cooldownMs = policy.initialCooldownMs;
							state.retryAfterMs = now + policy.initialCooldownMs;
							state.probeAttemptId = null;
							state.probeLeaseUntilMs = null;
						} else {
							state.failureCount = nextFailureCount;
						}
						state.updatedAtMs = now;
						writeState(state);
					}
				} else if (outcome.status === 'configuration_error') {
					state.state = 'configuration_error';
					state.generation += 1;
					state.failureCount = 0;
					state.cooldownMs = 0;
					state.retryAfterMs = 0;
					state.probeAttemptId = null;
					state.probeLeaseUntilMs = null;
					state.updatedAtMs = now;
					writeState(state);
				} else if (outcome.status === 'throttled' || outcome.status === 'canceled') {
					if (kind === 'probe') {
						state.probeAttemptId = null;
						state.probeLeaseUntilMs = null;
						state.updatedAtMs = now;
						writeState(state);
					}
				}

				pruneAttempts(now);
				return reportResult(true, state, now);
			});
		},

		recoverConfiguration(): ProviderReportResult {
			return store.transactionSync<ProviderReportResult>(() => {
				const now = readClock();
				const state = ensureState(now);
				if (state.state !== 'configuration_error') {
					return reportResult(false, state, now);
				}
				state.state = 'closed';
				state.generation += 1;
				state.failureCount = 0;
				state.cooldownMs = 0;
				state.retryAfterMs = 0;
				state.probeAttemptId = null;
				state.probeLeaseUntilMs = null;
				state.updatedAtMs = now;
				writeState(state);
				return reportResult(true, state, now);
			});
		},

		status(): ProviderReportResult {
			return store.transactionSync<ProviderReportResult>(() => {
				const now = readClock();
				const state = ensureState(now);
				return reportResult(false, state, now);
			});
		},
	};
}

export type ProviderCircuit = ReturnType<typeof createProviderCircuit>;
