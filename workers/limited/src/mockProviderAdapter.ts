import {
	MOCK_PROVIDER_TIMEOUT_MS,
	MOCK_TRANSLATION_FIXTURE,
	isExactMockTranslationResponse,
	providerRetryAfterSeconds,
	type MockTranslation,
} from '../../../src/shared/mockProvider.ts';
import type { ProviderAttemptOutcome } from './providerCircuit.ts';

export type MockProviderTransportResponse = {
	status: number;
	headers?: Record<string, string>;
	body: unknown;
};

export type MockProviderTransportRequest = {
	attemptId: string;
	generation: number;
};

export type MockProviderTransport = (
	request: MockProviderTransportRequest,
	options: { signal: AbortSignal },
) => MockProviderTransportResponse | Promise<MockProviderTransportResponse>;

export type MockProviderResult =
	| { status: 'success'; response: MockTranslation }
	| Exclude<ProviderAttemptOutcome, { status: 'success' }>;

export const MOCK_PROVIDER_ADAPTER_BRAND = Symbol.for('spanish-audio.mock-provider-adapter-v1');

export type MockProviderAdapter = {
	execute(
		request: MockProviderTransportRequest,
		options?: { signal?: AbortSignal | null; timeoutMs?: number },
	): Promise<MockProviderResult>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readHeader(headers: unknown, name: string): string | null {
	if (!isPlainObject(headers)) return null;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && typeof value === 'string') return value;
	}
	return null;
}

export const defaultMockProviderTransport: MockProviderTransport = () => ({
	status: 200,
	headers: { 'Content-Type': 'application/json' },
	body: MOCK_TRANSLATION_FIXTURE,
});

export function createMockProviderAdapter(
	transport: MockProviderTransport = defaultMockProviderTransport,
	now: () => number = Date.now,
): MockProviderAdapter {
	const adapter: MockProviderAdapter = {
		async execute(request, options = {}) {
			const timeoutMs = options.timeoutMs ?? MOCK_PROVIDER_TIMEOUT_MS;
			if (
				typeof timeoutMs !== 'number' ||
				!Number.isFinite(timeoutMs) ||
				timeoutMs <= 0
			) {
				throw Error('Invalid provider timeout');
			}
			if (
				!isPlainObject(request) ||
				typeof request.attemptId !== 'string' ||
				request.attemptId.length === 0 ||
				typeof request.generation !== 'number' ||
				!Number.isSafeInteger(request.generation) ||
				request.generation < 1
			) {
				throw Error('Invalid provider request');
			}

			const externalSignal = options.signal ?? null;
			if (externalSignal?.aborted) return { status: 'canceled' };

			const controller = new AbortController();
			let timedOut = false;
			let canceled = false;
			const aborted = Symbol('provider-aborted');
			let resolveAborted: (value: typeof aborted) => void = () => {};
			const abortedPromise = new Promise<typeof aborted>((resolve) => {
				resolveAborted = resolve;
			});
			const onAbort = () => {
				canceled = true;
				controller.abort();
			};
			const onControllerAbort = () => resolveAborted(aborted);
			externalSignal?.addEventListener('abort', onAbort, { once: true });
			controller.signal.addEventListener('abort', onControllerAbort, { once: true });
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, timeoutMs);

			try {
				if (controller.signal.aborted) {
					return timedOut
						? { status: 'transient', reason: 'timeout' }
						: { status: 'canceled' };
				}

				const transportPromise = Promise.resolve().then(() =>
					transport(
						{ attemptId: request.attemptId, generation: request.generation },
						{ signal: controller.signal },
					),
				);
				transportPromise.catch(() => {});
				const raw = await Promise.race([transportPromise, abortedPromise]);

				if (raw === aborted || controller.signal.aborted) {
					if (timedOut) return { status: 'transient', reason: 'timeout' };
					if (canceled || externalSignal?.aborted) return { status: 'canceled' };
					return { status: 'transient', reason: 'timeout' };
				}

				if (!isPlainObject(raw)) {
					return { status: 'transient', reason: 'invalid_response' };
				}
				const status = raw.status;
				if (typeof status !== 'number' || !Number.isSafeInteger(status) || status < 100 || status > 599) {
					return { status: 'transient', reason: 'invalid_response' };
				}
				if (status === 200) {
					if (!isExactMockTranslationResponse(raw.body)) {
						return { status: 'transient', reason: 'invalid_response' };
					}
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
				if (status === 401 || status === 403) {
					return { status: 'configuration_error' };
				}
				if (status === 429) {
					const retryAfter = providerRetryAfterSeconds(
						readHeader(raw.headers, 'Retry-After'),
						now(),
					);
					return { status: 'throttled', retryAfter };
				}
				if (status >= 500 && status <= 599) {
					return { status: 'transient', reason: 'upstream_5xx' };
				}
				return { status: 'transient', reason: 'invalid_response' };
			} catch {
				if (timedOut) return { status: 'transient', reason: 'timeout' };
				if (canceled || externalSignal?.aborted) return { status: 'canceled' };
				return { status: 'transient', reason: 'network' };
			} finally {
				clearTimeout(timer);
				externalSignal?.removeEventListener('abort', onAbort);
				controller.signal.removeEventListener('abort', onControllerAbort);
			}
		},
	};
	Object.defineProperty(adapter, MOCK_PROVIDER_ADAPTER_BRAND, {
		value: true,
		enumerable: false,
	});
	return adapter;
}

export function isMockProviderAdapter(value: unknown): value is MockProviderAdapter {
	if (typeof value !== 'object' || value === null) return false;
	return (
		(value as Record<PropertyKey, unknown>)[MOCK_PROVIDER_ADAPTER_BRAND] === true &&
		typeof (value as { execute?: unknown }).execute === 'function'
	);
}

export const mockProviderAdapter = createMockProviderAdapter();
