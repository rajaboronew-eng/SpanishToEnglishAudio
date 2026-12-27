import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	TURNSTILE_ACTION,
	TURNSTILE_MAX_TOKEN_LENGTH,
	TURNSTILE_SITEVERIFY_URL,
	isOfficialTurnstileTestSecret,
} from '../src/shared/turnstileConstants.ts';
import {
	inspectTurnstileProtection,
	parseTurnstileTokenHeader,
	verifyTurnstileToken,
} from '../src/shared/turnstileServer.ts';
import { onRequest } from '../functions/api/translate.ts';
import {
	TURNSTILE_TEST_SITEKEY,
	parseEnvFile,
	validateTurnstileBuild,
	validateTurnstileEnv,
} from '../scripts/turnstile-preview-config.mjs';

const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const FAKE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const EXPECTED_FIXTURE = {
	mode: 'mock',
	sourceLanguage: 'es',
	targetLanguage: 'en',
	text: 'Please leave the package at the front desk.',
};

function validEnv(overrides = {}) {
	return {
		TURNSTILE_PROTECTED: '1',
		TURNSTILE_TEST_MODE: '1',
		LIMIT_MOCK_ADMISSIONS: '1',
		TURNSTILE_EXPECTED_ACTION: TURNSTILE_ACTION,
		TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
		TURNSTILE_SECRET: TEST_SECRET,
		...overrides,
	};
}

function jsonResponse(data, status = 200, properties = {}) {
	const response = new Response(JSON.stringify(data), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
	for (const [key, value] of Object.entries(properties)) {
		Object.defineProperty(response, key, { configurable: true, value });
	}
	return response;
}

function makeRequest(options = {}) {
	const method = options.method ?? 'POST';
	const headers = {
		Origin: 'http://127.0.0.1:8793',
		'Content-Type': 'application/json',
		...(method === 'GET' || method === 'HEAD' ? {} : { 'Content-Type': 'application/json' }),
		...options.headers,
	};
	const body = method === 'GET' || method === 'HEAD' ? undefined : (options.body ?? '{"mode":"mock"}');
	return new Request(options.url ?? 'http://127.0.0.1:8793/api/translate', {
		method,
		headers,
		body,
	});
}

function makeLimiterFixture(decision = { allowed: true }) {
	const fixture = {
		admitCalls: 0,
		recordCalls: 0,
		clients: [],
		decision,
		stub: {
			async admit(client) {
				fixture.admitCalls += 1;
				fixture.clients.push(client);
				return typeof fixture.decision === 'function' ? fixture.decision(client) : fixture.decision;
			},
			async recordAccepted() {
				fixture.recordCalls += 1;
				return { utcDay: '2026-12-26', acceptedCount: 1 };
			},
		},
	};
	return fixture;
}

function withLimiter(envOverrides = {}, limiterFixture = makeLimiterFixture()) {
	const env = {
		...validEnv(envOverrides),
		USAGE: {
			idFromName: (name) => `id:${name}`,
			get: (id) => {
				assert.equal(id, 'id:limited-demo-admissions:local:v1');
				return limiterFixture.stub;
			},
		},
	};
	return { env, limiter: limiterFixture };
}

function withGlobalFetch(fetchImpl, fn) {
	const original = globalThis.fetch;
	globalThis.fetch = fetchImpl;
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			globalThis.fetch = original;
		});
}

test('official dummy secret validator only accepts documented dummy secrets', () => {
	assert.equal(isOfficialTurnstileTestSecret(TEST_SECRET), true);
	assert.equal(isOfficialTurnstileTestSecret(`2x${'0'.repeat(31)}AA`), true);
	assert.equal(isOfficialTurnstileTestSecret(`3x${'0'.repeat(31)}AA`), true);
	assert.equal(isOfficialTurnstileTestSecret('real-production-secret'), false);
	assert.equal(isOfficialTurnstileTestSecret(`1x${'0'.repeat(30)}AA`), false);
	assert.equal(isOfficialTurnstileTestSecret(`1x${'0'.repeat(31)}AB`), false);
	assert.equal(isOfficialTurnstileTestSecret(null), false);
});

