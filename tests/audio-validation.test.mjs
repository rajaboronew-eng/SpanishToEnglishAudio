import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	AUDIO_LIMIT_LABELS,
	MAX_AUDIO_DURATION_SECONDS,
	MAX_AUDIO_FILE_BYTES,
	validateAudioByteCount,
	validateAudioDurationSeconds,
	validateAudioSelectionSummary,
} from '../src/shared/audioPolicy.ts';
import {
	inspectAudioHeader,
	isLikelyAudioLabelHint,
	validateAudioHeaderStructure,
} from '../src/shared/audioHeader.ts';
import {
	readBoundedAudioStream,
	validatePcmWav,
	validatePcmWavStream,
} from '../src/shared/serverAudioValidation.ts';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function bytesFromAscii(value) {
	return Uint8Array.from(value, (char) => char.charCodeAt(0));
}

function makeChunk(id, payload, padded = true) {
	const payloadBytes = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
	const pad = padded && payloadBytes.length % 2 === 1 ? 1 : 0;
	const chunk = Buffer.alloc(8 + payloadBytes.length + pad);
	chunk.write(id, 0, 'ascii');
	chunk.writeUInt32LE(payloadBytes.length, 4);
	Buffer.from(payloadBytes).copy(chunk, 8);
	return chunk;
}

function fmtPayload({
	formatTag = 1,
	channels = 1,
	sampleRate = 8000,
	bitsPerSample = 16,
	blockAlign = channels * (bitsPerSample / 8),
	byteRate = sampleRate * blockAlign,
	fmtSize = 16,
	cbSize = 0,
} = {}) {
	const payload = Buffer.alloc(Math.max(0, fmtSize));
	if (fmtSize >= 2) payload.writeUInt16LE(formatTag, 0);
	if (fmtSize >= 4) payload.writeUInt16LE(channels, 2);
	if (fmtSize >= 8) payload.writeUInt32LE(sampleRate, 4);
	if (fmtSize >= 12) payload.writeUInt32LE(byteRate, 8);
	if (fmtSize >= 14) payload.writeUInt16LE(blockAlign, 12);
	if (fmtSize >= 16) payload.writeUInt16LE(bitsPerSample, 14);
	if (fmtSize >= 18) payload.writeUInt16LE(cbSize, 16);
	return payload;
}

function buildWav(options = {}) {
	const {
		sampleRate = 8000,
		channels = 1,
		bitsPerSample = 16,
		frames = 4000,
		dataBytes = null,
		formatTag = 1,
		fmtSize = 16,
		cbSize = 0,
		blockAlign = channels * (bitsPerSample / 8),
		byteRate = sampleRate * blockAlign,
		extrasBeforeFmt = [],
		extrasAfterData = [],
		includeFmt = true,
		includeData = true,
		dataPad = true,
		order = 'fmt-data',
		duplicateFmt = false,
		duplicateData = false,
		riffSize = null,
	} = options;
	const fmt = makeChunk('fmt ', fmtPayload({ formatTag, channels, sampleRate, bitsPerSample, blockAlign, byteRate, fmtSize, cbSize }));
	const size = dataBytes === null ? frames * blockAlign : dataBytes;
	const data = makeChunk('data', new Uint8Array(size), dataPad);
	const chunks = [];
	chunks.push(...extrasBeforeFmt.map((entry) => makeChunk(entry.id, entry.payload ?? new Uint8Array(entry.size ?? 0), entry.pad !== false)));
	if (includeFmt) {
		chunks.push(fmt);
		if (duplicateFmt) chunks.push(fmt);
	}
	if (includeData) {
		if (order === 'data-fmt') chunks.splice(0, chunks.length, ...(includeFmt ? [data, fmt] : [data]));
		else chunks.push(data);
		if (duplicateData) chunks.push(data);
	}
	chunks.push(...extrasAfterData.map((entry) => makeChunk(entry.id, entry.payload ?? new Uint8Array(entry.size ?? 0), entry.pad !== false)));
	const body = Buffer.concat(chunks);
	const file = Buffer.alloc(12 + body.length);
	file.write('RIFF', 0, 'ascii');
	file.writeUInt32LE(riffSize === null ? file.length - 8 : riffSize, 4);
	file.write('WAVE', 8, 'ascii');
	body.copy(file, 12);
	return file;
}

