import {
	ADMISSION_DENIAL_REASONS,
	blocked,
	type AdmissionDenialReason,
} from '../../workers/limited/src/limiter.ts';
import { resolveLimitedClientKey } from '../../workers/limited/src/clientResolver.ts';
import {
	parseTurnstileTokenHeader,
	verifyTurnstileToken,
} from '../../src/shared/turnstileServer.ts';
import {
	readBoundedAudioStream,
	validateCanonicalPcmWav,
} from '../../src/shared/serverAudioValidation.ts';
import { CANONICAL_WAV_MAX_BYTES } from '../../src/shared/canonicalWav.ts';
import {
	LIVE_AUDIO_OBJECT_NAME,
	LIVE_AUDIO_PROVIDER_POLICY,
	LIVE_AUDIO_TEST_OBJECT_NAME,
	inspectLiveAudioEnv,
	isAllowedLiveAudioProfileHost,
	type LiveAudioInspection,
} from '../../workers/limited/src/liveAudioPolicy.ts';
import {
	LIVE_AUDIO_MAX_TEXT_LENGTH,
	createLiveAudioAdapter,
	createSyntheticLiveAudioAdapter,
	type LiveAudioAdapter,
	type LiveAudioProviderResult,
	type LiveAudioTransport,
} from '../../workers/limited/src/liveAudioAdapter.ts';
import {
	normalizeProviderOutcome,
	type ProviderAttemptOutcome,
	type ProviderReportResult,
	type ProviderReservationResult,
} from '../../workers/limited/src/providerCircuit.ts';

const JSON_HEADERS = {
	'Content-Type': 'application/json; charset=utf-8',
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
};
const ALLOWED_LIMIT_REASONS = new Set<string>(ADMISSION_DENIAL_REASONS);
const DENIAL_TELEMETRY_TIMEOUT_MS = 1_000;

type LiveAudioProfile = Extract<LiveAudioInspection, { mode: 'test' | 'live' }>;
type LiveAudioConfig = LiveAudioProfile['config'];

type UsageCounterStub = {
	reserveLiveAudioAttempt?: (client: string, options: unknown) => Promise<unknown>;
	reportLiveAudioAttempt?: (report: unknown) => Promise<unknown>;
	recordLiveAudioDenial?: (reason: string, dispatchCap: number) => Promise<unknown>;
};

type UsageNamespace = {
	idFromName(name: string): unknown;
	get(id: unknown): UsageCounterStub;
};

type FunctionEnv = Record<string, unknown> & {
	USAGE?: UsageNamespace;
};

