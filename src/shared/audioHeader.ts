export type AudioHeaderKind = 'audio' | 'video' | 'image' | 'text' | 'invalid' | 'unknown';

export type AudioHeaderReason = 'image' | 'video' | 'html' | 'text' | 'corrupt' | 'unsupported';

export type AudioHeaderFormat = 'wav' | 'mp3' | 'm4a' | 'ogg' | 'webm' | 'flac' | 'aac';

export interface AudioHeaderInspection {
	kind: AudioHeaderKind;
	format: AudioHeaderFormat | null;
	reason: AudioHeaderReason | null;
}

const AUDIO_EXTENSIONS = new Set([
	'mp3',
	'wav',
	'm4a',
	'mp4',
	'ogg',
	'oga',
	'opus',
	'webm',
	'weba',
	'aac',
	'flac',
]);

const AUDIO_MIME_HINTS = new Set([
	'application/ogg',
	'application/mp4',
	'application/x-m4a',
]);

function startsWithBytes(bytes: Uint8Array, signature: number[], offset = 0): boolean {
	if (offset < 0 || offset + signature.length > bytes.length) return false;
	for (let i = 0; i < signature.length; i += 1) {
		if (bytes[offset + i] !== signature[i]) return false;
	}
	return true;
}

function asciiAt(bytes: Uint8Array, offset: number, value: string): boolean {
	if (offset < 0 || offset + value.length > bytes.length) return false;
	for (let i = 0; i < value.length; i += 1) {
		if (bytes[offset + i] !== value.charCodeAt(i)) return false;
	}
	return true;
}

function containsAscii(bytes: Uint8Array, value: string): boolean {
	if (value.length === 0 || bytes.length < value.length) return false;
	const first = value.charCodeAt(0);
	const limit = bytes.length - value.length;
	for (let offset = 0; offset <= limit; offset += 1) {
		if (bytes[offset] !== first) continue;
		let matches = true;
		for (let i = 1; i < value.length; i += 1) {
			if (bytes[offset + i] !== value.charCodeAt(i)) {
				matches = false;
				break;
			}
		}
		if (matches) return true;
	}
	return false;
}

function result(
	kind: AudioHeaderKind,
	format: AudioHeaderFormat | null = null,
	reason: AudioHeaderReason | null = null,
): AudioHeaderInspection {
	return { kind, format, reason };
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) << 24) |
		((bytes[offset + 1] ?? 0) << 16) |
		((bytes[offset + 2] ?? 0) << 8) |
		(bytes[offset + 3] ?? 0)
	) >>> 0;
}

function hasKnownImageSignature(bytes: Uint8Array): boolean {
	if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return true;
	if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return true;
	if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return true;
	if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return true;
	if (startsWithBytes(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWithBytes(bytes, [0x4d, 0x4d, 0x00, 0x2a])) {
		return true;
	}
	if (
		asciiAt(bytes, 0, 'BM') &&
		bytes.length >= 10 &&
		bytes[6] === 0 &&
		bytes[7] === 0 &&
		bytes[8] === 0 &&
		bytes[9] === 0
	) {
		return true;
	}
	if (startsWithBytes(bytes, [0x00, 0x00, 0x01, 0x00]) && bytes.length >= 6) return true;
	return false;
}

function hasKnownVideoSignature(bytes: Uint8Array): boolean {
	if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'AVI ')) return true;
	if (asciiAt(bytes, 0, 'FLV')) return true;
	if (asciiAt(bytes, 0, 'OggS')) {
		if (
			containsAscii(bytes, 'theora') ||
			containsAscii(bytes, 'daala') ||
			containsAscii(bytes, '\x80v_vp8') ||
			containsAscii(bytes, '\x80v_vp9')
		) {
			return true;
		}
	}
	if (startsWithBytes(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
		for (const codec of [
			'V_VP8',
			'V_VP9',
			'V_AV1',
			'V_MPEG4/ISO/AVC',
			'V_MPEGH/ISO/HEVC',
			'V_MPEG2',
			'V_MPEG1',
			'V_THEORA',
			'V_DIRAC',
			'V_REAL',
			'V_MS/VFW/FOURCC',
		]) {
			if (containsAscii(bytes, codec)) return true;
		}
	}
	if (asciiAt(bytes, 4, 'ftyp')) {
		for (const codec of [
			'avc1',
			'avc3',
			'hvc1',
			'hev1',
			'dvh1',
			'dvhe',
			'vp09',
			'av01',
			'mp4v',
			'mjp2',
			's263',
			'H264',
			'H265',
		]) {
			if (containsAscii(bytes, codec)) return true;
		}
	}
	return false;
}