function streamFromChunks(chunks) {
	const state = { pulls: 0, cancelled: false, index: 0 };
	const stream = new ReadableStream({
		pull(controller) {
			state.pulls += 1;
			if (state.cancelled) return;
			if (state.index >= chunks.length) {
				controller.close();
				return;
			}
			const chunk = chunks[state.index];
			state.index += 1;
			controller.enqueue(chunk);
		},
		cancel() {
			state.cancelled = true;
		},
	});
	return { stream, state };
}

test('shared labels and limits derive from the same inclusive constants', () => {
	assert.equal(MAX_AUDIO_FILE_BYTES, 10_485_760);
	assert.equal(MAX_AUDIO_DURATION_SECONDS, 60);
	assert.equal(AUDIO_LIMIT_LABELS.maxFileSize, '10 MiB');
	assert.equal(AUDIO_LIMIT_LABELS.maxDuration, '60 seconds');
	assert.equal(AUDIO_LIMIT_LABELS.maxDurationAdjective, '60-second');
	assert.equal(AUDIO_LIMIT_LABELS.maxDurationClock, '1:00');
});

test('byte policy counts actual bytes with inclusive maximum', () => {
	assert.deepEqual(validateAudioByteCount(0), { ok: false, code: 'empty' });
	assert.deepEqual(validateAudioByteCount(1), { ok: true });
	assert.deepEqual(validateAudioByteCount(MAX_AUDIO_FILE_BYTES - 1), { ok: true });
	assert.deepEqual(validateAudioByteCount(MAX_AUDIO_FILE_BYTES), { ok: true });
	assert.deepEqual(validateAudioByteCount(MAX_AUDIO_FILE_BYTES + 1), { ok: false, code: 'too_large' });
	assert.deepEqual(validateAudioByteCount(-1), { ok: false, code: 'invalid_size' });
	assert.deepEqual(validateAudioByteCount(1.5), { ok: false, code: 'invalid_size' });
	assert.deepEqual(validateAudioByteCount(Number.NaN), { ok: false, code: 'invalid_size' });
	assert.deepEqual(validateAudioByteCount(Number.POSITIVE_INFINITY), { ok: false, code: 'invalid_size' });
});

test('duration policy compares unrounded positive finite seconds', () => {
	assert.deepEqual(validateAudioDurationSeconds(0), { ok: false, code: 'duration_zero' });
	assert.deepEqual(validateAudioDurationSeconds(0.001), { ok: true });
	assert.deepEqual(validateAudioDurationSeconds(59.999), { ok: true });
	assert.deepEqual(validateAudioDurationSeconds(60), { ok: true });
	assert.deepEqual(validateAudioDurationSeconds(60.0001), { ok: false, code: 'too_long' });
	assert.deepEqual(validateAudioDurationSeconds(60.001), { ok: false, code: 'too_long' });
	assert.deepEqual(validateAudioDurationSeconds(Number.NaN), { ok: false, code: 'duration_unknown' });
	assert.deepEqual(validateAudioDurationSeconds(Number.POSITIVE_INFINITY), { ok: false, code: 'duration_unknown' });
	assert.deepEqual(validateAudioDurationSeconds(null), { ok: false, code: 'duration_unknown' });
	assert.deepEqual(validateAudioDurationSeconds(undefined), { ok: false, code: 'duration_unknown' });
	assert.deepEqual(validateAudioDurationSeconds(-0.001), { ok: false, code: 'duration_unknown' });
});