type FunctionContext = {
	request: Request;
	env?: FunctionEnv;
	liveAudioTransport?: LiveAudioTransport;
	liveAudioTurnstileFetch?: typeof fetch | null;
	liveAudioClock?: () => number;
};

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
	const headers = new Headers(JSON_HEADERS);
	if (extraHeaders) {
		for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
	}
	return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(status: number, error: string, extraHeaders?: Record<string, string>): Response {
	return jsonResponse({ error }, status, extraHeaders);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedRequest(request: Request, config: LiveAudioConfig): boolean {
	let url: URL;
	try {
		url = new URL(request.url);
	} catch {
		return false;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
	if (url.username || url.password) return false;
	if (!isAllowedLiveAudioProfileHost(config.expectedHost, request.headers.get('Host'), url.host)) {
		return false;
	}
	const originHeader = request.headers.get('Origin');
	if (originHeader === null) return false;
	let origin: URL;
	try {
		origin = new URL(originHeader);
	} catch {
		return false;
	}
	if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false;
	if (origin.username || origin.password) return false;
	if (origin.origin !== url.origin) return false;
	return origin.host.toLowerCase() === config.expectedHost;
}

function validateAdmissionReason(value: unknown): AdmissionDenialReason | null {
	return typeof value === 'string' && ALLOWED_LIMIT_REASONS.has(value)
		? (value as AdmissionDenialReason)
		: null;
}

function validateReservation(value: unknown): ProviderReservationResult | null {
	if (!isPlainObject(value)) return null;
	const keys = Object.keys(value);
	if (value.status === 'admitted') {
		const expected = ['status', 'attemptId', 'generation'];
		if (keys.length !== expected.length || !expected.every((key) => Object.hasOwn(value, key))) {
			return null;
		}
		if (
			typeof value.attemptId !== 'string' ||
			!/^[a-zA-Z0-9_-]{1,128}$/.test(value.attemptId) ||
			typeof value.generation !== 'number' ||
			!Number.isSafeInteger(value.generation) ||
			value.generation < 1
		) {
			return null;
		}
		return { status: 'admitted', attemptId: value.attemptId, generation: value.generation };
	}
	if (value.status === 'limited') {
		const expected = ['status', 'reason', 'retryAfter'];
		if (keys.length !== expected.length || !expected.every((key) => Object.hasOwn(value, key))) {
			return null;
		}
		const reason = validateAdmissionReason(value.reason);
		const retryAfter = value.retryAfter;
		if (
			!reason ||
			typeof retryAfter !== 'number' ||
			!Number.isSafeInteger(retryAfter) ||
			retryAfter < 1
		) {
			return null;
		}
		return { status: 'limited', reason, retryAfter };
	}
	if (value.status === 'provider_unavailable') {
		if (keys.length !== 2 || !Object.hasOwn(value, 'retryAfter')) return null;
		const retryAfter = value.retryAfter;
		if (
			typeof retryAfter !== 'number' ||
			!Number.isSafeInteger(retryAfter) ||
			retryAfter < 1
		) {
			return null;
		}
		return { status: 'provider_unavailable', retryAfter };
	}
	if (
		value.status === 'provider_configuration_error' ||
		value.status === 'emergency_stop' ||
		value.status === 'dispatch_cap_reached'
	) {
		return keys.length === 1 && Object.hasOwn(value, 'status')
			? ({ status: value.status } as ProviderReservationResult)
			: null;
	}
	return null;
}

function validateReport(value: unknown): ProviderReportResult | null {
	if (!isPlainObject(value)) return null;
	const expected = ['applied', 'state', 'generation', 'retryAfter'];
	if (
		Object.keys(value).length !== expected.length ||
		!expected.every((key) => Object.hasOwn(value, key)) ||
		typeof value.applied !== 'boolean' ||
		(value.state !== 'closed' &&
			value.state !== 'open' &&
			value.state !== 'configuration_error') ||
		typeof value.generation !== 'number' ||
		!Number.isSafeInteger(value.generation) ||
		value.generation < 1
	) {
		return null;
	}
	if (value.state === 'open') {
		if (
			typeof value.retryAfter !== 'number' ||
			!Number.isSafeInteger(value.retryAfter) ||
			value.retryAfter < 1
		) {
			return null;
		}
	} else if (value.retryAfter !== null) {
		return null;
	}
	return {
		applied: value.applied,
		state: value.state,
		generation: value.generation,
		retryAfter: value.retryAfter as number | null,
	};
}

function normalizeAdapterResult(value: unknown): LiveAudioProviderResult | null {
	if (!isPlainObject(value)) return null;
	if (value.status === 'success') {
		if (
			Object.keys(value).length !== 2 ||
			!Object.hasOwn(value, 'result') ||
			!isPlainObject(value.result)
		) {
			return null;
		}
		const result = value.result;
		if (
			Object.keys(result).length !== 1 ||
			!Object.hasOwn(result, 'text') ||
			typeof result.text !== 'string'
		) {
			return null;
		}
		const text = result.text.trim();
		if (text.length < 1 || text.length > LIVE_AUDIO_MAX_TEXT_LENGTH) return null;
		if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
		return { status: 'success', result: { text } };
	}
	const outcome = normalizeProviderOutcome(value);
	return outcome && outcome.status !== 'success' ? outcome : null;
}

function providerUnavailableResponse(retryAfter: number): Response {
	return errorResponse(503, 'provider_unavailable', { 'Retry-After': String(retryAfter) });
}

function limitedBlockedResponse(reservation: Extract<ProviderReservationResult, { status: 'limited' }>): Response {
	const response = blocked({
		allowed: false,
		reason: reservation.reason,
		retryAfter: reservation.retryAfter,
	});
	response.headers.set('X-Content-Type-Options', 'nosniff');
	return response;
}

function getLiveAudioStub(env: FunctionEnv | undefined, profileMode: 'test' | 'live'): UsageCounterStub | null {
	const usage = env?.USAGE;
	if (!usage || typeof usage.idFromName !== 'function' || typeof usage.get !== 'function') {
		return null;
	}
	try {
		const id = usage.idFromName(
			profileMode === 'test' ? LIVE_AUDIO_TEST_OBJECT_NAME : LIVE_AUDIO_OBJECT_NAME,
		);
		const stub = usage.get(id);
		if (
			!stub ||
			typeof stub.reserveLiveAudioAttempt !== 'function' ||
			typeof stub.reportLiveAudioAttempt !== 'function' ||
			typeof stub.recordLiveAudioDenial !== 'function'
		) {
			return null;
		}
		return stub;
	} catch {
		return null;
	}
}

async function recordDenial(
	stub: UsageCounterStub,
	reason: string,
	dispatchCap: number,
): Promise<void> {
	if (typeof stub.recordLiveAudioDenial !== 'function') return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() => reject(new Error('Live audio telemetry timed out')),
				DENIAL_TELEMETRY_TIMEOUT_MS,
			);
		});
		await Promise.race([
			Promise.resolve(stub.recordLiveAudioDenial(reason, dispatchCap)),
			timeout,
		]);
	} catch {
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function resolveAdapter(
	context: FunctionContext,
	config: LiveAudioConfig,
): LiveAudioAdapter | null {
	if (config.profileMode === 'test') return createSyntheticLiveAudioAdapter();
	try {
		return createLiveAudioAdapter({
			apiKey: config.apiKey as string,
			transport: context.liveAudioTransport,
			now: context.liveAudioClock,
		});
	} catch {
		return null;
	}
}

async function dispatchReserved(
	request: Request,
	stub: UsageCounterStub,
	adapter: LiveAudioAdapter,
	config: LiveAudioConfig,
	audioBytes: Uint8Array,
	reservation: Extract<ProviderReservationResult, { status: 'admitted' }>,
): Promise<Response> {
	let rawResult: unknown;
	try {
		rawResult = await adapter.execute(
			{
				audio: audioBytes,
				attemptId: reservation.attemptId,
				generation: reservation.generation,
			},
			{
				signal: request.signal,
				timeoutMs: LIVE_AUDIO_PROVIDER_POLICY.providerTimeoutMs,
			},
		);
	} catch {
		rawResult = request.signal.aborted
			? { status: 'canceled' }
			: { status: 'transient', reason: 'network' };
	}
	const normalized: LiveAudioProviderResult = normalizeAdapterResult(rawResult) ?? {
		status: 'transient',
		reason: 'invalid_response',
	};
	const outcome: ProviderAttemptOutcome =
		normalized.status === 'success' ? { status: 'success' } : normalized;

	let rawReport: unknown;
	try {
		rawReport = await stub.reportLiveAudioAttempt?.({
			attemptId: reservation.attemptId,
			generation: reservation.generation,
			outcome,
		});
	} catch {
		return errorResponse(503, 'usage_unavailable');
	}
	const report = validateReport(rawReport);
	if (!report) return errorResponse(503, 'usage_unavailable');

	if (normalized.status === 'success') {
		return jsonResponse({ mode: config.profileMode, text: normalized.result.text });
	}
	if (normalized.status === 'throttled') {
		return errorResponse(429, 'provider_throttled', {
			'Retry-After': String(normalized.retryAfter),
		});
	}
	if (normalized.status === 'configuration_error') {
		return errorResponse(503, 'provider_configuration_error');
	}
	if (normalized.status === 'canceled') {
		return errorResponse(499, 'request_canceled');
	}
	if (report.state === 'configuration_error') {
		return errorResponse(503, 'provider_configuration_error');
	}
	if (report.state === 'open') {
		return providerUnavailableResponse(report.retryAfter ?? 1);
	}
	return errorResponse(503, 'provider_unavailable');
}

async function handleProfiledRequest(
	context: FunctionContext,
	config: LiveAudioConfig,
): Promise<Response> {
	const { request } = context;
	if (request.method !== 'POST') {
		if (request.method === 'HEAD') {
			const headers = new Headers(JSON_HEADERS);
			headers.set('Allow', 'POST');
			return new Response(null, { status: 405, headers });
		}
		return errorResponse(405, 'method_not_allowed', { Allow: 'POST' });
	}
	if (!isAllowedRequest(request, config)) return errorResponse(403, 'forbidden');

	const contentType = request.headers.get('Content-Type');
	if (typeof contentType !== 'string' || contentType.trim().toLowerCase() !== 'audio/wav') {
		return errorResponse(415, 'unsupported_media_type');
	}
	const encoding = request.headers.get('Content-Encoding');
	if (encoding !== null && encoding.trim().toLowerCase() !== 'identity') {
		return errorResponse(415, 'unsupported_content_encoding');
	}
	let declaredLength: number | null = null;
	const rawContentLength = request.headers.get('Content-Length');
	if (rawContentLength !== null) {
		if (!/^\d{1,16}$/.test(rawContentLength)) return errorResponse(400, 'invalid_request');
		const length = Number(rawContentLength);
		if (!Number.isSafeInteger(length)) return errorResponse(400, 'invalid_request');
		if (length > CANONICAL_WAV_MAX_BYTES) return errorResponse(413, 'payload_too_large');
		declaredLength = length;
	}

	const read = await readBoundedAudioStream(request.body, CANONICAL_WAV_MAX_BYTES);
	if (!read.ok) {
		if (read.code === 'too_large') return errorResponse(413, 'payload_too_large');
		return errorResponse(400, 'invalid_audio');
	}
	const audioBytes = read.bytes;
	if (declaredLength !== null && declaredLength !== audioBytes.byteLength) {
		return errorResponse(400, 'invalid_request');
	}
	const validation = validateCanonicalPcmWav(audioBytes);
	if (!validation.ok) {
		if (validation.code === 'too_large') return errorResponse(413, 'payload_too_large');
		if (validation.code === 'too_long') return errorResponse(413, 'audio_too_long');
		return errorResponse(400, 'invalid_audio');
	}

	const stub = getLiveAudioStub(context.env, config.profileMode);
	if (!stub) return errorResponse(503, 'usage_unavailable');

	const parsedToken = parseTurnstileTokenHeader(request.headers.get('X-Turnstile-Token'));
	if (!parsedToken.ok) {
		await recordDenial(stub, 'verification_token_invalid', config.dispatchCap);
		return errorResponse(400, 'verification_token_invalid');
	}
	const fetchImpl =
		context.liveAudioTurnstileFetch !== undefined
			? context.liveAudioTurnstileFetch
			: typeof globalThis.fetch === 'function'
				? globalThis.fetch.bind(globalThis)
				: null;
	const verification = await verifyTurnstileToken({
		token: parsedToken.token,
		secret: config.turnstileSecret,
		mode: 'test',
		expectedAction: config.expectedAction,
		expectedHostname: config.expectedHostname,
		fetchImpl,
	});
	if (!verification.ok) {
		await recordDenial(stub, verification.code, config.dispatchCap);
		return errorResponse(verification.status, verification.code);
	}

	const adapter = resolveAdapter(context, config);
	if (!adapter) return errorResponse(503, 'live_audio_unavailable');

	try {
		const rawReservation = await stub.reserveLiveAudioAttempt?.(resolveLimitedClientKey(), {
			emergencyStop: config.emergencyStop,
			reservedSeconds: validation.audio.reservedSeconds,
			dispatchCap: config.dispatchCap,
		});
		const reservation = validateReservation(rawReservation);
		if (!reservation) return errorResponse(503, 'usage_unavailable');
		if (reservation.status === 'emergency_stop') {
			return errorResponse(503, 'live_audio_emergency_stop');
		}
		if (reservation.status === 'dispatch_cap_reached') {
			return errorResponse(503, 'local_dispatch_cap_reached');
		}
		if (reservation.status === 'provider_configuration_error') {
			return errorResponse(503, 'provider_configuration_error');
		}
		if (reservation.status === 'provider_unavailable') {
			return providerUnavailableResponse(reservation.retryAfter);
		}
		if (reservation.status === 'limited') return limitedBlockedResponse(reservation);
		return await dispatchReserved(
			request,
			stub,
			adapter,
			config,
			audioBytes,
			reservation,
		);
	} catch {
		return errorResponse(503, 'usage_unavailable');
	}
}

export async function onRequest(context: FunctionContext): Promise<Response> {
	const rawEnv = context.env as Record<string, unknown> | undefined;
	const inspection = inspectLiveAudioEnv(rawEnv);
	if (inspection.mode === 'off') return errorResponse(404, 'not_found');
	if (inspection.mode === 'invalid') return errorResponse(503, 'live_audio_unavailable');
	return handleProfiledRequest(context, inspection.config);
}
