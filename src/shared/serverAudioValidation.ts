import {
	MAX_AUDIO_FILE_BYTES,
	validateAudioByteCount,
	validateAudioDurationSeconds,
} from './audioPolicy.ts';
import {
	CANONICAL_WAV_BITS_PER_SAMPLE,
	CANONICAL_WAV_BLOCK_ALIGN,
	CANONICAL_WAV_BYTE_RATE,
	CANONICAL_WAV_CHANNELS,
	CANONICAL_WAV_HEADER_BYTES,
	CANONICAL_WAV_MAX_BYTES,
	CANONICAL_WAV_MAX_FRAMES,
	CANONICAL_WAV_SAMPLE_RATE,
	reservedSecondsForFrames,
} from './canonicalWav.ts';

export type ServerAudioValidationCode =
	| 'empty'
	| 'too_large'
	| 'too_long'
	| 'duration_zero'
	| 'duration_unknown'
	| 'invalid_riff'
	| 'truncated_chunk'
	| 'duplicate_fmt'
	| 'missing_fmt'
	| 'duplicate_data'
	| 'missing_data'
	| 'invalid_chunk_order'
	| 'unsupported_codec'
	| 'invalid_fmt_chunk'
	| 'invalid_sample_rate'
	| 'invalid_channels'
	| 'invalid_sample_width'
	| 'invalid_block_align'
	| 'invalid_byte_rate'
	| 'unaligned_frames'
	| 'stream_error';

export interface ValidatedPcmWav {
	format: 'wav-pcm';
	bytes: number;
	durationSeconds: number;
	frameCount: number;
	sampleRate: number;
	channels: number;
	bitsPerSample: number;
	blockAlign: number;
	byteRate: number;
	dataBytes: number;
}

export type ServerAudioValidationResult =
	| { ok: true; audio: ValidatedPcmWav }
	| { ok: false; code: ServerAudioValidationCode };

export type BoundedStreamResult =
	| { ok: true; bytes: Uint8Array }
	| { ok: false; code: 'too_large' | 'stream_error' };

export type CanonicalWavValidationCode =
	| 'empty'
	| 'too_large'
	| 'too_long'
	| 'invalid_header'
	| 'invalid_format'
	| 'invalid_channels'
	| 'invalid_sample_rate'
	| 'invalid_sample_width'
	| 'invalid_byte_rate'
	| 'invalid_block_align'
	| 'invalid_layout'
	| 'invalid_data_size'
	| 'unaligned_frames'
	| 'stream_error';

export interface ValidatedCanonicalWav {
	format: 'wav-pcm-canonical';
	bytes: number;
	dataBytes: number;
	durationSeconds: number;
	frameCount: number;
	sampleRate: number;
	channels: number;
	bitsPerSample: number;
	reservedSeconds: number;
}

export type CanonicalWavValidationResult =
	| { ok: true; audio: ValidatedCanonicalWav }
	| { ok: false; code: CanonicalWavValidationCode };

function asciiAt(bytes: Uint8Array, offset: number, value: string): boolean {
	if (offset < 0 || offset + value.length > bytes.length) return false;
	for (let i = 0; i < value.length; i += 1) {
		if (bytes[offset + i] !== value.charCodeAt(i)) return false;
	}
	return true;
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) |
			((bytes[offset + 1] ?? 0) << 8) |
			((bytes[offset + 2] ?? 0) << 16) |
			((bytes[offset + 3] ?? 0) << 24)) >>>
		0
	);
}

function failure(code: ServerAudioValidationCode): ServerAudioValidationResult {
	return { ok: false, code };
}

export async function readBoundedAudioStream(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number = MAX_AUDIO_FILE_BYTES,
): Promise<BoundedStreamResult> {
	if (!stream) return { ok: true, bytes: new Uint8Array(0) };
	if (
		typeof maxBytes !== 'number' ||
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 1 ||
		maxBytes > MAX_AUDIO_FILE_BYTES
	) {
		throw Error('Invalid audio stream byte limit');
	}

	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let failed: BoundedStreamResult | null = null;

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			if (total + value.byteLength > maxBytes) {
				failed = { ok: false, code: 'too_large' };
				try {
					await reader.cancel();
				} catch {}
				break;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} catch {
		failed = { ok: false, code: 'stream_error' };
		try {
			await reader.cancel();
		} catch {}
	} finally {
		try {
			reader.releaseLock();
		} catch {}
	}

	if (failed) return failed;

	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes };
}

