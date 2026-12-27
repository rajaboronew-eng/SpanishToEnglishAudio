import {
	DEMO_REQUEST_TIMEOUT_MS,
	MockTranslationError,
	isLoopbackHost,
	requestMockTranslation,
	type MockTranslation,
} from './mockTranslation';
import {
	AUDIO_HEADER_PROBE_BYTES,
	AUDIO_LIMIT_LABELS,
	MAX_AUDIO_DURATION_MS,
	formatPolicyDurationSeconds,
	validateAudioByteCount,
	validateAudioDurationSeconds,
	validateAudioSelectionSummary,
	type AudioLimitErrorCode,
} from '../shared/audioPolicy';
import {
	formatAudioHeaderLabel,
	inspectAudioHeader,
	isLikelyAudioLabelHint,
	validateAudioHeaderStructure,
	type AudioHeaderInspection,
} from '../shared/audioHeader';
import {
	createTurnstileVerifier,
	type TurnstileFailureCode,
	type TurnstileVerifierHandle,
} from './turnstileClient';

const PROBE_TIMEOUT_MS = 8_000;
const DURATION_SETTLE_MS = 220;
const DURATION_PERMISSIVE_SETTLE_MS = 120;
const SEEK_FALLBACK_MS = 800;
const RECORDER_MIME_CANDIDATES = [
	'audio/webm;codecs=opus',
	'audio/webm',
	'audio/mp4;codecs=mp4a.40.2',
	'audio/mp4',
	'audio/ogg;codecs=opus',
	'audio/ogg',
];

type AudioSource = 'file' | 'recording';
type Phase = 'idle' | 'probing' | 'permission' | 'recording' | 'finalizing' | 'ready';

interface LocalClip {
	blob: Blob;
	url: string;
	name: string;
	source: AudioSource;
	size: number;
	duration: number | null;
	mimeType: string;
	demoBlocked: AudioLimitErrorCode | null;
	detectedFormatLabel: string;
}

interface ProbeResult {
	duration: number | null;
}

interface ProbeOptions {
	mode: AudioSource;
	timeoutMs?: number;
}

type BrowserValidationErrorCode =
	| AudioLimitErrorCode
	| 'obvious_text'
	| 'obvious_image'
	| 'obvious_video'
	| 'unsupported_type'
	| 'corrupt_audio'
	| 'unplayable'
	| 'probe_timeout';

interface ProbeHandle {
	url: string;
	promise: Promise<ProbeResult>;
	abort: () => void;
	commit: () => void;
	reject: () => void;
}

interface RecordingSession {
	recorder: MediaRecorder;
	stream: MediaStream;
	chunks: Blob[];
	startedAt: number;
	elapsedMs: number;
	token: number;
	timerId: number;
	deadlineId: number;
	stopping: boolean;
	autoStopped: boolean;
	trackEnded: boolean;
	finished: boolean;
	discard: boolean;
}

interface LocalAudioOptions {
	isRecordMode: () => boolean;
}

export interface LocalClipSnapshot {
	blob: Blob;
	name: string;
	source: AudioSource;
	size: number;
	duration: number | null;
	demoBlocked: AudioLimitErrorCode | null;
}

export interface LocalAudioController {
	modeChanged: (mode: 'upload' | 'record') => void;
	getClip: () => LocalClipSnapshot | null;
	onClipChange: (listener: (clip: LocalClipSnapshot | null) => void) => () => void;
	removeClip: () => void;
}

type DemoPhase = 'idle' | 'pending' | 'result' | 'error';

