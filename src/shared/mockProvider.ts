export const MOCK_TRANSLATION_TEXT = 'Please leave the package at the front desk.';

export const MOCK_TRANSLATION_FIXTURE = Object.freeze({
	mode: 'mock',
	sourceLanguage: 'es',
	targetLanguage: 'en',
	text: MOCK_TRANSLATION_TEXT,
});

export const MOCK_PROVIDER_TIMEOUT_MS = 8_000;
export const MOCK_PROVIDER_FALLBACK_RETRY_AFTER_SECONDS = 30;

export type ProviderErrorCode =
	| 'provider_unavailable'
	| 'provider_throttled'
	| 'provider_configuration_error';

export type ProviderThrottleCode = 'provider_throttled';

export interface MockTranslation {
	mode: 'mock';
	sourceLanguage: 'es';
	targetLanguage: 'en';
	text: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateMockTranslationResponse(value: unknown): MockTranslation | null {
	if (!isPlainObject(value)) return null;

	const keys = Object.keys(value);
	const expectedKeys = ['mode', 'sourceLanguage', 'targetLanguage', 'text'];
	if (keys.length !== expectedKeys.length) return null;
	if (!expectedKeys.every((key) => Object.hasOwn(value, key))) return null;

	if (value.mode !== 'mock') return null;
	if (value.sourceLanguage !== 'es') return null;
	if (value.targetLanguage !== 'en') return null;
	if (typeof value.text !== 'string') return null;

	const text = value.text.trim();
	if (text.length === 0 || text.length > 1000) return null;

	return {
		mode: 'mock',
		sourceLanguage: 'es',
		targetLanguage: 'en',
		text,
	};
}

export function isExactMockTranslationResponse(value: unknown): boolean {
	if (!validateMockTranslationResponse(value)) return false;
	return isPlainObject(value) && value.text === MOCK_TRANSLATION_TEXT;
}

export function parseRetryAfterSeconds(
	value: string | null | undefined,
	nowMs: number = Date.now(),
): number | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		if (Number.isSafeInteger(seconds) && seconds >= 1) return seconds;
		return null;
	}
	const dateMs = Date.parse(trimmed);
	if (!Number.isFinite(dateMs)) return null;
	const seconds = Math.ceil((dateMs - nowMs) / 1000);
	if (!Number.isSafeInteger(seconds)) return null;
	return Math.max(1, seconds);
}

export function providerRetryAfterSeconds(
	value: string | null | undefined,
	nowMs: number = Date.now(),
): number {
	return parseRetryAfterSeconds(value, nowMs) ?? MOCK_PROVIDER_FALLBACK_RETRY_AFTER_SECONDS;
}
