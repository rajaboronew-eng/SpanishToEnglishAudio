import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const ASTRO_BIN = path.join(PROJECT_ROOT, 'node_modules', 'astro', 'bin', 'astro.mjs');
const CHROME_PATH =
	process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const RESULTS_PATH =
	process.env.PHASE3C5_BROWSER_RESULTS ||
	path.join(os.tmpdir(), 'phase3c5-provider-circuit-browser-results.json');
const TEST_DIST = path.join(PROJECT_ROOT, '.wrangler', 'phase3c5-browser-test-dist');
const TEST_SITEKEY = '1x00000000000000000000AA';
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';
const FIXTURE = {
	mode: 'mock',
	sourceLanguage: 'es',
	targetLanguage: 'en',
	text: EXPECTED_TEXT,
};

const results = { checks: [], failures: [], notes: { tokens: {} } };
const logs = [];
let currentSection = '';

function check(name, pass, detail) {
	const ok = Boolean(pass);
	const entry = { section: currentSection, name, pass: ok };
	if (detail !== undefined) entry.detail = detail;
	results.checks.push(entry);
	if (!ok) results.failures.push(entry);
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			const port = typeof address === 'object' && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});
}

async function allocatePorts(count) {
	const ports = [];
	for (let i = 0; i < count; i += 1) ports.push(await freePort());
	return ports;
}

function startProcess(command, args, options, label) {
	const proc = spawn(command, args, options);
	proc.stdout?.on('data', (chunk) => logs.push(`[${label}] ${String(chunk)}`));
	proc.stderr?.on('data', (chunk) => logs.push(`[${label}] ${String(chunk)}`));
	return proc;
}

function stopTree(proc) {
	if (!proc || !proc.pid || proc.exitCode !== null) return;
	if (process.platform === 'win32') {
		spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		try {
			proc.kill('SIGTERM');
		} catch {}
	}
}

async function waitForHttp(url, predicate, timeout = 45000) {
	const start = Date.now();
	let last = '';
	while (Date.now() - start < timeout) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
			if (predicate(response)) return response;
			last = `HTTP ${response.status}`;
		} catch (error) {
			last = String(error?.message || error);
		}
		await sleep(200);
	}
	throw new Error(`Timed out waiting for ${url}: ${last}\n${logs.slice(-80).join('')}`);
}

function buildTestDist() {
	fs.rmSync(TEST_DIST, { recursive: true, force: true });
	const result = spawnSync(process.execPath, [ASTRO_BIN, 'build', '--outDir', TEST_DIST], {
		cwd: PROJECT_ROOT,
		env: {
			...process.env,
			PUBLIC_ENABLE_MOCK_API: 'true',
			PUBLIC_ENABLE_LIMITED_DEMO: 'true',
			PUBLIC_ENABLE_TURNSTILE_TEST: 'true',
			PUBLIC_TURNSTILE_SITEKEY: TEST_SITEKEY,
		},
		encoding: 'utf8',
	});
	if (result.status !== 0) throw new Error(`Temporary provider browser build failed:\n${result.stdout}\n${result.stderr}`);
}

function makeWav(frames = 8000, sampleRate = 8000) {
	const dataSize = frames * 2;
	const buffer = Buffer.alloc(44 + dataSize);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + dataSize, 4);
	buffer.write('WAVE', 8);
	buffer.write('fmt ', 12);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(1, 22);
	buffer.writeUInt32LE(sampleRate, 24);
	buffer.writeUInt32LE(sampleRate * 2, 28);
	buffer.writeUInt16LE(2, 32);
	buffer.writeUInt16LE(16, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(dataSize, 40);
	for (let i = 0; i < frames; i += 1) {
		buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2500), 44 + i * 2);
	}
	return buffer;
}