test('protected configuration requires explicit test mode, limiter, dummy secret, action and loopback host', () => {
	assert.deepEqual(inspectTurnstileProtection({}), { mode: 'off' });
	assert.deepEqual(inspectTurnstileProtection(undefined), { mode: 'off' });
	const valid = inspectTurnstileProtection(validEnv());
	assert.equal(valid.mode, 'test');
	assert.equal(valid.config.expectedAction, TURNSTILE_ACTION);
	assert.equal(valid.config.expectedHostname, '127.0.0.1');
	for (const invalid of [
		validEnv({ TURNSTILE_PROTECTED: '0' }),
		validEnv({ TURNSTILE_PROTECTED: 'true' }),
		validEnv({ TURNSTILE_TEST_MODE: undefined }),
		validEnv({ TURNSTILE_TEST_MODE: '0' }),
		validEnv({ LIMIT_MOCK_ADMISSIONS: undefined }),
		validEnv({ LIMIT_MOCK_ADMISSIONS: '0' }),
		validEnv({ TURNSTILE_SECRET: undefined }),
		validEnv({ TURNSTILE_SECRET: 'real-secret' }),
		validEnv({ TURNSTILE_EXPECTED_ACTION: 'other' }),
		validEnv({ TURNSTILE_EXPECTED_ACTION: undefined }),
		validEnv({ TURNSTILE_EXPECTED_HOSTNAME: 'example.com' }),
		validEnv({ TURNSTILE_EXPECTED_HOSTNAME: undefined }),
	]) {
		assert.deepEqual(inspectTurnstileProtection(invalid), { mode: 'invalid' });
	}
	assert.equal(inspectTurnstileProtection(validEnv({ TURNSTILE_EXPECTED_HOSTNAME: 'localhost' })).mode, 'test');
});

test('token header parser accepts one bounded token and rejects malformed, combined and overlong values', () => {
	assert.deepEqual(parseTurnstileTokenHeader(FAKE_TOKEN), { ok: true, token: FAKE_TOKEN });
	assert.deepEqual(parseTurnstileTokenHeader('a'.repeat(TURNSTILE_MAX_TOKEN_LENGTH)), {
		ok: true,
		token: 'a'.repeat(TURNSTILE_MAX_TOKEN_LENGTH),
	});
	for (const value of [
		null,
		'',
		' ',
		` ${FAKE_TOKEN}`,
		`${FAKE_TOKEN} `,
		`${FAKE_TOKEN},${FAKE_TOKEN}`,
		`${FAKE_TOKEN} ${FAKE_TOKEN}`,
		'bad\ttoken',
		'bad\ntoken',
		'bad\u0000token',
		'a'.repeat(TURNSTILE_MAX_TOKEN_LENGTH + 1),
	]) {
		assert.deepEqual(parseTurnstileTokenHeader(value), { ok: false }, String(value).slice(0, 40));
	}
});

test('Siteverify test-mode success sends only secret and response with bounded, non-redirecting fetch', async () => {
	const calls = [];
	const response = await verifyTurnstileToken({
		token: FAKE_TOKEN,
		secret: TEST_SECRET,
		mode: 'test',
		expectedAction: TURNSTILE_ACTION,
		expectedHostname: '127.0.0.1',
		fetchImpl: async (url, init) => {
			calls.push({ url, init });
			return jsonResponse({
				success: true,
				challenge_ts: '2026-12-26T00:00:00Z',
				hostname: 'example.com',
				'error-codes': [],
			});
		},
	});
	assert.deepEqual(response, { ok: true });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, TURNSTILE_SITEVERIFY_URL);
	assert.equal(calls[0].init.method, 'POST');
	assert.equal(calls[0].init.redirect, 'manual');
	assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
	assert.ok(calls[0].init.signal);
	const body = new URLSearchParams(calls[0].init.body);
	assert.deepEqual([...body.keys()].sort(), ['response', 'secret']);
	assert.equal(body.get('secret'), TEST_SECRET);
	assert.equal(body.get('response'), FAKE_TOKEN);
	assert.equal(body.has('remoteip'), false);
});

