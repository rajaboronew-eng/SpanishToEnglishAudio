import { CANONICAL_WAV_MAX_BYTES } from '../shared/canonicalWav';

export const LIVE_AUDIO_CLIENT_TIMEOUT_MS = 40_000;
export const LIVE_AUDIO_ENDPOINT = '/api/translate-audio';
const MAX_RESPONSE_CHARS = 32_768;
const MAX_TEXT_LENGTH = 4_000;
const MAX_TOKEN_LENGTH = 2_048;

export type LiveAudioProfile = 'test' | 'live';

export type LiveAudioTranslationErrorCode =
	| 'offline'
	| 'network'
	| 'timeout'
	| 'canceled'
	| 'rate-limited'
	| 'provider-throttled'
	| 'provider-unavailable'
	| 'provider-configuration'
	| 'emergency-stop'
	| 'dispatch-cap'
	| 'unavailable'
	| 'verification'
	| 'invalid-request'
	| 'invalid-response'
	| 'server';

export type LiveAudioRateLimitReason =
	| 'client_minute'
	| 'client_day'
	| 'site_day'
	| 'site_minute'
	| 'starts_24h'
	| 'audio_day'
	| 'audio_hour'
	| 'audio_24h';

const RATE_LIMIT_REASONS = new Set<string>([
	'client_minute',
	'client_day',
	'site_day',
	'site_minute',
	'starts_24h',
	'audio_day',
	'audio_hour',
	'audio_24h',
]);

const VERIFICATION_ERRORS = new Set<string>([
	'verification_token_invalid',
	'verification_failed',
	'verification_unavailable',
	'verification_misconfigured',
	'verification_not_configured',
	'verification_timeout',
	'verification_hostname_mismatch',
	'verification_action_mismatch',
]);

export interface LiveAudioTranslationResult {
	mode: LiveAudioProfile;
	text: string;
}

export class LiveAudioTranslationError extends Error {
	code: LiveAudioTranslationErrorCode;
	status: number | null;
	reason: string | null;
	retryAfter: number | null;

	constructor(
		code: LiveAudioTranslationErrorCode,
		message: string,
		options: {
			status?: number | null;
			reason?: string | null;
			retryAfter?: number | null;
		} = {},
	) {
		super(message);
		this.name = 'LiveAudioTranslationError';
		this.code = code;
		this.status = options.status ?? null;
		this.reason = options.reason ?? null;
		this.retryAfter = options.retryAfter ?? null;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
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
	return value.error.length <= 128 ? value.error : null;
}

function validateToken(token: string): boolean {
	if (typeof token !== 'string') return false;
	if (token.length < 1 || token.length > MAX_TOKEN_LENGTH) return false;
	if (token !== token.trim() || token.includes(',')) return false;
	for (let index = 0; index < token.length; index += 1) {
		const code = token.charCodeAt(index);
		if (code < 0x21 || code > 0x7e) return false;
	}
	return true;
}

function validateResult(value: unknown, expectedMode: LiveAudioProfile): LiveAudioTranslationResult | null {
	if (!isPlainObject(value)) return null;
	const keys = Object.keys(value);
	if (keys.length !== 2 || !Object.hasOwn(value, 'mode') || !Object.hasOwn(value, 'text')) {
		return null;
	}
	if (value.mode !== expectedMode || typeof value.text !== 'string') return null;
	const text = value.text.trim();
	if (text.length < 1 || text.length > MAX_TEXT_LENGTH) return null;
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
	return { mode: expectedMode, text };
}

function mapErrorResponse(
	status: number,
	errorCode: string | null,
	retryAfter: number | null,
): LiveAudioTranslationError {
	if (status === 429) {
		if (errorCode === 'provider_throttled') {
			return new LiveAudioTranslationError(
				'provider-throttled',
				'The transcription provider is temporarily throttled',
				{ status, reason: errorCode, retryAfter },
			);
		}
		const reason = errorCode && RATE_LIMIT_REASONS.has(errorCode) ? errorCode : null;
		return new LiveAudioTranslationError(
			'rate-limited',
			'This local audio translation test has reached an admission limit',
			{ status, reason, retryAfter },
		);
	}
	if (errorCode === 'provider_configuration_error') {
		return new LiveAudioTranslationError(
			'provider-configuration',
			'The local audio provider is misconfigured',
			{ status, reason: errorCode },
		);
	}
	if (errorCode === 'provider_unavailable' || (status === 503 && errorCode === 'usage_unavailable')) {
		return new LiveAudioTranslationError(
			'provider-unavailable',
			'The transcription provider or its local circuit is unavailable',
			{ status, reason: errorCode, retryAfter },
		);
	}
	if (errorCode === 'live_audio_emergency_stop' || errorCode === 'emergency_stop') {
		return new LiveAudioTranslationError('emergency-stop', 'The local live audio emergency stop is active', {
			status,
			reason: errorCode,
		});
	}
	if (errorCode === 'local_dispatch_cap_reached') {
		return new LiveAudioTranslationError('dispatch-cap', 'The local live dispatch safety cap was reached', {
			status,
			reason: errorCode,
		});
	}
	if (errorCode === 'live_audio_unavailable') {
		return new LiveAudioTranslationError(
			'unavailable',
			'Live audio translation is not enabled or configured in this local profile',
			{ status, reason: errorCode },
		);
	}
	if (errorCode && VERIFICATION_ERRORS.has(errorCode)) {
		return new LiveAudioTranslationError(
			'verification',
			'Cloudflare verification did not accept the request',
			{ status, reason: errorCode },
		);
	}
	if (status === 400 || status === 413 || status === 415) {
		return new LiveAudioTranslationError(
			'invalid-request',
			'The local server rejected the converted audio request',
			{ status, reason: errorCode },
		);
	}
	if (status === 499 || errorCode === 'request_canceled') {
		return new LiveAudioTranslationError('canceled', 'The local server canceled the request', {
			status,
			reason: errorCode,
		});
	}
	return new LiveAudioTranslationError('server', 'The local audio translation endpoint returned an error', {
		status,
		reason: errorCode,
	});
}

export async function requestLiveAudioTranslation(
	wavBytes: Uint8Array,
	turnstileToken: string,
	options: {
		signal?: AbortSignal;
		expectedMode: LiveAudioProfile;
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
	},
): Promise<LiveAudioTranslationResult> {
	if (
		!(wavBytes instanceof Uint8Array) ||
		wavBytes.byteLength < 1 ||
		wavBytes.byteLength > CANONICAL_WAV_MAX_BYTES
	) {
		throw new LiveAudioTranslationError('invalid-request', 'Canonical audio bytes are invalid');
	}
	if (!validateToken(turnstileToken)) {
		throw new LiveAudioTranslationError('verification', 'A fresh verification token is required');
	}
	if (options.expectedMode !== 'test' && options.expectedMode !== 'live') {
		throw new LiveAudioTranslationError('unavailable', 'This build has no valid live audio profile');
	}
	if (typeof navigator !== 'undefined' && navigator.onLine === false) {
		throw new LiveAudioTranslationError('offline', 'Browser reports offline');
	}

	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	if (typeof fetchImpl !== 'function') {
		throw new LiveAudioTranslationError('network', 'Browser fetch is unavailable');
	}
	const externalSignal = options.signal;
	if (externalSignal?.aborted) {
		throw new DOMException('Audio translation was canceled', 'AbortError');
	}

	const timeoutMs = options.timeoutMs ?? LIVE_AUDIO_CLIENT_TIMEOUT_MS;
	const controller = new AbortController();
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const onExternalAbort = () => {
		controller.abort();
	};
	if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
	timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);