export function validatePcmWav(bytes: Uint8Array): ServerAudioValidationResult {
	const byteCheck = validateAudioByteCount(bytes.byteLength);
	if (!byteCheck.ok) return { ok: false, code: byteCheck.code };

	if (bytes.byteLength < 12) return failure('invalid_riff');
	if (!asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WAVE')) {
		return failure('invalid_riff');
	}
	const declaredRiffSize = readUint32LE(bytes, 4);
	if (declaredRiffSize !== bytes.byteLength - 8) return failure('invalid_riff');

	let offset = 12;
	let fmt: {
		formatTag: number;
		channels: number;
		sampleRate: number;
		byteRate: number;
		blockAlign: number;
		bitsPerSample: number;
	} | null = null;
	let data: { size: number; payloadStart: number } | null = null;

	while (offset < bytes.byteLength) {
		if (offset + 8 > bytes.byteLength) return failure('truncated_chunk');
		const chunkId = String.fromCharCode(
			bytes[offset] ?? 0,
			bytes[offset + 1] ?? 0,
			bytes[offset + 2] ?? 0,
			bytes[offset + 3] ?? 0,
		);
		const chunkSize = readUint32LE(bytes, offset + 4);
		const payloadStart = offset + 8;
		if (chunkSize > bytes.byteLength - payloadStart) return failure('truncated_chunk');
		const pad = chunkSize & 1;
		const paddedEnd = payloadStart + chunkSize + pad;
		if (paddedEnd > bytes.byteLength) return failure('truncated_chunk');

		if (chunkId === 'fmt ') {
			if (fmt) return failure('duplicate_fmt');
			if (data) return failure('invalid_chunk_order');
			if (chunkSize !== 16 && chunkSize !== 18) return failure('invalid_fmt_chunk');
			const formatTag = readUint16LE(bytes, payloadStart);
			if (formatTag !== 1) return failure('unsupported_codec');
			if (chunkSize === 18 && readUint16LE(bytes, payloadStart + 16) !== 0) {
				return failure('invalid_fmt_chunk');
			}
			const channels = readUint16LE(bytes, payloadStart + 2);
			const sampleRate = readUint32LE(bytes, payloadStart + 4);
			const byteRate = readUint32LE(bytes, payloadStart + 8);
			const blockAlign = readUint16LE(bytes, payloadStart + 12);
			const bitsPerSample = readUint16LE(bytes, payloadStart + 14);
			if (channels < 1 || channels > 8) return failure('invalid_channels');
			if (sampleRate < 1 || sampleRate > 384000) return failure('invalid_sample_rate');
			if (bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) {
				return failure('invalid_sample_width');
			}
			const expectedBlockAlign = channels * (bitsPerSample / 8);
			if (blockAlign !== expectedBlockAlign) return failure('invalid_block_align');
			const expectedByteRate = sampleRate * blockAlign;
			if (!Number.isSafeInteger(expectedByteRate) || byteRate !== expectedByteRate) {
				return failure('invalid_byte_rate');
			}
			fmt = { formatTag, channels, sampleRate, byteRate, blockAlign, bitsPerSample };
		} else if (chunkId === 'data') {
			if (data) return failure('duplicate_data');
			if (!fmt) return failure('invalid_chunk_order');
			data = { size: chunkSize, payloadStart };
		}

		offset = paddedEnd;
	}

	if (!fmt) return failure('missing_fmt');
	if (!data) return failure('missing_data');
	if (data.size % fmt.blockAlign !== 0) return failure('unaligned_frames');

	const frameCount = data.size / fmt.blockAlign;
	const durationSeconds = frameCount / fmt.sampleRate;
	const durationCheck = validateAudioDurationSeconds(durationSeconds);
	if (!durationCheck.ok) return { ok: false, code: durationCheck.code };
	if (!Number.isSafeInteger(frameCount) || frameCount <= 0 || !Number.isFinite(durationSeconds)) {
		return failure('duration_unknown');
	}

	return {
		ok: true,
		audio: {
			format: 'wav-pcm',
			bytes: bytes.byteLength,
			durationSeconds,
			frameCount,
			sampleRate: fmt.sampleRate,
			channels: fmt.channels,
			bitsPerSample: fmt.bitsPerSample,
			blockAlign: fmt.blockAlign,
			byteRate: fmt.byteRate,
			dataBytes: data.size,
		},
	};
}

