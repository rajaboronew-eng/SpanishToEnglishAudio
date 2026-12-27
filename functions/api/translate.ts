import {
	ADMISSION_DENIAL_REASONS,
	blocked,
	type AdmissionDenialReason,
	type Decision,
} from '../../workers/limited/src/limiter.ts';
import { resolveLimitedClientKey } from '../../workers/limited/src/clientResolver.ts';
import {
	isExactMockTranslationResponse,
	MOCK_TRANSLATION_FIXTURE,
	type MockTranslation,
} from '../../src/shared/mockProvider.ts';
import {
	inspectTurnstileProtection,
	parseTurnstileTokenHeader,
	verifyTurnstileToken,
} from '../../src/shared/turnstileServer.ts';
import {
	isMockProviderAdapter,
	mockProviderAdapter,
	type MockProviderAdapter,
	type MockProviderResult,
} from '../../workers/limited/src/mockProviderAdapter.ts';
import {
	inspectBudgetGuardEnv,
	type BudgetGuardPolicy,
} from '../../workers/limited/src/budgetPolicy.ts';
import { TURNSTILE_ACTION } from '../../src/shared/turnstileConstants.ts';
import {
	normalizeProviderOutcome,
	type ProviderAttemptOutcome,
	type ProviderReportResult,
	type ProviderReservationResult,
} from '../../workers/limited/src/providerCircuit.ts';
import { PROVIDER_CIRCUIT_POLICY } from '../../workers/limited/src/providerPolicy.ts';

const MAX_BODY_BYTES = 1024;
const MOCK_PAYLOAD = /^[ \t\r\n]*\{[ \t\r\n]*"mode"[ \t\r\n]*:[ \t\r\n]*"mock"[ \t\r\n]*\}[ \t\r\n]*$/;
const MOCK_USAGE_OBJECT_NAME = 'mock-translation-demo:accepted:v1';
const LIMITED_USAGE_OBJECT_NAME = 'limited-demo-admissions:local:v1';
const ALLOWED_LIMIT_REASONS = new Set<string>(ADMISSION_DENIAL_REASONS);
const BUDGET_TELEMETRY_TIMEOUT_MS = 1_000;
const MOCK_RESPONSE = { ...MOCK_TRANSLATION_FIXTURE };

const JSON_HEADERS = {
	'Content-Type': 'application/json; charset=utf-8',
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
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

function normalizeHostname(hostname: string): string {
	return hostname.trim().toLowerCase();
}

function isLoopbackHostname(hostname: string | null): boolean {
	if (!hostname) return false;
	const normalized = normalizeHostname(hostname);
	return (
		normalized === 'localhost' ||
		normalized === '127.0.0.1' ||
		normalized === '::1' ||
		normalized === '[::1]'
	);
}

function hostnameFromHostHeader(hostHeader: string): string | null {
	const value = hostHeader.trim().toLowerCase();
	if (!value) return null;
	if (value.startsWith('[')) {
		const closing = value.indexOf(']');
		if (closing === -1) return null;
		return value.slice(0, closing + 1);
	}
	const hostname = value.split(':')[0] ?? '';
	return hostname || null;
}

function isAllowedRequest(request: Request): boolean {
	let url: URL;
	try {
		url = new URL(request.url);
	} catch {
		return false;
	}
	if (!isLoopbackHostname(url.hostname)) return false;

	const hostHeader = request.headers.get('Host');
	if (hostHeader !== null && !isLoopbackHostname(hostnameFromHostHeader(hostHeader))) {
		return false;
	}

	const originHeader = request.headers.get('Origin');
	if (originHeader !== null) {
		let origin: URL;
		try {
			origin = new URL(originHeader);
		} catch {
			return false;
		}
		if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false;
		if (!isLoopbackHostname(origin.hostname)) return false;
		if (origin.origin !== url.origin) return false;
	}

	return true;
}

function isJsonContentType(value: string | null): boolean {
	if (!value) return false;
	const [mediaType] = value.split(';');
	return mediaType?.trim().toLowerCase() === 'application/json';
}

type BodyReadResult =
	| { ok: true; bytes: Uint8Array }
	| { ok: false; tooLarge: boolean };

async function readLimitedBody(request: Request, maxBytes: number): Promise<BodyReadResult> {
	const contentLengthHeader = request.headers.get('Content-Length');
	if (contentLengthHeader !== null) {
		const declaredLength = Number(contentLengthHeader);
		if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
			return { ok: false, tooLarge: true };
		}
	}

	if (!request.body) {
		return { ok: true, bytes: new Uint8Array(0) };
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				try {
					await reader.cancel();
				} catch {}
				return { ok: false, tooLarge: true };
			}
			chunks.push(value);
		}
	} catch {
		try {
			await reader.cancel();
		} catch {}
		return { ok: false, tooLarge: false };
	}

	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes };
}