test('selection summary rejects folders, missing files and multiple files', () => {
	assert.deepEqual(validateAudioSelectionSummary(1, false), { ok: true });
	assert.deepEqual(validateAudioSelectionSummary(0, false), { ok: false, code: 'no_file' });
	assert.deepEqual(validateAudioSelectionSummary(2, false), { ok: false, code: 'too_many_files' });
	assert.deepEqual(validateAudioSelectionSummary(1, true), { ok: false, code: 'folder' });
});

test('bounded header probe identifies obvious text, markup, image and video', () => {
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('<!doctype html><html></html>')), { kind: 'text', format: null, reason: 'html' });
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('  <svg xmlns="http://www.w3.org/2000/svg"></svg>')), { kind: 'text', format: null, reason: 'html' });
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('This is not audio at all, just text.')), { kind: 'text', format: null, reason: 'text' });
	assert.equal(inspectAudioHeader(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])).kind, 'image');
	assert.equal(inspectAudioHeader(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])).kind, 'image');
	assert.equal(inspectAudioHeader(bytesFromAscii('GIF89a')).kind, 'image');
	assert.equal(inspectAudioHeader(bytesFromAscii('RIFF\0\0\0\0WEBP')).kind, 'image');
	assert.equal(inspectAudioHeader(bytesFromAscii('RIFF\0\0\0\0AVI ')).kind, 'video');
	assert.equal(inspectAudioHeader(Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.from([0]), Buffer.from('theora', 'ascii')])).kind, 'video');
	assert.equal(inspectAudioHeader(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('V_VP9', 'ascii')])).kind, 'video');
	assert.equal(inspectAudioHeader(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp', 'ascii'), Buffer.from('avc1', 'ascii')])).kind, 'video');
});

test('bounded header probe recognizes supported audio containers without claiming full validation', () => {
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('RIFF\0\0\0\0WAVE')), { kind: 'audio', format: 'wav', reason: null });
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('OggS\x00\x02')), { kind: 'audio', format: 'ogg', reason: null });
	assert.deepEqual(inspectAudioHeader(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('A_OPUS', 'ascii')])), { kind: 'audio', format: 'webm', reason: null });
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('fLaC')), { kind: 'audio', format: 'flac', reason: null });
	assert.deepEqual(inspectAudioHeader(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A ', 'ascii')])), { kind: 'audio', format: 'm4a', reason: null });
	assert.deepEqual(inspectAudioHeader(Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0])), { kind: 'audio', format: 'mp3', reason: null });
	assert.deepEqual(inspectAudioHeader(Uint8Array.from([0xff, 0xfb, 0x90, 0x64])), { kind: 'audio', format: 'mp3', reason: null });
	assert.deepEqual(inspectAudioHeader(Uint8Array.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc])), { kind: 'audio', format: 'aac', reason: null });
	assert.deepEqual(inspectAudioHeader(Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04])), { kind: 'unknown', format: null, reason: null });
	assert.deepEqual(inspectAudioHeader(bytesFromAscii('RIFF\0\0\0\0JUNK')), { kind: 'invalid', format: null, reason: 'unsupported' });
	assert.deepEqual(inspectAudioHeader(Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x01])), { kind: 'invalid', format: null, reason: 'corrupt' });
	assert.deepEqual(inspectAudioHeader(Uint8Array.from([0, 0, 0, 2, 0x66, 0x74, 0x79, 0x70, 0x4d])), { kind: 'invalid', format: null, reason: 'corrupt' });
	assert.deepEqual(inspectAudioHeader(new Uint8Array(0)), { kind: 'invalid', format: null, reason: 'corrupt' });
	assert.equal(isLikelyAudioLabelHint('recording.mp3', ''), true);
	assert.equal(isLikelyAudioLabelHint('no-extension', 'audio/mpeg'), true);
	assert.equal(isLikelyAudioLabelHint('notes.txt', ''), false);
	assert.equal(isLikelyAudioLabelHint('photo.png', 'image/png'), false);
	assert.equal(isLikelyAudioLabelHint('audio.wav', 'text/plain'), true);
});

