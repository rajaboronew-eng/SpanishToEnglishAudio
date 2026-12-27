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
	process.env.PHASE3C4_TURNSTILE_BROWSER_RESULTS ||
	path.join(os.tmpdir(), 'phase3c4-turnstile-browser-results.json');
const TEST_DIST = path.join(PROJECT_ROOT, '.wrangler', 'phase3c4-test-dist');
const TEST_SITEKEY = '1x00000000000000000000AA';
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';
const FIXTURE = {
	mode: 'mock',
	sourceLanguage: 'es',
	targetLanguage: 'en',
	text: EXPECTED_TEXT,
};

const results = { checks: [], failures: [], notes: {} };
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
			const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
			if (predicate(res)) return res;
			last = `HTTP ${res.status}`;
		} catch (error) {
			last = String(error?.message || error);
		}
		await sleep(200);
	}
	throw new Error(`Timed out waiting for ${url}: ${last}\n${logs.slice(-80).join('')}`);
}

function buildTestDist() {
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
	if (result.status !== 0) throw new Error(`Temporary Turnstile build failed:\n${result.stdout}\n${result.stderr}`);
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
			fake.renderCalls.push({
				id,
				sitekey: options.sitekey,
				action: options.action,
				theme: options.theme,
				size: options.size,
				hasCallback: typeof options.callback === 'function',
				hasErrorCallback: typeof options['error-callback'] === 'function',
				hasExpiredCallback: typeof options['expired-callback'] === 'function',
				hasTimeoutCallback: typeof options['timeout-callback'] === 'function',
			});
			const active = () => !fake.removed.includes(id);
			const fire = () => {
				if (!active()) return;
				if (fake.mode === 'pass') options.callback('dummy-token-' + id);
				else if (fake.mode === 'error') options['error-callback'] && options['error-callback']('200500');
				else if (fake.mode === 'expired') options['expired-callback'] && options['expired-callback']();
				else if (fake.mode === 'timeout-callback') options['timeout-callback'] && options['timeout-callback']();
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
	await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, (res) => res.ok);
	return proc;
}