function isValidMockPayload(bytes: Uint8Array): boolean {
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return false;
	}
	return MOCK_PAYLOAD.test(text);
}

type UsageCounterStub = {
	recordAccepted?: () => Promise<{ utcDay?: unknown; acceptedCount?: unknown }>;
	admit?: (client: string) => Promise<unknown>;
	reserveProviderAttempt?: (client: string) => Promise<unknown>;
	reserveBudgetAttempt?: (
		client: string,
		options?: { emergencyStop?: boolean },
	) => Promise<unknown>;
	reportProviderAttempt?: (report: unknown) => Promise<unknown>;
	recordBudgetDenial?: (reason: string) => Promise<unknown>;
};

type UsageNamespace = {
	idFromName(name: string): unknown;
	get(id: unknown): UsageCounterStub;
};

type FunctionEnv = {
	TRACK_MOCK_USAGE?: string;
	LIMIT_MOCK_ADMISSIONS?: string;
	USAGE?: UsageNamespace;
	TURNSTILE_PROTECTED?: string;
	TURNSTILE_TEST_MODE?: string;
	TURNSTILE_SECRET?: string;
	TURNSTILE_EXPECTED_ACTION?: string;
	TURNSTILE_EXPECTED_HOSTNAME?: string;
	PROVIDER_CIRCUIT_TEST?: string;
	BUDGET_GUARD_TEST?: string;
	BUDGET_EMERGENCY_STOP?: string;
};

