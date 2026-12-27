import { CANONICAL_WAV_MAX_BYTES } from '../../../src/shared/canonicalWav.ts';
import { providerRetryAfterSeconds } from '../../../src/shared/mockProvider.ts';
import { isValidGroqApiKey } from './liveAudioPolicy.ts';
import type { ProviderAttemptOutcome } from './providerCircuit.ts';

export const GROQ_TRANSLATION_URL = 'https://api.groq.com/openai/v1/audio/translations';
export const LIVE_AUDIO_PROVIDER_MODEL = 'whisper-large-v3';
export const LIVE_AUDIO_RESPONSE_FORMAT = 'json';
export const LIVE_AUDIO_SYNTHETIC_TEST_TEXT = 'See you tomorrow at three.';
export const LIVE_AUDIO_MAX_RESPONSE_BYTES = 16_384;
export const LIVE_AUDIO_MAX_TEXT_LENGTH = 4_000;

export type LiveAudioAdapterMode = 'test' | 'live';

export type LiveAudioProviderSuccess = {
	status: 'success';
	result: { text: string };
};

export type LiveAudioProviderResult =
	| LiveAudioProviderSuccess
	| Exclude<ProviderAttemptOutcome, { status: 'success' }>;

export type LiveAudioAdapterRequest = {
	audio: Uint8Array;
	attemptId: string;
	generation: number;
};

export type LiveAudioAdapter = {
	mode: LiveAudioAdapterMode;
	execute(
		request: LiveAudioAdapterRequest,
		options?: { signal?: AbortSignal | null; timeoutMs?: number },
	): Promise<LiveAudioProviderResult>;
};

export type LiveAudioTransport = (
	url: string,
	init: RequestInit,
) => Promise<Response>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeText(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const text = value.trim();
	if (text.length < 1 || text.length > LIVE_AUDIO_MAX_TEXT_LENGTH) return null;
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
	return text;
}

function validRequest(request: LiveAudioAdapterRequest): boolean {
	return (
		isPlainObject(request) &&
		request.audio instanceof Uint8Array &&
		request.audio.byteLength > 0 &&
		request.audio.byteLength <= CANONICAL_WAV_MAX_BYTES &&
		typeof request.attemptId === 'string' &&
		request.attemptId.length > 0 &&
		typeof request.generation === 'number' &&
		Number.isSafeInteger(request.generation) &&
		request.generation >= 1
	);
}

async function readBoundedText(response: Response): Promise<string | null> {
	const declared = response.headers.get('Content-Length');
	if (declared !== null) {
		if (!/^\d+$/.test(declared)) return null;
		const length = Number(declared);
		if (!Number.isSafeInteger(length) || length > LIVE_AUDIO_MAX_RESPONSE_BYTES) return null;
	}
	if (!response.body) {
		const text = await response.text();
		if (typeof text !== 'string' || text.length > LIVE_AUDIO_MAX_RESPONSE_BYTES) return null;
		return text;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > LIVE_AUDIO_MAX_RESPONSE_BYTES) {
				try {
					await reader.cancel();
				} catch {}
				return null;
			}
			chunks.push(value);
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {}
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

export function createSyntheticLiveAudioAdapter(): LiveAudioAdapter {
	return {
		mode: 'test',
		async execute(request, options = {}) {
			if (!validRequest(request)) throw Error('Invalid live audio adapter request');
			if (options.signal?.aborted) return { status: 'canceled' };
			return {
				status: 'success',
				result: { text: LIVE_AUDIO_SYNTHETIC_TEST_TEXT },
			};
		},
	};
}

export function createLiveAudioAdapter(options: {
	apiKey: string;
	transport?: LiveAudioTransport;
	now?: () => number;
}): LiveAudioAdapter {
	if (!isValidGroqApiKey(options?.apiKey)) throw Error('Invalid live audio provider key');
	const transport =
		options.transport ??
		(typeof globalThis.fetch === 'function'
			? (url: string, init: RequestInit) => globalThis.fetch(url, init)
			: null);
	if (typeof transport !== 'function') throw Error('Invalid live audio provider transport');
	const now = options.now ?? Date.now;

	return {
		mode: 'live',
		async execute(request, executeOptions = {}) {
			if (!validRequest(request)) throw Error('Invalid live audio adapter request');
			const timeoutMs = executeOptions.timeoutMs ?? 30_000;
			if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
				throw Error('Invalid live audio provider timeout');
			}
			const externalSignal = executeOptions.signal ?? null;
			if (externalSignal?.aborted) return { status: 'canceled' };

			const form = new FormData();
			form.append('file', new Blob([request.audio], { type: 'audio/wav' }), 'clip.wav');
			form.append('model', LIVE_AUDIO_PROVIDER_MODEL);
			form.append('response_format', LIVE_AUDIO_RESPONSE_FORMAT);

			const controller = new AbortController();
			let timedOut = false;
			let canceled = false;
			const aborted = Symbol('live-audio-provider-aborted');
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
					transport(GROQ_TRANSLATION_URL, {
						method: 'POST',
						headers: {
							Authorization: `Bearer ${options.apiKey}`,
							Accept: 'application/json',
						},
						body: form,
						redirect: 'manual',
						signal: controller.signal,
					}),
				);
				transportPromise.catch(() => {});
				const response = await Promise.race([transportPromise, abortedPromise]);
				if (response === aborted || controller.signal.aborted) {
					if (timedOut) return { status: 'transient', reason: 'timeout' };
					if (canceled || externalSignal?.aborted) return { status: 'canceled' };
					return { status: 'transient', reason: 'timeout' };
				}
				if (!(response instanceof Response)) {
					return { status: 'transient', reason: 'invalid_response' };
				}
				if (
					response.type === 'opaqueredirect' ||
					response.redirected === true ||
					(response.status >= 300 && response.status < 400) ||
					(response.url && response.url !== GROQ_TRANSLATION_URL)
				) {
					return { status: 'transient', reason: 'invalid_response' };
				}
				if (response.status === 401 || response.status === 403) {
					return { status: 'configuration_error' };
				}
				if (response.status === 429) {
					return {
						status: 'throttled',
						retryAfter: providerRetryAfterSeconds(
							response.headers.get('Retry-After'),
							now(),
						),
					};
				}
				if (response.status >= 500 && response.status <= 599) {
					return { status: 'transient', reason: 'upstream_5xx' };
				}
				if (response.status !== 200) {
					return { status: 'transient', reason: 'invalid_response' };
				}
				const contentType = response.headers.get('Content-Type') ?? '';
				const [mediaType] = contentType.split(';');
				if (mediaType?.trim().toLowerCase() !== 'application/json') {
					return { status: 'transient', reason: 'invalid_response' };
				}
				const textPromise = readBoundedText(response);
				textPromise.catch(() => {});
				const raw = await Promise.race([textPromise, abortedPromise]);
				if (raw === aborted || controller.signal.aborted) {
					if (timedOut) return { status: 'transient', reason: 'timeout' };
					if (canceled || externalSignal?.aborted) return { status: 'canceled' };
					return { status: 'transient', reason: 'timeout' };
				}
				if (typeof raw !== 'string') {
					return { status: 'transient', reason: 'invalid_response' };
				}
				let data: unknown;
				try {
					data = JSON.parse(raw);
				} catch {
					return { status: 'transient', reason: 'invalid_response' };
				}
				if (!isPlainObject(data)) {
					return { status: 'transient', reason: 'invalid_response' };
				}
				const text = normalizeText(data.text);
				if (text === null) return { status: 'transient', reason: 'invalid_response' };
				return { status: 'success', result: { text } };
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
}