export function validateCanonicalPcmWav(bytes: Uint8Array): CanonicalWavValidationResult {
	if (!(bytes instanceof Uint8Array)) return { ok: false, code: 'invalid_header' };
	if (bytes.byteLength === 0) return { ok: false, code: 'empty' };
	if (bytes.byteLength > CANONICAL_WAV_MAX_BYTES) return { ok: false, code: 'too_large' };
	if (bytes.byteLength < CANONICAL_WAV_HEADER_BYTES) {
		return { ok: false, code: 'invalid_header' };
	}
	if (!asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WAVE')) {
		return { ok: false, code: 'invalid_header' };
	}
	if (readUint32LE(bytes, 4) !== bytes.byteLength - 8) {
		return { ok: false, code: 'invalid_header' };
	}
	if (!asciiAt(bytes, 12, 'fmt ') || readUint32LE(bytes, 16) !== 16) {
		return { ok: false, code: 'invalid_layout' };
	}
	if (readUint16LE(bytes, 20) !== 1) return { ok: false, code: 'invalid_format' };
	if (readUint16LE(bytes, 22) !== CANONICAL_WAV_CHANNELS) {
		return { ok: false, code: 'invalid_channels' };
	}
	if (readUint32LE(bytes, 24) !== CANONICAL_WAV_SAMPLE_RATE) {
		return { ok: false, code: 'invalid_sample_rate' };
	}
	if (readUint32LE(bytes, 28) !== CANONICAL_WAV_BYTE_RATE) {
		return { ok: false, code: 'invalid_byte_rate' };
	}
	if (readUint16LE(bytes, 32) !== CANONICAL_WAV_BLOCK_ALIGN) {
		return { ok: false, code: 'invalid_block_align' };
	}
	if (readUint16LE(bytes, 34) !== CANONICAL_WAV_BITS_PER_SAMPLE) {
		return { ok: false, code: 'invalid_sample_width' };
	}
	if (!asciiAt(bytes, 36, 'data')) return { ok: false, code: 'invalid_layout' };
	const dataBytes = readUint32LE(bytes, 40);
	if (dataBytes !== bytes.byteLength - CANONICAL_WAV_HEADER_BYTES) {
		return { ok: false, code: dataBytes > bytes.byteLength - CANONICAL_WAV_HEADER_BYTES ? 'invalid_header' : 'invalid_data_size' };
	}
	if (dataBytes === 0) return { ok: false, code: 'invalid_data_size' };
	if (dataBytes % CANONICAL_WAV_BLOCK_ALIGN !== 0) {
		return { ok: false, code: 'unaligned_frames' };
	}
	const frameCount = dataBytes / CANONICAL_WAV_BLOCK_ALIGN;
	if (!Number.isSafeInteger(frameCount) || frameCount < 1) {
		return { ok: false, code: 'unaligned_frames' };
	}
	if (frameCount > CANONICAL_WAV_MAX_FRAMES) return { ok: false, code: 'too_long' };
	const durationSeconds = frameCount / CANONICAL_WAV_SAMPLE_RATE;
	if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
		return { ok: false, code: 'invalid_data_size' };
	}
	return {
		ok: true,
		audio: {
			format: 'wav-pcm-canonical',
			bytes: bytes.byteLength,
			dataBytes,
			durationSeconds,
			frameCount,
			sampleRate: CANONICAL_WAV_SAMPLE_RATE,
			channels: CANONICAL_WAV_CHANNELS,
			bitsPerSample: CANONICAL_WAV_BITS_PER_SAMPLE,
			reservedSeconds: reservedSecondsForFrames(frameCount),
		},
	};
}

export async function validateCanonicalPcmWavStream(
	stream: ReadableStream<Uint8Array> | null,
): Promise<CanonicalWavValidationResult> {
	const read = await readBoundedAudioStream(stream, CANONICAL_WAV_MAX_BYTES);
	if (!read.ok) {
		return {
			ok: false,
			code: read.code === 'too_large' ? 'too_large' : 'stream_error',
		};
	}
	return validateCanonicalPcmWav(read.bytes);
}

export async function validatePcmWavStream(
	stream: ReadableStream<Uint8Array> | null,
): Promise<ServerAudioValidationResult> {
	const read = await readBoundedAudioStream(stream);
	if (!read.ok) return { ok: false, code: read.code };
	return validatePcmWav(read.bytes);
}
