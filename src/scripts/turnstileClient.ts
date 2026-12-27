import {
	TURNSTILE_ACTION,
	TURNSTILE_MAX_TOKEN_LENGTH,
	TURNSTILE_SCRIPT_TIMEOUT_MS,
	TURNSTILE_SCRIPT_URL,
	TURNSTILE_VERIFICATION_TIMEOUT_MS,
} from '../shared/turnstileConstants';

export type TurnstileFailureCode =
	| 'offline'
	| 'script_error'
	| 'script_timeout'
	| 'widget_error'
	| 'expired'
	| 'timeout'
	| 'unavailable';

interface TurnstileRenderOptions {
	sitekey: string;
	action: string;
	theme: 'light';
	size: 'normal' | 'compact';
	callback: (token: string) => void;
	'error-callback': (errorCode?: string) => void;
	'expired-callback': () => void;
	'timeout-callback': () => void;
}

interface TurnstileApi {
	render(container: HTMLElement, options: TurnstileRenderOptions): string | number;
	remove(widgetId: string | number): void;
}

interface TurnstileWindow extends Window {
	turnstile?: Partial<TurnstileApi>;
}

export interface TurnstileVerifierOptions {
	container: HTMLElement;
	sitekey: string;
	action?: string;
	onSuccess: (token: string) => void;
	onFailure: (code: TurnstileFailureCode) => void;
}

export interface TurnstileVerifierHandle {
	start: () => boolean;
	cancel: () => void;
	dispose: () => void;
	isPending: () => boolean;
}

let sharedScriptElement: HTMLScriptElement | null = null;
let sharedScriptPromise: Promise<TurnstileApi> | null = null;
let sharedApi: TurnstileApi | null = null;

function getWindowApi(): TurnstileApi | null {
	const candidate = (window as TurnstileWindow).turnstile;
	if (
		candidate &&
		typeof candidate.render === 'function' &&
		typeof candidate.remove === 'function'
	) {
		return candidate as TurnstileApi;
	}
	return null;
}

function ensureScriptElement(): HTMLScriptElement {
	if (sharedScriptElement?.isConnected) sharedScriptElement.remove();
	const script = document.createElement('script');
	sharedScriptElement = script;
	script.async = true;
	script.defer = true;
	script.dataset.turnstileTestScript = 'true';
	return script;
}

function loadTurnstileScript(): Promise<TurnstileApi> {
	const existing = getWindowApi() ?? sharedApi;
	if (existing) return Promise.resolve(existing);
	if (sharedScriptPromise) return sharedScriptPromise;

	sharedScriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
		let settled = false;
		let pollId = 0;
		let timeoutId = 0;
		const script = ensureScriptElement();

		const cleanupListeners = () => {
			window.clearInterval(pollId);
			window.clearTimeout(timeoutId);
			script.removeEventListener('load', onLoad);
			script.removeEventListener('error', onError);
		};
		const finish = (api?: TurnstileApi, error?: Error) => {
			if (settled) return;
			settled = true;
			cleanupListeners();
			if (api) {
				sharedApi = api;
				resolve(api);
			} else {
				sharedScriptPromise = null;
				reject(error ?? new Error('script_error'));
			}
		};
		const check = () => {
			const api = getWindowApi();
			if (api) finish(api);
		};
		const onLoad = () => check();
		const onError = () => finish(undefined, new Error('script_error'));

		script.addEventListener('load', onLoad);
		script.addEventListener('error', onError);
		script.src = TURNSTILE_SCRIPT_URL;
		document.head.appendChild(script);
		pollId = window.setInterval(check, 40);
		timeoutId = window.setTimeout(
			() => finish(undefined, new Error('script_timeout')),
			TURNSTILE_SCRIPT_TIMEOUT_MS,
		);
		check();
	});
	return sharedScriptPromise;
}

