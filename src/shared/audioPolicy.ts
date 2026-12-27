export const MAX_AUDIO_FILE_BYTES = 10_485_760;
export const MAX_AUDIO_DURATION_SECONDS = 60;
export const MAX_AUDIO_DURATION_MS = MAX_AUDIO_DURATION_SECONDS * 1000;
export const AUDIO_HEADER_PROBE_BYTES = 4096;

export const AUDIO_LIMIT_LABELS = Object.freeze({
	maxFileSize: `${MAX_AUDIO_FILE_BYTES / (1024 * 1024)} MiB`,
	maxDuration: `${MAX_AUDIO_DURATION_SECONDS} seconds`,
	maxDurationAdjective: `${MAX_AUDIO_DURATION_SECONDS}-second`,
	maxDurationClock: `${Math.floor(MAX_AUDIO_DURATION_SECONDS / 60)}:${String(
		MAX_AUDIO_DURATION_SECONDS % 60,
	).padStart(2, '0')}`,
});

export type AudioLimitErrorCode =
	| 'empty'
	| 'invalid_size'
	| 'too_large'
	| 'no_file'
	| 'folder'
	| 'too_many_files'
	| 'duration_zero'
	| 'duration_unknown'
	| 'too_long';

export type AudioLimitCheck = { ok: true } | { ok: false; code: AudioLimitErrorCode };

export function validateAudioByteCount(byteCount: number): AudioLimitCheck {
	if (
		typeof byteCount !== 'number' ||
		!Number.isFinite(byteCount) ||
		!Number.isInteger(byteCount) ||
		byteCount < 0
	) {
		return { ok: false, code: 'invalid_size' };
	}
	if (byteCount === 0) return { ok: false, code: 'empty' };
	if (byteCount > MAX_AUDIO_FILE_BYTES) return { ok: false, code: 'too_large' };
	return { ok: true };
}

export function validateAudioDurationSeconds(
	seconds: number | null | undefined,
): AudioLimitCheck {
	if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
		return { ok: false, code: 'duration_unknown' };
	}
	if (seconds === 0) return { ok: false, code: 'duration_zero' };
	if (seconds > MAX_AUDIO_DURATION_SECONDS) return { ok: false, code: 'too_long' };
	return { ok: true };
}

export function validateAudioSelectionSummary(
	fileCount: number,
	folderDropped: boolean,
): AudioLimitCheck {
	if (folderDropped) return { ok: false, code: 'folder' };
	if (!Number.isInteger(fileCount) || fileCount < 0) return { ok: false, code: 'no_file' };
	if (fileCount === 0) return { ok: false, code: 'no_file' };
	if (fileCount > 1) return { ok: false, code: 'too_many_files' };
	return { ok: true };
}

export function formatPolicyDurationSeconds(seconds: number): string {
	if (!Number.isFinite(seconds)) return '';
	const fixed = seconds.toFixed(6).replace(/\.?0+$/, '');
	return `${fixed} ${fixed === '1' ? 'second' : 'seconds'}`;
}