const FAKE_SCRIPT = `(() => {
	const fake = window.__turnstileFake = {
		renderCalls: [],
		removed: [],
		callbacks: {},
		nextId: 1,
		mode: window.__turnstileMode || 'pass',
		delayMs: 35,
	};
	window.__fireTurnstile = (id, token) => {
		const callback = fake.callbacks[id];
		if (typeof callback === 'function') callback(token);
	};
	window.turnstile = {
		render(container, options) {
			const target = typeof container === 'string' ? document.querySelector(container) : container;
			const id = 'FakeWidget' + fake.nextId++;
			const element = document.createElement('div');
			element.dataset.turnstileWidget = id;
			element.textContent = 'Fake Turnstile verification widget';
			if (target) target.appendChild(element);
			fake.callbacks[id] = options.callback;
			fake.renderCalls.push({ id, sitekey: options.sitekey, action: options.action, size: options.size });
			const active = () => !fake.removed.includes(id);
			const fire = () => {
				if (!active()) return;
				if (fake.mode === 'pass') options.callback('dummy-token-' + id);
				else if (fake.mode === 'manual') fake.currentManualId = id;
			};
			if (fake.mode !== 'none' && fake.mode !== 'manual') window.setTimeout(fire, fake.delayMs);
			if (fake.mode === 'manual') fake.currentManualId = id;
			return id;
		},
		remove(id) {
			fake.removed.push(id);
			const element = document.querySelector('[data-turnstile-widget="' + id + '"]');
			if (element) element.remove();
		},
		reset() {},
	};
})();`;

const TIMER_SCALE_INIT = `(() => {
	const originalSetTimeout = window.setTimeout.bind(window);
	window.setTimeout = function (callback, delay, ...args) {
		if (typeof delay === 'number' && delay >= 5000) {
			return originalSetTimeout(callback, 150, ...args);
		}
		return originalSetTimeout(callback, delay, ...args);
	};
})()`;

function normalizeHeaders(headers) {
	const out = {};
	for (const [key, value] of Object.entries(headers || {})) out[key.toLowerCase()] = String(value);
	return out;
}

async function startChrome(debugPort, profileDir) {
	fs.mkdirSync(profileDir, { recursive: true });
	const proc = startProcess(
		CHROME_PATH,
		[
			'--headless=new',
			'--disable-gpu',
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-extensions',
			'--disable-background-networking',
			'--disable-component-update',
			'--disable-sync',
			'--hide-scrollbars',
			'--use-fake-device-for-media-stream',
			'--use-fake-ui-for-media-stream',
			'--autoplay-policy=no-user-gesture-required',
			`--remote-debugging-port=${debugPort}`,
			`--user-data-dir=${profileDir}`,
			'--window-size=1440,1200',
			'about:blank',
		],
		{ stdio: ['ignore', 'pipe', 'pipe'] },
		'chrome',
	);
	await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, (response) => response.ok);
	return proc;
}

