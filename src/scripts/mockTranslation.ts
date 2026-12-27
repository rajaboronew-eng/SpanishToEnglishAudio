import {
	validateMockTranslationResponse,
	type MockTranslation,
} from '../shared/mockProvider';

export { validateMockTranslationResponse, type MockTranslation };

export const DEMO_REQUEST_TIMEOUT_MS = 25_000;

export type MockTranslationErrorCode =
	| 'offline'
	| 'rate-limited'
	| 'provider-throttled'
	| 'provider-unavailable'
	| 'provider-configuration'
	| 'emergency-stop'
	| 'budget-guard-unavailable'
	| 'server'
	| 'invalid-response'
	| 'network';

export type MockTranslationRateLimitReason =
	| 'client_minute'
	| 'client_day'
	| 'site_day'
	| 'site_minute'
	| 'starts_24h'
	| 'audio_day'
	| 'audio_hour'
	| 'audio_24h';

export class MockTranslationError extends Error {
	code: MockTranslationErrorCode;
	status: number | null;
	reason: MockTranslationRateLimitReason | null;
	retryAfter: number | null;

	constructor(
		code: MockTranslationErrorCode,
		message: string,
		status: number | null = null,
		options: { reason?: MockTranslationRateLimitReason | null; retryAfter?: number | null } = {},
	) {
		super(message);
		this.name = 'MockTranslationError';
		this.code = code;
		this.status = status;
		this.reason = options.reason ?? null;
		this.retryAfter = options.retryAfter ?? null;
	}
}

function parseRetryAfter(value: string | null): number | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	const seconds = Number(trimmed);
	return Number.isSafeInteger(seconds) && seconds >= 1 ? seconds : null;
}

function parseErrorCode(value: unknown): string | null {
	if (!isPlainObject(value) || typeof value.error !== 'string') return null;
	return value.error;
}

const RATE_LIMIT_REASONS = new Set<MockTranslationRateLimitReason>([
	'client_minute',
	'client_day',
	'site_day',
	'site_minute',
	'starts_24h',
	'audio_day',
	'audio_hour',
	'audio_24h',
]);

function parseRateLimitReason(value: unknown): MockTranslationRateLimitReason | null {
	const error = parseErrorCode(value);
	if (typeof error === 'string' && RATE_LIMIT_REASONS.has(error as MockTranslationRateLimitReason)) {
		return error as MockTranslationRateLimitReason;
	}
	return null;
}

export function isLoopbackHost(hostname: string): boolean {
	const normalized = hostname.trim().toLowerCase();
	return (
		normalized === 'localhost' ||
		normalized === '127.0.0.1' ||
		normalized === '::1' ||
		normalized === '[::1]'
	);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function requestMockTranslation(
	signal: AbortSignal,
	options: { turnstileToken?: string | null } = {},
): Promise<MockTranslation> {
	if (typeof navigator !== 'undefined' && navigator.onLine === false) {
		throw new MockTranslationError('offline', 'Browser reports offline');
	}

	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json',
	};
	if (typeof options.turnstileToken === 'string' && options.turnstileToken.length > 0) {
		headers['X-Turnstile-Token'] = options.turnstileToken;
	}

	let response: Response;
	try {
		response = await fetch('/api/translate', {
			method: 'POST',
			headers,
			body: JSON.stringify({ mode: 'mock' }),
			credentials: 'omit',
			referrerPolicy: 'no-referrer',
			cache: 'no-store',
			redirect: 'error',
			mode: 'same-origin',
			signal,
		});
	} catch (error) {
		if (signal.aborted) throw error;
		throw new MockTranslationError('network', 'Local demo endpoint could not be reached');
	}

	if (!response.ok) {
		let errorBody: unknown = null;
		try {
			errorBody = await response.json();
		} catch {}
		const errorCode = parseErrorCode(errorBody);
		const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));

		if (response.status === 429) {
			if (errorCode === 'provider_throttled') {
				throw new MockTranslationError(
					'provider-throttled',
					'Simulated translation provider is throttled',
					429,
					{ retryAfter },
				);
			}
			const reason = parseRateLimitReason(errorBody);
			throw new MockTranslationError(
				'rate-limited',
				'Local demo endpoint is rate limited',
				429,
				{ reason, retryAfter },
			);
		}
		if (response.status === 503 && errorCode === 'provider_configuration_error') {
			throw new MockTranslationError(
				'provider-configuration',
				'Simulated translation provider has a configuration error',
				503,
			);
		}
		if (response.status === 503 && errorCode === 'provider_unavailable') {
			throw new MockTranslationError(
				'provider-unavailable',
				'Simulated translation provider is unavailable',
				503,
				{ retryAfter },
			);
		}
		if (response.status === 503 && errorCode === 'emergency_stop') {
			throw new MockTranslationError(
				'emergency-stop',
				'Local demo budget guard emergency stop is active',
				503,
			);
		}
		if (response.status === 503 && errorCode === 'budget_guard_unavailable') {
			throw new MockTranslationError(
				'budget-guard-unavailable',
				'Local demo budget guard is unavailable or misconfigured',
				503,
			);
		}
		throw new MockTranslationError('server', 'Local demo endpoint returned an error', response.status);
	}

	const contentType = response.headers.get('Content-Type');
	const mediaType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
	if (mediaType !== 'application/json') {
		throw new MockTranslationError('invalid-response', 'Local demo endpoint did not return JSON');
	}

	let raw: string;
	try {
		raw = await response.text();
	} catch (error) {
		if (signal.aborted) throw error;
		throw new MockTranslationError('network', 'Local demo response could not be read');
	}

	if (raw.length > 4096) {
		throw new MockTranslationError('invalid-response', 'Local demo response was too large');
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new MockTranslationError('invalid-response', 'Local demo response was not valid JSON');
	}

	const validated = validateMockTranslationResponse(parsed);
	if (!validated) {
		throw new MockTranslationError('invalid-response', 'Local demo response did not match the expected sample');
	}
	return validated;
}
