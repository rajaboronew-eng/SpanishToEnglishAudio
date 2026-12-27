import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	CANONICAL_WAV_HEADER_BYTES,
	CANONICAL_WAV_MAX_BYTES,
	CANONICAL_WAV_MAX_FRAMES,
	CANONICAL_WAV_SAMPLE_RATE,
	buildCanonicalWavHeader,
	encodeCanonicalWav,
	reservedSecondsForFrames,
} from '../src/shared/canonicalWav.ts';
import {
	readBoundedAudioStream,
	validateCanonicalPcmWav,
} from '../src/shared/serverAudioValidation.ts';
import { TURNSTILE_AUDIO_ACTION, TURNSTILE_SITEVERIFY_URL } from '../src/shared/turnstileConstants.ts';
import {
	DEFAULT_LIVE_AUDIO_DISPATCH_CAP,
	LIVE_AUDIO_ADMISSION_POLICY,
	LIVE_AUDIO_LIVE_PROFILE,
	LIVE_AUDIO_OBJECT_NAME,
	LIVE_AUDIO_PROVIDER_POLICY,
	LIVE_AUDIO_TEST_OBJECT_NAME,
	LIVE_AUDIO_TEST_PROFILE,
	inspectLiveAudioEnv,
	isAllowedLiveAudioProfileHost,
	normalizeDispatchCap,
} from '../workers/limited/src/liveAudioPolicy.ts';
import {
	createLiveAudioGuard,
	isLiveAudioDenialReason,
} from '../workers/limited/src/liveAudioGuard.ts';
import { createLimiterCore } from '../workers/limited/src/limiter.ts';
import { createProviderCircuit } from '../workers/limited/src/providerCircuit.ts';
import {
	GROQ_TRANSLATION_URL,
	LIVE_AUDIO_PROVIDER_MODEL,
	LIVE_AUDIO_SYNTHETIC_TEST_TEXT,
	createLiveAudioAdapter,
	createSyntheticLiveAudioAdapter,
} from '../workers/limited/src/liveAudioAdapter.ts';
import { onRequest } from '../functions/api/translate-audio.ts';

const TEST_SECRET = `1x${'0'.repeat(31)}AA`;
const FAKE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const EXPECTED_HOST = '127.0.0.1:8799';
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const TEST_NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const FAKE_GROQ_KEY = 'gsk_fake_local_test_key_not_real_00000000';
const results = { checks: [], failures: [], sections: [] };
let currentSection = '';

function check(name, pass, detail) {
	const ok = Boolean(pass);
	const entry = { section: currentSection, name, pass: ok };
	if (detail !== undefined) entry.detail = detail;
	results.checks.push(entry);
	if (!ok) results.failures.push(entry);
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
}

function section(name) {
	currentSection = name;
	results.sections.push(name);
}

