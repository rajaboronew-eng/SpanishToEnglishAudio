import { inspectTurnstileProtection } from '../../../src/shared/turnstileServer.ts';

export const BUDGET_GUARD_PROFILE = 'budget-guard-test';

export const BUDGET_GUARD_POLICY = Object.freeze({
	providerMode: 'mock',
	paidExecutionEnabled: false,
	dailyPaidBudgetMicroUsd: 0,
	monthlyPaidBudgetMicroUsd: 0,
	referenceRateMicroUsdPerAudioHour: 111_000,
	minimumEstimateSeconds: 10,
	// Admission caps shared with the limiter core.
	minute: 2,
	daily: 5,
	site: 90,
	siteMinute: 8,
	starts24h: 90,
	audioHourSeconds: 1_620,
	audioDaySeconds: 5_400,
	audio24hSeconds: 5_400,
	reservationSeconds: 60,
});

export type BudgetGuardPolicy = typeof BUDGET_GUARD_POLICY;

export type BudgetGuardInspection =
	| { mode: 'off' }
	| { mode: 'invalid'; errors: string[] }
	| {
			mode: 'test';
			config: {
				emergencyStop: boolean;
				policy: BudgetGuardPolicy;
			};
	  };

const BUDGET_POLICY_KEYS = [
	'minute',
	'daily',
	'site',
	'siteMinute',
	'starts24h',
	'audioHourSeconds',
	'audioDaySeconds',
	'audio24hSeconds',
	'reservationSeconds',
	'referenceRateMicroUsdPerAudioHour',
	'minimumEstimateSeconds',
] as const;

const SUSPICIOUS_ENV_PATTERNS = [
	/(?:^|_)(?:GROQ|OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE|AZURE|AWS|ELEVENLABS|ASSEMBLYAI|DEEPL|WHISPER|TTS|BILLING|STRIPE)(?:_|$)/i,
	/(?:^|_)(?:LIVE|PRODUCTION|REAL|PAID)_(?:PROVIDER|TRANSLATION|AUDIO|API|EXECUTION|ENABLED|MODE|CREDENTIAL|KEY|TOKEN)/i,
	/(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|CREDENTIALS?|AUTH_TOKEN|BEARER_TOKEN)$/i,
	/(?:PROVIDER|LIVE|PAID).*(?:URL|ENDPOINT|MODEL|TOKEN)/i,
];