test('test-mode dummy path does not assume hostname or action echoes, while production-shaped validation does', async () => {
	const base = {
		token: FAKE_TOKEN,
		secret: TEST_SECRET,
		expectedAction: TURNSTILE_ACTION,
		expectedHostname: 'audio.example.test',
		fetchImpl: async () => jsonResponse({ success: true, hostname: 'example.com' }),
	};
	assert.deepEqual(await verifyTurnstileToken({ ...base, mode: 'test', expectedHostname: '127.0.0.1' }), { ok: true });

	const productionSecret = 'synthetic-production-secret';
	const productionFetch = (payload) => async () => jsonResponse(payload);
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			secret: productionSecret,
			mode: 'production',
			fetchImpl: productionFetch({
				success: true,
				hostname: 'audio.example.test',
				action: TURNSTILE_ACTION,
				'error-codes': [],
			}),
		}),
		{ ok: true },
	);
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			secret: productionSecret,
			mode: 'production',
			fetchImpl: productionFetch({
				success: true,
				hostname: 'audio.example.test',
				action: 'other_action',
				'error-codes': [],
			}),
		}),
		{ ok: false, status: 403, code: 'verification_failed' },
	);
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			secret: productionSecret,
			mode: 'production',
			fetchImpl: productionFetch({
				success: true,
				hostname: 'evil.example',
				action: TURNSTILE_ACTION,
				'error-codes': [],
			}),
		}),
		{ ok: false, status: 403, code: 'verification_failed' },
	);
	assert.deepEqual(
		await verifyTurnstileToken({ ...base, mode: 'production', fetchImpl: base.fetchImpl }),
		{ ok: false, status: 503, code: 'verification_unavailable' },
	);
	assert.deepEqual(
		await verifyTurnstileToken({ ...base, mode: 'test', secret: productionSecret }),
		{ ok: false, status: 503, code: 'verification_unavailable' },
	);
});

test('Siteverify failures, duplicate/expired tokens, malformed responses, redirects and dependency errors fail closed', async () => {
	const base = {
		token: FAKE_TOKEN,
		secret: TEST_SECRET,
		mode: 'test',
		expectedAction: TURNSTILE_ACTION,
		expectedHostname: '127.0.0.1',
	};
	const cases = [
		[{ success: false, 'error-codes': ['invalid-input-response'] }, 403, 'verification_failed'],
		[{ success: false, 'error-codes': ['timeout-or-duplicate'] }, 403, 'verification_failed'],
		[{ success: 'true' }, 503, 'verification_unavailable'],
		[{ success: 1 }, 503, 'verification_unavailable'],
		[{}, 503, 'verification_unavailable'],
		[[], 503, 'verification_unavailable'],
		[{ success: true, extra: 'x'.repeat(17_000) }, 503, 'verification_unavailable'],
	];
	for (const [payload, status, code] of cases) {
		assert.deepEqual(
			await verifyTurnstileToken({ ...base, fetchImpl: async () => jsonResponse(payload) }),
			{ ok: false, status, code },
		);
	}
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			fetchImpl: async () => jsonResponse({ success: true }, 302, { redirected: true }),
		}),
		{ ok: false, status: 503, code: 'verification_unavailable' },
	);
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			fetchImpl: async () => jsonResponse({ success: true }, 500),
		}),
		{ ok: false, status: 503, code: 'verification_unavailable' },
	);
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			fetchImpl: async () => jsonResponse({ success: true }, 200, { url: 'https://example.com/siteverify' }),
		}),
		{ ok: false, status: 503, code: 'verification_unavailable' },
	);
	const malformed = new Response('not json', { status: 200, headers: { 'Content-Type': 'application/json' } });
	assert.deepEqual(await verifyTurnstileToken({ ...base, fetchImpl: async () => malformed }), {
		ok: false,
		status: 503,
		code: 'verification_unavailable',
	});
	assert.deepEqual(
		await verifyTurnstileToken({
			...base,
			fetchImpl: async () => {
				throw new Error('network down');
			},
		}),
		{ ok: false, status: 503, code: 'verification_unavailable' },
	);
	assert.deepEqual(await verifyTurnstileToken({ ...base, fetchImpl: null }), {
		ok: false,
		status: 503,
		code: 'verification_unavailable',
	});
	assert.deepEqual(await verifyTurnstileToken({ ...base, token: 'bad,token' }), {
		ok: false,
		status: 400,
		code: 'verification_token_invalid',
	});
	let timeoutCalls = 0;
	const started = Date.now();
	const timedOut = await verifyTurnstileToken({
		...base,
		timeoutMs: 30,
		fetchImpl: (_url, init) => {
			timeoutCalls += 1;
			return new Promise((_resolve, reject) => {
				init.signal.addEventListener('abort', () => {
					reject(new DOMException('Aborted', 'AbortError'));
				});
			});
		},
	});
	assert.deepEqual(timedOut, { ok: false, status: 503, code: 'verification_unavailable' });
	assert.equal(timeoutCalls, 1);
	assert.ok(Date.now() - started < 500);
});