function createNodeStore(db) {
	return {
		sql: {
			exec(query, ...params) {
				const statement = db.prepare(query);
				if (statement.columns().length) {
					return { toArray: () => statement.all(...params) };
				}
				statement.run(...params);
				return { toArray: () => [] };
			},
		},
		transactionSync(work) {
			db.exec('BEGIN IMMEDIATE');
			try {
				const value = work();
				db.exec('COMMIT');
				return value;
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},
	};
}

function baseEnv(overrides = {}) {
	return {
		LIVE_AUDIO_TEST: '1',
		TURNSTILE_PROTECTED: '1',
		TURNSTILE_TEST_MODE: '1',
		TURNSTILE_SECRET: TEST_SECRET,
		TURNSTILE_EXPECTED_ACTION: TURNSTILE_AUDIO_ACTION,
		TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
		LIVE_AUDIO_EXPECTED_HOST: EXPECTED_HOST,
		LIVE_AUDIO_EMERGENCY_STOP: '0',
		...overrides,
	};
}

function liveEnv(overrides = {}) {
	const env = baseEnv({
		LIVE_AUDIO_ENABLED: '1',
		GROQ_API_KEY: FAKE_GROQ_KEY,
		LIVE_AUDIO_FREE_PLAN_CONFIRMED: '1',
		...overrides,
	});
	delete env.LIVE_AUDIO_TEST;
	return env;
}

function makeWav(seconds = 0.5, amplitude = 0.25) {
	const frames = Math.round(seconds * CANONICAL_WAV_SAMPLE_RATE);
	const samples = new Float32Array(frames);
	for (let index = 0; index < frames; index += 1) {
		samples[index] = index % 2 === 0 ? amplitude : -amplitude;
	}
	return encodeCanonicalWav(samples);
}

function mutateWav(bytes, mutate) {
	const copy = bytes.slice();
	mutate(copy, new DataView(copy.buffer));
	return copy;
}

function setUint32(bytes, offset, value) {
	new DataView(bytes.buffer).setUint32(offset, value, true);
}

function createSystem({ profile = 'test', dispatchCap = 1, envOverrides = {}, now = TEST_NOW, liveTransport } = {}) {
	const db = new DatabaseSync(':memory:');
	const store = createNodeStore(db);
	let current = now;
	const clock = () => current;
	const limiter = createLimiterCore(store, LIVE_AUDIO_ADMISSION_POLICY, clock);
	const guard = createLiveAudioGuard(store, { dispatchCap, clock });
	const circuit = createProviderCircuit(store, {
		limiter,
		clock,
		policy: LIVE_AUDIO_PROVIDER_POLICY,
		admissionGuard: {
			beforeAdmissionInTransaction: (at, emergencyStop) => guard.prepareInTransaction(at, emergencyStop),
			afterAdmissionInTransaction: (at) => guard.afterAdmissionInTransaction(at),
			recordDenial: (reason) => {
				try {
					guard.recordDenial(reason);
				} catch {}
			},
		},
	});
	const stub = {
		reserveLiveAudioAttempt(client, options) {
			if (options && typeof options === 'object' && options.dispatchCap !== undefined) {
				guard.setDispatchCap(options.dispatchCap);
			}
			return circuit.reserveAttempt(client, {
				emergencyStop: options?.emergencyStop,
				reservedSeconds: options?.reservedSeconds,
			});
		},
		reportLiveAudioAttempt(report) {
			return circuit.reportAttempt(report);
		},
		recordLiveAudioDenial(reason, cap) {
			if (cap !== undefined) guard.setDispatchCap(cap);
			return guard.recordDenial(reason);
		},
	};
	const usage = {
		idFromName(name) {
			return { name };
		},
		get(id) {
			usage.requestedNames.push(id.name);
			return stub;
		},
		requestedNames: [],
	};
	const env =
		profile === 'live'
			? liveEnv({ LIVE_AUDIO_DISPATCH_CAP: String(dispatchCap), ...envOverrides })
			: baseEnv({ LIVE_AUDIO_DISPATCH_CAP: String(dispatchCap), ...envOverrides });
	env.USAGE = usage;
	return {
		db,
		store,
		limiter,
		guard,
		circuit,
		stub,
		usage,
		env,
		profile,
		dispatchCap,
		liveTransport,
		get now() {
			return current;
		},
		at(value) {
			current = value;
		},
		rows(query, params = []) {
			return db.prepare(query).all(...params);
		},
		close() {
			db.close();
		},
	};
}

function requestInit(overrides = {}) {
	const headers = new Headers({
		Host: EXPECTED_HOST,
		Origin: `http://${EXPECTED_HOST}`,
		'Content-Type': 'audio/wav',
		'X-Turnstile-Token': FAKE_TOKEN,
		Accept: 'application/json',
		...overrides.headers,
	});
	for (const [name, value] of Object.entries(overrides.headers ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
	const method = overrides.method ?? 'POST';
	const init = {
		method,
		headers,
	};
	if (overrides.body !== undefined) {
		init.body = overrides.body;
		if (overrides.body instanceof ReadableStream) init.duplex = 'half';
	}
	return init;
}

async function callRoute(system, { requestOverrides = {}, turnstileFetch, liveTransport } = {}) {
	const request = new Request(`http://${EXPECTED_HOST}/api/translate-audio`, requestInit(requestOverrides));
	return onRequest({
		request,
		env: system?.env,
		liveAudioTransport: liveTransport ?? system?.liveTransport,
		liveAudioTurnstileFetch: turnstileFetch ?? null,
		liveAudioClock: () => system?.now ?? TEST_NOW,
	});
}

function successfulTurnstile(counter) {
	return async (url, init) => {
		counter.calls += 1;
		counter.lastUrl = url;
		counter.lastBody = init?.body;
		return new Response(JSON.stringify({ success: true }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	};
}

async function readJson(response) {
	const text = await response.text();
	try {
		return JSON.parse(text);
	} catch {
		return { raw: text };
	}
}

function admissionCount(system) {
	return system.rows('SELECT COUNT(*) AS count FROM demo_admissions')[0].count;
}

function liveAttemptRows(system) {
	return system.rows('SELECT at_ms, kind, generation, outcome, reported_at_ms FROM provider_attempts ORDER BY rowid ASC');
}

function liveAdmissionRows(system) {
	return system.rows('SELECT client, at_ms, reserved_seconds FROM demo_admissions ORDER BY rowid ASC');
}

function testCanonicalWav() {
	section('canonical WAV encoding and validation');
	const wav = makeWav(0.5);
	check('canonical encoder uses exact 44-byte header', wav.byteLength === 44 + 16000);
	check('canonical header carries RIFF/WAVE/fmt/data', new TextDecoder().decode(wav.slice(0, 4)) === 'RIFF');
	const validated = validateCanonicalPcmWav(wav);
	check('valid canonical WAV passes', validated.ok && validated.audio.frameCount === 8000 && validated.audio.durationSeconds === 0.5 && validated.audio.reservedSeconds === 10, validated);
	check('10-second reservation floor', reservedSecondsForFrames(8000) === 10 && reservedSecondsForFrames(160000) === 10);
	check('11-second reservation rounds up', reservedSecondsForFrames(160001) === 11);
	check('minute reservation for 60 seconds', reservedSecondsForFrames(960000) === 60);

	const maxWav = makeWav(60);
	check('exact 60-second canonical WAV is max size', maxWav.byteLength === CANONICAL_WAV_MAX_BYTES);
	const maxResult = validateCanonicalPcmWav(maxWav);
	check('exact 60-second canonical WAV passes', maxResult.ok && maxResult.audio.frameCount === CANONICAL_WAV_MAX_FRAMES && maxResult.audio.reservedSeconds === 60, maxResult);

	check('empty audio rejected', validateCanonicalPcmWav(new Uint8Array()).code === 'empty');
	check('short header rejected', validateCanonicalPcmWav(wav.slice(0, 43)).code === 'invalid_header');
	check('bad RIFF tag rejected', validateCanonicalPcmWav(mutateWav(wav, (b) => { b[0] = 0; })).code === 'invalid_header');
	check('bad RIFF size rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint32(4, wav.byteLength - 9, true))).code === 'invalid_header');
	check('non-PCM format rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint16(20, 3, true))).code === 'invalid_format');
	check('stereo rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint16(22, 2, true))).code === 'invalid_channels');
	check('non-16k sample rate rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint32(24, 44100, true))).code === 'invalid_sample_rate');
	check('wrong byte rate rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint32(28, 16000, true))).code === 'invalid_byte_rate');
	check('wrong block align rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint16(32, 1, true))).code === 'invalid_block_align');
	check('8-bit rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => v.setUint16(34, 8, true))).code === 'invalid_sample_width');
	check('extra fmt chunk rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => { v.setUint32(16, 18, true); })).code === 'invalid_layout');
	check('RIFF size trailing mismatch rejected', validateCanonicalPcmWav(mutateWav(wav, (b, v) => { v.setUint32(4, wav.byteLength - 4, true); })).code === 'invalid_header');
	const trailing = new Uint8Array(wav.byteLength + 8);
	trailing.set(wav);
	trailing.set([0x4a, 0x55, 0x4e, 0x4b, 0, 0, 0, 0], wav.byteLength);
	setUint32(trailing, 4, trailing.byteLength - 8);
	check('RIFF with trailing JUNK chunk rejected', validateCanonicalPcmWav(trailing).code === 'invalid_data_size');
	const zeroData = mutateWav(wav.slice(0, 44), (b, v) => {
		v.setUint32(4, 36, true);
		v.setUint32(40, 0, true);
	});
	check('zero frames rejected', validateCanonicalPcmWav(zeroData).code === 'invalid_data_size');
	const oddData = new Uint8Array(45);
	oddData.set(wav.slice(0, 44));
	setUint32(oddData, 4, 37);
	setUint32(oddData, 40, 1);
	check('unaligned data rejected', validateCanonicalPcmWav(oddData).code === 'unaligned_frames');
	const tooLong = new Uint8Array(CANONICAL_WAV_MAX_BYTES + 2);
	tooLong.set(buildCanonicalWavHeader(CANONICAL_WAV_MAX_FRAMES), 0);
	setUint32(tooLong, 4, tooLong.byteLength - 8);
	setUint32(tooLong, 40, tooLong.byteLength - CANONICAL_WAV_HEADER_BYTES);
	check('over-60-second body rejected as too_large', validateCanonicalPcmWav(tooLong).code === 'too_large');
	check('encode rejects > max frames', (() => { try { encodeCanonicalWav(new Float32Array(CANONICAL_WAV_MAX_FRAMES + 1)); return false; } catch { return true; } })());
	check('header builder rejects zero frames', (() => { try { buildCanonicalWavHeader(0); return false; } catch { return true; } })());
	check('header builder rejects > max frames', (() => { try { buildCanonicalWavHeader(CANONICAL_WAV_MAX_FRAMES + 1); return false; } catch { return true; } })());
}

async function testBoundedStream() {
	section('bounded stream reading');
	const exact = new Uint8Array(10).fill(7);
	const ok = await readBoundedAudioStream(new Blob([exact]).stream(), 10);
	check('exact maximum body is accepted', ok.ok && ok.bytes.byteLength === 10 && ok.bytes[9] === 7);
	const tooLarge = await readBoundedAudioStream(new Blob([new Uint8Array(11)]).stream(), 10);
	check('one byte above maximum is rejected', !tooLarge.ok && tooLarge.code === 'too_large');
	const chunks = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(6));
			controller.enqueue(new Uint8Array(6));
			controller.close();
		},
	});
	const multi = await readBoundedAudioStream(chunks, 10);
	check('chunked stream over maximum is rejected', !multi.ok && multi.code === 'too_large');
	const broken = new ReadableStream({
		pull() {
			throw new Error('boom');
		},
	});
	const errored = await readBoundedAudioStream(broken, 10);
	check('stream error maps to stream_error', !errored.ok && errored.code === 'stream_error');
	const nullStream = await readBoundedAudioStream(null, 10);
	check('null stream reads empty bytes', nullStream.ok && nullStream.bytes.byteLength === 0);
}

function testEnvPolicy() {
	section('live audio env inspection');
	check('empty env is off', inspectLiveAudioEnv({}).mode === 'off');
	check('unrelated env is off', inspectLiveAudioEnv({ PATH: 'x' }).mode === 'off');
	check('partial live key without selector is invalid', inspectLiveAudioEnv({ LIVE_AUDIO_DISPATCH_CAP: '1' }).mode === 'invalid');
	check('Groq key without selector is invalid', inspectLiveAudioEnv({ GROQ_API_KEY: FAKE_GROQ_KEY }).mode === 'invalid');

	const test = inspectLiveAudioEnv(baseEnv());
	check('valid synthetic test env selects test profile', test.mode === 'test' && test.config.profileMode === 'test', test);
	check('test profile has default dispatch cap 1', test.mode === 'test' && test.config.dispatchCap === DEFAULT_LIVE_AUDIO_DISPATCH_CAP);
	check('test profile never carries an API key', test.mode === 'test' && test.config.apiKey === undefined);
	check('test profile uses audio Turnstile action', test.mode === 'test' && test.config.expectedAction === TURNSTILE_AUDIO_ACTION);
	check('configured cap 7 is accepted', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_DISPATCH_CAP: '7' })).mode === 'test' && inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_DISPATCH_CAP: '7' })).config.dispatchCap === 7);
	check('cap 0 is invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_DISPATCH_CAP: '0' })).mode === 'invalid');
	check('cap 1001 is invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_DISPATCH_CAP: '1001' })).mode === 'invalid');
	check('nonnumeric cap invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_DISPATCH_CAP: '1.5' })).mode === 'invalid');
	check('dispatch cap normalizer handles undefined', normalizeDispatchCap(undefined) === 1);
	check('test profile rejects Groq key', inspectLiveAudioEnv(baseEnv({ GROQ_API_KEY: FAKE_GROQ_KEY })).mode === 'invalid');
	check('test profile rejects free-plan flag', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_FREE_PLAN_CONFIRMED: '1' })).mode === 'invalid');
	check('both selectors invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_ENABLED: '1' })).mode === 'invalid');
	check('selector value 0 invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_TEST: '0' })).mode === 'invalid');
	check('missing selector value invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_TEST: undefined })).mode === 'invalid');
	check('missing protected flag invalid', inspectLiveAudioEnv(baseEnv({ TURNSTILE_PROTECTED: undefined })).mode === 'invalid');
	check('missing test mode flag invalid', inspectLiveAudioEnv(baseEnv({ TURNSTILE_TEST_MODE: '0' })).mode === 'invalid');
	check('non-test Turnstile secret invalid', inspectLiveAudioEnv(baseEnv({ TURNSTILE_SECRET: 'production-looking-secret' })).mode === 'invalid');
	check('wrong expected Turnstile action invalid', inspectLiveAudioEnv(baseEnv({ TURNSTILE_EXPECTED_ACTION: 'translation_demo' })).mode === 'invalid');
	check('public expected hostname invalid', inspectLiveAudioEnv(baseEnv({ TURNSTILE_EXPECTED_HOSTNAME: 'example.com' })).mode === 'invalid');
	check('public expected host invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EXPECTED_HOST: 'example.com:8799' })).mode === 'invalid');
	check('expected host without port invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EXPECTED_HOST: '127.0.0.1' })).mode === 'invalid');
	check('expected host port overflow invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EXPECTED_HOST: '127.0.0.1:70000' })).mode === 'invalid');
	check('emergency stop missing invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EMERGENCY_STOP: undefined })).mode === 'invalid');
	check('emergency stop explicit 1 valid and true', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EMERGENCY_STOP: '1' })).mode === 'test' && inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EMERGENCY_STOP: '1' })).config.emergencyStop === true);
	check('emergency stop 2 invalid', inspectLiveAudioEnv(baseEnv({ LIVE_AUDIO_EMERGENCY_STOP: '2' })).mode === 'invalid');

	const live = inspectLiveAudioEnv(liveEnv());
	check('valid live env selects live profile', live.mode === 'live' && live.config.profileMode === 'live' && live.config.apiKey === FAKE_GROQ_KEY, live);
	check('live profile missing key invalid', inspectLiveAudioEnv(liveEnv({ GROQ_API_KEY: undefined })).mode === 'invalid');
	check('live profile short key invalid', inspectLiveAudioEnv(liveEnv({ GROQ_API_KEY: 'short' })).mode === 'invalid');
	check('live profile key with whitespace invalid', inspectLiveAudioEnv(liveEnv({ GROQ_API_KEY: `${FAKE_GROQ_KEY} ` })).mode === 'invalid');
	check('live profile missing free-plan confirmation invalid', inspectLiveAudioEnv(liveEnv({ LIVE_AUDIO_FREE_PLAN_CONFIRMED: undefined })).mode === 'invalid');
	check('live profile free-plan flag must be 1', inspectLiveAudioEnv(liveEnv({ LIVE_AUDIO_FREE_PLAN_CONFIRMED: 'true' })).mode === 'invalid');

	check('host matcher requires exact host and URL host', isAllowedLiveAudioProfileHost(EXPECTED_HOST, EXPECTED_HOST, EXPECTED_HOST));
	check('host matcher normalizes host header case', isAllowedLiveAudioProfileHost('localhost:8799', 'LOCALHOST:8799', 'localhost:8799'));
	check('host matcher rejects wrong port', !isAllowedLiveAudioProfileHost(EXPECTED_HOST, '127.0.0.1:8800', EXPECTED_HOST));
	check('host matcher rejects missing header', !isAllowedLiveAudioProfileHost(EXPECTED_HOST, null, EXPECTED_HOST));
	check('host matcher rejects URL mismatch', !isAllowedLiveAudioProfileHost(EXPECTED_HOST, EXPECTED_HOST, 'localhost:8799'));
}

function testGuard() {
	section('live audio guard');
	const db = new DatabaseSync(':memory:');
	const store = createNodeStore(db);
	let now = TEST_NOW;
	const guard = createLiveAudioGuard(store, { dispatchCap: 1, clock: () => now });
	check('fresh guard reports zero dispatch', guard.report().dispatchCount === 0 && guard.report().dispatchCap === 1);
	check('fresh guard allows dispatch', guard.prepareInTransaction(now, false) === 'allowed');
	check('emergency stop denies before cap', guard.prepareInTransaction(now, true) === 'emergency_stop');
	check('invalid emergency flag throws', (() => { try { guard.prepareInTransaction(now, 'false'); return false; } catch { return true; } })());
	guard.afterAdmissionInTransaction(now);
	check('admission increments dispatch count', guard.report().dispatchCount === 1);
	check('cap reached after one dispatch', guard.prepareInTransaction(now, false) === 'dispatch_cap_reached');
	check('raising cap allows further dispatch', (() => { guard.setDispatchCap(2); return guard.prepareInTransaction(now, false) === 'allowed'; })());
	guard.afterAdmissionInTransaction(now);
	check('second dispatch increments to two', guard.report().dispatchCount === 2);
	check('raising cap cannot be zero', (() => { try { guard.setDispatchCap(0); return false; } catch { return true; } })());

	const day1 = guard.recordDenial('verification_failed');
	check('denial counter records first reason', day1.count === 1 && day1.reason === 'verification_failed');
	const day1Again = guard.recordDenial('verification_failed');
	check('same-day denial increments', day1Again.count === 2);
	now += DAY;
	const day2 = guard.recordDenial('verification_failed');
	check('new UTC day resets denial counter', day2.count === 1 && day2.utcDay !== day1.utcDay);
	const dispatchDenial = guard.recordDenial('dispatch_cap_reached');
	check('dispatch cap denial is tracked separately', dispatchDenial.count === 1);
	check('invalid denial reason throws', (() => { try { guard.recordDenial('not-a-reason'); return false; } catch { return true; } })());
	check('allowed denial reason predicate works', isLiveAudioDenialReason('client_minute') && !isLiveAudioDenialReason('provider_throttled'));

	const restarted = createLiveAudioGuard(createNodeStore(db), { dispatchCap: 1, clock: () => now });
	check('dispatch count persists across restart', restarted.report().dispatchCount === 2 && restarted.report().dispatchCap === 1);
	check('persisted count denies when restarted with lower cap', restarted.prepareInTransaction(now, false) === 'dispatch_cap_reached');
	db.close();
}

function testIntegration() {
	section('live audio guard + provider circuit integration');
	const system = createSystem({ dispatchCap: 2 });
	try {
		const first = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		check('first admission under cap succeeds', first.status === 'admitted', first);
		check('admission stores exact 10-second reservation', liveAdmissionRows(system)[0]?.reserved_seconds === 10);
		check('admission increments persisted dispatch count', system.guard.report().dispatchCount === 1);
		const second = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 60 });
		check('second admission allowed at cap 2', second.status === 'admitted', second);
		check('second reservation stores 60 seconds', liveAdmissionRows(system)[1]?.reserved_seconds === 60);
		const third = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 60 });
		check('third request hits dispatch cap', third.status === 'dispatch_cap_reached', third);
		check('cap denial does not add admission', liveAdmissionRows(system).length === 2);
		check('cap denial recorded in guard', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'dispatch_cap_reached'")[0]?.count === 1);

		system.guard.setDispatchCap(20);
		const emergency = system.circuit.reserveAttempt('local-demo', { emergencyStop: true, reservedSeconds: 10 });
		check('emergency stop denied', emergency.status === 'emergency_stop', emergency);
		check('emergency stop adds no admission', liveAdmissionRows(system).length === 2);
		check('emergency stop denial counted', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'emergency_stop'")[0]?.count === 1);

		system.at(TEST_NOW + MINUTE + 1);
		const minuteA = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		const minuteB = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		const minuteC = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		check('rolling minute admits first two at new window', minuteA.status === 'admitted' && minuteB.status === 'admitted', { minuteA, minuteB });
		check('rolling minute denies third', minuteC.status === 'limited' && minuteC.reason === 'client_minute', minuteC);
		check('minute denial does not add admission', liveAdmissionRows(system).length === 4);
		check('minute denial recorded', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'client_minute'")[0]?.count === 1);

		system.at(TEST_NOW + 2 * MINUTE + 5);
		const fifth = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		check('fifth admission allowed in new rolling minute', fifth.status === 'admitted', fifth);
		system.at(system.now + MINUTE + 1);
		const daily = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		check('daily limit of five enforced', daily.status === 'limited' && daily.reason === 'client_day', daily);
		check('daily denial leaves five admissions', liveAdmissionRows(system).length === 5);
		check(
			'unresolved dispatched clips stay admitted and reserved',
			liveAdmissionRows(system).length === 5 &&
				liveAdmissionRows(system).every((row) => row.reserved_seconds > 0) &&
				liveAdmissionRows(system).reduce((sum, row) => sum + row.reserved_seconds, 0) === 100,
			liveAdmissionRows(system),
		);
		check(
			'unpruned unresolved attempt rows have no outcome',
			liveAttemptRows(system).length > 0 && liveAttemptRows(system).every((row) => row.outcome === null),
		);

		system.at(TEST_NOW + DAY + 1);
		const nextDay = system.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 10 });
		check('new UTC day admits again', nextDay.status === 'admitted', nextDay);
		check(
			'admissions older than 24h are pruned while recent reservations remain',
			liveAdmissionRows(system).length === 4 &&
				liveAdmissionRows(system).reduce((sum, row) => sum + row.reserved_seconds, 0) === 40,
			liveAdmissionRows(system),
		);
		check('remaining unresolved attempt rows stay unresolved', liveAttemptRows(system).every((row) => row.outcome === null));
	} finally {
		system.close();
	}

	const budget = createSystem({ dispatchCap: 1 });
	const live = createSystem({ dispatchCap: 1 });
	try {
		budget.circuit.reserveAttempt('local-demo', { emergencyStop: false, reservedSeconds: 60 });
		check('separate DO databases keep dispatch counters separate', budget.guard.report().dispatchCount === 1 && live.guard.report().dispatchCount === 0);
		check('test and live object names are distinct', LIVE_AUDIO_TEST_OBJECT_NAME !== LIVE_AUDIO_OBJECT_NAME && LIVE_AUDIO_TEST_PROFILE !== LIVE_AUDIO_LIVE_PROFILE);
	} finally {
		budget.close();
		live.close();
	}
}

async function testAdapters() {
	section('synthetic and Groq adapters');
	const wav = makeWav(0.25);
	const request = { audio: wav, attemptId: 'attempt_1', generation: 1 };
	const synthetic = createSyntheticLiveAudioAdapter();
	check('synthetic adapter mode is test', synthetic.mode === 'test');
	const syntheticResult = await synthetic.execute(request, { timeoutMs: 1000 });
	check('synthetic adapter returns fixed test text', syntheticResult.status === 'success' && syntheticResult.result.text === LIVE_AUDIO_SYNTHETIC_TEST_TEXT, syntheticResult);
	check('synthetic adapter rejects empty audio', await synthetic.execute({ ...request, audio: new Uint8Array() }).then(() => false, () => true));
	check('synthetic adapter reports canceled signal', (await synthetic.execute(request, { signal: AbortSignal.abort() })).status === 'canceled');

	check('adapter rejects invalid key', (() => { try { createLiveAudioAdapter({ apiKey: 'short', transport: async () => new Response('{}') }); return false; } catch { return true; } })());

	const calls = [];
	let nextResponse = () =>
		new Response(JSON.stringify({ text: '  See you tomorrow at three.\n' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': '42' },
		});
	const transport = async (url, init) => {
		calls.push({ url, init });
		return nextResponse(url, init);
	};
	const live = createLiveAudioAdapter({ apiKey: FAKE_GROQ_KEY, transport, now: () => TEST_NOW });
	check('live adapter mode is live', live.mode === 'live');
	const liveResult = await live.execute(request, { timeoutMs: 1000 });
	check('live adapter success trims text', liveResult.status === 'success' && liveResult.result.text === 'See you tomorrow at three.', liveResult);
	check('provider called exactly once without retries', calls.length === 1);
	check('provider URL is fixed Groq translations endpoint', calls[0]?.url === GROQ_TRANSLATION_URL);
	check('provider request method is POST', calls[0]?.init.method === 'POST');
	check('provider auth is Bearer server key', calls[0]?.init.headers.Authorization === `Bearer ${FAKE_GROQ_KEY}`);
	check('provider request does not set Content-Type manually', !Object.keys(calls[0]?.init.headers ?? {}).some((key) => key.toLowerCase() === 'content-type'));
	check('provider Accept is JSON', calls[0]?.init.headers.Accept === 'application/json');
	check('provider redirect handling is manual', calls[0]?.init.redirect === 'manual');
	const form = calls[0]?.init.body;
	check('provider body is FormData', form instanceof FormData);
	const entries = form ? Array.from(form.entries()) : [];
	check('provider FormData has exactly three fields', entries.length === 3 && entries.every(([key]) => ['file', 'model', 'response_format'].includes(key)), entries.map(([key]) => key));
	check('provider model is whisper-large-v3', form?.get('model') === 'whisper-large-v3' && LIVE_AUDIO_PROVIDER_MODEL === 'whisper-large-v3');
	check('provider response_format is json', form?.get('response_format') === 'json');
	check('provider omits optional language/prompt fields', !form?.has('language') && !form?.has('prompt'));
	const file = form?.get('file');
	check('provider file is named clip.wav blob audio/wav', file instanceof Blob && file.name === 'clip.wav' && file.type === 'audio/wav', { name: file?.name, type: file?.type });
	check('provider sends exact canonical audio bytes', file instanceof Blob && Buffer.from(await file.arrayBuffer()).equals(Buffer.from(wav)));

	const statusChecks = [
		[401, {}, 'configuration_error', null],
		[403, {}, 'configuration_error', null],
		[429, { 'Retry-After': '17' }, 'throttled', 17],
		[500, {}, 'transient', null],
		[503, {}, 'transient', null],
		[400, {}, 'transient', null],
	];
	for (const [status, headers, expectedStatus, retryAfter] of statusChecks) {
		calls.length = 0;
		nextResponse = () => new Response('{"error":"provider failure"}', { status, headers });
		const outcome = await live.execute(request, { timeoutMs: 1000 });
		const ok = expectedStatus === 'transient'
			? outcome.status === 'transient' && outcome.reason === 'upstream_5xx'
			: outcome.status === expectedStatus && (retryAfter === null || outcome.retryAfter === retryAfter);
		if (status === 400) {
			check('unexpected 400 maps to invalid_response transient', outcome.status === 'transient' && outcome.reason === 'invalid_response', outcome);
		} else {
			check(`provider HTTP ${status} maps to ${expectedStatus}`, ok, outcome);
		}
		check(`provider HTTP ${status} did not retry`, calls.length === 1);
	}

	const badResponses = [
		['wrong content type', () => new Response('{"text":"ok"}', { status: 200, headers: { 'Content-Type': 'text/plain' } })],
		['malformed JSON', () => new Response('{bad', { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['non-object JSON', () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['missing text', () => new Response('{"x":"y"}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['empty text', () => new Response('{"text":"   "}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['non-string text', () => new Response('{"text":123}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['control characters in text', () => new Response('{"text":"hi\\u0007there"}', { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['oversized response body', () => new Response(JSON.stringify({ text: 'a'.repeat(16500) }), { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['oversized text field', () => new Response(JSON.stringify({ text: 'a'.repeat(4001) }), { status: 200, headers: { 'Content-Type': 'application/json' } })],
		['invalid declared length', () => new Response('{"text":"ok"}', { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': 'abc' } })],
		['oversized declared length', () => new Response('{"text":"ok"}', { status: 200, headers: { 'Content-Type': 'application/json', 'Content-Length': '20000' } })],
	];
	for (const [name, factory] of badResponses) {
		calls.length = 0;
		nextResponse = factory;
		const outcome = await live.execute(request, { timeoutMs: 1000 });
		check(`provider rejects ${name}`, outcome.status === 'transient' && outcome.reason === 'invalid_response', outcome);
		check(`provider rejects ${name} without retry`, calls.length === 1);
	}

	nextResponse = () => new Response(null, { status: 302, headers: { Location: 'https://example.com/' } });
	check('provider redirect status rejected', (await live.execute(request, { timeoutMs: 1000 })).reason === 'invalid_response');
	nextResponse = () => {
		const response = new Response('{"text":"ok"}', { status: 200, headers: { 'Content-Type': 'application/json' } });
		Object.defineProperty(response, 'url', { value: 'https://example.com/other' });
		return response;
	};
	check('provider cross-URL response rejected', (await live.execute(request, { timeoutMs: 1000 })).reason === 'invalid_response');
	nextResponse = () => ({
		status: 200,
		headers: new Headers({ 'Content-Type': 'application/json' }),
		body: null,
		text: async () => '{"text":"ok"}',
	});
	check('provider non-Response value rejected', (await live.execute(request, { timeoutMs: 1000 })).reason === 'invalid_response');

	nextResponse = () => { throw new Error('network down'); };
	const networkOutcome = await live.execute(request, { timeoutMs: 1000 });
	check('provider transport error maps to network transient', networkOutcome.status === 'transient' && networkOutcome.reason === 'network', networkOutcome);

	const slowTransport = (url, init) =>
		new Promise((resolve) => {
			init.signal.addEventListener('abort', () => resolve(new Response('late', { status: 200 })), { once: true });
		});
	nextResponse = () => new Response();
	const timed = createLiveAudioAdapter({ apiKey: FAKE_GROQ_KEY, transport: slowTransport });
	const timeoutOutcome = await timed.execute(request, { timeoutMs: 20 });
	check('provider timeout maps to timeout transient', timeoutOutcome.status === 'transient' && timeoutOutcome.reason === 'timeout', timeoutOutcome);

	const external = new AbortController();
	const pending = createLiveAudioAdapter({ apiKey: FAKE_GROQ_KEY, transport: slowTransport }).execute(request, {
		timeoutMs: 5000,
		signal: external.signal,
	});
	external.abort();
	const canceledOutcome = await pending;
	check('external abort maps to canceled', canceledOutcome.status === 'canceled', canceledOutcome);

	let canceledCalls = 0;
	const noRetry = createLiveAudioAdapter({
		apiKey: FAKE_GROQ_KEY,
		transport: async () => {
			canceledCalls += 1;
			return new Response('oops', { status: 500 });
		},
	});
	await noRetry.execute(request, { timeoutMs: 1000 });
	check('5xx is not automatically retried', canceledCalls === 1);
}

async function testRouteBasics() {
	section('route disabled/origin/body gates');
	const noEnv = await callRoute(null, { turnstileFetch: successfulTurnstile({ calls: 0 }) });
	const noEnvBody = await readJson(noEnv);
	check('default route is 404 not_found', noEnv.status === 404 && noEnvBody.error === 'not_found');
	check('default route sets no-store/nosniff JSON', noEnv.headers.get('Cache-Control') === 'no-store' && noEnv.headers.get('X-Content-Type-Options') === 'nosniff' && noEnv.headers.get('Content-Type')?.startsWith('application/json'));

	const invalidSystem = createSystem({ envOverrides: { LIVE_AUDIO_TEST: '0' } });
	try {
		const invalid = await callRoute(invalidSystem, { turnstileFetch: successfulTurnstile({ calls: 0 }) });
		check('invalid live env fails closed with 503', invalid.status === 503 && (await readJson(invalid)).error === 'live_audio_unavailable');
	} finally {
		invalidSystem.close();
	}

	const system = createSystem();
	try {
		const get = await callRoute(system, { requestOverrides: { method: 'GET', body: undefined } });
		check('GET is 405 with Allow POST', get.status === 405 && get.headers.get('Allow') === 'POST' && (await readJson(get)).error === 'method_not_allowed');
		const head = await callRoute(system, { requestOverrides: { method: 'HEAD', body: undefined } });
		check('HEAD is 405 with empty body', head.status === 405 && head.headers.get('Allow') === 'POST' && (await head.text()) === '');

		const wrongHost = await callRoute(system, { requestOverrides: { headers: { Host: '127.0.0.1:8800' }, body: makeWav() } });
		check('wrong Host header is 403', wrongHost.status === 403 && (await readJson(wrongHost)).error === 'forbidden');
		const wrongOrigin = await callRoute(system, { requestOverrides: { headers: { Origin: 'http://127.0.0.1:8800' }, body: makeWav() } });
		check('wrong Origin is 403', wrongOrigin.status === 403);
		const missingOrigin = await callRoute(system, { requestOverrides: { headers: { Origin: null }, body: makeWav() } });
		check('missing Origin is 403', missingOrigin.status === 403);
		const nullOrigin = await callRoute(system, { requestOverrides: { headers: { Origin: 'null' }, body: makeWav() } });
		check('null Origin is 403', nullOrigin.status === 403);

		const wrongType = await callRoute(system, { requestOverrides: { headers: { 'Content-Type': 'audio/mpeg' }, body: makeWav() } });
		check('wrong Content-Type is 415', wrongType.status === 415 && (await readJson(wrongType)).error === 'unsupported_media_type');
		const charsetType = await callRoute(system, { requestOverrides: { headers: { 'Content-Type': 'audio/wav; charset=utf-8' }, body: makeWav() } });
		check('Content-Type parameters are rejected', charsetType.status === 415);
		const gzip = await callRoute(system, { requestOverrides: { headers: { 'Content-Encoding': 'gzip' }, body: makeWav() } });
		check('compressed Content-Encoding is 415', gzip.status === 415 && (await readJson(gzip)).error === 'unsupported_content_encoding');
		const identitySystem = createSystem();
		try {
			const identity = await callRoute(identitySystem, { requestOverrides: { headers: { 'Content-Encoding': 'identity' }, body: makeWav() }, turnstileFetch: successfulTurnstile({ calls: 0 }) });
			check('identity Content-Encoding passes body gates', identity.status === 200, await readJson(identity));
		} finally {
			identitySystem.close();
		}

		const invalidLength = await callRoute(system, { requestOverrides: { headers: { 'Content-Length': 'abc' }, body: makeWav() } });
		check('nonnumeric Content-Length is 400', invalidLength.status === 400 && (await readJson(invalidLength)).error === 'invalid_request');
		const negativeLength = await callRoute(system, { requestOverrides: { headers: { 'Content-Length': '-1' }, body: makeWav() } });
		check('negative Content-Length is 400', negativeLength.status === 400);
		const hugeLength = await callRoute(system, { requestOverrides: { headers: { 'Content-Length': String(CANONICAL_WAV_MAX_BYTES + 1) }, body: 'x' } });
		check('oversized declared Content-Length is 413 before read', hugeLength.status === 413 && (await readJson(hugeLength)).error === 'payload_too_large');
		const mismatchLength = await callRoute(system, { requestOverrides: { headers: { 'Content-Length': '10' }, body: makeWav() } });
		check('declared length mismatch is 400', mismatchLength.status === 400 && (await readJson(mismatchLength)).error === 'invalid_request');
		const noBody = await callRoute(system, { requestOverrides: { body: undefined } });
		check('missing body is rejected as invalid audio', noBody.status === 400 && (await readJson(noBody)).error === 'invalid_audio');
		const malformed = await callRoute(system, { requestOverrides: { body: new Uint8Array([1, 2, 3, 4]) } });
		check('malformed audio is rejected', malformed.status === 400 && (await readJson(malformed)).error === 'invalid_audio');

		const nonCanonicalPcm = (() => {
			const bytes = makeWav();
			new DataView(bytes.buffer).setUint32(24, 8000, true);
			new DataView(bytes.buffer).setUint32(28, 16000, true);
			return bytes;
		})();
		const nonCanonical = await callRoute(system, { requestOverrides: { body: nonCanonicalPcm } });
		check('non-canonical PCM WAV is rejected', nonCanonical.status === 400 && (await readJson(nonCanonical)).error === 'invalid_audio');

		const overLimit = await callRoute(system, { requestOverrides: { body: new Uint8Array(CANONICAL_WAV_MAX_BYTES + 1) } });
		check('actual body one byte over maximum is 413', overLimit.status === 413 && (await readJson(overLimit)).error === 'payload_too_large');

		let pulls = 0;
		const unbounded = new ReadableStream({
			pull(controller) {
				pulls += 1;
				controller.enqueue(new Uint8Array(64 * 1024));
			},
		});
		const streaming = await callRoute(system, { requestOverrides: { body: unbounded } });
		check('unbounded stream is cut off at max with 413', streaming.status === 413 && (await readJson(streaming)).error === 'payload_too_large');
		check('stream cutoff does not buffer entire stream', pulls <= 33, { pulls });

		check('rejected body gates create zero admissions', admissionCount(system) === 0);
		check('rejected body gates make zero live usage calls', system.usage.requestedNames.length === 0);
	} finally {
		system.close();
	}
}

async function testRouteVerification() {
	section('route verification gates');
	const system = createSystem();
	try {
		const counter = { calls: 0 };
		const missingToken = await callRoute(system, {
			requestOverrides: { headers: { 'X-Turnstile-Token': null }, body: makeWav() },
			turnstileFetch: successfulTurnstile(counter),
		});
		check('missing token is rejected before verification', missingToken.status === 400 && (await readJson(missingToken)).error === 'verification_token_invalid');
		check('missing token makes no Turnstile request', counter.calls === 0);
		check('missing token creates no admission', admissionCount(system) === 0);
		check('missing token denial is counted', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'verification_token_invalid'")[0]?.count === 1);

		const badToken = await callRoute(system, {
			requestOverrides: { headers: { 'X-Turnstile-Token': 'bad token, here' }, body: makeWav() },
			turnstileFetch: successfulTurnstile(counter),
		});
		check('malformed token is rejected without verification', badToken.status === 400 && counter.calls === 0);
		check('malformed token adds no admission', admissionCount(system) === 0);

		const failedFetch = async (url, init) => {
			counter.calls += 1;
			counter.lastUrl = url;
			counter.lastBody = init?.body;
			return new Response(JSON.stringify({ success: false }), { status: 200 });
		};
		const failed = await callRoute(system, { requestOverrides: { body: makeWav() }, turnstileFetch: failedFetch });
		check('Turnstile failure returns 403 verification_failed', failed.status === 403 && (await readJson(failed)).error === 'verification_failed');
		check('Turnstile verifies expected siteverify URL', counter.lastUrl === TURNSTILE_SITEVERIFY_URL);
		check('Turnstile body uses configured local test secret and token', String(counter.lastBody).includes(`secret=${encodeURIComponent(TEST_SECRET)}`) && String(counter.lastBody).includes(`response=${encodeURIComponent(FAKE_TOKEN)}`));
		check('failed verification creates no admission', admissionCount(system) === 0);
		check('failed verification denial is counted', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'verification_failed'")[0]?.count === 1);

		const networkFail = await callRoute(system, {
			requestOverrides: { body: makeWav() },
			turnstileFetch: async () => { throw new Error('offline'); },
		});
		check('verification network failure returns 503 verification_unavailable', networkFail.status === 503 && (await readJson(networkFail)).error === 'verification_unavailable');
		check('verification unavailable creates no admission', admissionCount(system) === 0);
		check('verification unavailable denial is counted', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'verification_unavailable'")[0]?.count === 1);

		const routeNoStub = await onRequest({
			request: new Request(`http://${EXPECTED_HOST}/api/translate-audio`, requestInit({ body: makeWav() })),
			env: baseEnv(),
			liveAudioTurnstileFetch: successfulTurnstile(counter),
		});
		check('missing USAGE binding returns 503 usage_unavailable', routeNoStub.status === 503 && (await readJson(routeNoStub)).error === 'usage_unavailable');
	} finally {
		system.close();
	}
}

async function testRouteTestProfile() {
	section('route synthetic test profile');
	const system = createSystem({ dispatchCap: 2 });
	try {
		const counter = { calls: 0 };
		const before = await readJson(await callRoute(system, {
			requestOverrides: { body: makeWav(0.5) },
			turnstileFetch: successfulTurnstile(counter),
		}));
		check('test profile returns synthetic fixed result', before.mode === 'test' && before.text === LIVE_AUDIO_SYNTHETIC_TEST_TEXT, before);
		check('test profile uses isolated DO object name', system.usage.requestedNames.every((name) => name === LIVE_AUDIO_TEST_OBJECT_NAME), system.usage.requestedNames);
		check('test success creates one admission with 10-second minimum', liveAdmissionRows(system).length === 1 && liveAdmissionRows(system)[0].reserved_seconds === 10);
		check('test success increments dispatch count', system.guard.report().dispatchCount === 1);
		check('test success reports provider attempt as success', liveAttemptRows(system)[0]?.outcome === 'success' && liveAttemptRows(system)[0]?.reported_at_ms !== null);
		check('test success resolves circuit closed', system.guard.report().dispatchCount === 1 && system.rows('SELECT state FROM provider_circuit_state WHERE id = 1')[0]?.state === 'closed');

		const second = await readJson(await callRoute(system, {
			requestOverrides: { body: makeWav(12) },
			turnstileFetch: successfulTurnstile(counter),
		}));
		check('second test request returns fixed result', second.mode === 'test' && second.text === LIVE_AUDIO_SYNTHETIC_TEST_TEXT, second);
		check('second request reserves duration by ceil frames', liveAdmissionRows(system)[1]?.reserved_seconds === 12);

		const capped = await callRoute(system, {
			requestOverrides: { body: makeWav(1) },
			turnstileFetch: successfulTurnstile(counter),
		});
		const cappedBody = await readJson(capped);
		check('dispatch cap blocks third request with 503', capped.status === 503 && cappedBody.error === 'local_dispatch_cap_reached', cappedBody);
		check('dispatch cap block does not add admission', liveAdmissionRows(system).length === 2);
		check('dispatch cap denial counted', system.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'dispatch_cap_reached'")[0]?.count === 1);
		check('test profile never used live DO object', !system.usage.requestedNames.includes(LIVE_AUDIO_OBJECT_NAME));

		const freeText = await readJson(await callRoute(system, {
			requestOverrides: { body: makeWav(), headers: { 'X-Turnstile-Token': 'SECOND.TOKEN.VALUE' } },
			turnstileFetch: successfulTurnstile(counter),
		}));
		check(
			'every request still verifies fresh token even if capped',
			freeText.error === 'local_dispatch_cap_reached' &&
				counter.calls === 4 &&
				String(counter.lastBody).includes('response=SECOND.TOKEN.VALUE'),
			{ freeText, calls: counter.calls },
		);

		const rejected = await callRoute(system, { turnstileFetch: successfulTurnstile(counter) });
		check('errors set no-store and nosniff', rejected.headers.get('Cache-Control') === 'no-store' && rejected.headers.get('X-Content-Type-Options') === 'nosniff');
	} finally {
		system.close();
	}

	section('route emergency stop');
	const emergency = createSystem({ envOverrides: { LIVE_AUDIO_EMERGENCY_STOP: '1' } });
	try {
		const counter = { calls: 0 };
		const response = await callRoute(emergency, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		const body = await readJson(response);
		check('emergency stop returns 503 without provider', response.status === 503 && body.error === 'live_audio_emergency_stop', body);
		check('emergency stop admits zero clips', admissionCount(emergency) === 0);
		check('emergency stop denial counted', emergency.rows("SELECT count FROM live_audio_denial_counters WHERE reason = 'emergency_stop'")[0]?.count === 1);
		check('emergency stop still requires verification first', counter.calls === 1);
	} finally {
		emergency.close();
	}
}

async function testRouteLiveProfile() {
	section('route live Groq profile');
	const calls = [];
	let responseFactory = (url, init) => {
		calls.push({ url, init });
		return new Response(JSON.stringify({ text: 'See you tomorrow at three.' }), {
			status: 200,
			headers: { 'Content-Type': 'application/json' },
		});
	};
	const transport = async (url, init) => responseFactory(url, init);
	const system = createSystem({ profile: 'live', dispatchCap: 1, liveTransport: transport });
	try {
		const counter = { calls: 0 };
		const wav = makeWav(0.25);
		const response = await callRoute(system, {
			requestOverrides: { body: wav },
			turnstileFetch: successfulTurnstile(counter),
		});
		const body = await readJson(response);
		check('live profile returns mode live and provider text', response.status === 200 && body.mode === 'live' && body.text === 'See you tomorrow at three.', body);
		check('live profile uses isolated live DO object name', system.usage.requestedNames.every((name) => name === LIVE_AUDIO_OBJECT_NAME), system.usage.requestedNames);
		check('live success dispatches provider exactly once', calls.length === 1);
		check('live provider request uses exact fixed URL', calls[0]?.url === GROQ_TRANSLATION_URL);
		check('live provider request Authorization uses server key', calls[0]?.init.headers.Authorization === `Bearer ${FAKE_GROQ_KEY}`);
		const form = calls[0]?.init.body;
		check('live provider multipart fields are exact', form instanceof FormData && Array.from(form.keys()).sort().join(',') === 'file,model,response_format', form ? Array.from(form.keys()) : null);
		check('live provider multipart values are exact', form?.get('model') === 'whisper-large-v3' && form?.get('response_format') === 'json');
		const file = form?.get('file');
		check('live provider file is clip.wav with exact bytes', file instanceof Blob && file.name === 'clip.wav' && file.type === 'audio/wav' && Buffer.from(await file.arrayBuffer()).equals(Buffer.from(wav)));
		check('live success creates one 10-second admission', liveAdmissionRows(system).length === 1 && liveAdmissionRows(system)[0].reserved_seconds === 10);
		check('live success stores successful attempt', liveAttemptRows(system)[0]?.outcome === 'success');
		check('live success increments dispatch cap', system.guard.report().dispatchCount === 1);

		const capped = await callRoute(system, {
			requestOverrides: { body: makeWav() },
			turnstileFetch: successfulTurnstile(counter),
		});
		check('live cap blocks later provider dispatch', capped.status === 503 && (await readJson(capped)).error === 'local_dispatch_cap_reached');
		check('capped live request sends no provider request', calls.length === 1);
		check('capped live request keeps one admission', liveAdmissionRows(system).length === 1);
	} finally {
		system.close();
	}

	const failureSystem = createSystem({
		profile: 'live',
		dispatchCap: 3,
		liveTransport: async (url, init) => {
			calls.push({ url, init });
			return responseFactory(url, init);
		},
	});
	try {
		calls.length = 0;
		responseFactory = () => new Response('{"error":"bad key"}', { status: 401 });
		const counter = { calls: 0 };
		const unauthorized = await callRoute(failureSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		const unauthorizedRaw = await unauthorized.text();
		check('live 401 maps to provider_configuration_error', unauthorized.status === 503 && JSON.parse(unauthorizedRaw).error === 'provider_configuration_error');
		check('live 401 leaves admission reserved', liveAdmissionRows(failureSystem).length === 1 && liveAttemptRows(failureSystem)[0]?.outcome === 'configuration_error');
		check('live configuration error does not advance dispatch cap twice', failureSystem.guard.report().dispatchCount === 1);
		check('live 401 never echoes provider response', !unauthorizedRaw.includes('bad key'));

		const lockCounter = { calls: 0 };
		const locked = await callRoute(failureSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(lockCounter) });
		check('configuration error locks circuit for later requests', locked.status === 503 && (await readJson(locked)).error === 'provider_configuration_error');
		check('locked circuit sends no second provider request', calls.length === 1);
		check('locked circuit does not admit a second clip', liveAdmissionRows(failureSystem).length === 1);
		check('locked circuit keeps dispatch count at one', failureSystem.guard.report().dispatchCount === 1);
	} finally {
		failureSystem.close();
	}

	const throttledSystem = createSystem({
		profile: 'live',
		dispatchCap: 3,
		liveTransport: async (url, init) => {
			calls.push({ url, init });
			return new Response('{"error":"rate"}', { status: 429, headers: { 'Retry-After': '13' } });
		},
	});
	try {
		calls.length = 0;
		const counter = { calls: 0 };
		const throttled = await callRoute(throttledSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		const throttledBody = await readJson(throttled);
		check('live 429 maps to provider_throttled with Retry-After', throttled.status === 429 && throttledBody.error === 'provider_throttled' && throttled.headers.get('Retry-After') === '13', throttledBody);
		check('live 429 leaves admission reserved', liveAdmissionRows(throttledSystem).length === 1 && liveAttemptRows(throttledSystem)[0]?.outcome === 'throttled');
		check('live 429 is not automatically retried', calls.length === 1);
	} finally {
		throttledSystem.close();
	}

	const unavailableSystem = createSystem({
		profile: 'live',
		dispatchCap: 3,
		liveTransport: async (url, init) => {
			calls.push({ url, init });
			return new Response('{"error":"down"}', { status: 503 });
		},
	});
	try {
		calls.length = 0;
		const counter = { calls: 0 };
		const upstream = await callRoute(unavailableSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		const upstreamBody = await readJson(upstream);
		check('live 503 maps to provider_unavailable', upstream.status === 503 && upstreamBody.error === 'provider_unavailable', upstreamBody);
		check('live 503 leaves admission reserved', liveAdmissionRows(unavailableSystem).length === 1 && liveAttemptRows(unavailableSystem)[0]?.outcome === 'upstream_5xx');
		check('live 503 is not automatically retried', calls.length === 1);
		check('live failure text is never returned to browser', !JSON.stringify(upstreamBody).includes('down'));
	} finally {
		unavailableSystem.close();
	}

	const cappedSystem = createSystem({
		profile: 'live',
		dispatchCap: 1,
		liveTransport: async (url, init) => {
			calls.push({ url, init });
			return new Response('{"error":"down"}', { status: 500 });
		},
	});
	try {
		calls.length = 0;
		const counter = { calls: 0 };
		const firstFailure = await callRoute(cappedSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		check('first live 5xx maps to provider_unavailable', firstFailure.status === 503 && (await readJson(firstFailure)).error === 'provider_unavailable');
		const capped = await callRoute(cappedSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		check('failed dispatch still consumes owner dispatch cap', capped.status === 503 && (await readJson(capped)).error === 'local_dispatch_cap_reached');
		check('capped retry sends no second provider request', calls.length === 1);
		check('capped retry creates no second admission', liveAdmissionRows(cappedSystem).length === 1);
	} finally {
		cappedSystem.close();
	}

	const openSystem = createSystem({
		profile: 'live',
		dispatchCap: 10,
		liveTransport: async (url, init) => {
			calls.push({ url, init });
			return new Response('{"error":"down"}', { status: 500 });
		},
	});
	try {
		calls.length = 0;
		const counter = { calls: 0 };
		for (let i = 0; i < 3; i += 1) {
			openSystem.at(TEST_NOW + i * (MINUTE + 1));
			await callRoute(openSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		}
		const stateRow = openSystem.rows('SELECT state, failure_count FROM provider_circuit_state WHERE id = 1')[0];
		check('three live provider failures open the circuit', stateRow?.state === 'open' && stateRow?.failure_count === 3, stateRow);
		const blocked = await callRoute(openSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile(counter) });
		check('open circuit rejects without dispatch', blocked.status === 503 && (await readJson(blocked)).error === 'provider_unavailable');
		check('open circuit block sends no provider request', calls.length === 3);
		check('open circuit block creates no admission', liveAdmissionRows(openSystem).length === 3);
		check('open circuit includes Retry-After header', Number(blocked.headers.get('Retry-After')) >= 1);
	} finally {
		openSystem.close();
	}

		const errorSystem = createSystem({
			profile: 'live',
			dispatchCap: 1,
			liveTransport: async () => new Response('{"text":""}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
		});
		try {
			const malformed = await callRoute(errorSystem, { requestOverrides: { body: makeWav() }, turnstileFetch: successfulTurnstile({ calls: 0 }) });
			check('live malformed provider text maps to safe 503', malformed.status === 503 && (await readJson(malformed)).error === 'provider_unavailable');
			check('live malformed response leaves admission and unresolved attempt outcome', liveAdmissionRows(errorSystem).length === 1 && liveAttemptRows(errorSystem)[0]?.outcome === 'invalid_response');
		} finally {
			errorSystem.close();
		}
}

await testBoundedStream();
testCanonicalWav();
testEnvPolicy();
testGuard();
testIntegration();
await testAdapters();
await testRouteBasics();
await testRouteVerification();
await testRouteTestProfile();
await testRouteLiveProfile();

const summary = {
	checks: results.checks.length,
	failures: results.failures.length,
	sections: results.sections,
	failed: results.failures,
};
console.log(`\n${results.checks.length - results.failures.length}/${results.checks.length} live audio checks passed.`);
if (results.failures.length > 0) {
	console.error(JSON.stringify(results.failures, null, 2));
	process.exitCode = 1;
}