const SPECIAL_BUDGET_ENV_KEYS = new Set([
	'BUDGET_GUARD_TEST',
	'BUDGET_EMERGENCY_STOP',
	'PROVIDER_MODE',
	'PAID_EXECUTION_ENABLED',
	'PROVIDER_CIRCUIT_TEST',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isZeroBudgetText(value: unknown): boolean {
	return typeof value === 'string' && /^0+(?:\.0+)?$/.test(value.trim());
}

function isPaidBudgetEnvKey(key: string): boolean {
	if (SPECIAL_BUDGET_ENV_KEYS.has(key)) return false;
	if (!/BUDGET/i.test(key)) return false;
	return /(?:PAID|PROVIDER|USD|MICRO|DAILY|MONTHLY)/i.test(key);
}

function isSuspiciousEnvKey(key: string): boolean {
	if (SPECIAL_BUDGET_ENV_KEYS.has(key)) return false;
	if (key.startsWith('TURNSTILE_') || key === 'USAGE' || key === 'ASSETS') return false;
	if (isPaidBudgetEnvKey(key)) return false;
	return SUSPICIOUS_ENV_PATTERNS.some((pattern) => pattern.test(key));
}

export function validateBudgetGuardPolicy(policy: unknown): boolean {
	if (!isPlainObject(policy)) return false;
	if (policy.providerMode !== 'mock') return false;
	if (policy.paidExecutionEnabled !== false) return false;
	if (policy.dailyPaidBudgetMicroUsd !== 0 || policy.monthlyPaidBudgetMicroUsd !== 0) {
		return false;
	}
	if (
		typeof policy.referenceRateMicroUsdPerAudioHour !== 'number' ||
		!Number.isSafeInteger(policy.referenceRateMicroUsdPerAudioHour) ||
		policy.referenceRateMicroUsdPerAudioHour < 1
	) {
		return false;
	}
	if (
		typeof policy.minimumEstimateSeconds !== 'number' ||
		!Number.isSafeInteger(policy.minimumEstimateSeconds) ||
		policy.minimumEstimateSeconds < 1
	) {
		return false;
	}
	for (const key of BUDGET_POLICY_KEYS) {
		const value = policy[key];
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return false;
	}
	if (
		policy.reservationSeconds > policy.audioHourSeconds ||
		policy.reservationSeconds > policy.audioDaySeconds ||
		policy.reservationSeconds > policy.audio24hSeconds
	) {
		return false;
	}
	if (policy.minimumEstimateSeconds > 86_400) return false;
	return true;
}

export function inspectBudgetGuardEnv(
	env: Record<string, unknown> | undefined,
): BudgetGuardInspection {
	if (!isPlainObject(env)) {
		return env?.BUDGET_EMERGENCY_STOP !== undefined
			? { mode: 'invalid', errors: ['Budget guard requires server configuration.'] }
			: { mode: 'off' };
	}

	if (env.BUDGET_GUARD_TEST === undefined) {
		if (env.BUDGET_EMERGENCY_STOP !== undefined) {
			return {
				mode: 'invalid',
				errors: ['BUDGET_EMERGENCY_STOP requires BUDGET_GUARD_TEST=1.'],
			};
		}
		return { mode: 'off' };
	}

	const errors: string[] = [];
	if (env.BUDGET_GUARD_TEST !== '1') {
		errors.push('BUDGET_GUARD_TEST must be 1.');
	}
	if (env.TURNSTILE_PROTECTED !== '1') errors.push('TURNSTILE_PROTECTED must be 1.');
	if (env.TURNSTILE_TEST_MODE !== '1') errors.push('TURNSTILE_TEST_MODE must be 1.');
	if (env.LIMIT_MOCK_ADMISSIONS !== '1') errors.push('LIMIT_MOCK_ADMISSIONS must be 1.');
	if (env.PROVIDER_CIRCUIT_TEST !== '1') errors.push('PROVIDER_CIRCUIT_TEST must be 1.');

	const protection = inspectTurnstileProtection(env);
	if (protection.mode !== 'test' || protection.config.providerCircuit !== true) {
		errors.push('Budget guard requires valid Turnstile test protection with provider circuit enabled.');
	}

	let emergencyStop = false;
	if (env.BUDGET_EMERGENCY_STOP !== undefined) {
		if (env.BUDGET_EMERGENCY_STOP === '1') emergencyStop = true;
		else if (env.BUDGET_EMERGENCY_STOP !== '0') {
			errors.push('BUDGET_EMERGENCY_STOP must be 0 or 1.');
		}
	}

	if (env.PROVIDER_MODE !== undefined && env.PROVIDER_MODE !== 'mock') {
		errors.push('PROVIDER_MODE must remain mock during budget guard tests.');
	}
	if (env.PAID_EXECUTION_ENABLED !== undefined && env.PAID_EXECUTION_ENABLED !== '0') {
		errors.push('PAID_EXECUTION_ENABLED must be 0 during budget guard tests.');
	}

	for (const key of Object.keys(env)) {
		if (isSuspiciousEnvKey(key)) {
			errors.push(`Suspicious paid or live provider configuration key: ${key}.`);
			continue;
		}
		if (isPaidBudgetEnvKey(key) && !isZeroBudgetText(env[key])) {
			errors.push(`Paid provider budget must remain zero: ${key}.`);
		}
	}

	if (!validateBudgetGuardPolicy(BUDGET_GUARD_POLICY)) {
		errors.push('Budget guard policy is invalid.');
	}

	if (errors.length > 0) return { mode: 'invalid', errors };
	return {
		mode: 'test',
		config: {
			emergencyStop,
			policy: BUDGET_GUARD_POLICY,
		},
	};
}

export function validateBudgetGuardEnv(env: Record<string, unknown> | undefined): {
	ok: boolean;
	errors: string[];
} {
	const inspected = inspectBudgetGuardEnv(env);
	if (inspected.mode === 'test') return { ok: true, errors: [] };
	if (inspected.mode === 'invalid') return { ok: false, errors: inspected.errors };
	return { ok: false, errors: ['BUDGET_GUARD_TEST must be set to 1 for the isolated budget guard profile.'] };
}

export function budgetEstimateSeconds(durationSeconds: number): number {
	if (
		typeof durationSeconds !== 'number' ||
		!Number.isFinite(durationSeconds) ||
		durationSeconds < 0
	) {
		throw Error('Invalid audio duration for budget estimate');
	}
	return Math.max(
		BUDGET_GUARD_POLICY.minimumEstimateSeconds,
		Math.ceil(durationSeconds),
	);
}

export function estimateFutureAudioSpendMicroUsd(durationSeconds: number): number {
	const seconds = budgetEstimateSeconds(durationSeconds);
	return Math.ceil(
		(BUDGET_GUARD_POLICY.referenceRateMicroUsdPerAudioHour * seconds) / 3_600,
	);
}

export function amountMicroUsdForReservedSeconds(reservedSeconds: number): number {
	if (
		typeof reservedSeconds !== 'number' ||
		!Number.isSafeInteger(reservedSeconds) ||
		reservedSeconds < 0
	) {
		throw Error('Invalid reserved audio seconds');
	}
	return Math.ceil(
		(BUDGET_GUARD_POLICY.referenceRateMicroUsdPerAudioHour * reservedSeconds) / 3_600,
	);
}

export function formatMicroUsdAsUsd(microUsd: number): string {
	if (typeof microUsd !== 'number' || !Number.isSafeInteger(microUsd) || microUsd < 0) {
		throw Error('Invalid micro-USD amount');
	}
	if (microUsd === 0) return '$0.00';
	const whole = Math.floor(microUsd / 1_000_000);
	const fraction = String(microUsd % 1_000_000).padStart(6, '0').replace(/0+$/, '');
	const padded = fraction.length < 2 ? fraction.padEnd(2, '0') : fraction;
	return `$${whole}.${padded}`;
}