export function createTurnstileVerifier(
	options: TurnstileVerifierOptions,
): TurnstileVerifierHandle {
	let attempt = 0;
	let active = false;
	let widgetId: string | number | null = null;
	let verifyTimer = 0;
	let currentApi: TurnstileApi | null = null;

	const cleanupWidget = (api: TurnstileApi | null, id: string | number | null) => {
		if (api && id !== null) {
			try {
				api.remove(id);
			} catch {}
		}
		try {
			options.container.replaceChildren();
		} catch {}
		options.container.hidden = true;
	};

	const clearVerifyTimer = () => {
		if (verifyTimer) {
			window.clearTimeout(verifyTimer);
			verifyTimer = 0;
		}
	};

	const cancel = () => {
		attempt += 1;
		active = false;
		clearVerifyTimer();
		const api = currentApi;
		const id = widgetId;
		widgetId = null;
		cleanupWidget(api, id);
	};

	const start = (): boolean => {
		if (active) return false;
		if (!options.sitekey) return false;
		const action = options.action ?? TURNSTILE_ACTION;
		if (typeof action !== 'string' || action.length === 0 || action.length > 128) return false;

		const myAttempt = ++attempt;
		active = true;

		const fail = (code: TurnstileFailureCode) => {
			if (myAttempt !== attempt || !active) return;
			active = false;
			attempt += 1;
			clearVerifyTimer();
			const api = currentApi;
			const id = widgetId;
			widgetId = null;
			cleanupWidget(api, id);
			options.onFailure(code);
		};

		if (navigator.onLine === false) {
			Promise.resolve().then(() => fail('offline'));
			return true;
		}

		void loadTurnstileScript().then(
			(api) => {
				if (myAttempt !== attempt || !active) return;
				currentApi = api;
				options.container.hidden = false;
				options.container.replaceChildren();

				const compact =
					typeof window.matchMedia === 'function' &&
					window.matchMedia('(max-width: 520px)').matches;
				let tokenDelivered = false;

				const handleSuccess = (token: string) => {
					if (myAttempt !== attempt || !active || tokenDelivered) return;
					if (
						typeof token !== 'string' ||
						token.length === 0 ||
						token.length > TURNSTILE_MAX_TOKEN_LENGTH ||
						/[,\s]/.test(token)
					) {
						fail('widget_error');
						return;
					}
					tokenDelivered = true;
					active = false;
					attempt += 1;
					clearVerifyTimer();
					const id = widgetId;
					widgetId = null;
					cleanupWidget(api, id);
					options.onSuccess(token);
				};

				const handleWidgetFailure = (code: TurnstileFailureCode) => {
					if (myAttempt !== attempt || !active) return;
					if (code === 'offline' || code === 'script_error' || code === 'script_timeout') {
						fail(code);
					} else {
						fail(code);
					}
				};

				verifyTimer = window.setTimeout(
					() => fail('timeout'),
					TURNSTILE_VERIFICATION_TIMEOUT_MS,
				);

				let renderedId: string | number;
				try {
					renderedId = api.render(options.container, {
						sitekey: options.sitekey,
						action,
						theme: 'light',
						size: compact ? 'compact' : 'normal',
						callback: handleSuccess,
						'error-callback': () => handleWidgetFailure('widget_error'),
						'expired-callback': () => handleWidgetFailure('expired'),
						'timeout-callback': () => handleWidgetFailure('timeout'),
					});
				} catch {
					fail('widget_error');
					return;
				}

				if (tokenDelivered || myAttempt !== attempt || !active) {
					if (typeof renderedId === 'string' || typeof renderedId === 'number') {
						cleanupWidget(api, renderedId);
					}
					return;
				}
				if (typeof renderedId !== 'string' && typeof renderedId !== 'number') {
					fail('widget_error');
					return;
				}
				widgetId = renderedId;
			},
			(error: unknown) => {
				if (myAttempt !== attempt || !active) return;
				active = false;
				attempt += 1;
				options.onFailure(
					error instanceof Error && error.message === 'script_timeout'
						? 'script_timeout'
						: 'script_error',
				);
			},
		);
		return true;
	};

	return {
		start,
		cancel,
		dispose: cancel,
		isPending: () => active,
	};
}