test('bounded header structure rejects obvious WAV truncation for client pre-check', () => {
	const valid = buildWav({ frames: 8000 });
	const header = new Uint8Array(valid.subarray(0, 4096));
	const inspection = inspectAudioHeader(header);
	assert.equal(validateAudioHeaderStructure(inspection, header, valid.length), true);
	const truncated = Buffer.from(valid.subarray(0, 120));
	truncated.writeUInt32LE(truncated.length - 8, 4);
	const truncatedInspection = inspectAudioHeader(new Uint8Array(truncated));
	assert.equal(validateAudioHeaderStructure(truncatedInspection, truncated, truncated.length), false);
	assert.equal(validateAudioHeaderStructure(inspection, header, valid.length + 8), false);
	assert.equal(validateAudioHeaderStructure(inspectAudioHeader(bytesFromAscii('fLaC')), bytesFromAscii('fLaC'), 4), true);
});

test('PCM WAV validation derives duration from whole frames and sample rate', () => {
	const wav = buildWav({ sampleRate: 8000, channels: 1, bitsPerSample: 16, frames: 4000 });
	const result = validatePcmWav(wav);
	assert.equal(result.ok, true);
	assert.equal(result.audio.format, 'wav-pcm');
	assert.equal(result.audio.durationSeconds, 0.5);
	assert.equal(result.audio.frameCount, 4000);
	assert.equal(result.audio.sampleRate, 8000);
	assert.equal(result.audio.channels, 1);
	assert.equal(result.audio.bitsPerSample, 16);
	assert.equal(result.audio.blockAlign, 2);
	assert.equal(result.audio.byteRate, 16000);
	assert.equal(result.audio.dataBytes, 8000);
});

test('PCM WAV duration boundaries 59.999, 60 and 60.001 seconds', () => {
	const under = validatePcmWav(buildWav({ sampleRate: 1000, bitsPerSample: 16, frames: 59999 }));
	const exact = validatePcmWav(buildWav({ sampleRate: 1000, bitsPerSample: 16, frames: 60000 }));
	const over = validatePcmWav(buildWav({ sampleRate: 1000, bitsPerSample: 16, frames: 60001 }));
	assert.equal(under.ok, true);
	assert.equal(under.audio.durationSeconds, 59.999);
	assert.equal(exact.ok, true);
	assert.equal(exact.audio.durationSeconds, 60);
	assert.deepEqual(over, { ok: false, code: 'too_long' });
});

test('PCM WAV rejects zero frames and empty input', () => {
	assert.deepEqual(validatePcmWav(buildWav({ frames: 0 })), { ok: false, code: 'duration_zero' });
	assert.deepEqual(validatePcmWav(new Uint8Array(0)), { ok: false, code: 'empty' });
});

test('PCM WAV validates 18-byte PCM fmt, unknown chunks and odd chunk padding', () => {
	const wav = buildWav({
		fmtSize: 18,
		cbSize: 0,
		extrasBeforeFmt: [
			{ id: 'JUNK', size: 3, pad: true },
			{ id: 'LIST', size: 4, pad: true },
		],
		extrasAfterData: [{ id: 'JUNK', size: 5, pad: true }],
	});
	const result = validatePcmWav(wav);
	assert.equal(result.ok, true);
	assert.equal(result.audio.durationSeconds, 0.5);
});

test('PCM WAV accepts odd data size with required pad and rejects missing pad', () => {
	const valid = validatePcmWav(buildWav({ sampleRate: 8000, bitsPerSample: 8, frames: 8001, dataPad: true }));
	assert.equal(valid.ok, true);
	assert.equal(valid.audio.frameCount, 8001);
	const invalid = validatePcmWav(buildWav({ sampleRate: 8000, bitsPerSample: 8, frames: 8001, dataPad: false }));
	assert.deepEqual(invalid, { ok: false, code: 'truncated_chunk' });
});

