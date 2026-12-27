import { TURNSTILE_AUDIO_ACTION } from '../shared/turnstileConstants';
import {
	AudioConversionError,
	convertBlobToCanonicalWav,
} from './audioConversion';
import {
	LiveAudioTranslationError,
	requestLiveAudioTranslation,
	type LiveAudioProfile,
	type LiveAudioRateLimitReason,
	type LiveAudioTranslationResult,
} from './liveAudioTranslation';
import type { LocalAudioController, LocalClipSnapshot } from './localAudio';
import { isLoopbackHost } from './mockTranslation';
import {
	createTurnstileVerifier,
	type TurnstileFailureCode,
	type TurnstileVerifierHandle,
} from './turnstileClient';

type StepPhase = 'converting' | 'verifying' | 'sending';
type ConfirmAction = 'clear' | 'new';

interface ActiveOperation {
	phase: StepPhase;
	controller: AbortController;
	verifier: TurnstileVerifierHandle | null;
}

class VerificationFailure extends Error {
	code: TurnstileFailureCode;

	constructor(code: TurnstileFailureCode) {
		super('Turnstile verification failed');
		this.name = 'VerificationFailure';
		this.code = code;
	}
}

function abortError(): DOMException {
	return new DOMException('Audio translation was canceled', 'AbortError');
}

function getHTMLElement(id: string): HTMLElement | null {
	const element = document.getElementById(id);
	return element instanceof HTMLElement ? element : null;
}

function getButton(id: string): HTMLButtonElement | null {
	const element = document.getElementById(id);
	return element instanceof HTMLButtonElement ? element : null;
}

function sameClip(a: LocalClipSnapshot | null, b: LocalClipSnapshot | null): boolean {
	if (!a || !b) return a === b;
	return (
		a.blob === b.blob &&
		a.name === b.name &&
		a.size === b.size &&
		a.duration === b.duration &&
		a.demoBlocked === b.demoBlocked
	);
}

function retryText(retryAfter: number | null): string {
	if (!retryAfter) return '';
	if (retryAfter < 60) return ` Wait about ${retryAfter} seconds before trying again.`;
	const minutes = Math.ceil(retryAfter / 60);
	return ` Wait about ${minutes} minute${minutes === 1 ? '' : 's'} before trying again.`;
}

function rateLimitMessage(reason: string | null, retryAfter: number | null): string {
	const wait = retryText(retryAfter);
	const messages: Partial<Record<LiveAudioRateLimitReason, string>> = {
		client_minute: 'You reached the local limit of 2 audio requests per rolling minute.',
		client_day: 'You reached the local limit of 5 audio requests per UTC day. This limit resets at 00:00 UTC.',
		site_minute: 'The site-wide local limit of 8 audio requests per rolling minute was reached.',
		site_day: 'The site-wide local limit of 90 audio requests per UTC day was reached. This limit resets at 00:00 UTC.',
		starts_24h: 'The site-wide limit of 90 provider starts per rolling 24 hours was reached.',
		audio_hour: 'The site-wide reserved-audio limit for the rolling hour was reached.',
		audio_day: 'The site-wide reserved-audio limit for the UTC day was reached. This limit resets at 00:00 UTC.',
		audio_24h: 'The site-wide reserved-audio limit for the rolling 24 hours was reached.',
	};
	const base =
		reason && Object.hasOwn(messages, reason)
			? (messages[reason as LiveAudioRateLimitReason] as string)
			: 'The local audio admission limit was reached.';
	const hardCap =
		reason === 'client_day' ||
		reason === 'site_day' ||
		reason === 'starts_24h' ||
		reason === 'audio_hour' ||
		reason === 'audio_day' ||
		reason === 'audio_24h';
	const retry =
		hardCap || !wait ? '' : `${wait} Nothing was sent to the transcription provider by this attempt.`;
	return `${base}${retry || ' No automatic retry was sent; nothing was sent to the transcription provider by this attempt.'}`;
}