function abortError(): DOMException {
	return new DOMException('Audio operation aborted', 'AbortError');
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) {
		return `${Math.max(0.1, bytes / 1024).toFixed(1)} KiB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDuration(seconds: number | null): string {
	if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '';
	const total = Math.floor(seconds);
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const remainder = total % 60;
	if (hours > 0) {
		return `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`;
	}
	return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function formatDisplayName(name: string, maxLength = 34): string {
	if (name.length <= maxLength) return name;
	const dot = name.lastIndexOf('.');
	const extension = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
	const stem = extension ? name.slice(0, dot) : name;
	const available = Math.max(8, maxLength - extension.length - 1);
	return `${stem.slice(0, available).trimEnd()}…${extension}`;
}

function formatTimer(seconds: number): string {
	const safeSeconds = clamp(Number.isFinite(seconds) ? seconds : 0, 0, 60);
	const total = Math.floor(safeSeconds);
	return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function formatMimeLabel(mimeType: string): string {
	const normalized = (mimeType || '').toLowerCase();
	const base = normalized.split(';')[0]?.trim() ?? '';
	const hasOpus = normalized.includes('opus');
	const hasAac = normalized.includes('mp4a');
	switch (base) {
		case 'audio/mpeg':
			return 'MP3';
		case 'audio/wav':
		case 'audio/x-wav':
		case 'audio/wave':
		case 'audio/vnd.wave':
			return 'WAV';
		case 'audio/mp4':
		case 'audio/m4a':
		case 'audio/x-m4a':
		case 'application/mp4':
		case 'application/x-m4a':
			return hasAac ? 'M4A (AAC)' : 'M4A';
		case 'video/mp4':
			return 'M4A';
		case 'audio/ogg':
		case 'application/ogg':
			return hasOpus ? 'Ogg (Opus)' : 'Ogg';
		case 'video/ogg':
			return 'Ogg';
		case 'audio/webm':
		case 'video/webm':
			return hasOpus ? 'WebM (Opus)' : 'WebM';
		case 'audio/flac':
		case 'audio/x-flac':
			return 'FLAC';
		case 'audio/aac':
		case 'audio/x-aac':
			return 'AAC';
		case 'audio/opus':
			return 'Opus';
		case 'video/quicktime':
			return 'QuickTime';
		default:
			return '';
	}
}

async function readBlobHeader(
	blob: Blob,
): Promise<
	| { ok: true; inspection: AudioHeaderInspection; bytes: Uint8Array; totalSize: number }
	| { ok: false }
> {
	try {
		const buffer = await blob.slice(0, AUDIO_HEADER_PROBE_BYTES).arrayBuffer();
		const bytes = new Uint8Array(buffer);
		return { ok: true, inspection: inspectAudioHeader(bytes), bytes, totalSize: blob.size };
	} catch {
		return { ok: false };
	}
}

function headerFailureCode(
	inspection: AudioHeaderInspection,
	bytes: Uint8Array,
	totalSize: number,
): BrowserValidationErrorCode | null {
	if (inspection.kind === 'text') return 'obvious_text';
	if (inspection.kind === 'image') return 'obvious_image';
	if (inspection.kind === 'video') return 'obvious_video';
	if (inspection.kind === 'invalid') {
		return inspection.reason === 'corrupt' ? 'corrupt_audio' : 'unsupported_type';
	}
	if (!validateAudioHeaderStructure(inspection, bytes, totalSize)) return 'corrupt_audio';
	return null;
}

function pickRecorderMimeType(): string {
	if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
	for (const candidate of RECORDER_MIME_CANDIDATES) {
		try {
			if (MediaRecorder.isTypeSupported(candidate)) return candidate;
		} catch {
			/* Try the next supported type. */
		}
	}
	return '';
}

function stopStream(stream: MediaStream): void {
	stream.getTracks().forEach((track) => {
		try {
			track.stop();
		} catch {
			/* The track may already have ended. */
		}
	});
}

function hasDraggedFiles(event: DragEvent): boolean {
	const types = event.dataTransfer?.types;
	if (!types) return false;
	return Array.from(types as ArrayLike<string>).includes('Files');
}

function probeAudio(
	url: string,
	options: ProbeOptions,
	signal: AbortSignal,
): Promise<ProbeResult> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(abortError());
			return;
		}

		const audio = document.createElement('audio');
		audio.preload = options.mode === 'recording' ? 'auto' : 'metadata';
		let settled = false;
		let timeoutId = 0;
		let settleTimer = 0;
		let seekTimer = 0;
		let metadataSeen = false;
		let readinessSeen = false;
		let triedSeek = false;

		const cleanup = () => {
			window.clearTimeout(timeoutId);
			window.clearTimeout(settleTimer);
			window.clearTimeout(seekTimer);
			signal.removeEventListener('abort', onAbort);
			audio.removeEventListener('loadedmetadata', onLoadedMetadata);
			audio.removeEventListener('durationchange', onDurationChange);
			audio.removeEventListener('loadeddata', onReadiness);
			audio.removeEventListener('canplay', onReadiness);
			audio.removeEventListener('seeked', onSeeked);
			audio.removeEventListener('error', onError);
			audio.removeAttribute('src');
			try {
				audio.load();
			} catch {
				/* The temporary probe element is being discarded. */
			}
		};

		const finish = (result?: ProbeResult, error?: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (error) reject(error);
			else resolve(result ?? { duration: null });
		};

		const fail = (code: string) => finish(undefined, new Error(code));
		const readinessReady = () =>
			readinessSeen || audio.readyState >= (options.mode === 'recording' ? 2 : 1);

		const trySeekFallback = (): boolean => {
			if (triedSeek) return false;
			triedSeek = true;
			try {
				audio.currentTime = 1e7;
			} catch {
				finish({ duration: null });
				return true;
			}
			seekTimer = window.setTimeout(() => {
				if (settled) return;
				const duration = audio.duration;
				if (Number.isFinite(duration) && duration > 0) finish({ duration });
				else if (duration === 0) finish({ duration: 0 });
				else finish({ duration: null });
			}, SEEK_FALLBACK_MS);
			return true;
		};

		const settle = () => {
			if (settled) return;
			if (audio.error) {
				fail('unplayable');
				return;
			}
			const duration = audio.duration;
			if (Number.isFinite(duration) && duration > 0) {
				finish({ duration });
				return;
			}
			if (duration === 0) {
				if (options.mode === 'file') {
					finish({ duration: 0 });
					return;
				}
				if (readinessReady()) {
					finish({ duration: null });
					return;
				}
				scheduleSettle();
				return;
			}
			if (!metadataSeen) {
				scheduleSettle(DURATION_SETTLE_MS);
				return;
			}
			if (options.mode === 'recording') {
				if (readinessReady()) {
					finish({ duration: null });
					return;
				}
				scheduleSettle(DURATION_SETTLE_MS);
				return;
			}
			if (!Number.isFinite(duration) && !triedSeek) {
				trySeekFallback();
				return;
			}
			if (triedSeek) return;
			finish({ duration: null });
		};

		const scheduleSettle = (delay = DURATION_SETTLE_MS) => {
			if (settled) return;
			window.clearTimeout(settleTimer);
			settleTimer = window.setTimeout(settle, delay);
		};

		const onAbort = () => finish(undefined, abortError());
		const onError = () => fail('unplayable');
		const onLoadedMetadata = () => {
			metadataSeen = true;
			scheduleSettle();
		};
		const onDurationChange = () => {
			if (settled) return;
			const duration = audio.duration;
			if (Number.isFinite(duration) && duration > 0) {
				scheduleSettle(DURATION_PERMISSIVE_SETTLE_MS);
			} else {
				scheduleSettle();
			}
		};
		const onReadiness = () => {
			readinessSeen = true;
			if (metadataSeen) scheduleSettle(DURATION_PERMISSIVE_SETTLE_MS);
		};
		const onSeeked = () => {
			readinessSeen = true;
			scheduleSettle(DURATION_PERMISSIVE_SETTLE_MS);
		};

		timeoutId = window.setTimeout(() => fail('timeout'), options.timeoutMs ?? PROBE_TIMEOUT_MS);
		signal.addEventListener('abort', onAbort, { once: true });
		audio.addEventListener('loadedmetadata', onLoadedMetadata);
		audio.addEventListener('durationchange', onDurationChange);
		audio.addEventListener('loadeddata', onReadiness);
		audio.addEventListener('canplay', onReadiness);
		audio.addEventListener('seeked', onSeeked);
		audio.addEventListener('error', onError);
		audio.src = url;
		audio.load();
	});
}

export function initLocalAudio({ isRecordMode }: LocalAudioOptions): LocalAudioController {
	const root = document.getElementById('local-audio');
	if (!(root instanceof HTMLElement)) {
		return {
			modeChanged: () => {},
			getClip: () => null,
			onClipChange: () => () => {},
			removeClip: () => {},
		};
	}

	const chooseBtn = document.getElementById('choose-audio') as HTMLButtonElement;
	const fileInput = document.getElementById('audio-file-input') as HTMLInputElement;
	const uploadPanel = document.getElementById('upload') as HTMLElement;
	const inputSetup = document.getElementById('input-setup');
	const replaceBtn = document.getElementById('replace-audio');
	const startBtn = document.getElementById('start-recording') as HTMLButtonElement;
	const stopBtn = document.getElementById('stop-recording') as HTMLButtonElement;
	const cancelBtn = document.getElementById('cancel-recording') as HTMLButtonElement;
	const recordTimer = document.getElementById('record-timer') as HTMLElement;
	const recordElapsed = document.getElementById('record-elapsed') as HTMLElement;
	const recordSupport = document.getElementById('record-support') as HTMLElement;
	const clipWrap = document.getElementById('local-audio-clip') as HTMLElement;
	const emptyEl = document.getElementById('local-audio-empty') as HTMLElement;
	const sourceEl = document.getElementById('local-audio-source') as HTMLElement;
	const nameEl = document.getElementById('local-audio-name') as HTMLElement;
	const metaEl = document.getElementById('local-audio-meta') as HTMLElement;
	const player = document.getElementById('local-audio-player') as HTMLAudioElement;
	const removeBtn = document.getElementById('remove-audio') as HTMLButtonElement;
	const errorEl = document.getElementById('local-audio-error') as HTMLElement;
	const statusEl = document.getElementById('local-audio-status') as HTMLElement;

	const demoRoot = document.getElementById('translation-demo');
	const demoRunBtn = document.getElementById(
		'run-translation-demo',
	) as HTMLButtonElement | null;
	const demoCancelBtn = document.getElementById(
		'cancel-translation-demo',
	) as HTMLButtonElement | null;
	const demoStatusEl = document.getElementById('translation-demo-status');
	const demoResultWrap = document.getElementById('translation-demo-result');
	const demoTextEl = document.getElementById('translation-demo-text');
	const demoCopyBtn = document.getElementById('copy-translation-demo');
	const demoCopyLabel = document.getElementById('copy-translation-demo-label');
	const turnstileContainer = document.getElementById('turnstile-widget');
	const turnstileSitekey =
		demoRoot instanceof HTMLElement ? (demoRoot.dataset.turnstileSitekey ?? '') : '';
	const demoEligible =
		demoRoot instanceof HTMLElement &&
		isLoopbackHost(window.location.hostname) &&
		demoRunBtn instanceof HTMLButtonElement &&
		demoStatusEl instanceof HTMLElement &&
		demoResultWrap instanceof HTMLElement &&
		demoTextEl instanceof HTMLElement;
	const turnstileEnabled =
		demoEligible &&
		turnstileContainer instanceof HTMLElement &&
		turnstileSitekey.length > 0;

	const canRecord =
		window.isSecureContext &&
		typeof navigator.mediaDevices?.getUserMedia === 'function' &&
		typeof MediaRecorder !== 'undefined';

	let clip: LocalClip | null = null;
	let phase: Phase = 'idle';
	let replaceOpen = false;
	let token = 0;
	let activeProbe: ProbeHandle | null = null;
	let recording: RecordingSession | null = null;
	let elapsedDisplayMs = 0;
	let dragDepth = 0;
	let demoPhase: DemoPhase = 'idle';
	let demoToken = 0;
	let demoAbort: AbortController | null = null;
	let demoTimeoutId = 0;
	let demoCopyResetTimer = 0;
	let demoResult: MockTranslation | null = null;
	let demoVerification: TurnstileVerifierHandle | null = null;
	let demoVerificationAttempt = 0;
	const clipListeners = new Set<(snapshot: LocalClipSnapshot | null) => void>();

	function getClipSnapshot(): LocalClipSnapshot | null {
		if (!clip || phase !== 'ready') return null;
		return {
			blob: clip.blob,
			name: clip.name,
			source: clip.source,
			size: clip.size,
			duration: clip.duration,
			demoBlocked: clip.demoBlocked,
		};
	}

	function notifyClipListeners(): void {
		const snapshot = getClipSnapshot();
		for (const listener of clipListeners) {
			try {
				listener(snapshot);
			} catch {}
		}
	}

	const emptyIdleText =
		'No audio yet. Choose a file or record a short clip to preview the original here. Audio stays in this browser and is not translated.';

	function syncRootVisibility(): void {
		root.hidden =
			!clip &&
			errorEl.hidden &&
			statusEl.textContent === '' &&
			phase === 'idle' &&
			!isCaptureActive();
	}

	function setStatus(message = ''): void {
		statusEl.textContent = message;
		syncRootVisibility();
	}

	function clearError(): void {
		errorEl.hidden = true;
		errorEl.textContent = '';
		syncRootVisibility();
	}

	function setError(message: string): void {
		statusEl.textContent = '';
		errorEl.textContent = message;
		errorEl.hidden = false;
		syncRootVisibility();
	}

	function keptSuffix(): string {
		return clip ? ' Your current audio was kept.' : '';
	}

	function isCaptureActive(): boolean {
		return phase === 'permission' || phase === 'recording' || phase === 'finalizing';
	}

	function captureControlsHadFocus(): boolean {
		return (
			document.activeElement === startBtn ||
			document.activeElement === stopBtn ||
			document.activeElement === cancelBtn
		);
	}

	function focusAfterCaptureEnds(): void {
		let target: HTMLElement | null = chooseBtn;
		if (isRecordMode()) {
			target = canRecord ? startBtn : document.getElementById('mode-upload');
		}
		if (target && !target.hidden) target.focus({ preventScroll: true });
	}

	function setDemoStatus(message = '', tone: 'info' | 'error' = 'info'): void {
		if (!(demoStatusEl instanceof HTMLElement)) return;
		demoStatusEl.textContent = message;
		if (message && tone === 'error') demoStatusEl.dataset.tone = 'error';
		else delete demoStatusEl.dataset.tone;
	}

	function resetDemoCopyLabel(): void {
		window.clearTimeout(demoCopyResetTimer);
		demoCopyResetTimer = 0;
		if (demoCopyLabel instanceof HTMLElement) demoCopyLabel.textContent = 'Copy sample text';
	}

	function resetDemoResultUI(): void {
		demoResult = null;
		if (demoTextEl instanceof HTMLElement) demoTextEl.textContent = '';
		if (demoResultWrap instanceof HTMLElement) demoResultWrap.hidden = true;
		resetDemoCopyLabel();
	}

	function renderDemo(): void {
		if (!(demoRoot instanceof HTMLElement)) return;
		const showDemo =
			demoEligible && clip !== null && phase === 'ready' && clip.demoBlocked === null;
		demoRoot.hidden = !showDemo;
		if (!demoEligible) return;

		if (demoRunBtn) demoRunBtn.disabled = demoPhase === 'pending';
		if (demoCancelBtn) {
			demoCancelBtn.hidden = demoPhase !== 'pending';
			demoCancelBtn.disabled = demoPhase !== 'pending';
		}
		if (demoResultWrap) {
			demoResultWrap.hidden = !(demoPhase === 'result' && demoResult !== null);
		}
	}

	function finishDemoRequest(): void {
		if (demoTimeoutId) {
			window.clearTimeout(demoTimeoutId);
			demoTimeoutId = 0;
		}
		demoAbort = null;
	}

	function abortPendingDemo(): void {
		if (demoAbort) {
			const controller = demoAbort;
			demoAbort = null;
			controller.abort();
		}
		if (demoTimeoutId) {
			window.clearTimeout(demoTimeoutId);
			demoTimeoutId = 0;
		}
		if (demoVerification) demoVerification.cancel();
		demoVerificationAttempt = 0;
		demoToken += 1;
	}

	function invalidateDemo(): void {
		abortPendingDemo();
		demoPhase = 'idle';
		resetDemoResultUI();
		setDemoStatus('');
		renderDemo();
	}

	function isAbortError(error: unknown): boolean {
		return (
			typeof error === 'object' &&
			error !== null &&
			'name' in error &&
			(error as { name?: unknown }).name === 'AbortError'
		);
	}

	function retryTimeSuffix(retryAfter: number | null): string {
		if (retryAfter === null || !Number.isFinite(retryAfter) || retryAfter < 1) return '';
		const seconds = Math.ceil(retryAfter);
		let timeText = '';
		try {
			const retryDate = new Date(Date.now() + seconds * 1000);
			if (!Number.isNaN(retryDate.getTime())) {
				timeText = ` at ${retryDate.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
			}
		} catch {}
		return ` Try again manually${timeText} (in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}).`;
	}

	function demoErrorMessage(error: unknown): string {
		if (error instanceof MockTranslationError) {
			switch (error.code) {
				case 'offline':
					return 'You appear to be offline, so the demo request wasn’t sent. Your audio was kept. Reconnect and try again by choosing Run translation demo.';
				case 'rate-limited': {
					const retry = retryTimeSuffix(error.retryAfter);
					if (error.reason === 'client_minute') {
						return `Short per-minute demo limit reached. This shared local test allows 2 accepted requests in a rolling 60 seconds for the synthetic local client. Your audio was kept.${retry}`;
					}
					if (error.reason === 'client_day') {
						return `Daily demo allowance reached. This shared local test allows 5 accepted requests per UTC day for the synthetic local client. Your audio was kept.${retry}`;
					}
					if (error.reason === 'site_day') {
						return `Shared site-wide demo cap reached. This local test allows 90 accepted requests per UTC day across all clients. Your audio was kept.${retry}`;
					}
					if (error.reason === 'site_minute') {
						return `Shared site-wide per-minute demo guard reached. This local budget-guard test allows 8 accepted requests in a rolling 60 seconds across all clients and reserves 60 simulated seconds per accepted mock request. No paid provider is called. Your audio was kept and local playback is unaffected.${retry} Run translation demo requests fresh verification.`;
					}
					if (error.reason === 'starts_24h') {
						return `Rolling 24-hour start guard reached. This local budget-guard test allows 90 accepted requests in a rolling 24 hours across all clients and reserves 60 simulated seconds per accepted mock request. No paid provider is called. Your audio was kept and local playback is unaffected.${retry} Run translation demo requests fresh verification.`;
					}
					if (error.reason === 'audio_day') {
						return `UTC-day simulated audio allowance reached. This local budget-guard test reserves 60 simulated seconds per accepted mock request and allows 5,400 simulated audio seconds per UTC day across all clients. No paid provider is called. Your audio was kept and local playback is unaffected.${retry} Run translation demo requests fresh verification.`;
					}
					if (error.reason === 'audio_hour') {
						return `Rolling-hour simulated audio allowance reached. This local budget-guard test reserves 60 simulated seconds per accepted mock request and allows 1,620 simulated audio seconds in a rolling hour across all clients. No paid provider is called. Your audio was kept and local playback is unaffected.${retry} Run translation demo requests fresh verification.`;
					}
					if (error.reason === 'audio_24h') {
						return `Rolling 24-hour simulated audio allowance reached. This local budget-guard test reserves 60 simulated seconds per accepted mock request and allows 5,400 simulated audio seconds in a rolling 24 hours across all clients. No paid provider is called. Your audio was kept and local playback is unaffected.${retry} Run translation demo requests fresh verification.`;
					}
					return `The local demo is busy right now. Your audio was kept.${retry || ' Wait a moment, then try again by choosing Run translation demo.'}`;
				}
				case 'provider-throttled': {
					const retry = retryTimeSuffix(error.retryAfter);
					return `The simulated translation provider asked us to slow down. Your audio was kept.${retry || ' Try again later by choosing Run translation demo.'} This demo uses a fixed sample and does not translate your audio.`;
				}
				case 'provider-unavailable': {
					const retry = retryTimeSuffix(error.retryAfter);
					return `The simulated translation provider is temporarily unavailable. Your audio was kept.${retry || ' Try again later by choosing Run translation demo.'} This demo uses a fixed sample and does not translate your audio.`;
				}
				case 'provider-configuration':
					return 'The simulated translation provider is not configured correctly, so the demo can’t run right now. Your audio was kept. Try again later by choosing Run translation demo. This demo uses a fixed sample and does not translate your audio.';
				case 'emergency-stop':
					return 'The local demo budget guard emergency stop is active, so no simulated reservation was made. No paid provider is called. Your audio was kept and local playback is unaffected. Try again manually after the operator clears the stop by choosing Run translation demo, which requests fresh verification.';
				case 'budget-guard-unavailable':
					return 'The local demo budget guard is unavailable or misconfigured, so no simulated reservation was made. No paid provider is called. Your audio was kept and local playback is unaffected. Try again later by choosing Run translation demo, which requests fresh verification.';
				case 'server': {
					if (turnstileEnabled && (error.status === 400 || error.status === 403)) {
						return 'Verification wasn’t accepted or has expired. Your audio was kept. Choose Run translation demo to request a fresh verification.';
					}
					if (turnstileEnabled && error.status === 503) {
						return 'Verification is temporarily unavailable. Your audio was kept. Try again later by choosing Run translation demo.';
					}
					const status = error.status ? ` (HTTP ${error.status})` : '';
					return `The local demo endpoint returned an error${status}. Your audio was kept. Try again by choosing Run translation demo.`;
				}
				case 'invalid-response':
					return 'The local demo returned an unexpected response. Your audio was kept. Try again by choosing Run translation demo.';
				case 'network':
					return 'Couldn’t reach the local demo server. Your audio was kept. Check that the local mock preview is running, then try again by choosing Run translation demo.';
			}
		}
		return 'The local demo request failed. Your audio was kept. Try again by choosing Run translation demo.';
	}

	function turnstileFailureMessage(code: TurnstileFailureCode): string {
		switch (code) {
			case 'offline':
				return 'You appear to be offline, so Cloudflare verification couldn’t start. Your audio was kept. Reconnect and try again by choosing Run translation demo.';
			case 'script_error':
				return 'Cloudflare verification couldn’t load. It may be blocked by your browser or network. Your audio was kept. Try again by choosing Run translation demo.';
			case 'script_timeout':
				return 'Cloudflare verification took too long to load. Your audio was kept. Try again by choosing Run translation demo.';
			case 'widget_error':
				return 'Cloudflare verification reported an error. Your audio was kept. Try again by choosing Run translation demo.';
			case 'expired':
				return 'Cloudflare verification expired. Your audio was kept. Choose Run translation demo to request a fresh verification.';
			case 'timeout':
				return 'Cloudflare verification timed out. Your audio was kept. Try again by choosing Run translation demo.';
			case 'unavailable':
			default:
				return 'Cloudflare verification is unavailable. Your audio was kept. Try again later by choosing Run translation demo.';
		}
	}

	function ensureDemoVerification(): TurnstileVerifierHandle | null {
		if (!turnstileEnabled || !(turnstileContainer instanceof HTMLElement)) return null;
		if (!demoVerification) {
			demoVerification = createTurnstileVerifier({
				container: turnstileContainer,
				sitekey: turnstileSitekey,
				onSuccess: (token) => handleTurnstileSuccess(token),
				onFailure: (code) => handleTurnstileFailure(code),
			});
		}
		return demoVerification;
	}

	function handleTurnstileSuccess(token: string): void {
		if (
			demoPhase !== 'pending' ||
			demoVerificationAttempt === 0 ||
			demoVerificationAttempt !== demoToken
		) {
			return;
		}
		const myToken = demoVerificationAttempt;
		demoVerificationAttempt = 0;
		if (!clip || phase !== 'ready') {
			invalidateDemo();
			render();
			return;
		}
		void performDemoRequest(token, myToken);
	}

	function handleTurnstileFailure(code: TurnstileFailureCode): void {
		if (
			demoPhase !== 'pending' ||
			demoVerificationAttempt === 0 ||
			demoVerificationAttempt !== demoToken
		) {
			return;
		}
		demoVerificationAttempt = 0;
		finishDemoRequest();
		if (demoVerification) demoVerification.cancel();
		demoPhase = 'error';
		resetDemoResultUI();
		setDemoStatus(turnstileFailureMessage(code), 'error');
		renderDemo();
		if (demoRunBtn) demoRunBtn.focus({ preventScroll: true });
	}

	async function performDemoRequest(
		turnstileToken: string | null,
		myToken: number,
	): Promise<void> {
		if (myToken !== demoToken || demoPhase !== 'pending') return;
		const controller = new AbortController();
		demoAbort = controller;

		setDemoStatus(
			turnstileToken
				? 'Verification complete. Requesting the fixed demo sample from the local server…'
				: 'Requesting the fixed demo sample from the local server…',
		);
		renderDemo();
		if (turnstileToken && demoCancelBtn && !demoCancelBtn.hidden) {
			demoCancelBtn.focus({ preventScroll: true });
		}

		let timedOut = false;
		demoTimeoutId = window.setTimeout(() => {
			if (myToken !== demoToken) return;
			timedOut = true;
			controller.abort();
		}, DEMO_REQUEST_TIMEOUT_MS);

		try {
			const result = await requestMockTranslation(controller.signal, {
				turnstileToken,
			});
			if (myToken !== demoToken) return;
			if (!clip || phase !== 'ready') {
				invalidateDemo();
				render();
				return;
			}
			const cancelHadFocus = document.activeElement === demoCancelBtn;
			finishDemoRequest();
			demoPhase = 'result';
			demoResult = result;
			if (demoTextEl instanceof HTMLElement) demoTextEl.textContent = result.text;
			setDemoStatus(
				'Simulated result ready. This text is a sample and does not come from your recording.',
			);
			renderDemo();
			if (cancelHadFocus && demoRunBtn) demoRunBtn.focus({ preventScroll: true });
		} catch (error) {
			if (myToken !== demoToken) return;
			finishDemoRequest();
			if (isAbortError(error) && !timedOut) return;

			const cancelHadFocus = document.activeElement === demoCancelBtn;
			demoPhase = 'error';
			resetDemoResultUI();
			if (isAbortError(error) && timedOut) {
				setDemoStatus(
					'The demo request timed out. Your audio was kept. Try again by choosing Run translation demo.',
					'error',
				);
			} else {
				setDemoStatus(demoErrorMessage(error), 'error');
			}
			renderDemo();
			if (cancelHadFocus && demoRunBtn) demoRunBtn.focus({ preventScroll: true });
		}
	}

	async function startDemo(): Promise<void> {
		if (!demoEligible || !clip || phase !== 'ready' || demoPhase === 'pending') return;

		const runHadFocus = document.activeElement === demoRunBtn;
		abortPendingDemo();
		const myToken = ++demoToken;
		demoPhase = 'pending';
		resetDemoResultUI();

		if (turnstileEnabled) {
			demoVerificationAttempt = myToken;
			setDemoStatus('Preparing Cloudflare Turnstile verification…');
			renderDemo();
			if (runHadFocus && demoCancelBtn) demoCancelBtn.focus({ preventScroll: true });
			const verifier = ensureDemoVerification();
			if (!verifier || !verifier.start()) {
				if (demoVerificationAttempt === demoToken) {
					handleTurnstileFailure('unavailable');
				}
			}
			return;
		}

		setDemoStatus('Requesting the fixed demo sample from the local server…');
		renderDemo();
		if (runHadFocus && demoCancelBtn) demoCancelBtn.focus({ preventScroll: true });
		await performDemoRequest(null, myToken);
	}

	function cancelDemo(): void {
		if (demoPhase !== 'pending') return;
		const cancelHadFocus = document.activeElement === demoCancelBtn;
		abortPendingDemo();
		demoPhase = 'idle';
		resetDemoResultUI();
		setDemoStatus('Demo request canceled. Your audio was kept.');
		renderDemo();
		if (cancelHadFocus && demoRunBtn) demoRunBtn.focus({ preventScroll: true });
	}

	async function copyDemoResult(): Promise<void> {
		if (demoPhase !== 'result' || !demoResult || !(demoTextEl instanceof HTMLElement)) return;
		if (!demoCopyBtn) return;
		const text = demoResult.text;
		if (!text) return;

		try {
			if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
				throw new Error('Clipboard API unavailable');
			}
			await navigator.clipboard.writeText(text);
			if (demoCopyLabel instanceof HTMLElement) demoCopyLabel.textContent = 'Copied';
			window.clearTimeout(demoCopyResetTimer);
			demoCopyResetTimer = window.setTimeout(() => {
				resetDemoCopyLabel();
			}, 2400);
			setDemoStatus('Sample text copied to the clipboard.');
		} catch {
			resetDemoCopyLabel();
			try {
				const range = document.createRange();
				range.selectNodeContents(demoTextEl);
				const selection = window.getSelection();
				if (selection) {
					selection.removeAllRanges();
					selection.addRange(range);
				}
			} catch {}
			setDemoStatus(
				'Couldn’t copy automatically. The sample text is selected; use your device’s Copy command or Ctrl+C.',
				'error',
			);
		}
	}

	function render(): void {
		const captureActive = isCaptureActive();
		root.dataset.state = phase;
		root.dataset.clipSource = clip ? clip.source : '';
		root.dataset.replacing = replaceOpen ? 'true' : 'false';

		let sourceLabel = 'No audio yet';
		if (phase === 'probing') sourceLabel = 'Checking audio…';
		else if (phase === 'permission') sourceLabel = 'Waiting for microphone…';
		else if (phase === 'recording') sourceLabel = 'Recording…';
		else if (phase === 'finalizing') sourceLabel = 'Preparing recording…';
		else if (clip) sourceLabel = clip.source === 'file' ? 'Saved file' : 'New recording';
		sourceEl.textContent = sourceLabel;

		emptyEl.hidden = true;
		emptyEl.textContent = '';

		clipWrap.hidden = !clip;
		if (clip) {
			nameEl.textContent = formatDisplayName(clip.name);
			nameEl.title = clip.name;
			nameEl.setAttribute('aria-label', clip.name);
			const parts = [formatDuration(clip.duration) || 'Duration unavailable'];
			const typeLabel = formatMimeLabel(clip.mimeType) || clip.detectedFormatLabel;
			if (typeLabel) parts.push(typeLabel);
			metaEl.textContent = parts.join(' · ');
			player.setAttribute('aria-label', `Preview of your original audio: ${clip.name}`);
		} else {
			nameEl.textContent = '';
			nameEl.removeAttribute('title');
			nameEl.removeAttribute('aria-label');
			metaEl.textContent = '';
		}

		chooseBtn.disabled = false;
		startBtn.hidden = captureActive;
		startBtn.disabled = !canRecord || captureActive;
		stopBtn.hidden = phase !== 'recording';
		stopBtn.disabled = phase !== 'recording';
		cancelBtn.hidden = !captureActive;
		cancelBtn.disabled = !captureActive;
		recordTimer.hidden = phase !== 'recording';
		recordSupport.hidden = canRecord;
		if (inputSetup) inputSetup.hidden = Boolean(clip) && !replaceOpen;
		if (replaceBtn instanceof HTMLButtonElement) {
			replaceBtn.hidden = !clip;
			replaceBtn.textContent = replaceOpen ? 'Cancel' : 'Replace';
			replaceBtn.setAttribute('aria-expanded', replaceOpen ? 'true' : 'false');
		}
		if (phase === 'recording') {
			recordElapsed.textContent = formatTimer(elapsedDisplayMs / 1000);
		}
		syncRootVisibility();
		renderDemo();
		notifyClipListeners();
	}

	function releaseClip(): void {
		invalidateDemo();
		const previous = clip;
		clip = null;
		player.pause();
		player.removeAttribute('src');
		try {
			player.load();
		} catch {
			/* Detaching the source is still safe if load is unavailable. */
		}
		if (previous) URL.revokeObjectURL(previous.url);
	}

	function commitClip(next: LocalClip): void {
		replaceOpen = false;
		releaseClip();
		clip = next;
		player.src = next.url;
		player.setAttribute('aria-label', `Preview of your original audio: ${next.name}`);
		player.load();
		phase = 'ready';
		render();
	}

	function beginProbe(blob: Blob, options: ProbeOptions): ProbeHandle {
		const url = URL.createObjectURL(blob);
		const controller = new AbortController();
		const promise = probeAudio(url, options, controller.signal);
		let settled = false;

		const handle: ProbeHandle = {
			url,
			promise,
			abort: () => {
				if (settled) return;
				settled = true;
				controller.abort();
				URL.revokeObjectURL(url);
				if (activeProbe === handle) activeProbe = null;
			},
			commit: () => {
				if (settled) return;
				settled = true;
				if (activeProbe === handle) activeProbe = null;
			},
			reject: () => {
				if (settled) return;
				settled = true;
				if (activeProbe === handle) activeProbe = null;
				URL.revokeObjectURL(url);
			},
		};
		activeProbe = handle;
		return handle;
	}

	function abortActiveProbe(): void {
		if (activeProbe) activeProbe.abort();
	}

	function clearSessionTimers(session: RecordingSession): void {
		window.clearInterval(session.timerId);
		window.clearTimeout(session.deadlineId);
		session.timerId = 0;
		session.deadlineId = 0;
	}

	function handleRecorderFailure(session: RecordingSession): void {
		if (session.finished || session.discard) return;
		const returnFocus = captureControlsHadFocus();
		session.finished = true;
		session.discard = true;
		clearSessionTimers(session);
		stopStream(session.stream);
		session.recorder.ondataavailable = null;
		session.recorder.onstop = null;
		session.recorder.onerror = null;
		try {
			if (session.recorder.state !== 'inactive') session.recorder.stop();
		} catch {
			/* The failed recorder may already be inactive. */
		}
		if (recording === session) recording = null;

		if (session.token === token) {
			token += 1;
			phase = clip ? 'ready' : 'idle';
			render();
			setError(
				`Recording stopped because of a recorder error.${keptSuffix()} Try again or choose a saved audio file.`,
			);
			if (returnFocus) focusAfterCaptureEnds();
		}
	}

	function finalizeRecording(session: RecordingSession): void {
		if (session.finished || session.discard) return;
		session.finished = true;
		clearSessionTimers(session);
		stopStream(session.stream);
		if (recording === session) recording = null;

		if (session.token !== token) return;

		if (phase === 'recording') {
			const focusOnStop = document.activeElement === stopBtn;
			session.stopping = true;
			session.elapsedMs = Math.max(0, performance.now() - session.startedAt);
			elapsedDisplayMs = clamp(session.elapsedMs, 0, MAX_AUDIO_DURATION_MS);
			phase = 'finalizing';
			setStatus('Preparing the recording for playback…');
			render();
			if (focusOnStop) cancelBtn.focus({ preventScroll: true });
		}

		const returnFocus = captureControlsHadFocus();
		const previousNote = keptSuffix();
		const restoreAfterFailure = (message: string): void => {
			const focusOnError = captureControlsHadFocus() || returnFocus;
			phase = clip ? 'ready' : 'idle';
			render();
			setError(message);
			if (focusOnError) focusAfterCaptureEnds();
		};

		const chunks = session.chunks.filter((chunk) => chunk.size > 0);
		const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.size, 0);
		if (totalBytes === 0) {
			restoreAfterFailure(
				`The recording was empty, so it wasn’t saved.${previousNote} Check your microphone and try again.`,
			);
			return;
		}

		const actualType =
			session.recorder.mimeType || chunks.find((chunk) => chunk.type)?.type || '';
		const blob = actualType ? new Blob(chunks, { type: actualType }) : new Blob(chunks);
		const elapsedSeconds =
			Number.isFinite(session.elapsedMs) && session.elapsedMs >= 0
				? session.elapsedMs / 1000
				: Number.NaN;
		const myToken = session.token;

		const sizeCheck = validateAudioByteCount(blob.size);
		const sizeTooLarge = !sizeCheck.ok && sizeCheck.code === 'too_large';
		if (!sizeCheck.ok && !sizeTooLarge) {
			restoreAfterFailure(
				`The recording size couldn’t be checked, so it wasn’t saved.${keptSuffix()} Try recording again or choose a saved audio file.`,
			);
			return;
		}

		void (async () => {
			const header = await readBlobHeader(blob);
			if (myToken !== token) return;
			if (!header.ok) {
				restoreAfterFailure(
					`The recording couldn’t be read, so it wasn’t saved.${keptSuffix()} Try recording again or choose a saved audio file.`,
				);
				return;
			}
			const headerIssue = headerFailureCode(
				header.inspection,
				header.bytes,
				header.totalSize,
			);
			if (headerIssue) {
				restoreAfterFailure(
					`The captured recording doesn’t look like playable audio.${keptSuffix()} Try recording again or choose a saved audio file.`,
				);
				return;
			}

			let handle: ProbeHandle;
			try {
				handle = beginProbe(blob, { mode: 'recording' });
			} catch {
				restoreAfterFailure(
					`This browser couldn’t prepare the recording for playback.${keptSuffix()} Try recording again or choose a saved audio file.`,
				);
				return;
			}

			try {
				const result = await handle.promise;
				if (myToken !== token) {
					handle.abort();
					return;
				}
				const metadataDuration =
					result.duration !== null && Number.isFinite(result.duration) && result.duration > 0
						? result.duration
						: null;
				let duration: number;
				if (metadataDuration !== null) {
					duration = metadataDuration;
				} else if (Number.isFinite(elapsedSeconds) && elapsedSeconds > 0) {
					duration = elapsedSeconds;
				} else {
					handle.reject();
					restoreAfterFailure(
						`The recording length couldn’t be confirmed, so it wasn’t saved.${keptSuffix()} Try recording again or choose a saved audio file.`,
					);
					return;
				}

				const durationCheck = validateAudioDurationSeconds(duration);
				const durationTooLong = !durationCheck.ok && durationCheck.code === 'too_long';
				if (!durationCheck.ok && !durationTooLong) {
					handle.reject();
					restoreAfterFailure(
						`The recording length couldn’t be confirmed, so it wasn’t saved.${keptSuffix()} Try recording again or choose a saved audio file.`,
					);
					return;
				}

				const focusOnClip = captureControlsHadFocus();
				const demoBlocked: AudioLimitErrorCode | null = durationTooLong
					? 'too_long'
					: sizeTooLarge
						? 'too_large'
						: null;
				handle.commit();
				commitClip({
					blob,
					url: handle.url,
					name: 'New recording',
					source: 'recording',
					size: blob.size,
					duration,
					mimeType: blob.type || actualType,
					demoBlocked,
					detectedFormatLabel:
						formatAudioHeaderLabel(header.inspection.format) ||
						formatMimeLabel(blob.type || actualType),
				});
				if (focusOnClip) removeBtn.focus({ preventScroll: true });
				if (demoBlocked) {
					setError(recordingLimitMessage(durationTooLong, sizeTooLarge, duration, blob.size));
					return;
				}
				if (session.trackEnded) {
					setStatus(
						'Recording ended early because the microphone stopped. The captured part is ready to replay here; it is not translated.',
					);
				} else if (session.autoStopped) {
					setStatus(
						`${AUDIO_LIMIT_LABELS.maxDurationAdjective} limit reached. Recording ready to replay here; it is not translated.`,
					);
				} else {
					setStatus(
						'Recording ready to replay. It stays in this browser and is not translated.',
					);
				}
			} catch (error: unknown) {
				handle.reject();
				if (myToken !== token) return;
				const code = error instanceof Error ? error.message : '';
				if (code === 'timeout') {
					restoreAfterFailure(
						`Preparing the recording took too long, so it wasn’t saved.${keptSuffix()} Try recording again or choose a saved audio file.`,
					);
				} else if (code === 'empty') {
					restoreAfterFailure(
						`The recording appeared to be empty, so it wasn’t saved.${keptSuffix()} Try recording again or choose a saved audio file.`,
					);
				} else {
					restoreAfterFailure(
						`This browser couldn’t prepare the recording for playback.${keptSuffix()} Try recording again or choose a saved audio file.`,
					);
				}
			}
		})();
	}

	function requestStop(reason: 'user' | 'limit' | 'track' = 'user'): void {
		const session = recording;
		if (!session || session.finished || session.discard || session.stopping) return;
		if (phase !== 'recording') return;
		const returnFocus = reason === 'user' || document.activeElement === stopBtn;

		session.stopping = true;
		session.autoStopped = reason === 'limit';
		session.elapsedMs = Math.max(0, performance.now() - session.startedAt);
		clearSessionTimers(session);
		elapsedDisplayMs = clamp(session.elapsedMs, 0, MAX_AUDIO_DURATION_MS);
		phase = 'finalizing';

		if (reason === 'limit') {
			setStatus(
				`Recording reached the ${AUDIO_LIMIT_LABELS.maxDuration} limit. Preparing it for playback…`,
			);
		} else if (reason === 'track') {
			setStatus('The microphone stopped unexpectedly. Preparing the captured audio…');
		} else {
			setStatus('Stopping recording…');
		}
		render();
		if (returnFocus && !cancelBtn.hidden) cancelBtn.focus({ preventScroll: true });

		try {
			if (session.recorder.state === 'inactive') {
				finalizeRecording(session);
			} else {
				session.recorder.stop();
				stopStream(session.stream);
			}
		} catch {
			handleRecorderFailure(session);
		}
	}

	function handleTrackEnded(session: RecordingSession): void {
		if (session.finished || session.discard || session.stopping) return;
		if (recording !== session) return;
		session.trackEnded = true;
		if (phase === 'recording') {
			requestStop('track');
		}
	}

	function startSession(
		stream: MediaStream,
		recorder: MediaRecorder,
		requestToken: number,
	): void {
		const session: RecordingSession = {
			recorder,
			stream,
			chunks: [],
			startedAt: performance.now(),
			elapsedMs: 0,
			token: requestToken,
			timerId: 0,
			deadlineId: 0,
			stopping: false,
			autoStopped: false,
			trackEnded: false,
			finished: false,
			discard: false,
		};
		recording = session;

		recorder.ondataavailable = (event: BlobEvent) => {
			if (session.finished || session.discard) return;
			if (event.data && event.data.size > 0) session.chunks.push(event.data);
		};
		recorder.onstop = () => finalizeRecording(session);
		recorder.onerror = () => handleRecorderFailure(session);

		stream.getAudioTracks().forEach((track) => {
			track.addEventListener('ended', () => handleTrackEnded(session), { once: true });
		});

		try {
			recorder.start(500);
		} catch {
			session.finished = true;
			session.discard = true;
			const returnFocus = captureControlsHadFocus();
			stopStream(stream);
			if (recording === session) recording = null;
			if (requestToken === token) {
				phase = clip ? 'ready' : 'idle';
				render();
				setError(
					`Recording couldn’t start.${keptSuffix()} Try again or choose a saved audio file.`,
				);
				if (returnFocus) focusAfterCaptureEnds();
			}
			return;
		}

		phase = 'recording';
		elapsedDisplayMs = 0;
		setStatus(
			`Recording. Press Stop when finished; it stops automatically at ${AUDIO_LIMIT_LABELS.maxDuration}.`,
		);
		render();
		if (document.activeElement === cancelBtn) stopBtn.focus({ preventScroll: true });

		session.timerId = window.setInterval(() => {
			if (session.finished || session.discard || session.stopping || recording !== session) {
				return;
			}
			const elapsed = performance.now() - session.startedAt;
			elapsedDisplayMs = clamp(elapsed, 0, MAX_AUDIO_DURATION_MS);
			recordElapsed.textContent = formatTimer(elapsedDisplayMs / 1000);
			if (elapsed >= MAX_AUDIO_DURATION_MS) requestStop('limit');
		}, 200);

		const remaining = Math.max(
			0,
			MAX_AUDIO_DURATION_MS - (performance.now() - session.startedAt),
		);
		session.deadlineId = window.setTimeout(() => {
			if (session.finished || session.discard || session.stopping || recording !== session) {
				return;
			}
			requestStop('limit');
		}, remaining);
	}

	function micErrorMessage(error: unknown): string {
		const fallback =
			'The microphone couldn’t be started. Choose a saved audio file or try again.';
		if (!error || typeof error !== 'object') return fallback;
		const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
		if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
			return 'Microphone access was blocked. Allow microphone access in your browser’s site settings and try again, or choose a saved audio file instead.';
		}
		if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
			return 'No microphone was found. Connect a microphone and try again, or choose a saved audio file instead.';
		}
		if (name === 'NotReadableError' || name === 'TrackStartError') {
			return 'The microphone couldn’t be started. It may be in use by another app or unavailable. Close that app and try again, or choose a saved audio file instead.';
		}
		if (
			name === 'OverconstrainedError' ||
			name === 'ConstraintNotSatisfiedError' ||
			name === 'SecurityError' ||
			name === 'TypeError'
		) {
			return 'This browser couldn’t provide a microphone for recording. Choose a saved audio file instead.';
		}
		return fallback;
	}

	async function startRecording(): Promise<void> {
		if (!canRecord || !isRecordMode()) return;
		if (phase === 'permission' || phase === 'recording' || phase === 'finalizing') return;

		invalidateDemo();
		abortActiveProbe();
		token += 1;
		const requestToken = token;
		const startHadFocus = document.activeElement === startBtn;
		clearError();
		player.pause();
		phase = 'permission';
		setStatus('Waiting for microphone permission…');
		render();
		if (startHadFocus) cancelBtn.focus({ preventScroll: true });

		let stream: MediaStream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
		} catch (error) {
			if (requestToken !== token) return;
			const returnFocus = captureControlsHadFocus();
			phase = clip ? 'ready' : 'idle';
			render();
			setError(`${micErrorMessage(error)}${keptSuffix()}`);
			if (returnFocus) focusAfterCaptureEnds();
			return;
		}

		if (requestToken !== token || phase !== 'permission' || !isRecordMode()) {
			stopStream(stream);
			return;
		}

		if (stream.getAudioTracks().length === 0) {
			const returnFocus = captureControlsHadFocus();
			stopStream(stream);
			phase = clip ? 'ready' : 'idle';
			render();
			setError(
				`The microphone didn’t provide an audio track.${keptSuffix()} Try another microphone or choose a saved audio file.`,
			);
			if (returnFocus) focusAfterCaptureEnds();
			return;
		}

		let recorder: MediaRecorder | null = null;
		const mimeType = pickRecorderMimeType();
		if (mimeType) {
			try {
				recorder = new MediaRecorder(stream, { mimeType });
			} catch {
				recorder = null;
			}
		}
		if (!recorder) {
			try {
				recorder = new MediaRecorder(stream);
			} catch {
				const returnFocus = captureControlsHadFocus();
				stopStream(stream);
				phase = clip ? 'ready' : 'idle';
				render();
				setError(
					`Recording couldn’t start in this browser.${keptSuffix()} Choose a saved audio file instead.`,
				);
				if (returnFocus) focusAfterCaptureEnds();
				return;
			}
		}

		if (requestToken !== token || phase !== 'permission' || !isRecordMode()) {
			stopStream(stream);
			return;
		}
		startSession(stream, recorder, requestToken);
	}

	function cancelCapture(
		reason: 'user' | 'mode' | 'hidden' | 'file' | 'teardown',
	): void {
		if (!isCaptureActive()) return;
		const wasPermission = phase === 'permission';
		const hadPreviousClip = Boolean(clip);
		token += 1;
		abortActiveProbe();

		const session = recording;
		recording = null;
		if (session) {
			session.discard = true;
			session.finished = true;
			clearSessionTimers(session);
			stopStream(session.stream);
			session.recorder.ondataavailable = null;
			session.recorder.onstop = null;
			session.recorder.onerror = null;
			try {
				if (session.recorder.state !== 'inactive') session.recorder.stop();
			} catch {
				/* Discarding the take; the recorder may already be inactive. */
			}
		}

		if (clip && (reason === 'user' || reason === 'hidden')) replaceOpen = false;
		phase = clip ? 'ready' : 'idle';
		render();

		if (reason === 'file' || reason === 'teardown') return;

		const subject = wasPermission ? 'Microphone request canceled' : 'Recording canceled';
		const kept = hadPreviousClip ? ' Your previous audio was kept.' : ' Nothing was saved.';
		if (reason === 'mode') {
			setStatus(`${subject} because you left Record voice.${kept}`);
		} else if (reason === 'hidden') {
			setStatus(`${subject} because the page was hidden.${kept}`);
		} else {
			setStatus(`${subject}.${kept}`);
			focusAfterCaptureEnds();
		}
	}

	function showSelectionError(message: string): void {
		phase = clip ? 'ready' : 'idle';
		render();
		setError(message);
	}

	function selectionMessage(code: AudioLimitErrorCode, kept: string): string {
		if (code === 'folder') return `Folders can’t be checked here.${kept} Drop one audio file instead.`;
		if (code === 'no_file') {
			return `No audio file was found.${kept} Choose one audio file from your device.`;
		}
		if (code === 'too_many_files') {
			return `Choose one audio file at a time.${kept} Only the current audio is used here.`;
		}
		return '';
	}

	function fileValidationMessage(
		code: BrowserValidationErrorCode,
		kept: string,
		context: { size?: number; duration?: number | null } = {},
	): string {
		switch (code) {
			case 'empty':
				return `That file is empty.${kept} Choose an audio file with sound.`;
			case 'invalid_size':
				return `That file size couldn’t be checked.${kept} Choose another audio file.`;
			case 'too_large': {
				const sizeLabel =
					typeof context.size === 'number'
						? `${formatBytes(context.size)} (${context.size.toLocaleString('en-US')} bytes)`
						: '';
				const prefix = sizeLabel ? `That file is ${sizeLabel}, ` : 'That file is ';
				return `${prefix}above the ${AUDIO_LIMIT_LABELS.maxFileSize} limit for this local preview.${kept} Choose a smaller audio file.`;
			}
			case 'too_long': {
				const durationLabel =
					typeof context.duration === 'number'
						? formatPolicyDurationSeconds(context.duration)
						: 'too long';
				return `That audio is ${durationLabel} long, above the ${AUDIO_LIMIT_LABELS.maxDuration} limit.${kept} Choose a clip of ${AUDIO_LIMIT_LABELS.maxDuration} or less.`;
			}
			case 'duration_zero':
				return `That file appears to contain no playable audio.${kept} Choose another audio file.`;
			case 'duration_unknown':
				return `The length of that file couldn’t be confirmed.${kept} Choose a different audio file.`;
			case 'obvious_text':
				return `That file looks like text or web markup, not audio.${kept} Choose an audio file.`;
			case 'obvious_image':
				return `That file looks like an image, not audio.${kept} Choose an audio file.`;
			case 'obvious_video':
				return `That file contains a positively identified video track or video container.${kept} Choose an audio-only file or record a clip.`;
			case 'unsupported_type':
				return `That file doesn’t look like a supported audio file this preview can check.${kept} Choose MP3, WAV, M4A, Ogg, or WebM audio.`;
			case 'corrupt_audio':
				return `That file looks damaged or doesn’t contain readable audio.${kept} Choose another audio file.`;
			case 'probe_timeout':
				return `Checking that audio took too long.${kept} Try a smaller file or a different audio format.`;
			case 'unplayable':
			default:
				return `Your browser couldn’t play that file. It may be damaged or use a format this browser doesn’t support.${kept} Try a different audio file.`;
		}
	}

	function recordingLimitMessage(
		durationTooLong: boolean,
		sizeTooLarge: boolean,
		duration: number,
		size: number,
	): string {
		const reasons: string[] = [];
		if (durationTooLong) {
			reasons.push(
				`longer than ${AUDIO_LIMIT_LABELS.maxDuration} (${formatPolicyDurationSeconds(duration)})`,
			);
		}
		if (sizeTooLarge) {
			reasons.push(
				`larger than ${AUDIO_LIMIT_LABELS.maxFileSize} (${formatBytes(size)}, ${size.toLocaleString('en-US')} bytes)`,
			);
		}
		return `This recording is ${reasons.join(' and ')}. It stays available to replay locally, but the demo is blocked. Record a shorter clip to use the demo.`;
	}

	function probeFailureCode(code: string): BrowserValidationErrorCode {
		if (code === 'timeout') return 'probe_timeout';
		if (code === 'empty') return 'duration_zero';
		return 'unplayable';
	}

	async function checkFile(file: File, myToken: number): Promise<void> {
		const kept = keptSuffix();
		const sizeCheck = validateAudioByteCount(file.size);
		if (!sizeCheck.ok) {
			showSelectionError(fileValidationMessage(sizeCheck.code, kept, { size: file.size }));
			return;
		}

		invalidateDemo();
		phase = 'probing';
		render();
		setStatus('Checking the audio file in this browser…');

		const header = await readBlobHeader(file);
		if (myToken !== token) return;
		if (!header.ok) {
			showSelectionError(fileValidationMessage('corrupt_audio', kept));
			return;
		}
		const headerIssue = headerFailureCode(
			header.inspection,
			header.bytes,
			header.totalSize,
		);
		if (headerIssue) {
			showSelectionError(fileValidationMessage(headerIssue, kept));
			return;
		}
		if (
			header.inspection.kind === 'unknown' &&
			!isLikelyAudioLabelHint(file.name, file.type)
		) {
			showSelectionError(fileValidationMessage('unsupported_type', kept));
			return;
		}
		const detectedLabel =
			formatAudioHeaderLabel(header.inspection.format) ||
			formatMimeLabel(file.type);

		let handle: ProbeHandle;
		try {
			handle = beginProbe(file, { mode: 'file' });
		} catch {
			showSelectionError(fileValidationMessage('unplayable', kept));
			return;
		}
		try {
			const result = await handle.promise;
			if (myToken !== token) {
				handle.abort();
				return;
			}
			if (result.duration === null) {
				handle.reject();
				showSelectionError(fileValidationMessage('duration_unknown', kept));
				return;
			}
			const durationCheck = validateAudioDurationSeconds(result.duration);
			if (!durationCheck.ok) {
				handle.reject();
				showSelectionError(
					fileValidationMessage(durationCheck.code, kept, {
						size: file.size,
						duration: result.duration,
					}),
				);
				return;
			}
			handle.commit();
			commitClip({
				blob: file,
				url: handle.url,
				name: file.name.trim() || 'Audio file',
				source: 'file',
				size: file.size,
				duration: result.duration,
				mimeType: file.type || '',
				demoBlocked: null,
				detectedFormatLabel: detectedLabel,
			});
			if (!(document.getElementById('live-audio-translation') instanceof HTMLElement)) {
				setStatus('Audio ready to replay. It stays in this browser and is not translated.');
			} else {
				setStatus('');
			}
		} catch (error) {
			handle.reject();
			if (myToken !== token) return;
			const code = error instanceof Error ? error.message : '';
			showSelectionError(
				fileValidationMessage(probeFailureCode(code), kept, {
					size: file.size,
					duration: null,
				}),
			);
		}
	}

	function processFiles(files: File[], folderDropped = false): void {
		if (isCaptureActive()) cancelCapture('file');
		token += 1;
		const myToken = token;
		abortActiveProbe();
		clearError();
		const kept = keptSuffix();

		const selection = validateAudioSelectionSummary(files.length, folderDropped);
		if (!selection.ok) {
			showSelectionError(selectionMessage(selection.code, kept));
			return;
		}

		const file = files[0];
		if (!file) {
			showSelectionError(selectionMessage('no_file', kept));
			return;
		}
		void checkFile(file, myToken);
	}

	function removeClip(): void {
		if (!clip) return;
		replaceOpen = false;
		const wasCaptureActive = isCaptureActive();
		const wasProbing = phase === 'probing';
		if (wasProbing) {
			token += 1;
			abortActiveProbe();
		}
		const source = clip.source;
		releaseClip();
		clearError();
		if (!wasCaptureActive) phase = 'idle';
		render();
		if (wasCaptureActive) {
			setStatus('The previous clip was removed. The new recording is still in progress.');
		} else if (wasProbing) {
			setStatus(
				'Audio removed from this page, and the file check was canceled. Your original file on your device was not changed.',
			);
		} else if (source === 'recording') {
			setStatus('Recording removed from this page.');
		} else {
			setStatus('Audio removed from this page. Your original file on your device was not changed.');
		}
	}

	function setDragging(active: boolean): void {
		if (active) uploadPanel.dataset.dragging = 'true';
		else delete uploadPanel.dataset.dragging;
	}

	function teardown(): void {
		invalidateDemo();
		token += 1;
		if (isCaptureActive()) cancelCapture('teardown');
		abortActiveProbe();

		const session = recording;
		recording = null;
		if (session) {
			session.discard = true;
			session.finished = true;
			clearSessionTimers(session);
			stopStream(session.stream);
			session.recorder.ondataavailable = null;
			session.recorder.onstop = null;
			session.recorder.onerror = null;
			try {
				if (session.recorder.state !== 'inactive') session.recorder.stop();
			} catch {
				/* The page is leaving; ignore late recorder cleanup errors. */
			}
		}

		releaseClip();
		phase = 'idle';
		elapsedDisplayMs = 0;
		dragDepth = 0;
		setDragging(false);
		clearError();
		setStatus('');
		render();
	}

	chooseBtn.addEventListener('click', () => {
		fileInput.value = '';
		fileInput.click();
	});

	fileInput.addEventListener('change', () => {
		const files = fileInput.files ? Array.from(fileInput.files) : [];
		fileInput.value = '';
		processFiles(files);
	});

	uploadPanel.addEventListener('dragenter', (event) => {
		if (!hasDraggedFiles(event)) return;
		event.preventDefault();
		dragDepth += 1;
		setDragging(true);
	});

	uploadPanel.addEventListener('dragover', (event) => {
		if (!hasDraggedFiles(event)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
		setDragging(true);
	});

	uploadPanel.addEventListener('dragleave', (event) => {
		if (!hasDraggedFiles(event)) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) setDragging(false);
	});

	uploadPanel.addEventListener('drop', (event) => {
		if (!hasDraggedFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		dragDepth = 0;
		setDragging(false);
		const transfer = event.dataTransfer;
		if (!transfer) return;

		let folderDropped = false;
		const items = transfer.items ? Array.from(transfer.items) : [];
		for (const item of items) {
			try {
				const entry = (
					item as DataTransferItem & {
						webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
					}
				).webkitGetAsEntry?.();
				if (entry?.isDirectory) {
					folderDropped = true;
					break;
				}
			} catch {
				/* Fall back to the file list when entry inspection is unavailable. */
			}
		}
		processFiles(transfer.files ? Array.from(transfer.files) : [], folderDropped);
	});

	document.addEventListener('dragover', (event) => {
		if (hasDraggedFiles(event)) event.preventDefault();
	});

	document.addEventListener('drop', (event) => {
		if (hasDraggedFiles(event)) event.preventDefault();
	});

	startBtn.addEventListener('click', () => {
		void startRecording();
	});

	stopBtn.addEventListener('click', () => {
		requestStop('user');
	});

	cancelBtn.addEventListener('click', () => {
		cancelCapture('user');
	});

	removeBtn.addEventListener('click', () => {
		removeClip();
		if (isCaptureActive()) cancelBtn.focus({ preventScroll: true });
		else focusAfterCaptureEnds();
	});

	if (replaceBtn instanceof HTMLButtonElement) {
		replaceBtn.addEventListener('click', () => {
			if (isCaptureActive() || phase === 'probing') return;
			replaceOpen = !replaceOpen;
			clearError();
			setStatus('');
			render();
			if (replaceOpen) {
				if (isRecordMode()) {
					const target = canRecord ? startBtn : document.getElementById('mode-upload');
					if (target instanceof HTMLElement) target.focus({ preventScroll: true });
				} else {
					chooseBtn.focus({ preventScroll: true });
				}
			} else {
				replaceBtn.focus({ preventScroll: true });
			}
		});
	}

	player.addEventListener('error', () => {
		if (!clip) return;
		if (player.getAttribute('src') !== clip.url) return;
		setError(
			'This clip couldn’t be played. Remove audio and try another file, or record again.',
		);
	});

	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden' && isCaptureActive()) {
			cancelCapture('hidden');
		}
	});

	if (demoEligible) {
		demoRunBtn?.addEventListener('click', () => {
			void startDemo();
		});
		demoCancelBtn?.addEventListener('click', cancelDemo);
		demoCopyBtn?.addEventListener('click', () => {
			void copyDemoResult();
		});
	}

	window.addEventListener('pagehide', teardown);

	render();

	return {
		modeChanged: (mode) => {
			invalidateDemo();
			if (mode !== 'record' && isCaptureActive()) cancelCapture('mode');
		},
		getClip: getClipSnapshot,
		onClipChange: (listener) => {
			clipListeners.add(listener);
			return () => {
				clipListeners.delete(listener);
			};
		},
		removeClip,
	};
}