test('onRequest invalid bodies never call Siteverify or the limiter', async () => {
	const { env, limiter } = withLimiter();
	let fetchCalls = 0;
	await withGlobalFetch(async () => { fetchCalls += 1; return jsonResponse({ success: true }); }, async () => {
		const cases = [
			[{ method: 'GET', headers: { 'X-Turnstile-Token': FAKE_TOKEN } }, 405],
			[{ headers: { Origin: 'http://evil.example', 'X-Turnstile-Token': FAKE_TOKEN } }, 403],
			[{ headers: { 'Content-Type': 'text/plain', 'X-Turnstile-Token': FAKE_TOKEN } }, 415],
			[{ body: '{"mode":', headers: { 'X-Turnstile-Token': FAKE_TOKEN } }, 400],
			[{ body: '{"mode":"mock","extra":1}', headers: { 'X-Turnstile-Token': FAKE_TOKEN } }, 400],
			[{ body: `${'x'.repeat(1025)}`, headers: { 'X-Turnstile-Token': FAKE_TOKEN } }, 413],
		];
		for (const [options, status] of cases) {
			const response = await onRequest({ request: makeRequest(options), env });
			assert.equal(response.status, status);
			assert.equal((await response.json()).success, undefined);
		}
	});
	assert.equal(fetchCalls, 0);
	assert.equal(limiter.admitCalls, 0);
	assert.equal(limiter.recordCalls, 0);
});

test('onRequest protected mode fails closed on invalid configuration and missing limiter before token checks', async () => {
	let fetchCalls = 0;
	await withGlobalFetch(async () => { fetchCalls += 1; return jsonResponse({ success: true }); }, async () => {
		const invalidEnvs = [
			{ ...validEnv({ TURNSTILE_PROTECTED: '0' }), USAGE: withLimiter().env.USAGE },
			{ ...validEnv({ TURNSTILE_TEST_MODE: undefined }), USAGE: withLimiter().env.USAGE },
			{ ...validEnv({ TURNSTILE_SECRET: 'production-secret' }), USAGE: withLimiter().env.USAGE },
			{ ...validEnv({ TURNSTILE_EXPECTED_ACTION: 'other' }), USAGE: withLimiter().env.USAGE },
			{ ...validEnv({ TURNSTILE_EXPECTED_HOSTNAME: 'example.com' }), USAGE: withLimiter().env.USAGE },
			{ ...validEnv({ LIMIT_MOCK_ADMISSIONS: '0' }), USAGE: withLimiter().env.USAGE },
		];
		for (const env of invalidEnvs) {
			const response = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env });
			assert.equal(response.status, 503);
			const body = await response.json();
			assert.equal(body.error, 'verification_unavailable');
			assert.equal(response.headers.get('cache-control'), 'no-store');
		}
		const noLimiter = { ...validEnv() };
		const noLimiterResponse = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env: noLimiter });
		assert.equal(noLimiterResponse.status, 503);
		assert.equal((await noLimiterResponse.json()).error, 'usage_unavailable');
	});
	assert.equal(fetchCalls, 0);
});