type FunctionContext = {
	request: Request;
	env?: FunctionEnv;
	providerAdapter?: MockProviderAdapter;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateLimitedReason(value: unknown): AdmissionDenialReason | null {
	return typeof value === 'string' && ALLOWED_LIMIT_REASONS.has(value)
		? (value as AdmissionDenialReason)
		: null;
}

function validateLimitedDecision(value: unknown): Decision | null {
	if (!isPlainObject(value)) return null;
	if (value.allowed === true) {
		return Object.keys(value).length === 1 ? { allowed: true } : null;
	}
	if (value.allowed !== false) return null;

	const expectedKeys = ['allowed', 'reason', 'retryAfter'];
	if (Object.keys(value).length !== expectedKeys.length) return null;
	if (!expectedKeys.every((key) => Object.hasOwn(value, key))) return null;

	const reason = validateLimitedReason(value.reason);
	if (!reason) return null;
	const retryAfter = value.retryAfter;
	if (typeof retryAfter !== 'number' || !Number.isSafeInteger(retryAfter) || retryAfter < 1) {
		return null;
	}

	return { allowed: false, reason, retryAfter };
}

async function recordAcceptedMockRequest(env: FunctionEnv | undefined): Promise<boolean> {
	if (env?.TRACK_MOCK_USAGE !== '1') return true;

	const usage = env.USAGE;
	if (!usage || typeof usage.idFromName !== 'function' || typeof usage.get !== 'function') {
		return false;
	}

	try {
		const id = usage.idFromName(MOCK_USAGE_OBJECT_NAME);
		const stub = usage.get(id);
		if (!stub || typeof stub.recordAccepted !== 'function') return false;
		const result = await stub.recordAccepted();
		return Boolean(
			result &&
				typeof result.utcDay === 'string' &&
				/^\d{4}-\d{2}-\d{2}$/.test(result.utcDay) &&
				typeof result.acceptedCount === 'number' &&
				Number.isInteger(result.acceptedCount) &&
				result.acceptedCount >= 1,
		);
	} catch {
		return false;
	}
}

function validateProviderReservation(value: unknown): ProviderReservationResult | null {
	if (!isPlainObject(value)) return null;
	if (value.status === 'admitted') {
		const expectedKeys = ['status', 'attemptId', 'generation'];
		if (Object.keys(value).length !== expectedKeys.length) return null;
		if (!expectedKeys.every((key) => Object.hasOwn(value, key))) return null;
		const attemptId = value.attemptId;
		const generation = value.generation;
		if (
			typeof attemptId !== 'string' ||
			!/^[a-zA-Z0-9_-]{1,128}$/.test(attemptId) ||
			typeof generation !== 'number' ||
			!Number.isSafeInteger(generation) ||
			generation < 1
		) {
			return null;
		}
		return { status: 'admitted', attemptId, generation };
	}
	if (value.status === 'limited') {
		const expectedKeys = ['status', 'reason', 'retryAfter'];
		if (Object.keys(value).length !== expectedKeys.length) return null;
		if (!expectedKeys.every((key) => Object.hasOwn(value, key))) return null;
		const reason = validateLimitedReason(value.reason);
		const retryAfter = value.retryAfter;
		if (!reason) {
			return null;
		}
		if (typeof retryAfter !== 'number' || !Number.isSafeInteger(retryAfter) || retryAfter < 1) {
			return null;
		}
		return { status: 'limited', reason, retryAfter };
	}
	if (value.status === 'emergency_stop') {
		return Object.keys(value).length === 1 && Object.hasOwn(value, 'status')
			? { status: 'emergency_stop' }
			: null;
	}
	if (value.status === 'provider_unavailable') {
		const expectedKeys = ['status', 'retryAfter'];
		if (Object.keys(value).length !== expectedKeys.length) return null;
		if (!expectedKeys.every((key) => Object.hasOwn(value, key))) return null;
		const retryAfter = value.retryAfter;
		if (typeof retryAfter !== 'number' || !Number.isSafeInteger(retryAfter) || retryAfter < 1) {
			return null;
		}
		return { status: 'provider_unavailable', retryAfter };
	}
	if (value.status === 'provider_configuration_error') {
		return Object.keys(value).length === 1 && Object.hasOwn(value, 'status')
			? { status: 'provider_configuration_error' }
			: null;
	}
	return null;
}

function validateProviderReport(value: unknown): ProviderReportResult | null {
	if (!isPlainObject(value)) return null;
	const expectedKeys = ['applied', 'state', 'generation', 'retryAfter'];
	if (Object.keys(value).length !== expectedKeys.length) return null;
	if (!expectedKeys.every((key) => Object.hasOwn(value, key))) return null;
	if (typeof value.applied !== 'boolean') return null;
	if (value.state !== 'closed' && value.state !== 'open' && value.state !== 'configuration_error') {
		return null;
	}
	const generation = value.generation;
	if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
		return null;
	}
	const retryAfter = value.retryAfter;
	if (value.state === 'open') {
		if (typeof retryAfter !== 'number' || !Number.isSafeInteger(retryAfter) || retryAfter < 1) {
			return null;
		}
	} else if (retryAfter !== null) {
		return null;
	}
	return {
		applied: value.applied,
		state: value.state,
		generation,
		retryAfter: retryAfter as number | null,
	};
}

