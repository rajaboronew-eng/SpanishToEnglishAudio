import {
	CANONICAL_WAV_CHANNELS,
	CANONICAL_WAV_MAX_FRAMES,
	CANONICAL_WAV_SAMPLE_RATE,
	encodeCanonicalWav,
} from '../shared/canonicalWav';
import { MAX_AUDIO_FILE_BYTES, MAX_AUDIO_DURATION_SECONDS } from '../shared/audioPolicy';

const DECODE_SAMPLE_RATE = 48_000;

export type AudioConversionErrorCode =
	| 'empty'
	| 'too_large'
	| 'too_long'
	| 'duration_zero'
	| 'duration_unknown'
	| 'decode_failed'
	| 'unsupported'
	| 'resample_failed';

export class AudioConversionError extends Error {
	code: AudioConversionErrorCode;

	constructor(code: AudioConversionErrorCode, message: string) {
		super(message);
		this.name = 'AudioConversionError';
		this.code = code;
	}
}

type OfflineContextConstructor = new (
	channels: number,
	length: number,
	sampleRate: number,
) => OfflineAudioContext;

function getOfflineContextConstructor(): OfflineContextConstructor | null {
	const scope = window as Window & {
		webkitOfflineAudioContext?: OfflineContextConstructor;
	};
	const ctor = window.OfflineAudioContext ?? scope.webkitOfflineAudioContext;
	return typeof ctor === 'function' ? ctor : null;
}

function createAbortError(): DOMException {
	return new DOMException('Audio conversion was canceled', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw createAbortError();
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.reject(createAbortError());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			promise.catch(() => {});
			reject(createAbortError());
		};
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			},
		);
	});
}

function validateDecodedDuration(decoded: AudioBuffer): number {
	if (!Number.isFinite(decoded.sampleRate) || decoded.sampleRate <= 0) {
		throw new AudioConversionError('duration_unknown', 'Decoded sample rate is invalid');
	}
	if (!Number.isSafeInteger(decoded.length) || decoded.length < 0) {
		throw new AudioConversionError('duration_unknown', 'Decoded frame count is invalid');
	}
	if (decoded.length === 0) {
		throw new AudioConversionError('duration_zero', 'Decoded audio has no frames');
	}
	const duration = decoded.length / decoded.sampleRate;
	if (!Number.isFinite(duration)) {
		throw new AudioConversionError('duration_unknown', 'Decoded duration is not finite');
	}
	if (duration <= 0) {
		throw new AudioConversionError('duration_zero', 'Decoded duration is zero');
	}
	if (duration > MAX_AUDIO_DURATION_SECONDS) {
		throw new AudioConversionError('too_long', 'Decoded audio exceeds 60 seconds');
	}
	return duration;
}

async function decodeAtBrowserRate(
	context: OfflineAudioContext,
	bytes: ArrayBuffer,
	signal?: AbortSignal,
): Promise<AudioBuffer> {
	throwIfAborted(signal);
	try {
		const decoded = await raceWithAbort(context.decodeAudioData(bytes), signal);
		throwIfAborted(signal);
		return decoded;
	} catch (error) {
		if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
			throw createAbortError();
		}
		throw new AudioConversionError(
			'unsupported',
			'This browser could not decode the audio for local conversion',
		);
	}
}

export async function convertBlobToCanonicalWav(
	blob: Blob,
	options: { signal?: AbortSignal } = {},
): Promise<Uint8Array> {
	const { signal } = options;
	throwIfAborted(signal);

	if (!(blob instanceof Blob)) {
		throw new AudioConversionError('unsupported', 'No audio file is available');
	}
	if (blob.size === 0) {
		throw new AudioConversionError('empty', 'The audio file is empty');
	}
	if (!Number.isSafeInteger(blob.size) || blob.size > MAX_AUDIO_FILE_BYTES) {
		throw new AudioConversionError('too_large', 'The audio file exceeds the input limit');
	}
	const OfflineCtor = getOfflineContextConstructor();
	if (!OfflineCtor) {
		throw new AudioConversionError('unsupported', 'Browser audio conversion is unavailable');
	}

	let inputBytes: ArrayBuffer;
	try {
		inputBytes = await raceWithAbort(blob.arrayBuffer(), signal);
	} catch (error) {
		if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
			throw createAbortError();
		}
		throw new AudioConversionError('unsupported', 'The audio file could not be read');
	}
	throwIfAborted(signal);
	if (inputBytes.byteLength === 0) {
		throw new AudioConversionError('empty', 'The audio file is empty');
	}
	if (inputBytes.byteLength > MAX_AUDIO_FILE_BYTES) {
		throw new AudioConversionError('too_large', 'The audio file exceeds the input limit');
	}

	const decodeContext = new OfflineCtor(1, 1, DECODE_SAMPLE_RATE);
	const decoded = await decodeAtBrowserRate(decodeContext, inputBytes, signal);
	inputBytes = new ArrayBuffer(0);
	throwIfAborted(signal);

	const duration = validateDecodedDuration(decoded);
	const targetFrames = Math.ceil(duration * CANONICAL_WAV_SAMPLE_RATE);
	if (!Number.isSafeInteger(targetFrames) || targetFrames < 1) {
		throw new AudioConversionError('duration_unknown', 'Target frame count is invalid');
	}
	if (targetFrames > CANONICAL_WAV_MAX_FRAMES) {
		throw new AudioConversionError('too_long', 'Resampled audio would exceed 60 seconds');
	}
	throwIfAborted(signal);

	let rendered: AudioBuffer;
	try {
		const renderContext = new OfflineCtor(
			CANONICAL_WAV_CHANNELS,
			targetFrames,
			CANONICAL_WAV_SAMPLE_RATE,
		);
		const source = renderContext.createBufferSource();
		source.buffer = decoded;
		source.connect(renderContext.destination);
		source.start(0);
		rendered = await raceWithAbort(renderContext.startRendering(), signal);
	} catch (error) {
		if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
			throw createAbortError();
		}
		throw new AudioConversionError('resample_failed', 'Audio resampling failed');
	}
	throwIfAborted(signal);

	if (rendered.sampleRate !== CANONICAL_WAV_SAMPLE_RATE) {
		throw new AudioConversionError('resample_failed', 'Resampled sample rate is incorrect');
	}
	if (rendered.numberOfChannels !== CANONICAL_WAV_CHANNELS) {
		throw new AudioConversionError('resample_failed', 'Resampled channel count is incorrect');
	}
	if (!Number.isSafeInteger(rendered.length) || rendered.length < 1) {
		throw new AudioConversionError('duration_zero', 'Resampled audio has no frames');
	}
	if (rendered.length > CANONICAL_WAV_MAX_FRAMES) {
		throw new AudioConversionError('too_long', 'Resampled audio exceeds 60 seconds');
	}
	if (rendered.length !== targetFrames) {
		throw new AudioConversionError('resample_failed', 'Resampled frame count is inconsistent');
	}

	const samples = rendered.getChannelData(0);
	if (samples.length !== rendered.length) {
		throw new AudioConversionError('resample_failed', 'Resampled samples are incomplete');
	}
	try {
		return encodeCanonicalWav(samples);
	} catch {
		throw new AudioConversionError('resample_failed', 'Audio encoding failed');
	}
}