async function createPage(debugPort, origin, { initScript = '' } = {}) {
	const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
	if (!response.ok) throw new Error(`Could not open tab: ${response.status}`);
	const info = await response.json();
	const ws = new WebSocket(info.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	let nextId = 1;
	const pending = new Map();
	const listeners = new Map();
	const page = {
		id: info.id,
		ws,
		errors: [],
		requests: [],
		apiEntries: [],
		apiQueue: [],
		scriptEntries: [],
	};
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	ws.addEventListener('message', (event) => {
		const message = JSON.parse(event.data);
		if (message.id && pending.has(message.id)) {
			const entry = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) entry.reject(new Error(`${message.error.message} (${message.error.code})`));
			else entry.resolve(message.result);
			return;
		}
		if (message.method === 'Runtime.exceptionThrown') {
			page.errors.push({ type: 'exception', text: message.params.exceptionDetails.text, description: message.params.exceptionDetails.exception?.description || '' });
		}
		if (message.method === 'Network.requestWillBeSent') {
			const request = message.params.request;
			page.requests.push({ url: request.url, method: request.method, postData: request.postData ?? null, headers: normalizeHeaders(request.headers) });
		}
		const entry = listeners.get(message.method);
		if (entry) for (const fn of [...entry]) fn(message.params);
	});
	const on = (method, fn) => {
		const list = listeners.get(method) || [];
		list.push(fn);
		listeners.set(method, list);
		return () => {
			const current = listeners.get(method) || [];
			listeners.set(method, current.filter((item) => item !== fn));
		};
	};
	const once = (method, timeout = 15000) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timeout waiting ${method}`)), timeout);
			const off = on(method, (params) => {
				clearTimeout(timer);
				off();
				resolve(params);
			});
		});
	page.send = send;
	page.on = on;
	page.once = once;
	page.evaluate = async (expression) => {
		const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
		if (result.exceptionDetails) {
			throw new Error(`Evaluation failed: ${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description || ''}`);
		}
		return result.result.value;
	};
	page.waitFor = async (expression, timeout = 10000, label = expression) => {
		const start = Date.now();
		let last = '';
		while (Date.now() - start < timeout) {
			try {
				if (await page.evaluate(`Boolean(${expression})`)) return true;
			} catch (error) {
				last = String(error?.message || error);
			}
			await sleep(60);
		}
		throw new Error(`Timed out waiting for: ${label}${last ? ` (${last})` : ''}`);
	};
	page.navigate = async (target) => {
		const loaded = once('Page.loadEventFired', 15000);
		await send('Page.navigate', { url: target });
		await loaded;
		await page.waitFor(`document.readyState === 'complete'`, 8000, 'document complete');
		await sleep(180);
	};
	page.click = async (selector) => {
		const rect = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
		if (!rect) throw new Error(`missing ${selector}`);
		await sleep(100);
		await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
		await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
		await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
		await sleep(80);
	};
	page.setFiles = async (filePaths) => {
		const rootDoc = await send('DOM.getDocument', { depth: 0, pierce: true });
		const node = await send('DOM.querySelector', { nodeId: rootDoc.root.nodeId, selector: '#audio-file-input' });
		if (!node.nodeId) throw new Error('file input not found');
		await send('DOM.setFileInputFiles', { files: filePaths, nodeId: node.nodeId });
		await sleep(35);
		const count = await page.evaluate(`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`);
		if (count > 0) await page.evaluate(`document.getElementById('audio-file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
		await sleep(40);
	};
	page.setViewport = async (width, height, mobile = false) => {
		await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile, screenWidth: width, screenHeight: height });
		await sleep(180);
	};
	page.key = async (key, code, keyCode) => {
		await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		if (key === 'Enter') await send('Input.dispatchKeyEvent', { type: 'char', key, text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		await sleep(100);
	};

	const handlePaused = (params) => {
		void (async () => {
			const url = params.request.url;
			if (url.includes('/api/translate')) {
				const entry = {
					params,
					url,
					method: params.request.method,
					headers: normalizeHeaders(params.request.headers),
					postData: params.request.postData ?? null,
				};
				page.apiEntries.push(entry);
				try {
					if (entry.postData === null) {
						const fetched = await send('Fetch.getRequestPostData', { requestId: params.requestId });
						entry.postData = fetched.postData ?? null;
					}
				} catch {}
				const spec = page.apiQueue.shift() ?? { status: 200, body: FIXTURE };
				if (spec.delayMs) await sleep(spec.delayMs);
				const status = spec.status ?? 200;
				const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body ?? FIXTURE);
				const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(spec.headers ?? {}) };
				try {
					await send('Fetch.fulfillRequest', {
						requestId: params.requestId,
						responseCode: status,
						responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })),
						body: Buffer.from(body, 'utf8').toString('base64'),
					});
				} catch {}
				return;
			}
			if (url.includes('challenges.cloudflare.com/turnstile/v0/api.js')) {
				page.scriptEntries.push({ url });
				try {
					await send('Fetch.fulfillRequest', {
						requestId: params.requestId,
						responseCode: 200,
						responseHeaders: [
							{ name: 'Content-Type', value: 'application/javascript; charset=utf-8' },
							{ name: 'Cache-Control', value: 'no-store' },
							{ name: 'Access-Control-Allow-Origin', value: '*' },
						],
						body: Buffer.from(FAKE_SCRIPT, 'utf8').toString('base64'),
					});
				} catch {}
				return;
			}
			try {
				await send('Fetch.continueRequest', { requestId: params.requestId });
			} catch {}
		})().catch(() => {});
	};
	page.offPaused = on('Fetch.requestPaused', handlePaused);

	await send('Page.enable');
	await send('Runtime.enable');
	await send('Network.enable');
	await send('DOM.enable');
	await send('Fetch.enable', {
		patterns: [
			{ urlPattern: '*challenges.cloudflare.com/turnstile/v0/api.js*', requestStage: 'Request' },
			{ urlPattern: '*/api/translate*', requestStage: 'Request' },
		],
	});
	if (initScript) await send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
	await page.navigate(`${origin}/`);
	return page;
}

