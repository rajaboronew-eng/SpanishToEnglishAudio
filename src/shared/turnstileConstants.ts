export const TURNSTILE_ACTION = 'translation_demo';
export const TURNSTILE_AUDIO_ACTION = 'translation_audio';
export const TURNSTILE_SCRIPT_URL =
	'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
export const TURNSTILE_SITEVERIFY_URL =
	'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TURNSTILE_MAX_TOKEN_LENGTH = 2048;
export const TURNSTILE_SERVER_TIMEOUT_MS = 8_000;
export const TURNSTILE_SCRIPT_TIMEOUT_MS = 8_000;
export const TURNSTILE_VERIFICATION_TIMEOUT_MS = 20_000;

export function isOfficialTurnstileTestSecret(value: unknown): boolean {
	return typeof value === 'string' && /^[123]x0{31}AA$/.test(value);
}

export function isLoopbackHostname(value: unknown): boolean {
	if (typeof value !== 'string') return false;
	const normalized = value.trim().toLowerCase();
	return (
		normalized === 'localhost' ||
		normalized === '127.0.0.1' ||
		normalized === '::1' ||
		normalized === '[::1]'
	);
}