function conversionMessage(error: AudioConversionError): string {
	switch (error.code) {
		case 'too_long':
			return 'This clip is longer than 60 seconds, so it was not uploaded. Choose a shorter clip.';
		case 'too_large':
			return 'This file is larger than 10 MiB, so it was not uploaded. Choose a smaller file.';
		case 'empty':
			return 'This file is empty. Choose another clip.';
		case 'duration_zero':
			return 'This clip contains no playable frames, so it was not uploaded. Choose another clip.';
		case 'duration_unknown':
			return 'The clip length could not be confirmed, so it was not uploaded. Try another clip.';
		case 'resample_failed':
			return 'This browser could not finish converting the clip. Nothing was uploaded. Try another clip or browser.';
		case 'unsupported':
		case 'decode_failed':
		default:
			return 'This browser could not decode the clip locally. Your original clip remains available for playback. Nothing was uploaded.';
	}
}

function verificationMessage(code: TurnstileFailureCode | string): string {
	switch (code) {
		case 'offline':
			return 'You appear to be offline, so verification could not start. Nothing was uploaded. Reconnect and try again.';
		case 'script_error':
		case 'script_timeout':
		case 'unavailable':
			return 'Cloudflare verification could not load. Nothing was uploaded. Check the local connection and try again.';
		case 'expired':
			return 'Verification expired before upload. Nothing was uploaded. Try again for fresh verification.';
		default:
			return 'Cloudflare verification did not complete. Nothing was uploaded. Try again for fresh verification.';
	}
}

function translationErrorMessage(
	error: LiveAudioTranslationError,
	profile: LiveAudioProfile,
): string {
	const wait = retryText(error.retryAfter);
	const provider = profile === 'live' ? 'Groq' : 'The synthetic test provider';
	switch (error.code) {
		case 'offline':
			return 'You appear to be offline. Nothing was uploaded. Reconnect and try again with fresh verification.';
		case 'network':
			return 'The local audio endpoint could not be reached. Your original clip is still available. Make sure the local server is running, then try again with fresh verification.';
		case 'timeout':
			return 'The request timed out before a result arrived. The recording may still have reached the provider, and canceling cannot recall it. No automatic retry was sent.';
		case 'rate-limited':
			return rateLimitMessage(error.reason, error.retryAfter);
		case 'provider-throttled':
			return `${provider} reported a rate limit. No automatic retry was sent.${wait || ' Try again manually later with fresh verification.'}`;
		case 'provider-unavailable':
			return `${provider} or its local circuit is temporarily unavailable. No automatic retry was sent.${wait || ' Try again manually later with fresh verification.'}`;
		case 'provider-configuration':
			return 'Provider configuration needs attention. Audio translation is unavailable until the owner checks the server-only settings.';
		case 'emergency-stop':
			return 'The owner’s audio emergency stop is active. No provider request was sent.';
		case 'dispatch-cap':
			return 'The local dispatch cap has been reached. No provider request was sent. The owner must deliberately raise the cap before another live dispatch can occur.';
		case 'unavailable':
			return 'Audio translation is unavailable in this local profile. Nothing was uploaded.';
		case 'verification':
			return 'Cloudflare verification was not accepted. Nothing was sent to the provider. Try again for fresh verification.';
		case 'invalid-request':
			return 'The local server rejected the request before provider dispatch. Nothing was sent to the provider. Your original clip is still available.';
		case 'canceled':
			return 'The local server canceled the request. No result was returned.';
		case 'invalid-response':
			return 'The local server returned an unexpected response, so no result is shown. Your original clip is still available.';
		case 'server':
		default:
			return 'The local audio server returned an error, so no result is shown. Your original clip is still available.';
	}
}

function blockedClipMessage(clip: LocalClipSnapshot): string {
	if (clip.demoBlocked === 'too_long') {
		return 'This recording is longer than 60 seconds, so it cannot be submitted. Record a clip of 60 seconds or less.';
	}
	if (clip.demoBlocked === 'too_large') {
		return 'This recording is larger than 10 MiB, so it cannot be submitted. Record a shorter clip.';
	}
	return 'This recording is outside the local audio limits, so it cannot be submitted. Record a shorter clip.';
}

