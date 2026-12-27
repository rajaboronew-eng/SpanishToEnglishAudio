import {
	TURNSTILE_AUDIO_ACTION,
	isLoopbackHostname,
	isOfficialTurnstileTestSecret,
} from '../../../src/shared/turnstileConstants.ts';
import type { ProviderCircuitPolicy } from './providerPolicy.ts';

export const LIVE_AUDIO_TEST_PROFILE = 'live-audio-test';
export const LIVE_AUDIO_LIVE_PROFILE = 'live-audio-live';
export const LIVE_AUDIO_TEST_OBJECT_NAME = 'live-audio-test:local:v1';
export const LIVE_AUDIO_OBJECT_NAME = 'live-audio:local:v1';
export const DEFAULT_LIVE_AUDIO_DISPATCH_CAP = 1;
export const MAX_LIVE_AUDIO_DISPATCH_CAP = 1_000;

export const LIVE_AUDIO_ADMISSION_POLICY = Object.freeze({
	minute: 2,
	daily: 5,
	site: 90,
	siteMinute: 8,
	starts24h: 90,
	audioHourSeconds: 1_620,
	audioDaySeconds: 5_400,
	audio24hSeconds: 5_400,
	reservationSeconds: 60,
});

export type LiveAudioAdmissionPolicy = typeof LIVE_AUDIO_ADMISSION_POLICY;

export const LIVE_AUDIO_PROVIDER_POLICY: ProviderCircuitPolicy = Object.freeze({
	failureThreshold: 3,
	initialCooldownMs: 30_000,
	maxCooldownMs: 300_000,
	providerTimeoutMs: 30_000,
	probeLeaseMs: 45_000,
	retryAfterFallbackSeconds: 30,
	maxAttemptRows: 512,
});

export type LiveAudioProfileMode = 'test' | 'live';

export type LiveAudioInspection =
	| { mode: 'off' }
	| { mode: 'invalid'; errors: string[] }
	| {
			mode: LiveAudioProfileMode;
			config: {
				profileMode: LiveAudioProfileMode;
				emergencyStop: boolean;
				dispatchCap: number;
				expectedHost: string;
				expectedAction: string;
				expectedHostname: string;
				turnstileSecret: string;
				apiKey?: string;
			};
	  };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasLiveAudioConfigKey(key: string): boolean {
	return key.startsWith('LIVE_AUDIO_') || key === 'GROQ_API_KEY';
}

export function normalizeExpectedLoopbackHost(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const host = value.trim().toLowerCase();
	const match = /^(\[::1\]|::1|localhost|127\.0\.0\.1):(\d{1,5})$/.exec(host);
	if (!match) return null;
	const hostname = match[1] === '::1' ? '[::1]' : match[1];
	const port = Number(match[2]);
	if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
	return `${hostname}:${port}`;
}

export function isValidGroqApiKey(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		value.length >= 20 &&
		value.length <= 512 &&
		value === value.trim() &&
		/^[\x21-\x7e]+$/.test(value)
	);
}

export function normalizeDispatchCap(value: unknown): number | null {
	if (value === undefined) return DEFAULT_LIVE_AUDIO_DISPATCH_CAP;
	if (typeof value !== 'string' || !/^\d{1,4}$/.test(value)) return null;
	const cap = Number(value);
	if (
		!Number.isSafeInteger(cap) ||
		cap < 1 ||
		cap > MAX_LIVE_AUDIO_DISPATCH_CAP
	) {
		return null;
	}
	return cap;
}