function queueApi(page, ...specs) {
	page.apiQueue.push(...specs);
}

function apiTokens(page) {
	return page.apiEntries.map((entry) => entry.headers['x-turnstile-token'] || '');
}

const SNAP = `(() => {
	const $ = (id) => document.getElementById(id);
	const widget = $('turnstile-widget');
	const status = $('translation-demo-status');
	const result = $('translation-demo-result');
	const player = $('local-audio-player');
	return {
		clipState: $('local-audio').dataset.state,
		clipName: $('local-audio-name').textContent,
		clipHidden: $('local-audio-clip').hidden,
		playerSrc: player.getAttribute('src'),
		demoHidden: $('translation-demo').hidden,
		demoDisabled: $('run-translation-demo').disabled,
		cancelHidden: $('cancel-translation-demo').hidden,
		demoStatus: status.textContent,
		demoTone: status.dataset.tone || '',
		widgetHidden: widget ? widget.hidden : null,
		widgetChildren: widget ? widget.children.length : 0,
		resultHidden: result.hidden,
		resultText: $('translation-demo-text').textContent,
		copyLabel: $('copy-translation-demo-label').textContent,
		activeId: document.activeElement ? document.activeElement.id || document.activeElement.tagName.toLowerCase() : '',
		activeOutline: document.activeElement ? getComputedStyle(document.activeElement).outlineStyle : '',
		activeOutlineWidth: document.activeElement ? getComputedStyle(document.activeElement).outlineWidth : '',
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
		bodyScrollWidth: document.body.scrollWidth,
		storage: { local: Object.keys(localStorage), session: Object.keys(sessionStorage), cookie: document.cookie },
		example: $('example-english')?.textContent.trim() || '',
		reset: $('reset-preview')?.textContent.trim() || '',
		scriptTags: [...document.querySelectorAll('script[src*="challenges.cloudflare.com"]')].map((s) => s.src),
	};
})()`;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c5-browser-test-'));
const fixture = path.join(stateDir, 'valid.wav');
fs.writeFileSync(fixture, makeWav(8000));
const [pagesPort, pagesInspector, chromePort] = await allocatePorts(3);
let pages = null;
let chrome = null;
let mainPage = null;
let timeoutPage = null;
let cancelPage = null;
let layoutPage = null;

async function loadClip(page) {
	await page.setFiles([fixture]);
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'clip ready');
}

async function fakeInfo(page) {
	return page.evaluate(`window.__turnstileFake ? ({
		renderCalls: window.__turnstileFake.renderCalls,
		removed: window.__turnstileFake.removed,
	}) : null`);
}