test('PCM WAV enforces inclusive maximum file size', () => {
	const frames = (MAX_AUDIO_FILE_BYTES - 44) / 4;
	const maxWav = buildWav({ sampleRate: 48000, channels: 2, bitsPerSample: 16, frames });
	assert.equal(maxWav.length, MAX_AUDIO_FILE_BYTES);
	const accepted = validatePcmWav(maxWav);
	assert.equal(accepted.ok, true);
	assert.ok(accepted.audio.durationSeconds <= 60);
	const over = new Uint8Array(MAX_AUDIO_FILE_BYTES + 1);
	assert.deepEqual(validatePcmWav(over), { ok: false, code: 'too_large' });
});

test('PCM WAV rejects inconsistent and truncated RIFF structure', () => {
	assert.deepEqual(validatePcmWav(bytesFromAscii('not a wave file at all')), { ok: false, code: 'invalid_riff' });
	assert.deepEqual(validatePcmWav(Buffer.concat([bytesFromAscii('RIFF\0\0\0\0'), bytesFromAscii('AVI ')])), { ok: false, code: 'invalid_riff' });
	assert.deepEqual(validatePcmWav(Buffer.concat([bytesFromAscii('RIFF\0\0\0\0'), bytesFromAscii('WAV')])), { ok: false, code: 'invalid_riff' });
	assert.deepEqual(validatePcmWav(buildWav({ riffSize: 12 })), { ok: false, code: 'invalid_riff' });
	const truncatedChunk = buildWav();
	truncatedChunk.writeUInt32LE(truncatedChunk.length, truncatedChunk.indexOf('data') + 4);
	assert.deepEqual(validatePcmWav(truncatedChunk), { ok: false, code: 'truncated_chunk' });
	const cut = buildWav().subarray(0, 20);
	const cutSize = Buffer.from(cut);
	cutSize.writeUInt32LE(cut.length - 8, 4);
	assert.deepEqual(validatePcmWav(cutSize), { ok: false, code: 'truncated_chunk' });
});

test('PCM WAV rejects missing, duplicate, misordered and unsupported chunks/codecs', () => {
	assert.deepEqual(validatePcmWav(buildWav({ includeFmt: false, includeData: false })), { ok: false, code: 'missing_fmt' });
	assert.deepEqual(validatePcmWav(buildWav({ includeData: false })), { ok: false, code: 'missing_data' });
	assert.deepEqual(validatePcmWav(buildWav({ duplicateFmt: true })), { ok: false, code: 'duplicate_fmt' });
	assert.deepEqual(validatePcmWav(buildWav({ duplicateData: true })), { ok: false, code: 'duplicate_data' });
	assert.deepEqual(validatePcmWav(buildWav({ order: 'data-fmt' })), { ok: false, code: 'invalid_chunk_order' });
	assert.deepEqual(validatePcmWav(buildWav({ fmtSize: 14 })), { ok: false, code: 'invalid_fmt_chunk' });
	assert.deepEqual(validatePcmWav(buildWav({ fmtSize: 20 })), { ok: false, code: 'invalid_fmt_chunk' });
	assert.deepEqual(validatePcmWav(buildWav({ fmtSize: 18, cbSize: 2 })), { ok: false, code: 'invalid_fmt_chunk' });
	assert.deepEqual(validatePcmWav(buildWav({ formatTag: 3 })), { ok: false, code: 'unsupported_codec' });
	assert.deepEqual(validatePcmWav(buildWav({ formatTag: 6 })), { ok: false, code: 'unsupported_codec' });
	assert.deepEqual(validatePcmWav(buildWav({ formatTag: 0xfffe, fmtSize: 18 })), { ok: false, code: 'unsupported_codec' });
});