test('onRequest rejects missing and malformed token headers with 400 before external verification or admission', async () => {
	const { env, limiter } = withLimiter();
	let fetchCalls = 0;
	await withGlobalFetch(async () => { fetchCalls += 1; return jsonResponse({ success: true }); }, async () => {
		for (const value of [
			undefined,
			'',
			`${FAKE_TOKEN},${FAKE_TOKEN}`,
			`${FAKE_TOKEN} ${FAKE_TOKEN}`,
			'a'.repeat(TURNSTILE_MAX_TOKEN_LENGTH + 1),
		]) {
			const headers = value === undefined ? {} : { 'X-Turnstile-Token': value };
			const response = await onRequest({ request: makeRequest({ headers }), env });
			assert.equal(response.status, 400);
			assert.deepEqual(await response.json(), { error: 'verification_token_invalid' });
			assert.equal(response.headers.get('cache-control'), 'no-store');
			assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
		}
	});
	assert.equal(fetchCalls, 0);
	assert.equal(limiter.admitCalls, 0);
	assert.equal(limiter.recordCalls, 0);
});

test('onRequest failed, timed-out and malformed verification responses admit zero', async () => {
	const failureCases = [
		{
			label: 'failed',
			fetchImpl: async () => jsonResponse({ success: false, 'error-codes': ['invalid-input-response'] }),
			status: 403,
			code: 'verification_failed',
		},
		{
			label: 'duplicate',
			fetchImpl: async () => jsonResponse({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
			status: 403,
			code: 'verification_failed',
		},
		{
			label: 'simulated timeout rejection',
			fetchImpl: async () => {
				throw new DOMException('Aborted', 'AbortError');
			},
			status: 503,
			code: 'verification_unavailable',
		},
		{
			label: 'malformed upstream',
			fetchImpl: async () => new Response('not-json', { status: 200 }),
			status: 503,
			code: 'verification_unavailable',
		},
	];
	for (const testCase of failureCases) {
		const { env, limiter } = withLimiter();
		let fetchCalls = 0;
		await withGlobalFetch(async (...args) => { fetchCalls += 1; return testCase.fetchImpl(...args); }, async () => {
			const response = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env });
			assert.equal(response.status, testCase.status, testCase.label);
			assert.deepEqual(await response.json(), { error: testCase.code });
			assert.equal(response.headers.get('cache-control'), 'no-store');
		});
		assert.equal(fetchCalls, 1, testCase.label);
		assert.equal(limiter.admitCalls, 0, testCase.label);
		assert.equal(limiter.recordCalls, 0, testCase.label);
	}
	const { env, limiter } = withLimiter();
	const originalFetch = globalThis.fetch;
	try {
		globalThis.fetch = undefined;
		const response = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env });
		assert.equal(response.status, 503);
		assert.deepEqual(await response.json(), { error: 'verification_unavailable' });
		assert.equal(limiter.admitCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('onRequest success verifies once, admits once, preserves fixture and never increments Phase 3C.1 counter', async () => {
	const { env, limiter } = withLimiter();
	const calls = [];
	await withGlobalFetch(async (url, init) => {
		calls.push({ url, init });
		return jsonResponse({ success: true, hostname: 'example.com', 'error-codes': [] });
	}, async () => {
		const response = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.deepEqual(await response.json(), EXPECTED_FIXTURE);
	});
	assert.equal(calls.length, 1);
	assert.equal(limiter.admitCalls, 1);
	assert.deepEqual(limiter.clients, ['local-demo']);
	assert.equal(limiter.recordCalls, 0);
	const body = new URLSearchParams(calls[0].init.body);
	assert.deepEqual([...body.keys()].sort(), ['response', 'secret']);
});

test('onRequest preserves limiter 429 after successful verification and still counts one admission', async () => {
	const limiterFixture = makeLimiterFixture({ allowed: false, reason: 'client_minute', retryAfter: 42 });
	const { env, limiter } = withLimiter({}, limiterFixture);
	let fetchCalls = 0;
	await withGlobalFetch(async () => { fetchCalls += 1; return jsonResponse({ success: true }); }, async () => {
		const response = await onRequest({ request: makeRequest({ headers: { 'X-Turnstile-Token': FAKE_TOKEN } }), env });
		assert.equal(response.status, 429);
		assert.equal(response.headers.get('retry-after'), '42');
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
		assert.deepEqual(await response.json(), { error: 'client_minute' });
	});
	assert.equal(fetchCalls, 1);
	assert.equal(limiter.admitCalls, 1);
	assert.equal(limiter.recordCalls, 0);
});

test('unprotected ordinary mode remains independent of Turnstile token header', async () => {
	let fetchCalls = 0;
	await withGlobalFetch(async () => { fetchCalls += 1; return jsonResponse({ success: true }); }, async () => {
		const response = await onRequest({ request: makeRequest(), env: {} });
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), EXPECTED_FIXTURE);
	});
	assert.equal(fetchCalls, 0);
});

