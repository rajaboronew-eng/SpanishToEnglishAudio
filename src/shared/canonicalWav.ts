export const CANONICAL_WAV_SAMPLE_RATE = 16_000;
export const CANONICAL_WAV_CHANNELS = 1;
export const CANONICAL_WAV_BITS_PER_SAMPLE = 16;
export const CANONICAL_WAV_BLOCK_ALIGN = 2;
export const CANONICAL_WAV_BYTE_RATE = 32_000;
export const CANONICAL_WAV_HEADER_BYTES = 44;
export const CANONICAL_WAV_MAX_DURATION_SECONDS = 60;
export const CANONICAL_WAV_MAX_FRAMES =
	CANONICAL_WAV_SAMPLE_RATE * CANONICAL_WAV_MAX_DURATION_SECONDS;
export const CANONICAL_WAV_MAX_DATA_BYTES =
	CANONICAL_WAV_MAX_FRAMES * CANONICAL_WAV_BLOCK_ALIGN;
export const CANONICAL_WAV_MAX_BYTES =
	CANONICAL_WAV_HEADER_BYTES + CANONICAL_WAV_MAX_DATA_BYTES;
export const LIVE_AUDIO_MIN_RESERVED_SECONDS = 10;

function writeAscii(view: DataView, offset: number, value: string): void {
	for (let index = 0; index < value.length; index += 1) {
		view.setUint8(offset + index, value.charCodeAt(index));
	}
}

function assertValidFrameCount(frameCount: number): void {
	if (
		typeof frameCount !== 'number' ||
		!Number.isSafeInteger(frameCount) ||
		frameCount < 1 ||
		frameCount > CANONICAL_WAV_MAX_FRAMES
	) {
		throw Error('Invalid canonical audio frame count');
	}
}

export function buildCanonicalWavHeader(frameCount: number): Uint8Array {
	assertValidFrameCount(frameCount);
	const dataBytes = frameCount * CANONICAL_WAV_BLOCK_ALIGN;
	const bytes = new Uint8Array(CANONICAL_WAV_HEADER_BYTES);
	const view = new DataView(bytes.buffer);
	writeAscii(view, 0, 'RIFF');
	view.setUint32(4, CANONICAL_WAV_HEADER_BYTES - 8 + dataBytes, true);
	writeAscii(view, 8, 'WAVE');
	writeAscii(view, 12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, CANONICAL_WAV_CHANNELS, true);
	view.setUint32(24, CANONICAL_WAV_SAMPLE_RATE, true);
	view.setUint32(28, CANONICAL_WAV_BYTE_RATE, true);
	view.setUint16(32, CANONICAL_WAV_BLOCK_ALIGN, true);
	view.setUint16(34, CANONICAL_WAV_BITS_PER_SAMPLE, true);
	writeAscii(view, 36, 'data');
	view.setUint32(40, dataBytes, true);
	return bytes;
}

export function encodeCanonicalWav(samples: Float32Array): Uint8Array {
	if (!(samples instanceof Float32Array)) throw Error('Invalid canonical audio samples');
	assertValidFrameCount(samples.length);
	const bytes = new Uint8Array(
		CANONICAL_WAV_HEADER_BYTES + samples.length * CANONICAL_WAV_BLOCK_ALIGN,
	);
	bytes.set(buildCanonicalWavHeader(samples.length), 0);
	const view = new DataView(bytes.buffer);
	let offset = CANONICAL_WAV_HEADER_BYTES;
	for (let index = 0; index < samples.length; index += 1) {
		const value = samples[index] ?? 0;
		if (!Number.isFinite(value)) throw Error('Invalid canonical audio sample');
		const clamped = Math.max(-1, Math.min(1, value));
		const pcm =
			clamped === 1
				? 32_767
				: clamped === -1
					? -32_768
					: Math.round(clamped < 0 ? clamped * 32_768 : clamped * 32_767);
		view.setInt16(offset, pcm, true);
		offset += 2;
	}
	return bytes;
}

export function reservedSecondsForFrames(frameCount: number): number {
	assertValidFrameCount(frameCount);
	return Math.max(
		LIVE_AUDIO_MIN_RESERVED_SECONDS,
		Math.ceil(frameCount / CANONICAL_WAV_SAMPLE_RATE),
	);
}