test('PCM WAV rejects mismatched sample geometry and unaligned data', () => {
	assert.deepEqual(validatePcmWav(buildWav({ channels: 0 })), { ok: false, code: 'invalid_channels' });
	assert.deepEqual(validatePcmWav(buildWav({ channels: 9 })), { ok: false, code: 'invalid_channels' });
	assert.deepEqual(validatePcmWav(buildWav({ sampleRate: 0 })), { ok: false, code: 'invalid_sample_rate' });
	assert.deepEqual(validatePcmWav(buildWav({ sampleRate: 384001 })), { ok: false, code: 'invalid_sample_rate' });
	assert.deepEqual(validatePcmWav(buildWav({ bitsPerSample: 12 })), { ok: false, code: 'invalid_sample_width' });
	assert.deepEqual(validatePcmWav(buildWav({ bitsPerSample: 64 })), { ok: false, code: 'invalid_sample_width' });
	assert.deepEqual(validatePcmWav(buildWav({ blockAlign: 4, bitsPerSample: 16, channels: 1 })), { ok: false, code: 'invalid_block_align' });
	assert.deepEqual(validatePcmWav(buildWav({ byteRate: 16001, sampleRate: 8000, channels: 1, bitsPerSample: 16 })), { ok: false, code: 'invalid_byte_rate' });
	assert.deepEqual(validatePcmWav(buildWav({ dataBytes: 3, sampleRate: 8000, channels: 1, bitsPerSample: 16 })), { ok: false, code: 'unaligned_frames' });
});

test('synthetic chunked stream validates without Content-Length and enforces byte bound before retaining', async () => {
	const wav = buildWav({ frames: 4000 });
	const chunks = [];
	for (let offset = 0; offset < wav.length; offset += 7) {
		chunks.push(new Uint8Array(wav.subarray(offset, Math.min(offset + 7, wav.length))));
	}
	const { stream } = streamFromChunks(chunks);
	const result = await validatePcmWavStream(stream);
	assert.equal(result.ok, true);
	assert.equal(result.audio.durationSeconds, 0.5);

	const empty = streamFromChunks([]);
	assert.deepEqual(await validatePcmWavStream(empty.stream), { ok: false, code: 'empty' });

	const oneMb = new Uint8Array(1_048_576);
	const chunksTen = Array.from({ length: 10 }, () => oneMb);
	const oversize = streamFromChunks([...chunksTen, new Uint8Array(1), new Uint8Array(1), new Uint8Array(1)]);
	const oversizeResult = await readBoundedAudioStream(oversize.stream);
	assert.deepEqual(oversizeResult, { ok: false, code: 'too_large' });
	assert.equal(oversize.state.cancelled, true);
	assert.ok(oversize.state.pulls <= 11, oversize.state);

	const singleOversize = streamFromChunks([new Uint8Array(MAX_AUDIO_FILE_BYTES + 1), new Uint8Array(1)]);
	assert.deepEqual(await readBoundedAudioStream(singleOversize.stream), { ok: false, code: 'too_large' });
	assert.equal(singleOversize.state.cancelled, true);
	assert.equal(singleOversize.state.pulls, 1);

	assert.deepEqual(await readBoundedAudioStream(null), { ok: true, bytes: new Uint8Array(0) });

	const failing = new ReadableStream({
		pull(controller) {
			controller.error(new Error('synthetic stream failure'));
		},
	});
	assert.deepEqual(await readBoundedAudioStream(failing), { ok: false, code: 'stream_error' });
});

test('server validation primitive stays disconnected from the mock endpoint', () => {
	const source = fs.readFileSync(path.join(PROJECT_ROOT, 'functions', 'api', 'translate.ts'), 'utf8');
	assert.equal(/serverAudioValidation|validatePcmWav|readBoundedAudioStream/.test(source), false);
});