try {
	buildTestDist();
	pages = startProcess(
		process.execPath,
		[
			WRANGLER_BIN,
			'pages',
			'dev',
			TEST_DIST,
			'--ip',
			'127.0.0.1',
			'--port',
			String(pagesPort),
			'--inspector-port',
			String(pagesInspector),
			'--compatibility-date=2026-12-17',
			'--persist-to',
			path.join(stateDir, 'pages'),
			'--show-interactive-dev-session=false',
		],
		{
			cwd: PROJECT_ROOT,
			env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_REGISTRY_PATH: path.join(stateDir, 'registry') },
			stdio: ['ignore', 'pipe', 'pipe'],
		},
		'pages',
	);
	await waitForHttp(`http://127.0.0.1:${pagesPort}/`, (response) => response.status === 200);
	const base = `http://127.0.0.1:${pagesPort}`;
	chrome = await startChrome(chromePort, path.join(stateDir, 'chrome-profile'));
	mainPage = await createPage(chromePort, base);
	await loadClip(mainPage);

	currentSection = 'provider outage, throttle, configuration and generic failures reset sample and preserve clip';
	queueApi(mainPage, { status: 200, body: FIXTURE });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'initial success');
	let snap = await mainPage.evaluate(SNAP);
	check('initial success establishes a result and clip before provider failure flow', snap.resultHidden === false && snap.resultText === EXPECTED_TEXT && snap.clipState === 'ready' && snap.clipName === 'valid.wav' && snap.demoHidden === false, snap);

	queueApi(mainPage, { status: 503, body: { error: 'provider_unavailable' }, headers: { 'Retry-After': '45' } });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('simulated translation provider is temporarily unavailable')`, 8000, 'provider unavailable message');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after provider unavailable');
	await sleep(180);
	snap = await mainPage.evaluate(SNAP);
	let fake = await fakeInfo(mainPage);
	let tokens = apiTokens(mainPage);
	check('provider unavailable message is clear, keeps audio, shows retry time and clears old sample', snap.demoTone === 'error' && snap.demoStatus.includes('Your audio was kept') && snap.demoStatus.includes('Try again manually') && snap.demoStatus.includes('(in 45 seconds)') && snap.demoStatus.includes('UTC') && snap.demoStatus.includes('fixed sample') && snap.demoStatus.includes('does not translate your audio') && snap.resultHidden === true && snap.resultText === '' && snap.copyLabel === 'Copy sample text' && snap.clipState === 'ready' && snap.clipName === 'valid.wav' && Boolean(snap.playerSrc) && snap.widgetHidden === true && snap.widgetChildren === 0 && snap.demoDisabled === false && snap.cancelHidden === true, snap);
	check('provider unavailable uses fresh Turnstile verification and sends fixed JSON only', mainPage.apiEntries.length === 2 && mainPage.apiEntries.every((entry) => entry.postData === EXPECTED_BODY && entry.method === 'POST') && tokens[0] && tokens[1] && tokens[0] !== tokens[1] && mainPage.scriptEntries.length === 1 && fake.renderCalls.length === 2 && fake.removed.length === 2, { api: mainPage.apiEntries.length, tokens: tokens.length, script: mainPage.scriptEntries.length, renders: fake.renderCalls.length, removed: fake.removed.length });
	const unavailableStatus = snap.demoStatus;
	const apiCountAfterOutage = mainPage.apiEntries.length;
	await sleep(1200);
	snap = await mainPage.evaluate(SNAP);
	check('provider outage status does not tick or auto-retry', snap.demoStatus === unavailableStatus && mainPage.apiEntries.length === apiCountAfterOutage && (await fakeInfo(mainPage)).renderCalls.length === 2, { statusEqual: snap.demoStatus === unavailableStatus, api: mainPage.apiEntries.length });

	queueApi(mainPage, { status: 429, body: { error: 'provider_throttled' }, headers: { 'Retry-After': '120' } });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('asked us to slow down')`, 8000, 'provider throttle message');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after throttle');
	await sleep(150);
	snap = await mainPage.evaluate(SNAP);
	fake = await fakeInfo(mainPage);
	tokens = apiTokens(mainPage);
	check('provider throttling is distinct from local 429, honors Retry-After and keeps clip', snap.demoTone === 'error' && snap.demoStatus.includes('(in 120 seconds)') && snap.demoStatus.includes('fixed sample') && snap.resultHidden === true && snap.clipState === 'ready' && snap.widgetHidden === true && snap.demoDisabled === false && mainPage.apiEntries.length === 3 && tokens[2] !== tokens[1] && fake.renderCalls.length === 3 && fake.removed.length === 3, snap);
	const apiAfterThrottle = mainPage.apiEntries.length;
	await sleep(500);
	check('provider throttling does not auto-retry', mainPage.apiEntries.length === apiAfterThrottle, mainPage.apiEntries.length);

	queueApi(mainPage, { status: 503, body: { error: 'provider_configuration_error' } });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('not configured correctly')`, 8000, 'provider config message');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after config');
	snap = await mainPage.evaluate(SNAP);
	fake = await fakeInfo(mainPage);
	tokens = apiTokens(mainPage);
	check('provider configuration error is generic, keeps clip and never exposes credentials', snap.demoTone === 'error' && snap.demoStatus.includes('simulated translation provider is not configured correctly') && snap.demoStatus.includes('Your audio was kept') && !/secret|401|403|credential/i.test(snap.demoStatus) && snap.resultHidden === true && snap.clipState === 'ready' && mainPage.apiEntries.length === 4 && tokens[3] !== tokens[2] && fake.renderCalls.length === 4 && fake.removed.length === 4, snap);

	queueApi(mainPage, { status: 503, body: { error: 'provider_unavailable' } });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('temporarily unavailable')`, 8000, 'generic outage message');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after generic outage');
	await sleep(120);
	snap = await mainPage.evaluate(SNAP);
	check('provider outage without Retry-After gives manual retry guidance without invented clock time', snap.demoStatus.includes('Try again later by choosing Run translation demo') && !snap.demoStatus.includes('UTC') && !snap.demoStatus.includes('(in ') && snap.clipState === 'ready' && snap.resultHidden === true && mainPage.apiEntries.length === 5, snap);

	queueApi(mainPage, { status: 429, body: { error: 'client_minute' }, headers: { 'Retry-After': '60' } });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Short per-minute demo limit reached')`, 8000, 'local limit unchanged');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after local 429');
	snap = await mainPage.evaluate(SNAP);
	check('existing local limiter 429 message and Retry-After path remain unchanged', snap.demoTone === 'error' && snap.demoStatus.includes('allows 2 accepted requests') && snap.demoStatus.includes('(in 60 seconds)') && snap.clipState === 'ready' && snap.resultHidden === true && mainPage.apiEntries.length === 6, snap);

	queueApi(mainPage, { status: 200, body: FIXTURE });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'manual recovery after provider failures');
	await sleep(140);
	snap = await mainPage.evaluate(SNAP);
	fake = await fakeInfo(mainPage);
	tokens = apiTokens(mainPage);
	check('manual retry after provider failures requests fresh verification and returns fixture', snap.demoTone === '' && snap.demoStatus.includes('Simulated result ready') && snap.resultHidden === false && snap.resultText === EXPECTED_TEXT && snap.clipState === 'ready' && snap.demoDisabled === false && tokens.length === 7 && new Set(tokens).size === 7 && mainPage.scriptEntries.length === 1 && fake.renderCalls.length === 7 && fake.removed.length === 7, { tokens: tokens.length, unique: new Set(tokens).size, renders: fake.renderCalls.length, script: mainPage.scriptEntries.length, snap });
	check('sample token never appears in URL, request post data or browser storage', !mainPage.requests.some((request) => tokens.some((token) => token && (request.url.includes(token) || String(request.postData || '').includes(token)))) && snap.storage.local.length === 0 && snap.storage.session.length === 0 && snap.storage.cookie === '', { storage: snap.storage });
	results.notes.tokens.main = tokens;

	currentSection = 'browser request timeout and stale delayed response guard';
	timeoutPage = await createPage(chromePort, base, { initScript: TIMER_SCALE_INIT });
	await loadClip(timeoutPage);
	queueApi(timeoutPage, { status: 200, body: FIXTURE, delayMs: 320 });
	await timeoutPage.click('#run-translation-demo');
	await timeoutPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('The demo request timed out')`, 8000, 'client timeout');
	await timeoutPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after timeout');
	snap = await timeoutPage.evaluate(SNAP);
	fake = await fakeInfo(timeoutPage);
	check('bounded browser timeout shows timeout message, clears widget and keeps audio', snap.demoTone === 'error' && snap.demoStatus.includes('The demo request timed out. Your audio was kept') && snap.clipState === 'ready' && snap.clipName === 'valid.wav' && snap.resultHidden === true && snap.widgetHidden === true && snap.demoDisabled === false && snap.cancelHidden === true && fake.removed.length === 1 && timeoutPage.apiEntries.length === 1, snap);
	await sleep(450);
	snap = await timeoutPage.evaluate(SNAP);
	check('late response after browser timeout is ignored without changing status/result', snap.demoStatus.includes('The demo request timed out') && snap.resultHidden === true && timeoutPage.apiEntries.length === 1, snap);
	queueApi(timeoutPage, { status: 200, body: FIXTURE });
	await timeoutPage.click('#run-translation-demo');
	await timeoutPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'timeout retry result');
	snap = await timeoutPage.evaluate(SNAP);
	fake = await fakeInfo(timeoutPage);
	tokens = apiTokens(timeoutPage);
	check('manual retry after timeout uses fresh verification and succeeds', snap.resultHidden === false && snap.resultText === EXPECTED_TEXT && snap.clipState === 'ready' && fake.renderCalls.length === 2 && fake.removed.length === 2 && timeoutPage.apiEntries.length === 2 && tokens[0] !== tokens[1] && tokens[0].length > 0 && tokens[1].length > 0, { tokens, renders: fake.renderCalls.length, api: timeoutPage.apiEntries.length });
	results.notes.tokens.timeout = tokens;

	currentSection = 'cancellation during pending provider request and manual retry';
	cancelPage = await createPage(chromePort, base);
	await loadClip(cancelPage);
	queueApi(cancelPage, { status: 503, body: { error: 'provider_unavailable' }, headers: { 'Retry-After': '30' }, delayMs: 500 });
	await cancelPage.click('#run-translation-demo');
	await cancelPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Requesting the fixed demo sample')`, 5000, 'provider request pending');
	await cancelPage.waitFor(`document.getElementById('cancel-translation-demo').hidden === false`, 3000, 'cancel visible pending');
	await cancelPage.click('#cancel-translation-demo');
	await cancelPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Demo request canceled')`, 5000, 'provider canceled');
	await sleep(120);
	snap = await cancelPage.evaluate(SNAP);
	fake = await fakeInfo(cancelPage);
	check('Cancel during pending provider request keeps clip, hides cancel/result and removes widget', snap.demoStatus.includes('Demo request canceled. Your audio was kept') && snap.clipState === 'ready' && snap.clipName === 'valid.wav' && snap.resultHidden === true && snap.cancelHidden === true && snap.demoDisabled === false && snap.widgetHidden === true && cancelPage.apiEntries.length === 1 && fake.removed.length === 1, snap);
	await sleep(750);
	snap = await cancelPage.evaluate(SNAP);
	check('delayed response after cancellation is stale and ignored', snap.demoStatus.includes('Demo request canceled') && snap.resultHidden === true && cancelPage.apiEntries.length === 1, snap);
	queueApi(cancelPage, { status: 200, body: FIXTURE });
	await cancelPage.click('#run-translation-demo');
	await cancelPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'retry after cancel');
	snap = await cancelPage.evaluate(SNAP);
	fake = await fakeInfo(cancelPage);
	tokens = apiTokens(cancelPage);
	check('manual retry after provider cancellation requires fresh verification and succeeds', snap.resultHidden === false && snap.resultText === EXPECTED_TEXT && snap.clipState === 'ready' && cancelPage.apiEntries.length === 2 && fake.renderCalls.length === 2 && fake.removed.length === 2 && tokens[0] !== tokens[1], { tokens, renders: fake.renderCalls.length, api: cancelPage.apiEntries.length });
	results.notes.tokens.cancel = tokens;

	currentSection = 'responsive provider message, keyboard retry and static no-JS preservation';
	layoutPage = await createPage(chromePort, base);
	await loadClip(layoutPage);
	await layoutPage.setViewport(360, 800, true);
	queueApi(layoutPage, { status: 503, body: { error: 'provider_unavailable' }, headers: { 'Retry-After': '45' } });
	await layoutPage.click('#run-translation-demo');
	await layoutPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('temporarily unavailable')`, 8000, 'mobile provider message');
	await layoutPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'mobile provider idle');
	await sleep(120);
	snap = await layoutPage.evaluate(SNAP);
	fake = await fakeInfo(layoutPage);
	check('360px provider outage message has no horizontal overflow and uses compact inline widget', snap.scrollWidth <= snap.clientWidth && snap.bodyScrollWidth <= snap.clientWidth + 1 && snap.clipState === 'ready' && snap.resultHidden === true && fake.renderCalls[0].size === 'compact', { scrollWidth: snap.scrollWidth, clientWidth: snap.clientWidth, bodyScrollWidth: snap.bodyScrollWidth, widgetSize: fake.renderCalls[0].size });
	await layoutPage.setViewport(768, 900, false);
	await sleep(120);
	snap = await layoutPage.evaluate(SNAP);
	check('768px provider error state has no horizontal overflow', snap.scrollWidth <= snap.clientWidth && snap.bodyScrollWidth <= snap.clientWidth + 1, { scrollWidth: snap.scrollWidth, clientWidth: snap.clientWidth });
	await layoutPage.setViewport(1440, 1200, false);
	await layoutPage.evaluate(`document.getElementById('remove-audio').focus()`);
	for (let step = 0; step < 12; step += 1) {
		await layoutPage.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
		await layoutPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
		await sleep(120);
		snap = await layoutPage.evaluate(SNAP);
		if (snap.activeId === 'run-translation-demo') break;
	}
	check('keyboard Tab reaches Run with visible focus after provider error', snap.activeId === 'run-translation-demo' && snap.activeOutline !== 'none' && parseFloat(snap.activeOutlineWidth || '0') > 0, snap);
	queueApi(layoutPage, { status: 200, body: FIXTURE });
	await layoutPage.key('Enter', 'Enter', 13);
	await layoutPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'keyboard recovery result');
	snap = await layoutPage.evaluate(SNAP);
	fake = await fakeInfo(layoutPage);
	tokens = apiTokens(layoutPage);
	check('keyboard Enter after provider error triggers fresh verification and manual recovery', snap.resultHidden === false && snap.resultText === EXPECTED_TEXT && snap.clipState === 'ready' && layoutPage.apiEntries.length === 2 && fake.renderCalls.length === 2 && fake.removed.length === 2 && tokens[0] !== tokens[1], { tokens, renders: fake.renderCalls.length, api: layoutPage.apiEntries.length });
	results.notes.tokens.layout = tokens;

	const noJsPage = await createPage(chromePort, base);
	const noJsSnap = await noJsPage.evaluate(SNAP);
	check('no-JS keeps static example and hides provider/demo controls without loading Turnstile or API', noJsSnap.example === 'The meeting isn’t at two. It’s at three.' && noJsSnap.reset === 'Reset example' && noJsSnap.demoHidden === true && noJsSnap.widgetHidden === true && noJsSnap.scriptTags.length === 0 && noJsPage.scriptEntries.length === 0 && noJsPage.apiEntries.length === 0, noJsSnap);

	currentSection = 'offline provider browser exceptions and request invariants';
	const allPages = [mainPage, timeoutPage, cancelPage, layoutPage, noJsPage];
	const allExceptions = allPages.flatMap((page) => page.errors.filter((error) => error.type === 'exception'));
	check('provider browser flows have no uncaught exceptions', allExceptions.length === 0, allExceptions);
	const allApiPages = [mainPage, timeoutPage, cancelPage, layoutPage];
	check('all intercepted API requests use exact fixed JSON POST body', allApiPages.every((page) => page.apiEntries.every((entry) => entry.method === 'POST' && entry.postData === EXPECTED_BODY)), 'fixed body per request');
	check('all provider requests carry a nonempty bounded dedicated token header and no cookie', allApiPages.every((page) => apiTokens(page).every((token) => token.length > 0 && token.length <= 2048) && page.apiEntries.every((entry) => !entry.headers.cookie && !entry.headers.referer)), 'token header invariants');
	const finalStorage = {};
	for (const page of allPages) {
		const pageSnap = await page.evaluate(SNAP);
		finalStorage[page.id] = pageSnap.storage;
	}
	check('all pages keep token out of URLs, request bodies and browser storage', allApiPages.every((page) => {
		const pageTokens = apiTokens(page);
		return !page.requests.some((request) => pageTokens.some((token) => token && (request.url.includes(token) || String(request.postData || '').includes(token))));
	}) && Object.values(finalStorage).every((storage) => storage.local.length === 0 && storage.session.length === 0 && storage.cookie === ''), { storage: finalStorage });

	results.notes.completedAt = new Date().toISOString();
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'Provider circuit browser test completed without exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-100).join(''));
} finally {
	for (const page of [mainPage, timeoutPage, cancelPage, layoutPage]) {
		try {
			if (page) await page.send('Fetch.disable');
		} catch {}
	}
	stopTree(chrome);
	stopTree(pages);
	await sleep(350);
	fs.rmSync(TEST_DIST, { recursive: true, force: true });
	fs.rmSync(stateDir, { recursive: true, force: true });
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} provider circuit browser checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 8), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