	try {
		let response: Response;
		try {
			response = await fetchImpl(LIVE_AUDIO_ENDPOINT, {
				method: 'POST',
				headers: {
					'Content-Type': 'audio/wav',
					'X-Turnstile-Token': turnstileToken,
					Accept: 'application/json',
				},
				body: wavBytes,
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				cache: 'no-store',
				redirect: 'error',
				mode: 'same-origin',
				signal: controller.signal,
			});
		} catch (error) {
			if (externalSignal?.aborted) {
				throw new DOMException('Audio translation was canceled', 'AbortError');
			}
			if (timedOut) {
				throw new LiveAudioTranslationError('timeout', 'The local audio request timed out');
			}
			if (typeof navigator !== 'undefined' && navigator.onLine === false) {
				throw new LiveAudioTranslationError('offline', 'Browser reports offline');
			}
			throw new LiveAudioTranslationError('network', 'The local audio endpoint could not be reached');
		}

		if (!response.ok) {
			let errorBody: unknown = null;
			try {
				const raw = await response.text();
				if (raw.length <= MAX_RESPONSE_CHARS) errorBody = JSON.parse(raw);
			} catch {}
			const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
			throw mapErrorResponse(response.status, parseErrorCode(errorBody), retryAfter);
		}

		const contentType = response.headers.get('Content-Type');
		const mediaType = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
		if (mediaType !== 'application/json') {
			throw new LiveAudioTranslationError('invalid-response', 'The local audio response was not JSON');
		}

		let raw: string;
		try {
			raw = await response.text();
		} catch (error) {
			if (externalSignal?.aborted) {
				throw new DOMException('Audio translation was canceled', 'AbortError');
			}
			if (timedOut) {
				throw new LiveAudioTranslationError('timeout', 'The local audio response timed out');
			}
			throw new LiveAudioTranslationError('network', 'The local audio response could not be read');
		}
		if (raw.length > MAX_RESPONSE_CHARS) {
			throw new LiveAudioTranslationError('invalid-response', 'The local audio response was too large');
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new LiveAudioTranslationError('invalid-response', 'The local audio response was not valid JSON');
		}
		const validated = validateResult(parsed, options.expectedMode);
		if (!validated) {
			throw new LiveAudioTranslationError(
				'invalid-response',
				'The local audio response did not match the expected profile result',
			);
		}
		return validated;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
	}
}