function textReason(bytes: Uint8Array): AudioHeaderReason | null {
	if (bytes.length === 0) return null;
	const sample = bytes.subarray(0, Math.min(bytes.length, 512));
	if (
		startsWithBytes(sample, [0xef, 0xbb, 0xbf]) ||
		startsWithBytes(sample, [0xff, 0xfe]) ||
		startsWithBytes(sample, [0xfe, 0xff])
	) {
		return 'text';
	}
	let offset = 0;
	while (
		offset < sample.length &&
		(sample[offset] === 0x20 || sample[offset] === 0x09 || sample[offset] === 0x0a || sample[offset] === 0x0d)
	) {
		offset += 1;
	}
	if (sample[offset] === 0x3c) return 'html';

	for (const byte of sample) {
		if (byte === 0) return null;
	}
	let decoded: string;
	try {
		decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample);
	} catch {
		return null;
	}
	for (const char of decoded) {
		const code = char.codePointAt(0) ?? 0;
		if (code === 127 || (code < 32 && code !== 9 && code !== 10 && code !== 13)) return null;
	}
	if (decoded.trim().length === 0) {
		return sample.some((byte) => byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)
			? null
			: 'text';
	}
	return 'text';
}

function audioFromMpegHeader(bytes: Uint8Array): AudioHeaderFormat | null {
	if (bytes.length < 2) return null;
	if (bytes[0] !== 0xff || (bytes[1] & 0xe0) !== 0xe0) return null;
	const layer = (bytes[1] >> 1) & 0x03;
	if (layer === 0) {
		return (bytes[1] & 0xf0) === 0xf0 && bytes.length >= 7 ? 'aac' : null;
	}
	return 'mp3';
}

export function inspectAudioHeader(bytes: Uint8Array): AudioHeaderInspection {
	if (bytes.length === 0) return result('invalid', null, 'corrupt');

	if (hasKnownImageSignature(bytes)) return result('image', null, 'image');
	if (hasKnownVideoSignature(bytes)) return result('video', null, 'video');

	if (asciiAt(bytes, 0, 'RIFF')) {
		if (asciiAt(bytes, 8, 'WAVE')) return result('audio', 'wav');
		if (bytes.length < 12) return result('invalid', null, 'corrupt');
		return result('invalid', null, 'unsupported');
	}
	if (asciiAt(bytes, 0, 'OggS')) {
		if (bytes.length >= 5 && bytes[4] !== 0) return result('invalid', null, 'corrupt');
		return result('audio', 'ogg');
	}
	if (startsWithBytes(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return result('audio', 'webm');
	if (asciiAt(bytes, 0, 'fLaC')) return result('audio', 'flac');
	if (asciiAt(bytes, 4, 'ftyp')) {
		const boxSize = readUint32BE(bytes, 0);
		if (boxSize < 8 || bytes.length < 12) return result('invalid', null, 'corrupt');
		return result('audio', 'm4a');
	}
	if (asciiAt(bytes, 0, 'ID3') || audioFromMpegHeader(bytes)) {
		const mpeg = audioFromMpegHeader(bytes);
		if (mpeg) return result('audio', mpeg);
		return result('audio', 'mp3');
	}

	const reason = textReason(bytes);
	if (reason) return result('text', null, reason);

	return result('unknown');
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

export function validateAudioHeaderStructure(
	inspection: AudioHeaderInspection,
	bytes: Uint8Array,
	totalSize: number,
): boolean {
	if (inspection.kind !== 'audio') return true;
	if (inspection.format !== 'wav') return true;
	if (!Number.isInteger(totalSize) || totalSize < 12 || bytes.length < 12) return false;
	if (!asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WAVE')) return false;
	const declaredRiffSize = readUint32LE(bytes, 4);
	if (declaredRiffSize + 8 !== totalSize) return false;
	let offset = 12;
	let sawFmt = false;
	let sawData = false;
	while (offset < totalSize) {
		if (offset + 8 > totalSize) return false;
		if (offset + 8 > bytes.length) return sawFmt && sawData;
		const id = String.fromCharCode(
			bytes[offset] ?? 0,
			bytes[offset + 1] ?? 0,
			bytes[offset + 2] ?? 0,
			bytes[offset + 3] ?? 0,
		);
		const size = readUint32LE(bytes, offset + 4);
		const payloadStart = offset + 8;
		if (size > totalSize - payloadStart) return false;
		const paddedEnd = payloadStart + size + (size & 1);
		if (paddedEnd > totalSize) return false;
		if (id === 'fmt ') sawFmt = true;
		if (id === 'data') sawData = true;
		if (paddedEnd > bytes.length) return true;
		offset = paddedEnd;
	}
	return sawFmt && sawData;
}

export function formatAudioHeaderLabel(format: AudioHeaderFormat | null): string {
	switch (format) {
		case 'wav':
			return 'WAV';
		case 'mp3':
			return 'MP3';
		case 'm4a':
			return 'M4A';
		case 'ogg':
			return 'Ogg';
		case 'webm':
			return 'WebM';
		case 'flac':
			return 'FLAC';
		case 'aac':
			return 'AAC';
		default:
			return '';
	}
}

export function isLikelyAudioLabelHint(fileName: string, mimeType: string): boolean {
	const type = (mimeType || '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
	if (type.startsWith('audio/') || AUDIO_MIME_HINTS.has(type)) return true;
	const dot = fileName.lastIndexOf('.');
	if (dot === -1) return false;
	return AUDIO_EXTENSIONS.has(fileName.slice(dot + 1).trim().toLowerCase());
}