function normalizeProviderResult(value: unknown): MockProviderResult | null {
	if (!isPlainObject(value)) return null;
	if (value.status === 'success') {
		if (Object.keys(value).length !== 2 || !Object.hasOwn(value, 'response')) return null;
		if (!isExactMockTranslationResponse(value.response)) return null;
		return {
			status: 'success',
			response: {
				mode: 'mock',
				sourceLanguage: 'es',
				targetLanguage: 'en',
				text: MOCK_TRANSLATION_FIXTURE.text,
			},
		};
	}
	const outcome = normalizeProviderOutcome(value);
	return outcome && outcome.status !== 'success' ? outcome : null;
}

function providerUnavailableResponse(retryAfter: number): Response {
	return errorResponse(503, 'provider_unavailable', { 'Retry-After': String(retryAfter) });
}

function limitedBlockedResponse(decision: Extract<Decision, { allowed: false }>): Response {
	const response = blocked(decision);
	response.headers.set('X-Content-Type-Options', 'nosniff');
	return response;
}

function getLimitedStub(
	env: FunctionEnv | undefined,
	providerCircuit = false,
): UsageCounterStub | null {
	const usage = env?.USAGE;
	if (!usage || typeof usage.idFromName !== 'function' || typeof usage.get !== 'function') {
		return null;
	}
	try {
		const id = usage.idFromName(LIMITED_USAGE_OBJECT_NAME);
		const stub = usage.get(id);
		if (!stub) return null;
		if (providerCircuit) {
			if (
				typeof stub.reserveProviderAttempt !== 'function' ||
				typeof stub.reportProviderAttempt !== 'function'
			) {
				return null;
			}
			return stub;
		}
		if (typeof stub.admit !== 'function') return null;
		return stub;
	} catch {
		return null;
	}
}

async function limitedAdmissionResponseWithStub(stub: UsageCounterStub): Promise<Response> {
	try {
		const rawDecision = await stub.admit?.(resolveLimitedClientKey());
		const decision = validateLimitedDecision(rawDecision);
		if (!decision) return errorResponse(503, 'usage_unavailable');
		if (decision.allowed) return jsonResponse(MOCK_RESPONSE);
		return limitedBlockedResponse(decision);
	} catch {
		return errorResponse(503, 'usage_unavailable');
	}
}

async function limitedAdmissionResponse(env: FunctionEnv | undefined): Promise<Response> {
	const stub = getLimitedStub(env);
	if (!stub) return errorResponse(503, 'usage_unavailable');
	return limitedAdmissionResponseWithStub(stub);
}