async function createPage(debugPort, origin, { initScript = '', disableScripts = false } = {}) {
	const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
	if (!res.ok) throw new Error(`Could not open tab: ${res.status}`);
	const info = await res.json();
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
		scriptEntries: [],
		scriptHolds: [],
		apiMode: 'success',
		apiStatus: 200,
		apiBody: JSON.stringify(FIXTURE),
		apiHeaders: {},
		scriptMode: 'fulfill',
	};
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const id = nextId++;
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	ws.addEventListener('message', (event) => {
		const msg = JSON.parse(event.data);
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
			else resolve(msg.result);
			return;
		}
		if (msg.method === 'Runtime.exceptionThrown') {
			page.errors.push({ type: 'exception', text: msg.params.exceptionDetails.text, description: msg.params.exceptionDetails.exception?.description || '' });
		}
		if (msg.method === 'Network.requestWillBeSent') {
			const request = msg.params.request;
			page.requests.push({
				url: request.url,
				method: request.method,
				type: msg.params.type,
				postData: request.postData ?? null,
				headers: normalizeHeaders(request.headers),
			});
		}
		const arr = listeners.get(msg.method);
		if (arr) for (const fn of [...arr]) fn(msg.params);
	});
	const on = (method, fn) => {
		const arr = listeners.get(method) || [];
		arr.push(fn);
		listeners.set(method, arr);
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
		const result = await send('Runtime.evaluate', {
			expression,
			awaitPromise: true,
			returnByValue: true,
			userGesture: true,
		});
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
		await sleep(120);
		await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
		await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
		await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
		await sleep(100);
	};
	page.setFiles = async (filePaths) => {
		const rootDoc = await send('DOM.getDocument', { depth: 0, pierce: true });
		const node = await send('DOM.querySelector', { nodeId: rootDoc.root.nodeId, selector: '#audio-file-input' });
		if (!node.nodeId) throw new Error('file input not found');
		await send('DOM.setFileInputFiles', { files: filePaths, nodeId: node.nodeId });
		await sleep(35);
		const count = await page.evaluate(`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`);
		if (count > 0) {
			await page.evaluate(`document.getElementById('audio-file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
		}
		await sleep(40);
	};
	page.setViewport = async (width, height, mobile = false) => {
		await send('Emulation.setDeviceMetricsOverride', {
			width,
			height,
			deviceScaleFactor: mobile ? 2 : 1,
			mobile,
			screenWidth: width,
			screenHeight: height,
		});
		await sleep(180);
	};
	page.key = async (key, code, keyCode) => {
		await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		if (key === 'Enter') {
			await send('Input.dispatchKeyEvent', { type: 'char', key, text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		}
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
				if (page.apiMode === 'hold') return;
				let status = page.apiStatus;
				let body = page.apiBody;
				let headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...page.apiHeaders };
				if (page.apiMode === '429') {
					status = 429;
					body = JSON.stringify({ error: 'client_minute' });
					headers = { ...headers, 'Retry-After': '60' };
				} else if (page.apiMode === '403') {
					status = 403;
					body = JSON.stringify({ error: 'verification_failed' });
				} else if (page.apiMode === '503') {
					status = 503;
					body = JSON.stringify({ error: 'verification_unavailable' });
				}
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
				if (page.scriptMode === 'hold') {
					page.scriptHolds.push(params);
					return;
				}
				if (page.scriptMode === 'fail') {
					try {
						await send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Failed' });
					} catch {}
					return;
				}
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
	try {
		await send('Browser.grantPermissions', { origin, permissions: ['audioCapture'] });
	} catch {}
	await send('Fetch.enable', {
		patterns: [
			{ urlPattern: '*challenges.cloudflare.com/turnstile/v0/api.js*', requestStage: 'Request' },
			{ urlPattern: '*/api/translate*', requestStage: 'Request' },
		],
	});
	if (initScript) await send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
	if (disableScripts) await send('Emulation.setScriptExecutionDisabled', { value: true });
	await page.navigate(`${origin}/`);
	page.interceptState = 'enabled';
	return page;
}

function setFakeMode(page, mode) {
	return page.evaluate(`(() => {
		window.__turnstileMode = ${JSON.stringify(mode)};
		if (window.__turnstileFake) window.__turnstileFake.mode = ${JSON.stringify(mode)};
		return true;
	})()`);
}

const SNAP = `(() => {
	const $ = (id) => document.getElementById(id);
	const widget = $('turnstile-widget');
	const status = $('translation-demo-status');
	const result = $('translation-demo-result');
	return {
		clipState: $('local-audio').dataset.state,
		clipName: $('local-audio-name').textContent,
		clipHidden: $('local-audio-clip').hidden,
		playerSrc: $('local-audio-player').getAttribute('src'),
		localErrorHidden: $('local-audio-error').hidden,
		demoHidden: $('translation-demo').hidden,
		demoDisabled: $('run-translation-demo').disabled,
		cancelHidden: $('cancel-translation-demo').hidden,
		demoStatus: status.textContent,
		demoTone: status.dataset.tone || '',
		widgetHidden: widget ? widget.hidden : null,
		widgetChildren: widget ? widget.children.length : 0,
		widgetRect: widget ? (() => { const r = widget.getBoundingClientRect(); return { width: r.width, height: r.height }; })() : null,
		resultHidden: result.hidden,
		resultText: $('translation-demo-text').textContent,
		noteVisible: (() => { const el = $('translation-demo-turnstile-note'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })(),
		noteText: $('translation-demo-turnstile-note')?.textContent.trim() || '',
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

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c4-browser-test-'));
const fixture = path.join(stateDir, 'valid.wav');
const fixture2 = path.join(stateDir, 'valid-2.wav');
fs.writeFileSync(fixture, makeWav(8000));
fs.writeFileSync(fixture2, makeWav(16000));
const [pagesPort, pagesInspector, chromePort] = await allocatePorts(3);
let pages = null;
let chrome = null;
let mainPage = null;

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
	await waitForHttp(`http://127.0.0.1:${pagesPort}/`, (res) => res.status === 200);
	const base = `http://127.0.0.1:${pagesPort}`;
	chrome = await startChrome(chromePort, path.join(stateDir, 'chrome-profile'));

	currentSection = 'no script before explicit action; pass flow and headers';
	mainPage = await createPage(chromePort, base);
	let snap = await mainPage.evaluate(SNAP);
	check('Turnstile build starts with demo hidden and no script loaded', snap.demoHidden === true && snap.scriptTags.length === 0, snap);
	await mainPage.setFiles([fixture]);
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'clip ready');
	await mainPage.evaluate(`document.getElementById('local-audio-player').play()`);
	await sleep(200);
	await mainPage.evaluate(`document.getElementById('local-audio-player').pause()`);
	snap = await mainPage.evaluate(SNAP);
	check('clip ready shows Cloudflare notice before action and no script', snap.demoHidden === false && snap.noteVisible === true && snap.noteText.includes('Cloudflare Turnstile receives a verification request') && snap.noteText.includes('Your audio stays on this device') && snap.scriptTags.length === 0, snap);
	check('file selection and playback make no Cloudflare or API request', mainPage.scriptEntries.length === 0 && mainPage.apiEntries.length === 0, { script: mainPage.scriptEntries.length, api: mainPage.apiEntries.length });

	await mainPage.click('#replace-audio');
	await mainPage.click('label[for="mode-record"]');
	await mainPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'record enabled');
	await mainPage.click('#start-recording');
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 5000, 'recording');
	await sleep(500);
	await mainPage.click('#stop-recording');
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'recording ready');
	check('recording start/finalize makes no Cloudflare or API request', mainPage.scriptEntries.length === 0 && mainPage.apiEntries.length === 0, { script: mainPage.scriptEntries.length, api: mainPage.apiEntries.length });
	await mainPage.evaluate(`document.getElementById('remove-audio').click()`);
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, 5000, 'idle');
	await mainPage.click('label[for="mode-upload"]');
	await mainPage.setFiles([fixture]);
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'clip ready 2');

	await setFakeMode(mainPage, 'pass');
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'first result');
	await sleep(250);
	snap = await mainPage.evaluate(SNAP);
	let fake = await mainPage.evaluate(`window.__turnstileFake ? ({
		renderCalls: window.__turnstileFake.renderCalls,
		removed: window.__turnstileFake.removed,
	}) : null`);
	const firstApi = mainPage.apiEntries[0];
	const firstToken = firstApi?.headers['x-turnstile-token'] || '';
	check('one explicit Run loads Turnstile script once and renders inline widget with action/sitekey/callbacks', mainPage.scriptEntries.length === 1 && fake?.renderCalls.length === 1 && fake.renderCalls[0].sitekey === TEST_SITEKEY && fake.renderCalls[0].action === 'translation_demo' && fake.renderCalls[0].theme === 'light' && fake.renderCalls[0].size === 'normal' && fake.renderCalls[0].hasCallback && fake.renderCalls[0].hasErrorCallback && fake.renderCalls[0].hasExpiredCallback && fake.renderCalls[0].hasTimeoutCallback, { script: mainPage.scriptEntries.length, fake });
	check('one fixed JSON POST carries dedicated token header and no media/file metadata', mainPage.apiEntries.length === 1 && firstApi?.method === 'POST' && firstApi?.postData === EXPECTED_BODY && firstToken.length > 0 && firstToken.length <= 2048 && !firstApi?.headers.cookie && !firstApi?.headers.referer && !/valid\.wav|audio|filename|size|duration|transcript/i.test(JSON.stringify(firstApi?.headers) + String(firstApi?.postData || '')), { api: mainPage.apiEntries.length, body: firstApi?.postData, tokenLength: firstToken.length, headers: firstApi ? { cookie: firstApi.headers.cookie, referer: firstApi.headers.referer, contentType: firstApi.headers['content-type'] } : null });
	check('result is fixture, widget removed/hidden, clip preserved and Run re-enabled', snap.resultHidden === false && snap.resultText === EXPECTED_TEXT && snap.widgetHidden === true && snap.widgetChildren === 0 && snap.clipName === 'valid.wav' && snap.demoDisabled === false && fake.removed.length === 1, { snap, removed: fake.removed });
	const tokenLocation = mainPage.requests.some((r) => r.url.includes(firstToken) || String(r.postData || '').includes(firstToken));
	check('token is absent from URLs/postData/browser storage/history and page has no detected token', !tokenLocation && snap.storage.local.length === 0 && snap.storage.session.length === 0 && snap.storage.cookie === '', { tokenLocation, storage: snap.storage });
	results.notes.firstTokenLength = firstToken.length;

	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('translation-demo-result').hidden && document.getElementById('run-translation-demo').disabled === false`, 8000, 'second result');
	await sleep(180);
	await sleep(200);
	fake = await mainPage.evaluate(`window.__turnstileFake ? ({ renderCalls: window.__turnstileFake.renderCalls, removed: window.__turnstileFake.removed }) : null`);
	const secondApi = mainPage.apiEntries[1];
	const secondToken = secondApi?.headers['x-turnstile-token'] || '';
	check('second Run reuses loaded script once, renders a fresh widget and sends fresh token', mainPage.scriptEntries.length === 1 && fake?.renderCalls.length === 2 && fake.removed.length === 2 && mainPage.apiEntries.length === 2 && secondApi?.postData === EXPECTED_BODY && secondToken.length > 0 && secondToken !== firstToken && (await mainPage.evaluate(`document.getElementById('turnstile-widget').hidden`)) === true, { script: mainPage.scriptEntries.length, renders: fake?.renderCalls.length, removed: fake?.removed.length, api: mainPage.apiEntries.length, tokenLength: secondToken.length, tokensDiffer: secondToken !== firstToken });

	currentSection = 'repeated clicks, cancellation and stale callback guard';
	await mainPage.evaluate(`document.getElementById('remove-audio').click()`);
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, 5000, 'idle after remove');
	await mainPage.setFiles([fixture]);
	await mainPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'clip ready 3');
	await setFakeMode(mainPage, 'manual');
	const rendersBeforeManual = await mainPage.evaluate(`window.__turnstileFake.renderCalls.length`);
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('turnstile-widget').hidden && window.__turnstileFake.renderCalls.length === ${rendersBeforeManual + 1}`, 5000, 'manual widget pending');
	const manualWidgetId = await mainPage.evaluate(`window.__turnstileFake.currentManualId`);
	const manualSnap = await mainPage.evaluate(SNAP);
	check('verification pending announces Cloudflare and disables Run/reveals Cancel', manualSnap.demoDisabled === true && manualSnap.cancelHidden === false && manualSnap.demoStatus.includes('Preparing Cloudflare Turnstile verification') && manualSnap.widgetHidden === false, manualSnap);
	const apiCountBefore = mainPage.apiEntries.length;
	await mainPage.evaluate(`(() => { const b = document.getElementById('run-translation-demo'); b.click(); b.dispatchEvent(new MouseEvent('click', { bubbles: true })); })()`);
	await sleep(250);
	check('repeated clicks while verification pending add no script/widget/POST', mainPage.scriptEntries.length === 1 && (await mainPage.evaluate(`window.__turnstileFake.renderCalls.length`)) === rendersBeforeManual + 1 && mainPage.apiEntries.length === apiCountBefore, { script: mainPage.scriptEntries.length, renders: await mainPage.evaluate(`window.__turnstileFake.renderCalls.length`), api: mainPage.apiEntries.length });
	await mainPage.click('#cancel-translation-demo');
	await sleep(180);
	snap = await mainPage.evaluate(SNAP);
	check('Cancel during verification removes widget and keeps clip with polite status', snap.demoStatus.includes('Demo request canceled') && snap.demoDisabled === false && snap.cancelHidden === true && snap.widgetHidden === true && snap.clipState === 'ready' && snap.clipName === 'valid.wav' && mainPage.apiEntries.length === apiCountBefore, snap);
	await mainPage.evaluate(`window.__fireTurnstile(${JSON.stringify(manualWidgetId)}, 'stale-token-after-cancel')`);
	await sleep(300);
	snap = await mainPage.evaluate(SNAP);
	check('stale callback after cancellation is ignored', mainPage.apiEntries.length === apiCountBefore && snap.resultHidden === true && snap.demoHidden === false && snap.demoStatus.includes('Demo request canceled'), snap);
	await setFakeMode(mainPage, 'pass');
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'fresh result after cancel');
	const afterCancelRetry = mainPage.apiEntries[mainPage.apiEntries.length - 1];
	const afterCancelToken = afterCancelRetry?.headers['x-turnstile-token'] || '';
	check('manual retry after cancellation requires fresh widget and token', mainPage.apiEntries.length === apiCountBefore + 1 && afterCancelRetry?.postData === EXPECTED_BODY && afterCancelToken.length > 0 && afterCancelToken !== 'stale-token-after-cancel' && (await mainPage.evaluate(`window.__turnstileFake.renderCalls.length`)) === rendersBeforeManual + 2, { api: mainPage.apiEntries.length, renders: await mainPage.evaluate(`window.__turnstileFake.renderCalls.length`), tokenLength: afterCancelToken.length });

	currentSection = '429 and server error reset widget and require fresh verification';
	mainPage.apiMode = '429';
	const before429 = mainPage.apiEntries.length;
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Short per-minute demo limit reached')`, 8000, '429 message');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after 429');
	await sleep(300);
	snap = await mainPage.evaluate(SNAP);
	check('429 after verification resets widget, keeps clip and shows existing retry message', snap.demoStatus.includes('Short per-minute demo limit reached') && snap.resultHidden === true && snap.widgetHidden === true && snap.clipName === 'valid.wav' && snap.demoDisabled === false && mainPage.apiEntries.length === before429 + 1, snap);
	const after429Count = mainPage.apiEntries.length;
	await sleep(600);
	check('429 does not auto-retry verification or POST', mainPage.apiEntries.length === after429Count, { api: mainPage.apiEntries.length });
	mainPage.apiMode = '503';
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Verification is temporarily unavailable')`, 8000, '503 message');
	await mainPage.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'idle after 503');
	check('503 after successful verification is explained and keeps clip', (await mainPage.evaluate(SNAP)).clipName === 'valid.wav' && (await mainPage.evaluate(SNAP)).widgetHidden === true, await mainPage.evaluate(SNAP));
	mainPage.apiMode = 'success';
	const beforeRecovery = mainPage.apiEntries.length;
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'result after 503');
	check('manual retry after 503 re-verifies and succeeds with fresh widget', mainPage.apiEntries.length === beforeRecovery + 1 && (await mainPage.evaluate(SNAP)).resultText === EXPECTED_TEXT, { api: mainPage.apiEntries.length });

	currentSection = 'script blocked, offline, widget error/expiry/timeout and verification timeout';
	const blockedPage = await createPage(chromePort, base);
	blockedPage.scriptMode = 'fail';
	await blockedPage.setFiles([fixture]);
	await blockedPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'blocked page ready');
	await blockedPage.click('#run-translation-demo');
	await blockedPage.waitFor(`document.getElementById('translation-demo-status').dataset.tone === 'error'`, 8000, 'blocked script error');
	snap = await blockedPage.evaluate(SNAP);
	check('blocked Turnstile script shows clear error, keeps clip and does not POST or retry automatically', snap.demoStatus.includes('couldn’t load') && snap.demoHidden === false && snap.clipState === 'ready' && snap.resultHidden === true && snap.demoDisabled === false && snap.cancelHidden === true && blockedPage.scriptEntries.length === 1 && blockedPage.apiEntries.length === 0 && snap.scriptTags.length <= 1, { snap, script: blockedPage.scriptEntries.length, api: blockedPage.apiEntries.length });
	await sleep(500);
	check('blocked script produces no automatic retry', blockedPage.scriptEntries.length === 1 && blockedPage.apiEntries.length === 0, { script: blockedPage.scriptEntries.length, api: blockedPage.apiEntries.length });
	blockedPage.scriptMode = 'fulfill';
	await setFakeMode(blockedPage, 'pass');
	await blockedPage.click('#run-translation-demo');
	await blockedPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 10000, 'blocked retry result');
	check('manual retry after blocked script reloads and succeeds with one POST', blockedPage.scriptEntries.length === 2 && blockedPage.apiEntries.length === 1 && blockedPage.apiEntries[0].postData === EXPECTED_BODY && (await blockedPage.evaluate(SNAP)).scriptTags.length <= 1, { script: blockedPage.scriptEntries.length, api: blockedPage.apiEntries.length });

	const errorPage = await createPage(chromePort, base);
	await errorPage.setFiles([fixture]);
	await errorPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'error page ready');
	await setFakeMode(errorPage, 'error');
	await errorPage.click('#run-translation-demo');
	await errorPage.waitFor(`document.getElementById('translation-demo-status').dataset.tone === 'error'`, 8000, 'widget error');
	snap = await errorPage.evaluate(SNAP);
	check('widget error callback shows error, removes widget, keeps clip, no POST', snap.demoStatus.includes('reported an error') && snap.widgetHidden === true && snap.clipState === 'ready' && snap.demoDisabled === false && errorPage.apiEntries.length === 0, snap);
	await setFakeMode(errorPage, 'expired');
	await errorPage.click('#run-translation-demo');
	await errorPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('expired')`, 8000, 'expired callback');
	snap = await errorPage.evaluate(SNAP);
	check('expired callback shows fresh-verification message and no POST', snap.demoStatus.includes('Cloudflare verification expired') && snap.widgetHidden === true && errorPage.apiEntries.length === 0, snap);
	await setFakeMode(errorPage, 'timeout-callback');
	await errorPage.click('#run-translation-demo');
	await errorPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('timed out')`, 8000, 'timeout callback');
	snap = await errorPage.evaluate(SNAP);
	check('widget timeout callback shows timed-out message and no POST', snap.demoStatus.includes('Cloudflare verification timed out') && snap.widgetHidden === true && errorPage.apiEntries.length === 0, snap);
	await setFakeMode(errorPage, 'pass');
	await errorPage.click('#run-translation-demo');
	await errorPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'success after widget errors');
	check('manual retry after widget failures renders fresh widget and succeeds once', errorPage.scriptEntries.length === 1 && errorPage.apiEntries.length === 1 && errorPage.apiEntries[0].postData === EXPECTED_BODY, { script: errorPage.scriptEntries.length, api: errorPage.apiEntries.length });

	const offlinePage = await createPage(chromePort, base);
	await offlinePage.setFiles([fixture]);
	await offlinePage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'offline page ready');
	await offlinePage.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
	await sleep(180);
	await setFakeMode(offlinePage, 'pass');
	await offlinePage.click('#run-translation-demo');
	await offlinePage.waitFor(`document.getElementById('translation-demo-status').dataset.tone === 'error'`, 8000, 'offline verification error');
	snap = await offlinePage.evaluate(SNAP);
	check('offline verification fails without loading script/POST and keeps clip', snap.demoStatus.includes('offline') && snap.clipState === 'ready' && snap.demoHidden === false && snap.demoDisabled === false && offlinePage.scriptEntries.length === 0 && offlinePage.apiEntries.length === 0, { snap, script: offlinePage.scriptEntries.length, api: offlinePage.apiEntries.length });
	await offlinePage.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
	await sleep(180);
	await offlinePage.click('#run-translation-demo');
	await offlinePage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 10000, 'offline recovery result');
	check('manual retry after reconnect loads script and succeeds', offlinePage.scriptEntries.length === 1 && offlinePage.apiEntries.length === 1 && (await offlinePage.evaluate(SNAP)).resultText === EXPECTED_TEXT, { script: offlinePage.scriptEntries.length, api: offlinePage.apiEntries.length });

	const timeoutPage = await createPage(chromePort, base, { initScript: TIMER_SCALE_INIT });
	await timeoutPage.setFiles([fixture]);
	await timeoutPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'timeout page ready');
	await setFakeMode(timeoutPage, 'none');
	await timeoutPage.click('#run-translation-demo');
	await timeoutPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('timed out')`, 5000, 'verification timeout');
	snap = await timeoutPage.evaluate(SNAP);
	check('bounded verification timeout clears widget, keeps clip and adds no POST', snap.demoStatus.includes('Cloudflare verification timed out') && snap.widgetHidden === true && snap.clipState === 'ready' && snap.demoDisabled === false && timeoutPage.apiEntries.length === 0, snap);
	await setFakeMode(timeoutPage, 'pass');
	await timeoutPage.click('#run-translation-demo');
	await timeoutPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'timeout retry result');
	check('manual retry after verification timeout succeeds with fresh widget', timeoutPage.apiEntries.length === 1 && (await timeoutPage.evaluate(`window.__turnstileFake.renderCalls.length`)) === 2, { api: timeoutPage.apiEntries.length });

	const scriptTimeoutPage = await createPage(chromePort, base, { initScript: TIMER_SCALE_INIT });
	scriptTimeoutPage.scriptMode = 'hold';
	await scriptTimeoutPage.setFiles([fixture]);
	await scriptTimeoutPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'script timeout page ready');
	await setFakeMode(scriptTimeoutPage, 'pass');
	await scriptTimeoutPage.click('#run-translation-demo');
	await scriptTimeoutPage.waitFor(`document.getElementById('translation-demo-status').dataset.tone === 'error'`, 5000, 'script timeout error');
	snap = await scriptTimeoutPage.evaluate(SNAP);
	check('blocked script timeout shows error, keeps clip and no POST/widget', snap.demoStatus.includes('took too long to load') && snap.clipState === 'ready' && snap.widgetHidden === true && scriptTimeoutPage.apiEntries.length === 0 && scriptTimeoutPage.scriptEntries.length === 1, { snap, script: scriptTimeoutPage.scriptEntries.length, api: scriptTimeoutPage.apiEntries.length });
	for (const held of scriptTimeoutPage.scriptHolds.splice(0)) {
		try {
			await scriptTimeoutPage.send('Fetch.failRequest', { requestId: held.requestId, errorReason: 'Aborted' });
		} catch {}
	}
	scriptTimeoutPage.scriptMode = 'fulfill';
	await scriptTimeoutPage.click('#run-translation-demo');
	await scriptTimeoutPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 10000, 'script timeout retry result');
	check('manual retry after script timeout succeeds and keeps one script element', scriptTimeoutPage.scriptEntries.length === 2 && scriptTimeoutPage.apiEntries.length === 1 && (await scriptTimeoutPage.evaluate(SNAP)).scriptTags.length <= 1, { script: scriptTimeoutPage.scriptEntries.length, api: scriptTimeoutPage.apiEntries.length });

	currentSection = 'invalidation on removal, replacement, mode, recording start and page exit';
	const invalidationPage = await createPage(chromePort, base);
	await invalidationPage.setFiles([fixture]);
	await invalidationPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'invalidation page ready');
	await setFakeMode(invalidationPage, 'manual');
	await invalidationPage.click('#run-translation-demo');
	await invalidationPage.waitFor(`window.__turnstileFake.renderCalls.length === 1`, 5000, 'manual widget 1');
	const removalWidgetId = await invalidationPage.evaluate(`window.__turnstileFake.currentManualId`);
	await invalidationPage.click('#remove-audio');
	await invalidationPage.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, 5000, 'idle after remove during verification');
	await invalidationPage.evaluate(`window.__fireTurnstile(${JSON.stringify(removalWidgetId)}, 'stale-remove-token')`);
	await sleep(300);
	snap = await invalidationPage.evaluate(SNAP);
	check('removal during verification cancels widget and ignores late callback', snap.clipHidden === true && snap.demoHidden === true && snap.widgetHidden === true && invalidationPage.apiEntries.length === 0, snap);

	await invalidationPage.setFiles([fixture]);
	await invalidationPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'ready before replacement');
	await invalidationPage.click('#run-translation-demo');
	await invalidationPage.waitFor(`window.__turnstileFake.renderCalls.length === 2`, 5000, 'manual widget 2');
	const replacementWidgetId = await invalidationPage.evaluate(`window.__turnstileFake.currentManualId`);
	await invalidationPage.setFiles([fixture2]);
	await invalidationPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready' && document.getElementById('local-audio-name').textContent === 'valid-2.wav'`, 10000, 'replacement ready');
	await invalidationPage.evaluate(`window.__fireTurnstile(${JSON.stringify(replacementWidgetId)}, 'stale-replace-token')`);
	await sleep(300);
	snap = await invalidationPage.evaluate(SNAP);
	check('replacement during verification cancels widget, ignores late callback and keeps new clip', snap.clipName === 'valid-2.wav' && snap.demoHidden === false && snap.widgetHidden === true && snap.resultHidden === true && invalidationPage.apiEntries.length === 0, snap);

	await invalidationPage.click('#run-translation-demo');
	await invalidationPage.waitFor(`window.__turnstileFake.renderCalls.length === 3`, 5000, 'manual widget 3');
	const modeWidgetId = await invalidationPage.evaluate(`window.__turnstileFake.currentManualId`);
	await invalidationPage.click('#replace-audio');
	await invalidationPage.click('label[for="mode-record"]');
	await sleep(180);
	await invalidationPage.evaluate(`window.__fireTurnstile(${JSON.stringify(modeWidgetId)}, 'stale-mode-token')`);
	await sleep(250);
	snap = await invalidationPage.evaluate(SNAP);
	check('mode change during verification cancels widget and ignores late callback', snap.widgetHidden === true && snap.cancelHidden === true && snap.demoDisabled === false && invalidationPage.apiEntries.length === 0, snap);

	await invalidationPage.click('#run-translation-demo');
	await invalidationPage.waitFor(`window.__turnstileFake.renderCalls.length === 4`, 5000, 'manual widget 4 in record mode');
	const recordingWidgetId = await invalidationPage.evaluate(`window.__turnstileFake.currentManualId`);
	await invalidationPage.click('#start-recording');
	await invalidationPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 5000, 'recording starts while verification pending');
	await invalidationPage.evaluate(`window.__fireTurnstile(${JSON.stringify(recordingWidgetId)}, 'stale-recording-token')`);
	await sleep(250);
	snap = await invalidationPage.evaluate(SNAP);
	check('recording start cancels pending verification and ignores late callback', snap.clipState === 'recording' && snap.demoHidden === true && invalidationPage.apiEntries.length === 0, snap);
	await invalidationPage.click('#cancel-recording');
	await invalidationPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 5000, 'ready after cancel recording');
	await invalidationPage.click('#run-translation-demo');
	await invalidationPage.waitFor(`window.__turnstileFake.renderCalls.length === 5`, 5000, 'manual widget 5');
	const pagehideWidgetId = await invalidationPage.evaluate(`window.__turnstileFake.currentManualId`);
	await invalidationPage.evaluate(`window.dispatchEvent(new PageTransitionEvent('pagehide'))`);
	await invalidationPage.evaluate(`window.__fireTurnstile(${JSON.stringify(pagehideWidgetId)}, 'stale-pagehide-token')`);
	await sleep(300);
	snap = await invalidationPage.evaluate(SNAP);
	check('pagehide cancels pending verification, releases clip and ignores late callback', snap.clipState === 'idle' && snap.clipHidden === true && snap.demoHidden === true && invalidationPage.apiEntries.length === 0, snap);

	currentSection = 'keyboard focus, compact widget, static example and routes';
	const layoutPage = await createPage(chromePort, base);
	await layoutPage.setFiles([fixture]);
	await layoutPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'layout page ready');
	await layoutPage.setViewport(360, 800, true);
	await setFakeMode(layoutPage, 'manual');
	await layoutPage.click('#run-translation-demo');
	await layoutPage.waitFor(`window.__turnstileFake.renderCalls.length === 1`, 5000, 'compact widget');
	let layoutFake = await layoutPage.evaluate(`window.__turnstileFake.renderCalls[0]`);
	snap = await layoutPage.evaluate(SNAP);
	check('small 360px viewport uses compact inline widget and has no horizontal overflow', layoutFake.size === 'compact' && snap.widgetHidden === false && snap.scrollWidth <= snap.clientWidth && snap.bodyScrollWidth <= snap.clientWidth + 1, { size: layoutFake.size, scrollWidth: snap.scrollWidth, clientWidth: snap.clientWidth });
	const compactId = await layoutPage.evaluate(`window.__turnstileFake.currentManualId`);
	await layoutPage.click('#cancel-translation-demo');
	await sleep(120);
	await layoutPage.setViewport(1440, 1200, false);
	await layoutPage.click('#run-translation-demo');
	await layoutPage.waitFor(`window.__turnstileFake.renderCalls.length === 2`, 5000, 'normal widget');
	layoutFake = await layoutPage.evaluate(`window.__turnstileFake.renderCalls[1]`);
	check('desktop viewport uses normal inline widget', layoutFake.size === 'normal', layoutFake);
	const normalId = await layoutPage.evaluate(`window.__turnstileFake.currentManualId`);
	await layoutPage.click('#cancel-translation-demo');
	await sleep(120);
	await layoutPage.evaluate(`document.getElementById('remove-audio').focus()`);
	for (let step = 0; step < 12; step += 1) {
		await layoutPage.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
		await layoutPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
		await sleep(120);
		snap = await layoutPage.evaluate(SNAP);
		if (snap.activeId === 'run-translation-demo') break;
	}
	check('keyboard Tab reaches Run with visible focus and static example remains independent', snap.activeId === 'run-translation-demo' && snap.activeOutline !== 'none' && parseFloat(snap.activeOutlineWidth || '0') > 0 && snap.example === 'The meeting isn’t at two. It’s at three.' && snap.reset === 'Reset example', snap);
	await setFakeMode(layoutPage, 'pass');
	await layoutPage.key('Enter', 'Enter', 13);
	await layoutPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'keyboard activated result');
	check('keyboard Enter activates fresh verification and result', layoutPage.scriptEntries.length === 1 && layoutPage.apiEntries.length === 1 && (await layoutPage.evaluate(SNAP)).resultText === EXPECTED_TEXT, { script: layoutPage.scriptEntries.length, api: layoutPage.apiEntries.length });
	results.notes.compactWidgetId = compactId;
	results.notes.normalWidgetId = normalId;

	for (const route of ['/', '/about/', '/contact/', '/methodology/', '/privacy/', '/terms/', '/guides/translate-spanish-voicemail/', '/guides/translate-spanish-voice-messages/']) {
		const res = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(5000) });
		const text = await res.text();
		const noindex = /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i.test(text);
		check(`route ${route} returns 200 with noindex`, res.status === 200 && noindex, { status: res.status, noindex });
		for (const [width, height, mobile] of [[360, 800, true], [768, 900, false], [1440, 1200, false]]) {
			await layoutPage.setViewport(width, height, mobile);
			await layoutPage.navigate(`${base}${route}`);
			const dims = await layoutPage.evaluate(`({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth })`);
			check(`${route} has no horizontal overflow at ${width}px`, dims.scrollWidth <= dims.clientWidth && dims.bodyScrollWidth <= dims.clientWidth + 1, dims);
		}
	}

	const noJsPage = await createPage(chromePort, base, { disableScripts: true });
	const noJsSnap = await noJsPage.evaluate(SNAP);
	check('no-JS keeps static example, hides demo/widget and loads no Turnstile script', noJsSnap.example === 'The meeting isn’t at two. It’s at three.' && noJsSnap.demoHidden === true && noJsSnap.widgetHidden === true && noJsSnap.scriptTags.length === 0, noJsSnap);
	check('no-JS page makes no Cloudflare or API request', noJsPage.scriptEntries.length === 0 && noJsPage.apiEntries.length === 0, { script: noJsPage.scriptEntries.length, api: noJsPage.apiEntries.length });

	currentSection = 'no unexpected external traffic in offline browser exceptions';
	const allErrors = [mainPage, blockedPage, errorPage, offlinePage, timeoutPage, scriptTimeoutPage, invalidationPage, layoutPage, noJsPage].flatMap((p) => p.errors.filter((e) => e.type === 'exception'));
	check('offline browser turnstile flows have no exceptions', allErrors.length === 0, allErrors);
	check('all browser API posts observed in this suite are exact fixed JSON', [mainPage, blockedPage, errorPage, offlinePage, timeoutPage, scriptTimeoutPage, invalidationPage, layoutPage].every((p) => p.apiEntries.every((entry) => entry.postData === EXPECTED_BODY && entry.method === 'POST')), 'fixed body per intercepted API request');

	results.notes.completedAt = new Date().toISOString();
	results.notes.tempStateDir = stateDir;
} catch (error) {
	results.failures.push({ section: currentSection, name: 'Turnstile browser test completed without exception', detail: error?.stack || String(error) });
	console.error(error?.stack || error);
	console.error(logs.slice(-100).join(''));
} finally {
	for (const page of [mainPage]) {
		try {
			if (page) await page.send('Fetch.disable');
		} catch {}
	}
	stopTree(chrome);
	stopTree(pages);
	await sleep(350);
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} Turnstile browser checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 8), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
