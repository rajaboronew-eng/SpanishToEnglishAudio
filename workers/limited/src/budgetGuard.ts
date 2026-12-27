import { ADMISSION_DENIAL_REASONS, type StoragePort } from './limiter.ts';

export const BUDGET_DENIAL_REASONS = Object.freeze([
	...ADMISSION_DENIAL_REASONS,
	'emergency_stop',
	'verification_token_invalid',
	'verification_failed',
	'verification_unavailable',
	'provider_unavailable',
	'provider_configuration_error',
] as const);

export type BudgetDenialReason = (typeof BUDGET_DENIAL_REASONS)[number];

const ALLOWED_REASONS = new Set<string>(BUDGET_DENIAL_REASONS);
const COUNT_CAP = 1_000_000;
const UTC_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type BudgetGuardCore = {
	prepareInTransaction(now: number, emergencyStop: boolean): 'allowed' | 'emergency_stop';
	recordDenial(reason: string): { reason: BudgetDenialReason; utcDay: string; count: number };
};

function readClock(clock: () => number): number {
	const now = clock();
	if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
		throw Error('Invalid server clock');
	}
	return now;
}

export function utcDayFromMs(now: number): string {
	if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
		throw Error('Invalid server clock');
	}
	return new Date(now).toISOString().slice(0, 10);
}

export function isBudgetDenialReason(value: unknown): value is BudgetDenialReason {
	return typeof value === 'string' && ALLOWED_REASONS.has(value);
}

export function createBudgetGuardCore(
	store: StoragePort,
	clock: () => number = Date.now,
): BudgetGuardCore {
	const sql = store.sql;
	sql.exec(
		'CREATE TABLE IF NOT EXISTS budget_guard_state (id INTEGER PRIMARY KEY CHECK (id = 1), emergency_stop INTEGER NOT NULL CHECK (emergency_stop IN (0, 1)), updated_at_ms INTEGER NOT NULL)',
	);
	sql.exec(
		'CREATE TABLE IF NOT EXISTS budget_denial_counters (reason TEXT PRIMARY KEY, utc_day TEXT NOT NULL, count INTEGER NOT NULL CHECK (count >= 0), updated_at_ms INTEGER NOT NULL)',
	);

	return {
		prepareInTransaction(now: number, emergencyStop: boolean): 'allowed' | 'emergency_stop' {
			if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
				throw Error('Invalid server clock');
			}
			if (typeof emergencyStop !== 'boolean') throw Error('Invalid emergency stop flag');
			const existing = sql.exec('SELECT emergency_stop FROM budget_guard_state WHERE id = 1').toArray();
			if (existing.length > 1) throw Error('Invalid budget guard state');
			if (existing.length === 1) {
				const value = Number(existing[0].emergency_stop);
				if (value !== 0 && value !== 1) throw Error('Invalid budget guard state');
				sql.exec(
					'UPDATE budget_guard_state SET emergency_stop = ?, updated_at_ms = ? WHERE id = 1',
					emergencyStop ? 1 : 0,
					now,
				);
			} else {
				sql.exec(
					'INSERT INTO budget_guard_state (id, emergency_stop, updated_at_ms) VALUES (1, ?, ?)',
					emergencyStop ? 1 : 0,
					now,
				);
			}
			return emergencyStop ? 'emergency_stop' : 'allowed';
		},

		recordDenial(reason: string) {
			if (!isBudgetDenialReason(reason)) throw Error('Invalid budget denial reason');
			return store.transactionSync(() => {
				const now = readClock(clock);
				const utcDay = utcDayFromMs(now);
				const rows = sql
					.exec(
						'SELECT utc_day, count FROM budget_denial_counters WHERE reason = ?',
						reason,
					)
					.toArray();
				if (rows.length > 1) throw Error('Invalid budget denial counter');
				let count = 1;
				if (rows.length === 1) {
					const row = rows[0];
					const previousDay = row.utc_day;
					const previousCount = Number(row.count);
					if (
						typeof previousDay !== 'string' ||
						!UTC_DAY_PATTERN.test(previousDay) ||
						!Number.isSafeInteger(previousCount) ||
						previousCount < 0 ||
						previousCount > COUNT_CAP
					) {
						throw Error('Invalid budget denial counter');
					}
					if (previousDay === utcDay) count = Math.min(previousCount + 1, COUNT_CAP);
					sql.exec(
						'UPDATE budget_denial_counters SET utc_day = ?, count = ?, updated_at_ms = ? WHERE reason = ?',
						utcDay,
						count,
						now,
						reason,
					);
				} else {
					sql.exec(
						'INSERT INTO budget_denial_counters (reason, utc_day, count, updated_at_ms) VALUES (?, ?, ?, ?)',
						reason,
						utcDay,
						count,
						now,
					);
				}
				return { reason, utcDay, count };
			});
		},
	};
}