export function inspectLiveAudioEnv(
	env: Record<string, unknown> | undefined,
): LiveAudioInspection {
	if (!isPlainObject(env)) return { mode: 'off' };
	const hasSelector = env.LIVE_AUDIO_TEST !== undefined || env.LIVE_AUDIO_ENABLED !== undefined;
	const hasPartialKey = Object.keys(env).some(hasLiveAudioConfigKey);
	if (!hasSelector) {
		return hasPartialKey
			? {
					mode: 'invalid',
					errors: ['Live audio configuration requires LIVE_AUDIO_TEST=1 or LIVE_AUDIO_ENABLED=1.'],
					}
			: { mode: 'off' };
	}

	const errors: string[] = [];
	const testSelected = env.LIVE_AUDIO_TEST !== undefined;
	const liveSelected = env.LIVE_AUDIO_ENABLED !== undefined;
	if (testSelected && env.LIVE_AUDIO_TEST !== '1') {
		errors.push('LIVE_AUDIO_TEST must be 1.');
	}
	if (liveSelected && env.LIVE_AUDIO_ENABLED !== '1') {
		errors.push('LIVE_AUDIO_ENABLED must be 1.');
	}
	if (testSelected && liveSelected) {
		errors.push('Only one live audio profile can be enabled at a time.');
	}

	if (env.TURNSTILE_PROTECTED !== '1') errors.push('TURNSTILE_PROTECTED must be 1.');
	if (env.TURNSTILE_TEST_MODE !== '1') errors.push('TURNSTILE_TEST_MODE must be 1.');
	if (!isOfficialTurnstileTestSecret(env.TURNSTILE_SECRET)) {
		errors.push('TURNSTILE_SECRET must be the official local test secret.');
	}
	if (env.TURNSTILE_EXPECTED_ACTION !== TURNSTILE_AUDIO_ACTION) {
		errors.push('TURNSTILE_EXPECTED_ACTION must be translation_audio.');
	}
	if (!isLoopbackHostname(env.TURNSTILE_EXPECTED_HOSTNAME)) {
		errors.push('TURNSTILE_EXPECTED_HOSTNAME must be a loopback hostname.');
	}
	const expectedHost = normalizeExpectedLoopbackHost(env.LIVE_AUDIO_EXPECTED_HOST);
	if (!expectedHost) {
		errors.push('LIVE_AUDIO_EXPECTED_HOST must be a loopback host and port.');
	}

	let emergencyStop = false;
	if (env.LIVE_AUDIO_EMERGENCY_STOP === '1') emergencyStop = true;
	else if (env.LIVE_AUDIO_EMERGENCY_STOP !== '0') {
		errors.push('LIVE_AUDIO_EMERGENCY_STOP must be explicitly set to 0 or 1.');
	}

	const dispatchCap = normalizeDispatchCap(env.LIVE_AUDIO_DISPATCH_CAP);
	if (dispatchCap === null) {
		errors.push('LIVE_AUDIO_DISPATCH_CAP must be a positive integer no greater than 1000.');
	}

	let profileMode: LiveAudioProfileMode | null = null;
	if (testSelected && env.LIVE_AUDIO_TEST === '1' && !liveSelected) {
		profileMode = 'test';
	} else if (liveSelected && env.LIVE_AUDIO_ENABLED === '1' && !testSelected) {
		profileMode = 'live';
	}

	if (profileMode === 'test') {
		if (env.GROQ_API_KEY !== undefined) {
			errors.push('GROQ_API_KEY must not be present in the synthetic test profile.');
		}
		if (env.LIVE_AUDIO_FREE_PLAN_CONFIRMED !== undefined) {
			errors.push('LIVE_AUDIO_FREE_PLAN_CONFIRMED is not valid in the synthetic test profile.');
		}
	} else if (profileMode === 'live') {
		if (!isValidGroqApiKey(env.GROQ_API_KEY)) {
			errors.push('GROQ_API_KEY must be a valid server-only key in the live profile.');
		}
		if (env.LIVE_AUDIO_FREE_PLAN_CONFIRMED !== '1') {
			errors.push('LIVE_AUDIO_FREE_PLAN_CONFIRMED must be 1 in the live profile.');
		}
	}

	if (errors.length > 0 || !profileMode || dispatchCap === null || !expectedHost) {
		return { mode: 'invalid', errors };
	}

	const config: Extract<LiveAudioInspection, { mode: LiveAudioProfileMode }>['config'] = {
		profileMode,
		emergencyStop,
		dispatchCap,
		expectedHost,
		expectedAction: TURNSTILE_AUDIO_ACTION,
		expectedHostname: env.TURNSTILE_EXPECTED_HOSTNAME as string,
		turnstileSecret: env.TURNSTILE_SECRET as string,
	};
	if (profileMode === 'live') config.apiKey = env.GROQ_API_KEY as string;
	return { mode: profileMode, config };
}

export function isAllowedLiveAudioProfileHost(
	expectedHost: string,
	hostHeader: string | null,
	urlHost: string,
): boolean {
	if (typeof hostHeader !== 'string') return false;
	return (
		hostHeader.trim().toLowerCase() === expectedHost &&
		urlHost.toLowerCase() === expectedHost
	);
}
