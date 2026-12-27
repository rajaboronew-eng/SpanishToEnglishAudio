import {
	TURNSTILE_ACTION,
	TURNSTILE_AUDIO_ACTION,
	TURNSTILE_MAX_TOKEN_LENGTH,
	TURNSTILE_SERVER_TIMEOUT_MS,
	TURNSTILE_SITEVERIFY_URL,
	isLoopbackHostname,
	isOfficialTurnstileTestSecret,
} from './turnstileConstants.ts';

export type TurnstileProtectionInspection =
	| { mode: 'off' }
	| { mode: 'invalid' }
	| {
			mode: 'test';
			config: {
				secret: string;
				expectedAction: string;
				expectedHostname: string;
				providerCircuit: boolean;
			};
	  };

export type TurnstileTokenParseResult =
	| { ok: true; token: string }
	| { ok: false };

export type TurnstileVerifyFailure = {
	ok: false;
	status: 400 | 403 | 503;
	code: 'verification_token_invalid' | 'verification_failed' | 'verification_unavailable';
};

export type TurnstileVerifyResult = { ok: true } | TurnstileVerifyFailure;

export interface TurnstileVerifyOptions {
	token: string;
	secret: string;
	mode: 'test' | 'production';
	expectedAction: string;
	expectedHostname: string;
	fetchImpl?: typeof fetch | null;
	timeoutMs?: number;
}

function unavailable(): TurnstileVerifyFailure {
	return { ok: false, status: 503, code: 'verification_unavailable' };
}

function failed(): TurnstileVerifyFailure {
	return { ok: false, status: 403, code: 'verification_failed' };
}

function invalidToken(): TurnstileVerifyFailure {
	return { ok: false, status: 400, code: 'verification_token_invalid' };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function inspectTurnstileProtection(
	env: Record<string, unknown> | undefined,
): TurnstileProtectionInspection {
	if (!env || env.TURNSTILE_PROTECTED === undefined) {
		return env?.PROVIDER_CIRCUIT_TEST !== undefined ? { mode: 'invalid' } : { mode: 'off' };
	}
	if (env.TURNSTILE_PROTECTED !== '1') return { mode: 'invalid' };
	if (env.TURNSTILE_TEST_MODE !== '1') return { mode: 'invalid' };
	if (env.LIMIT_MOCK_ADMISSIONS !== '1') return { mode: 'invalid' };
	if (!isOfficialTurnstileTestSecret(env.TURNSTILE_SECRET)) return { mode: 'invalid' };
	if (env.TURNSTILE_EXPECTED_ACTION !== TURNSTILE_ACTION) return { mode: 'invalid' };
	if (!isLoopbackHostname(env.TURNSTILE_EXPECTED_HOSTNAME)) return { mode: 'invalid' };
	if (env.PROVIDER_CIRCUIT_TEST !== undefined && env.PROVIDER_CIRCUIT_TEST !== '1') {
		return { mode: 'invalid' };
	}
	return {
		mode: 'test',
		config: {
			secret: env.TURNSTILE_SECRET as string,
			expectedAction: TURNSTILE_ACTION,
			expectedHostname: env.TURNSTILE_EXPECTED_HOSTNAME as string,
			providerCircuit: env.PROVIDER_CIRCUIT_TEST === '1',
		},
	};
}

export function parseTurnstileTokenHeader(value: string | null): TurnstileTokenParseResult {
	if (typeof value !== 'string') return { ok: false };
	if (value.length === 0 || value.length > TURNSTILE_MAX_TOKEN_LENGTH) return { ok: false };
	if (value !== value.trim()) return { ok: false };
	if (value.includes(',')) return { ok: false };
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x21 || code > 0x7e) return { ok: false };
	}
	return { ok: true, token: value };
}

export async function verifyTurnstileToken(
	options: TurnstileVerifyOptions,
): Promise<TurnstileVerifyResult> {
	if (!options || typeof options !== 'object') return unavailable();
	const mode = options.mode;
	if (mode !== 'test' && mode !== 'production') return unavailable();

	const parsedToken = parseTurnstileTokenHeader(options.token);
	if (!parsedToken.ok) return invalidToken();

	if (typeof options.secret !== 'string' || options.secret.length === 0) return unavailable();
	if (mode === 'test' && !isOfficialTurnstileTestSecret(options.secret)) return unavailable();
	if (mode === 'production' && isOfficialTurnstileTestSecret(options.secret)) return unavailable();

	if (
		typeof options.expectedAction !== 'string' ||
		options.expectedAction.length === 0 ||
		typeof options.expectedHostname !== 'string' ||
		options.expectedHostname.length === 0
	) {
		return unavailable();
	}
	if (mode === 'test') {
		if (
			options.expectedAction !== TURNSTILE_ACTION &&
			options.expectedAction !== TURNSTILE_AUDIO_ACTION
		) {
			return unavailable();
		}
		if (!isLoopbackHostname(options.expectedHostname)) return unavailable();
	}

	const timeoutMs = options.timeoutMs ?? TURNSTILE_SERVER_TIMEOUT_MS;
	if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		return unavailable();
	}

	const fetchImpl =
		options.fetchImpl === undefined
			? typeof globalThis.fetch === 'function'
				? globalThis.fetch
				: null
			: options.fetchImpl;
	if (typeof fetchImpl !== 'function') return unavailable();

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const body = new URLSearchParams({
			secret: options.secret,
			response: parsedToken.token,
		});
		const response = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
				Accept: 'application/json',
			},
			body: body.toString(),
			redirect: 'manual',
			signal: controller.signal,
		});
		if (!response || typeof response.text !== 'function') return unavailable();
		if (
			response.redirected === true ||
			response.type === 'opaqueredirect' ||
			(response.status >= 300 && response.status < 400)
		) {
			return unavailable();
		}
		if (response.status !== 200) return unavailable();
		if (response.url && response.url !== TURNSTILE_SITEVERIFY_URL) return unavailable();

		const raw = await response.text();
		if (typeof raw !== 'string' || raw.length > 16_384) return unavailable();

		let data: unknown;
		try {
			data = JSON.parse(raw);
		} catch {
			return unavailable();
		}
		if (!isPlainObject(data)) return unavailable();
		if (data.success === false) return failed();
		if (data.success !== true) return unavailable();

		if (mode === 'production') {
			if (
				data.action !== options.expectedAction ||
				data.hostname !== options.expectedHostname
			) {
				return failed();
			}
		}
		return { ok: true };
	} catch {
		return unavailable();
	} finally {
		clearTimeout(timer);
	}
}