async function dispatchReservedProviderAttempt(
	request: Request,
	stub: UsageCounterStub,
	adapter: MockProviderAdapter,
	reservation: Extract<ProviderReservationResult, { status: 'admitted' }>,
): Promise<Response> {
	let rawResult: unknown;
	try {
		rawResult = await adapter.execute(
			{ attemptId: reservation.attemptId, generation: reservation.generation },
			{ signal: request.signal, timeoutMs: PROVIDER_CIRCUIT_POLICY.providerTimeoutMs },
		);
	} catch {
		rawResult = request.signal.aborted
			? { status: 'canceled' }
			: { status: 'transient', reason: 'network' };
	}
	const normalized: MockProviderResult = normalizeProviderResult(rawResult) ?? {
		status: 'transient',
		reason: 'invalid_response',
	};
	const outcome: ProviderAttemptOutcome =
		normalized.status === 'success'
			? { status: 'success' }
			: normalized;

	let rawReport: unknown;
	try {
		rawReport = await stub.reportProviderAttempt?.({
			attemptId: reservation.attemptId,
			generation: reservation.generation,
			outcome,
		});
	} catch {
		return errorResponse(503, 'usage_unavailable');
	}
	const report = validateProviderReport(rawReport);
	if (!report) return errorResponse(503, 'usage_unavailable');

	if (normalized.status === 'success') return jsonResponse(MOCK_RESPONSE);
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

async function providerAdmissionResponse(
	request: Request,
	stub: UsageCounterStub,
	adapter: MockProviderAdapter,
): Promise<Response> {
	try {
		const rawReservation = await stub.reserveProviderAttempt?.(resolveLimitedClientKey());
		const reservation = validateProviderReservation(rawReservation);
		if (!reservation || reservation.status === 'emergency_stop') {
			return errorResponse(503, 'usage_unavailable');
		}
		if (reservation.status === 'provider_configuration_error') {
			return errorResponse(503, 'provider_configuration_error');
		}
		if (reservation.status === 'provider_unavailable') {
			return providerUnavailableResponse(reservation.retryAfter);
		}
		if (reservation.status === 'limited') {
			return limitedBlockedResponse({
				allowed: false,
				reason: reservation.reason,
				retryAfter: reservation.retryAfter,
			});
		}
		return await dispatchReservedProviderAttempt(request, stub, adapter, reservation);
	} catch {
		return errorResponse(503, 'usage_unavailable');
	}
}

function getBudgetStub(env: FunctionEnv | undefined): UsageCounterStub | null {
	const usage = env?.USAGE;
	if (!usage || typeof usage.idFromName !== 'function' || typeof usage.get !== 'function') {
		return null;
	}
	try {
		const id = usage.idFromName(LIMITED_USAGE_OBJECT_NAME);
		const stub = usage.get(id);
		if (
			!stub ||
			typeof stub.reserveBudgetAttempt !== 'function' ||
			typeof stub.reportProviderAttempt !== 'function' ||
			typeof stub.recordBudgetDenial !== 'function'
		) {
			return null;
		}
		return stub;
	} catch {
		return null;
	}
}

async function recordBudgetAttempt(stub: UsageCounterStub, reason: string): Promise<void> {
	if (typeof stub.recordBudgetDenial !== 'function') return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error('Budget telemetry timed out')), BUDGET_TELEMETRY_TIMEOUT_MS);
		});
		await Promise.race([Promise.resolve(stub.recordBudgetDenial(reason)), timeout]);
	} catch {
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function budgetAdmissionResponse(
	request: Request,
	env: FunctionEnv | undefined,
	config: { emergencyStop: boolean; policy: BudgetGuardPolicy },
	adapter: MockProviderAdapter,
): Promise<Response> {
	if (!isMockProviderAdapter(adapter)) {
		return errorResponse(503, 'budget_guard_unavailable');
	}
	const stub = getBudgetStub(env);
	if (!stub) return errorResponse(503, 'usage_unavailable');

	const parsedToken = parseTurnstileTokenHeader(request.headers.get('X-Turnstile-Token'));
	if (!parsedToken.ok) {
		await recordBudgetAttempt(stub, 'verification_token_invalid');
		return errorResponse(400, 'verification_token_invalid');
	}

	const fetchImpl =
		typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
	const verification = await verifyTurnstileToken({
		token: parsedToken.token,
		secret: env?.TURNSTILE_SECRET ?? '',
		mode: 'test',
		expectedAction: TURNSTILE_ACTION,
		expectedHostname: env?.TURNSTILE_EXPECTED_HOSTNAME ?? '',
		fetchImpl,
	});
	if (!verification.ok) {
		await recordBudgetAttempt(stub, verification.code);
		return errorResponse(verification.status, verification.code);
	}

	try {
		const rawReservation = await stub.reserveBudgetAttempt?.(resolveLimitedClientKey(), {
			emergencyStop: config.emergencyStop,
		});
		const reservation = validateProviderReservation(rawReservation);
		if (!reservation) return errorResponse(503, 'usage_unavailable');
		if (reservation.status === 'emergency_stop') {
			return errorResponse(503, 'emergency_stop');
		}
		if (reservation.status === 'provider_configuration_error') {
			return errorResponse(503, 'provider_configuration_error');
		}
		if (reservation.status === 'provider_unavailable') {
			return providerUnavailableResponse(reservation.retryAfter);
		}
		if (reservation.status === 'limited') {
			return limitedBlockedResponse({
				allowed: false,
				reason: reservation.reason,
				retryAfter: reservation.retryAfter,
			});
		}
		return await dispatchReservedProviderAttempt(request, stub, adapter, reservation);
	} catch {
		return errorResponse(503, 'usage_unavailable');
	}
}

async function protectedAdmissionResponse(
	request: Request,
	env: FunctionEnv | undefined,
	protection: Extract<
		ReturnType<typeof inspectTurnstileProtection>,
		{ mode: 'test' }
	>,
	adapter: MockProviderAdapter,
): Promise<Response> {
	if (!env || env.LIMIT_MOCK_ADMISSIONS !== '1') {
		return errorResponse(503, 'verification_unavailable');
	}
	const stub = getLimitedStub(env, protection.config.providerCircuit);
	if (!stub) return errorResponse(503, 'usage_unavailable');

	const parsedToken = parseTurnstileTokenHeader(
		request.headers.get('X-Turnstile-Token'),
	);
	if (!parsedToken.ok) {
		return errorResponse(400, 'verification_token_invalid');
	}

	const fetchImpl =
		typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
	const verification = await verifyTurnstileToken({
		token: parsedToken.token,
		secret: protection.config.secret,
		mode: 'test',
		expectedAction: protection.config.expectedAction,
		expectedHostname: protection.config.expectedHostname,
		fetchImpl,
	});
	if (!verification.ok) {
		return errorResponse(verification.status, verification.code);
	}

	if (protection.config.providerCircuit) {
		return providerAdmissionResponse(request, stub, adapter);
	}
	return limitedAdmissionResponseWithStub(stub);
}

export async function onRequest(context: FunctionContext): Promise<Response> {
	const { request } = context;

	if (request.method !== 'POST') {
		const headers: Record<string, string> = { Allow: 'POST' };
		if (request.method === 'HEAD') {
			const responseHeaders = new Headers(JSON_HEADERS);
			responseHeaders.set('Allow', 'POST');
			return new Response(null, { status: 405, headers: responseHeaders });
		}
		return errorResponse(405, 'method_not_allowed', headers);
	}

	if (!isAllowedRequest(request)) {
		return errorResponse(403, 'forbidden');
	}

	if (!isJsonContentType(request.headers.get('Content-Type'))) {
		return errorResponse(415, 'unsupported_media_type');
	}

	const body = await readLimitedBody(request, MAX_BODY_BYTES);
	if (!body.ok) {
		if (body.tooLarge) return errorResponse(413, 'payload_too_large');
		return errorResponse(400, 'invalid_request');
	}

	if (!isValidMockPayload(body.bytes)) {
		return errorResponse(400, 'invalid_request');
	}

	const rawEnv = context.env as Record<string, unknown> | undefined;
	const budget = inspectBudgetGuardEnv(rawEnv);
	if (budget.mode === 'invalid') {
		return errorResponse(503, 'budget_guard_unavailable');
	}
	if (budget.mode === 'test') {
		return budgetAdmissionResponse(
			request,
			context.env,
			budget.config,
			context.providerAdapter ?? mockProviderAdapter,
		);
	}

	const protection = inspectTurnstileProtection(rawEnv);
	if (protection.mode === 'invalid') {
		return errorResponse(503, 'verification_unavailable');
	}
	if (protection.mode === 'test') {
		return protectedAdmissionResponse(
			request,
			context.env,
			protection,
			context.providerAdapter ?? mockProviderAdapter,
		);
	}

	if (context.env?.LIMIT_MOCK_ADMISSIONS !== undefined) {
		if (context.env.LIMIT_MOCK_ADMISSIONS !== '1') {
			return errorResponse(503, 'usage_unavailable');
		}
		return limitedAdmissionResponse(context.env);
	}

	if (!(await recordAcceptedMockRequest(context.env))) {
		return errorResponse(503, 'usage_unavailable');
	}

	return jsonResponse(MOCK_RESPONSE);
}