export function initLiveAudioTranslation(localAudio: LocalAudioController): void {
	const root = document.getElementById('live-audio-translation');
	if (!(root instanceof HTMLElement)) return;

	const rawProfile = root.dataset.liveAudioProfile;
	if (rawProfile !== 'test' && rawProfile !== 'live') {
		root.dataset.state = 'unavailable';
		root.hidden = true;
		return;
	}
	const profile: LiveAudioProfile = rawProfile;

	const translateBtn = getButton('live-audio-translate');
	const cancelBtn = getButton('live-audio-cancel');
	const widget = getHTMLElement('live-audio-turnstile');
	const statusEl = getHTMLElement('live-audio-status');
	const resultBox = getHTMLElement('live-audio-result');
	const resultLabel = getHTMLElement('live-audio-result-label');
	const resultText = getHTMLElement('live-audio-result-text');
	const resultNote = getHTMLElement('live-audio-result-note');
	const copyBtn = getButton('live-audio-copy');
	const copyLabel = document.getElementById('live-audio-copy-label');
	const clearBtn = getButton('live-audio-clear');
	const newBtn = getButton('new-translation');
	const confirmBox = getHTMLElement('live-audio-confirm');
	const confirmText = getHTMLElement('live-audio-confirm-text');
	const confirmDiscard = getButton('live-audio-confirm-discard');
	const confirmKeep = getButton('live-audio-confirm-keep');
	const setupView = getHTMLElement('setup-view');
	const clipActions = getHTMLElement('local-audio-actions');
	const toolRoot = getHTMLElement('translator');
	if (
		!translateBtn ||
		!cancelBtn ||
		!widget ||
		!statusEl ||
		!resultBox ||
		!resultLabel ||
		!resultText ||
		!resultNote ||
		!copyBtn ||
		!copyLabel ||
		!clearBtn
	) {
		root.dataset.state = 'unavailable';
		root.hidden = true;
		return;
	}

	const sitekey = (root.dataset.liveAudioSitekey ?? '').trim();
	let configIssue = '';
	if (sitekey.length === 0) {
		configIssue =
			'Audio translation is unavailable in this local build because Cloudflare Turnstile verification is not configured.';
	} else if (!isLoopbackHost(window.location.hostname)) {
		configIssue =
			'Audio translation is available only from a loopback local address (localhost, 127.0.0.1, or ::1).';
	}

	let currentClip: LocalClipSnapshot | null = null;
	let lastClip: LocalClipSnapshot | null = null;
	let active: ActiveOperation | null = null;
	let currentResult: LiveAudioTranslationResult | null = null;
	let copyResetTimer = 0;
	let confirmAction: ConfirmAction | null = null;
	let confirmTrigger: HTMLElement | null = null;
	const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

	function setStatus(message: string, tone: 'info' | 'error' = 'info'): void {
		statusEl.textContent = message;
		if (tone === 'error') statusEl.dataset.tone = 'error';
		else delete statusEl.dataset.tone;
	}

	function setView(view: 'setup' | 'result'): void {
		if (toolRoot instanceof HTMLElement) toolRoot.dataset.view = view;
		if (setupView instanceof HTMLElement) setupView.hidden = view === 'result';
		if (clipActions instanceof HTMLElement) clipActions.hidden = view === 'result';
		if (newBtn instanceof HTMLButtonElement) newBtn.hidden = view !== 'result' || !currentResult;
		if (view !== 'result' && !resultBox.hidden) resultBox.hidden = true;
		root.hidden = view === 'result' ? true : currentClip === null;
	}

	function syncControls(): void {
		const busy = active !== null;
		const usableClip = currentClip !== null && currentClip.demoBlocked === null;
		translateBtn.disabled = busy || !usableClip || configIssue.length > 0;
		translateBtn.hidden = busy || Boolean(currentResult);
		cancelBtn.hidden = !busy;
		cancelBtn.disabled = !busy;
		root.setAttribute('aria-busy', busy ? 'true' : 'false');
		if (busy && active) root.dataset.state = active.phase;
		else if (configIssue) root.dataset.state = 'unavailable';
		else if (currentResult) root.dataset.state = 'result';
		else if (usableClip) root.dataset.state = 'ready';
		else root.dataset.state = 'idle';
	}

	function closeConfirm(focusBack = false): void {
		if (!(confirmBox instanceof HTMLElement)) return;
		const trigger = confirmTrigger;
		const wasOpen = !confirmBox.hidden;
		confirmBox.hidden = true;
		confirmAction = null;
		confirmTrigger = null;
		if (focusBack && wasOpen && trigger) trigger.focus({ preventScroll: true });
	}

	function clearResult(announce = false): void {
		window.clearTimeout(copyResetTimer);
		currentResult = null;
		closeConfirm(false);
		resultBox.hidden = true;
		resultLabel.textContent = '';
		resultText.textContent = '';
		resultNote.textContent = '';
		copyLabel.textContent = 'Copy text';
		setView('setup');
		setStatus(announce ? 'Result cleared. Your original audio is still available.' : '');
	}

	function disposeVerifier(op: ActiveOperation): void {
		const verifier = op.verifier;
		op.verifier = null;
		if (verifier) {
			try {
				verifier.cancel();
			} catch {}
			try {
				verifier.dispose();
			} catch {}
		}
		widget.hidden = true;
	}

	function stopOperation(op: ActiveOperation): void {
		if (active === op) active = null;
		disposeVerifier(op);
		op.controller.abort();
	}

	function waitForVerification(op: ActiveOperation): Promise<string> {
		return new Promise<string>((resolve, reject) => {
			const signal = op.controller.signal;
			if (signal.aborted) {
				reject(abortError());
				return;
			}
			let settled = false;
			const cleanup = () => {
				signal.removeEventListener('abort', onAbort);
				disposeVerifier(op);
			};
			const succeed = (token: string) => {
				if (settled || active !== op || signal.aborted) return;
				settled = true;
				cleanup();
				resolve(token);
			};
			const fail = (error: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			};
			const onAbort = () => fail(abortError());
			signal.addEventListener('abort', onAbort, { once: true });
			const verifier = createTurnstileVerifier({
				container: widget,
				sitekey,
				action: TURNSTILE_AUDIO_ACTION,
				onSuccess: succeed,
				onFailure: (code) => fail(new VerificationFailure(code)),
			});
			op.verifier = verifier;
			widget.hidden = false;
			let started = false;
			try {
				started = verifier.start();
			} catch {
				started = false;
			}
			if (!started) fail(new VerificationFailure('unavailable'));
		});
	}

	function showResult(result: LiveAudioTranslationResult): void {
		currentResult = result;
		closeConfirm(false);
		const localStatus = document.getElementById('local-audio-status');
		if (localStatus instanceof HTMLElement) localStatus.textContent = '';
		if (result.mode === 'live') {
			resultLabel.textContent = 'English translation';
			resultNote.textContent =
				'Generated by Groq Whisper Large V3 from the recording you submitted.';
			setStatus('English translation ready. Review the text before relying on it.');
		} else {
			resultLabel.textContent = 'Synthetic sample output';
			resultNote.textContent =
				'A fixed synthetic sample, not a translation of your audio, and no Groq request was made.';
			setStatus('Synthetic sample ready. It is not a translation of your audio.');
		}
		resultText.textContent = result.text;
		resultBox.hidden = false;
		copyLabel.textContent = 'Copy text';
		setView('result');
		syncControls();
		const rect = resultBox.getBoundingClientRect();
		if (rect.top < 0 || rect.top > window.innerHeight - 96) {
			resultBox.scrollIntoView({
				behavior: reduceMotion.matches ? 'auto' : 'smooth',
				block: 'start',
			});
		}
		resultLabel.focus({ preventScroll: true });
	}

	async function runOperation(op: ActiveOperation, snapshot: LocalClipSnapshot): Promise<void> {
		let wavBytes: Uint8Array | null = null;
		try {
			const converted = await convertBlobToCanonicalWav(snapshot.blob, {
				signal: op.controller.signal,
			});
			if (active !== op || op.controller.signal.aborted) {
				converted.fill(0);
				return;
			}
			wavBytes = converted;
			op.phase = 'verifying';
			syncControls();
			setStatus('Verifying…');
			const token = await waitForVerification(op);
			if (active !== op || op.controller.signal.aborted) return;

			op.phase = 'sending';
			syncControls();
			setStatus(profile === 'live' ? 'Translating…' : 'Uploading test audio…');
			const result = await requestLiveAudioTranslation(wavBytes, token, {
				signal: op.controller.signal,
				expectedMode: profile,
			});
			if (active !== op || op.controller.signal.aborted) return;
			active = null;
			showResult(result);
		} catch (error) {
			if (active !== op) return;
			if (op.controller.signal.aborted) return;
			if (error instanceof DOMException && error.name === 'AbortError') return;
			active = null;
			if (error instanceof AudioConversionError) {
				setStatus(conversionMessage(error), 'error');
			} else if (error instanceof VerificationFailure) {
				setStatus(verificationMessage(error.code), 'error');
			} else if (error instanceof LiveAudioTranslationError) {
				setStatus(translationErrorMessage(error, profile), 'error');
			} else {
				setStatus(
					'Audio translation could not be completed. Nothing else was sent automatically. Your original clip is still available.',
					'error',
				);
			}
		} finally {
			if (wavBytes) wavBytes.fill(0);
			if (active === op) {
				active = null;
				disposeVerifier(op);
			}
			syncControls();
		}
	}

	function startTranslation(): void {
		if (active || configIssue || !currentClip || currentClip.demoBlocked !== null) return;
		const snapshot = currentClip;
		clearResult();
		const localStatus = document.getElementById('local-audio-status');
		if (localStatus instanceof HTMLElement) localStatus.textContent = '';
		const op: ActiveOperation = {
			phase: 'converting',
			controller: new AbortController(),
			verifier: null,
		};
		active = op;
		syncControls();
		setStatus('Preparing audio…');
		void runOperation(op, snapshot);
	}

	function cancelActive(reason: 'user' | 'clip'): void {
		const op = active;
		if (!op) return;
		const wasSending = op.phase === 'sending';
		stopOperation(op);
		syncControls();
		if (reason === 'clip') {
			if (wasSending) {
				setStatus(
					'Your audio changed after the request may have been sent. It cannot be recalled, and its result was discarded.',
					'error',
				);
			} else {
				setStatus('Your audio changed. The pending request was canceled before upload.');
			}
			return;
		}
		if (wasSending) {
			setStatus(
				profile === 'live'
					? 'Cancellation requested. The request may already have reached Groq, and canceling cannot recall the recording.'
					: 'Cancellation requested. The request may already have reached the local test endpoint, and canceling cannot recall the upload.',
				'error',
			);
		} else {
			setStatus('Translation canceled before upload. Your audio was kept.');
		}
		syncControls();
		translateBtn.focus({ preventScroll: true });
	}

	function handleClipChange(snapshot: LocalClipSnapshot | null): void {
		currentClip = snapshot;
		if (sameClip(snapshot, lastClip)) {
			syncControls();
			return;
		}
		const hadPending = active !== null;
		lastClip = snapshot;
		if (hadPending) {
			cancelActive('clip');
		} else {
			clearResult();
		}
		root.hidden = snapshot === null;
		if (snapshot) {
			if (configIssue) {
				setStatus(configIssue, 'error');
			} else if (snapshot.demoBlocked !== null) {
				setStatus(blockedClipMessage(snapshot), 'error');
			} else if (!hadPending) {
				setStatus('');
			}
		} else {
			closeConfirm(false);
			setStatus('');
		}
		syncControls();
	}

	function openConfirm(action: ConfirmAction, trigger: HTMLElement): void {
		if (!(confirmBox instanceof HTMLElement) || !(confirmText instanceof HTMLElement)) {
			if (action === 'clear') {
				clearResult(true);
				syncControls();
				translateBtn.focus({ preventScroll: true });
			} else {
				clearResult(false);
				localAudio.removeClip();
			}
			return;
		}
		confirmAction = action;
		confirmTrigger = trigger;
		confirmText.textContent =
			action === 'clear'
				? 'Clear this text? Your original audio stays. If the one-request local cap is in effect, this result may not be recoverable.'
				: 'Start a new translation? This removes the result and audio. If the one-request local cap is in effect, this result may not be recoverable.';
		if (confirmDiscard instanceof HTMLButtonElement) {
			confirmDiscard.textContent = action === 'clear' ? 'Clear text' : 'Discard and start over';
			confirmDiscard.disabled = false;
		}
		confirmBox.hidden = false;
		if (confirmKeep instanceof HTMLButtonElement) confirmKeep.focus({ preventScroll: true });
	}

	function startNewTranslation(): void {
		closeConfirm(false);
		clearResult(false);
		localAudio.removeClip();
		const uploadRadio = document.getElementById('mode-upload');
		if (uploadRadio instanceof HTMLInputElement && !uploadRadio.checked) {
			uploadRadio.checked = true;
			uploadRadio.dispatchEvent(new Event('change', { bubbles: true }));
		}
		const localStatus = document.getElementById('local-audio-status');
		if (localStatus instanceof HTMLElement) localStatus.textContent = '';
		const localRoot = document.getElementById('local-audio');
		if (localRoot instanceof HTMLElement) localRoot.hidden = true;
		syncControls();
		const choose = getButton('choose-audio');
		if (choose) choose.focus({ preventScroll: true });
	}

	if (confirmBox instanceof HTMLElement) {
		confirmBox.addEventListener('keydown', (event) => {
			if (event.key === 'Escape') {
				event.preventDefault();
				closeConfirm(true);
			}
		});
	}

	translateBtn.addEventListener('click', startTranslation);
	cancelBtn.addEventListener('click', () => cancelActive('user'));
	clearBtn.addEventListener('click', () => {
		if (active) return;
		if (currentResult) {
			openConfirm('clear', clearBtn);
			return;
		}
		clearResult(true);
		syncControls();
		translateBtn.focus({ preventScroll: true });
	});
	if (newBtn instanceof HTMLButtonElement) {
		newBtn.addEventListener('click', () => {
			if (active) return;
			if (currentResult) {
				openConfirm('new', newBtn);
				return;
			}
			startNewTranslation();
		});
	}
	if (confirmDiscard instanceof HTMLButtonElement) {
		confirmDiscard.addEventListener('click', () => {
			const action = confirmAction;
			closeConfirm(false);
			if (action === 'clear') {
				clearResult(true);
				syncControls();
				translateBtn.focus({ preventScroll: true });
			} else if (action === 'new') {
				startNewTranslation();
			}
		});
	}
	if (confirmKeep instanceof HTMLButtonElement) {
		confirmKeep.addEventListener('click', () => closeConfirm(true));
	}
	copyBtn.addEventListener('click', async () => {
		if (!currentResult) return;
		const text = currentResult.text;
		try {
			if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
				throw new Error('Clipboard API unavailable');
			}
			await navigator.clipboard.writeText(text);
			copyLabel.textContent = 'Copied';
			window.clearTimeout(copyResetTimer);
			copyResetTimer = window.setTimeout(() => {
				copyLabel.textContent = 'Copy text';
			}, 2400);
			setStatus('Translation copied to the clipboard.');
		} catch {
			copyLabel.textContent = 'Copy text';
			try {
				const range = document.createRange();
				range.selectNodeContents(resultText);
				const selection = window.getSelection();
				if (selection) {
					selection.removeAllRanges();
					selection.addRange(range);
				}
				setStatus('Copy was unavailable. The text is selected for manual copying.');
			} catch {
				setStatus('Copy was unavailable. Select the text to copy it manually.');
			}
		}
	});

	window.addEventListener('pagehide', () => {
		if (active) {
			stopOperation(active);
			clearResult();
		}
	});

	localAudio.onClipChange(handleClipChange);
	syncControls();
	handleClipChange(localAudio.getClip());
}