test('startup guard parses env files and validates matching UI/server config without exposing secrets', () => {
	const parsed = parseEnvFile(`# comment\nTURNSTILE_PROTECTED=1\nQUOTED="value-with-equals=1"\nEMPTY=\n`);
	assert.equal(parsed.TURNSTILE_PROTECTED, '1');
	assert.equal(parsed.QUOTED, 'value-with-equals=1');
	assert.equal(parsed.EMPTY, '');

	const validEnvObject = validEnv();
	const envResult = validateTurnstileEnv(validEnvObject);
	assert.equal(envResult.ok, true);
	assert.deepEqual(envResult.errors, []);
	for (const invalid of [
		validEnv({ TURNSTILE_PROTECTED: undefined }),
		validEnv({ TURNSTILE_TEST_MODE: '0' }),
		validEnv({ LIMIT_MOCK_ADMISSIONS: '0' }),
		validEnv({ TURNSTILE_EXPECTED_ACTION: 'other' }),
		validEnv({ TURNSTILE_EXPECTED_HOSTNAME: 'example.com' }),
		validEnv({ TURNSTILE_SECRET: 'not-the-local-test-secret' }),
	]) {
		const result = validateTurnstileEnv(invalid);
		assert.equal(result.ok, false);
		assert.equal(result.errors.join(' ').includes(invalid.TURNSTILE_SECRET ?? '__no_secret__'), false);
	}

	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnstile-guard-'));
	const routeFiles = [
		'index.html',
		'about/index.html',
		'contact/index.html',
		'methodology/index.html',
		'privacy/index.html',
		'terms/index.html',
		'guides/translate-spanish-voicemail/index.html',
		'guides/translate-spanish-voice-messages/index.html',
	];
	for (const routeFile of routeFiles) {
		const filePath = path.join(tempDir, routeFile);
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, '<!doctype html><meta name="robots" content="noindex, nofollow">');
	}
	const validHtml = `<!doctype html><section data-turnstile-sitekey="${TURNSTILE_TEST_SITEKEY}" data-turnstile-action="${TURNSTILE_ACTION}" id="translation-demo"><p id="translation-demo-turnstile-note"></p><div id="turnstile-widget"></div></section>`;
	fs.writeFileSync(path.join(tempDir, 'index.html'), validHtml);
	let buildResult = validateTurnstileBuild(tempDir, validEnvObject);
	assert.equal(buildResult.ok, true);
	assert.deepEqual(buildResult.errors, []);

	fs.writeFileSync(path.join(tempDir, 'index.html'), '<!doctype html><section>plain limited build</section>');
	buildResult = validateTurnstileBuild(tempDir, validEnvObject);
	assert.equal(buildResult.ok, false);
	assert.ok(buildResult.errors.some((line) => line.includes('Turnstile')));

	fs.writeFileSync(path.join(tempDir, 'index.html'), `${validHtml}<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"></script>`);
	buildResult = validateTurnstileBuild(tempDir, validEnvObject);
	assert.equal(buildResult.ok, false);
	assert.ok(buildResult.errors.some((line) => line.includes('must not load')));

	fs.writeFileSync(path.join(tempDir, 'index.html'), validHtml);
	fs.writeFileSync(path.join(tempDir, 'leak.js'), `const leaked = ${JSON.stringify(validEnvObject.TURNSTILE_SECRET)};`);
	buildResult = validateTurnstileBuild(tempDir, validEnvObject);
	assert.equal(buildResult.ok, false);
	assert.ok(buildResult.errors.some((line) => line.includes('secret')));
	assert.equal(buildResult.errors.join(' ').includes(validEnvObject.TURNSTILE_SECRET), false);
	fs.rmSync(tempDir, { recursive: true, force: true });
});
