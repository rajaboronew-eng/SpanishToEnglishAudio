import { ADMISSION_DENIAL_REASONS, type StoragePort } from './limiter.ts';
import type { ProviderAdmissionGuardDecision } from './providerCircuit.ts';
import { MAX_LIVE_AUDIO_DISPATCH_CAP } from './liveAudioPolicy.ts';

export const LIVE_AUDIO_DENIAL_REASONS = Object.freeze([
	...ADMISSION_DENIAL_REASONS,
	'emergency_stop',
	'verification_token_invalid',
	'verification_failed',
	'verification_unavailable',
	'provider_unavailable',
	'provider_configuration_error',
	'dispatch_cap_reached',
] as const);

export type LiveAudioDenialReason = (typeof LIVE_AUDIO_DENIAL_REASONS)[number];

const ALLOWED_DENIAL_REASONS = new Set<string>(LIVE_AUDIO_DENIAL_REASONS);
const COUNT_CAP = 1_000_000;
const UTC_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type LiveAudioGuardReport = {
	dispatchCount: number;
	dispatchCap: number;
	updatedAtMs: number | null;
};

export type LiveAudioGuard = {
	setDispatchCap(cap: number): void;
	prepareInTransaction(now: number, emergencyStop: boolean): ProviderAdmissionGuardDecision;
	afterAdmissionInTransaction(now: number): void;
	recordDenial(reason: string): { reason: LiveAudioDenialReason; utcDay: string; count: number };
	report(): LiveAudioGuardReport;
};

function validateCap(cap: number): number {
	if (
		typeof cap !== 'number' ||
		!Number.isSafeInteger(cap) ||
		cap < 1 ||
		cap > MAX_LIVE_AUDIO_DISPATCH_CAP
	) {
		throw Error('Invalid live audio dispatch cap');
	}
	return cap;
}

function validateClock(now: number): number {
	if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
		throw Error('Invalid server clock');
	}
	return now;
}

export function utcDayFromLiveAudioMs(now: number): string {
	validateClock(now);
	return new Date(now).toISOString().slice(0, 10);
}

export function isLiveAudioDenialReason(value: unknown): value is LiveAudioDenialReason {
	return typeof value === 'string' && ALLOWED_DENIAL_REASONS.has(value);
}

export function createLiveAudioGuard(
	store: StoragePort,
	options: { dispatchCap: number; clock?: () => number },
): LiveAudioGuard {
	let dispatchCap = validateCap(options.dispatchCap);
	const clock = options.clock ?? Date.now;
	const sql = store.sql;
	sql.exec(
		'CREATE TABLE IF NOT EXISTS live_audio_guard_state (id INTEGER PRIMARY KEY CHECK (id = 1), dispatch_count INTEGER NOT NULL CHECK (dispatch_count >= 0), updated_at_ms INTEGER NOT NULL)',
	);
	sql.exec(
		'CREATE TABLE IF NOT EXISTS live_audio_denial_counters (reason TEXT PRIMARY KEY, utc_day TEXT NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), updated_at_ms INTEGER NOT NULL)',
	);

	function readCount(): { count: number; updatedAtMs: number | null } {
		const rows = sql
			.exec('SELECT dispatch_count, updated_at_ms FROM live_audio_guard_state WHERE id = 1')
			.toArray();
		if (rows.length > 1) throw Error('Invalid live audio guard state');
		if (rows.length === 0) return { count: 0, updatedAtMs: null };
		const count = Number(rows[0].dispatch_count);
		const updatedAtMs = Number(rows[0].updated_at_ms);
		if (
			!Number.isSafeInteger(count) ||
			count < 0 ||
			!Number.isSafeInteger(updatedAtMs) ||
			updatedAtMs < 0
		) {
			throw Error('Invalid live audio guard state');
		}
		return { count, updatedAtMs };
	}

	return {
		setDispatchCap(cap: number): void {
			dispatchCap = validateCap(cap);
		},
		prepareInTransaction(now, emergencyStop) {
			validateClock(now);
			if (typeof emergencyStop !== 'boolean') throw Error('Invalid emergency stop flag');
			if (emergencyStop) return 'emergency_stop';
			const { count } = readCount();
			return count >= dispatchCap ? 'dispatch_cap_reached' : 'allowed';
		},
		afterAdmissionInTransaction(now) {
			validateClock(now);
			const { count } = readCount();
			const next = count + 1;
			if (!Number.isSafeInteger(next) || next > dispatchCap) {
				throw Error('Invalid live audio dispatch count');
			}
			if (count === 0) {
				sql.exec(
					'INSERT INTO live_audio_guard_state (id, dispatch_count, updated_at_ms) VALUES (1, 1, ?)',
					now,
				);
			} else {
				sql.exec(
					'UPDATE live_audio_guard_state SET dispatch_count = ?, updated_at_ms = ? WHERE id = 1',
					next,
					now,
				);
			}
		},
		recordDenial(reason) {
			if (!isLiveAudioDenialReason(reason)) throw Error('Invalid live audio denial reason');
			return store.transactionSync(() => {
				const now = validateClock(clock());
				const utcDay = utcDayFromLiveAudioMs(now);
				const rows = sql
					.exec(
						'SELECT utc_day, count FROM live_audio_denial_counters WHERE reason = ?',
						reason,
					)
					.toArray();
				if (rows.length > 1) throw Error('Invalid live audio denial counter');
				let count = 1;
				if (rows.length === 1) {
					const previousDay = rows[0].utc_day;
					const previousCount = Number(rows[0].count);
					if (
						typeof previousDay !== 'string' ||
						!UTC_DAY_PATTERN.test(previousDay) ||
						!Number.isSafeInteger(previousCount) ||
						previousCount < 0 ||
						previousCount > COUNT_CAP
					) {
						throw Error('Invalid live audio denial counter');
					}
					if (previousDay === utcDay) count = Math.min(previousCount + 1, COUNT_CAP);
					sql.exec(
						'UPDATE live_audio_denial_counters SET utc_day = ?, count = ?, updated_at_ms = ? WHERE reason = ?',
						utcDay,
						count,
						now,
						reason,
					);
				} else {
					sql.exec(
						'INSERT INTO live_audio_denial_counters (reason, utc_day, count, updated_at_ms) VALUES (?, ?, ?, ?)',
						reason,
						utcDay,
						count,
						now,
					);
				}
				return { reason, utcDay, count };
			});
		},
		report() {
			const { count, updatedAtMs } = readCount();
			return { dispatchCount: count, dispatchCap, updatedAtMs };
		},
	};
}
