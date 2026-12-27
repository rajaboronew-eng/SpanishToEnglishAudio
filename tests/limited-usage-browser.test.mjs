import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const PAGES_DIST_DIR = process.env.PHASE3C_LIMITED_DIST || 'dist-limited';
const CHROME_PATH =
	process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const RESULTS_PATH =
	process.env.PHASE3C2_LIMITED_BROWSER_RESULTS || path.join(os.tmpdir(), 'phase3c2-limited-browser-results.json');
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';

const results = {
	checks: [],
	failures: [],
	notes: {
		statuses: [],
		httpStatuses: [],
		messages: {},
	},
};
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

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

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
	proc.stdout?.on('data', (chunk) => logs.push(`[${label}] ${chunk}`));
	proc.stderr?.on('data', (chunk) => logs.push(`[${label}] ${chunk}`));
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

function createWav(frequency, seconds = 0.7, sampleRate = 16000) {
	const samples = Math.floor(seconds * sampleRate);
	const dataSize = samples * 2;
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
	for (let i = 0; i < samples; i += 1) {
		const sample = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.25;
		buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
	}
	return buffer;
}

function limiterDbPath(stateDir, workerName) {
	const dir = path.join(stateDir, 'worker', 'v3', 'do', `${workerName}-LimitedUsageCounter`);
	if (!fs.existsSync(dir)) return null;
	const file = fs.readdirSync(dir).find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
	return file ? path.join(dir, file) : null;
}

function readRows(stateDir, workerName) {
	const dbPath = limiterDbPath(stateDir, workerName);
	if (!dbPath) return [];
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		try {
			return db
				.prepare('SELECT client, at_ms FROM demo_admissions ORDER BY at_ms ASC')
				.all()
				.map((row) => ({ client: String(row.client), atMs: Number(row.at_ms) }));
		} catch {
			return [];
		}
	} finally {
		db.close();
	}
}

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

async function openPage(debugPort, origin) {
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
	const errors = [];
	const page = {
		id: info.id,
		ws,
		errors,
		apiNetRequests: [],
		apiResponses: [],
		allRequests: [],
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
			errors.push({ type: 'exception', text: msg.params.exceptionDetails.text, description: msg.params.exceptionDetails.exception?.description || '' });
		}
		if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
			errors.push({ type: `console.${msg.params.type}`, text: msg.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ') });
		}
		if (msg.method === 'Network.requestWillBeSent') {
			const request = msg.params.request;
			const rec = {
				url: request.url,
				method: request.method,
				type: msg.params.type,
				postData: request.postData ?? null,
				headers: normalizeHeaders(request.headers),
			};
			page.allRequests.push(rec);
			if (rec.url.includes('/api/translate')) page.apiNetRequests.push(rec);
		}
		if (msg.method === 'Network.responseReceived' && msg.params.response.url.includes('/api/translate')) {
			page.apiResponses.push({
				url: msg.params.response.url,
				status: msg.params.response.status,
				headers: normalizeHeaders(msg.params.response.headers),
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
	page.waitFor = async (expression, timeout = 8000, label = expression) => {
		const start = Date.now();
		let lastError = '';
		while (Date.now() - start < timeout) {
			try {
				if (await page.evaluate(`Boolean(${expression})`)) return true;
			} catch (error) {
				lastError = String(error?.message || error);
			}
			await sleep(60);
		}
		throw new Error(`Timed out waiting for: ${label}${lastError ? ` (${lastError})` : ''}`);
	};
	page.navigate = async (url) => {
		const loaded = once('Page.loadEventFired', 15000);
		await send('Page.navigate', { url });
		await loaded;
		await page.waitFor(`document.readyState === 'complete'`, 8000, 'document complete');
		await sleep(180);
	};
	page.rect = (selector) =>
		page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, left: r.left, top: r.top }; })()`);
	page.click = async (selector) => {
		await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('missing ${selector}'); el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); })()`);
		await sleep(120);
		const rect = await page.rect(selector);
		if (!rect || rect.width === 0 || rect.height === 0) throw new Error(`Cannot click hidden/missing ${selector}`);
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
		await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
		await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
		await sleep(100);
	};
	page.setFiles = async (paths) => {
		const rootDoc = await send('DOM.getDocument', { depth: 0, pierce: true });
		const node = await send('DOM.querySelector', { nodeId: rootDoc.root.nodeId, selector: '#audio-file-input' });
		if (!node.nodeId) throw new Error('file input not found');
		await send('DOM.setFileInputFiles', { files: paths, nodeId: node.nodeId });
		await sleep(35);
		const count = await page.evaluate(`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`);
		if (count > 0 || paths.length === 0) {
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
		const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
		await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		if (text) {
			await send('Input.dispatchKeyEvent', { type: 'char', key, code, text, unmodifiedText: text, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		}
		await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
		await sleep(100);
	};
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Network.enable');
	await send('DOM.enable');
	try {
		await send('Browser.grantPermissions', { origin, permissions: ['audioCapture'] });
	} catch {}
	await page.navigate(`${origin}/`);
	return page;
}

function setupInterceptor(page) {
	const entries = [];
	let handler = null;
	const off = page.on('Fetch.requestPaused', (params) => {
		const entry = {
			params,
			url: params.request.url,
			method: params.request.method,
			headers: normalizeHeaders(params.request.headers),
			postData: params.request.postData ?? null,
		};
		entries.push(entry);
		void (async () => {
			try {
				if (entry.postData === null) {
					try {
						const result = await page.send('Fetch.getRequestPostData', { requestId: params.requestId });
						entry.postData = result.postData ?? null;
					} catch {}
				}
				if (handler) await handler(entry);
				else await page.send('Fetch.continueRequest', { requestId: params.requestId });
			} catch {}
		})();
	});
	return {
		entries,
		setHandler(fn) {
			handler = fn;
		},
		async enable() {
			await page.send('Fetch.enable', {
				patterns: [{ urlPattern: '*api/translate*', requestStage: 'Request' }],
			});
		},
		async continue(entry) {
			await page.send('Fetch.continueRequest', { requestId: entry.params.requestId });
		},
		async fulfillRateLimit(entry, reason, retryAfter) {
			await page.send('Fetch.fulfillRequest', {
				requestId: entry.params.requestId,
				responseCode: 429,
				responseHeaders: [
					{ name: 'Content-Type', value: 'application/json' },
					{ name: 'Cache-Control', value: 'no-store' },
					{ name: 'Retry-After', value: String(retryAfter) },
					{ name: 'X-Content-Type-Options', value: 'nosniff' },
				],
				body: Buffer.from(JSON.stringify({ error: reason }), 'utf8').toString('base64'),
			});
		},
		disable() {
			off();
		},
	};
}

const SNAP = `(() => {
	const $ = (id) => document.getElementById(id);
	const root = $('translation-demo');
	const result = $('translation-demo-result');
	const status = $('translation-demo-status');
	const local = $('local-audio');
	const active = document.activeElement;
	return {
		hidden: root ? root.hidden : null,
		statusText: status ? status.textContent : '',
		statusRole: status ? status.getAttribute('role') : null,
		statusLive: status ? status.getAttribute('aria-live') : null,
		statusAtomic: status ? status.getAttribute('aria-atomic') : null,
		resultHidden: result ? result.hidden : null,
		resultText: $('translation-demo-text')?.textContent || '',
		resultLabel: document.querySelector('.local-demo__result-label')?.textContent.trim() || '',
		explain: $('translation-demo-explain')?.textContent.trim() || '',
		limit: $('translation-demo-limit')?.textContent.trim() || '',
		runDisabled: $('run-translation-demo')?.disabled,
		cancelHidden: $('cancel-translation-demo')?.hidden,
		activeId: active ? active.id || active.tagName.toLowerCase() : '',
		activeFocusVisible: active && active.matches ? active.matches(':focus-visible') : false,
		activeOutline: active ? getComputedStyle(active).outlineStyle : '',
		activeOutlineWidth: active ? getComputedStyle(active).outlineWidth : '',
		state: local?.dataset.state,
		clipName: $('local-audio-name')?.textContent || '',
		playerSrc: $('local-audio-player')?.getAttribute('src') || '',
		exampleEnglish: $('example-english')?.textContent.trim() || '',
		resetText: $('reset-preview')?.textContent.trim() || '',
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
		bodyScrollWidth: document.body.scrollWidth,
	};
})()`;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c2-browser-test-'));
const workerName = `spanish-audio-limited-browser-${process.pid}-${Date.now()}`;
const fixture = path.join(stateDir, 'clip-a.wav');
fs.writeFileSync(fixture, createWav(440));
const [workerPort, pagesPort, workerInspector, pagesInspector, chromePort] = await allocatePorts(5);

let worker = null;
let pages = null;
let chrome = null;
let page = null;

try {
	worker = startProcess(
		process.execPath,
		[
			WRANGLER_BIN,
			'dev',
			'--config',
			'workers/limited/wrangler.jsonc',
			'--name',
			workerName,
			'--ip',
			'127.0.0.1',
			'--port',
			String(workerPort),
			'--inspector-port',
			String(workerInspector),
			'--persist-to',
			path.join(stateDir, 'worker'),
			'--show-interactive-dev-session=false',
		],
		{
			cwd: PROJECT_ROOT,
			env: {
				...process.env,
				WRANGLER_HIDE_BANNER: 'true',
				WRANGLER_REGISTRY_PATH: path.join(stateDir, 'registry'),
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
		'worker',
	);
	await waitForHttp(`http://127.0.0.1:${workerPort}/`, (res) => res.status === 404);

	pages = startProcess(
		process.execPath,
		[
			WRANGLER_BIN,
			'pages',
			'dev',
			PAGES_DIST_DIR,
			'--ip',
			'127.0.0.1',
			'--port',
			String(pagesPort),
			'--inspector-port',
			String(pagesInspector),
			'--do',
			`USAGE=LimitedUsageCounter@${workerName}`,
			'--binding',
			'LIMIT_MOCK_ADMISSIONS=1',
			'--compatibility-date=2026-12-17',
			'--persist-to',
			path.join(stateDir, 'pages'),
			'--show-interactive-dev-session=false',
		],
		{
			cwd: PROJECT_ROOT,
			env: {
				...process.env,
				WRANGLER_HIDE_BANNER: 'true',
				WRANGLER_REGISTRY_PATH: path.join(stateDir, 'registry'),
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
		'pages',
	);
	await waitForHttp(`http://127.0.0.1:${pagesPort}/`, (res) => res.status === 200);
	const pagesBase = `http://127.0.0.1:${pagesPort}`;

	chrome = await startChrome(chromePort, path.join(stateDir, 'chrome-profile'));
	page = await openPage(chromePort, pagesBase);
	const interceptor = setupInterceptor(page);
	await interceptor.enable();
	const snap = () => page.evaluate(SNAP);
	const waitClipReady = () => page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'clip ready');
	const waitDemoResult = () => page.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'demo result');
	const waitDemoIdle = () => page.waitFor(`!document.getElementById('run-translation-demo').disabled && document.getElementById('cancel-translation-demo').hidden`, 6000, 'demo idle');
	const waitStatus = (pattern) => page.waitFor(`new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}).test(document.getElementById('translation-demo-status').textContent)`, 8000, `status ${pattern}`);
	let mode = 'continue';
	interceptor.setHandler(async (entry) => {
		if (mode === 'continue') await interceptor.continue(entry);
	});

	currentSection = 'limited UI initial and selected clip';
	let s = await snap();
	check('limited page starts with no limiter rows and hidden demo', readRows(stateDir, workerName).length === 0 && s.hidden === true, s);
	check('static example remains present', s.exampleEnglish === 'The meeting isn’t at two. It’s at three.' && s.resetText === 'Reset example', s);
	await page.setFiles([fixture]);
	await waitClipReady();
	s = await snap();
	check('selected clip shows limited demo with shared allowance text', s.hidden === false && s.state === 'ready' && s.clipName === 'clip-a.wav' && s.explain === 'This demo requests a fixed example. Your audio stays on this device.', s);
	check('limited explanation describes 2/minute, 5/day, 90/day site-wide', /2 accepted requests per rolling minute/i.test(s.limit) && /5 per UTC\s+day/i.test(s.limit) && /90 per UTC day site-wide/i.test(s.limit) && /not a production quota/i.test(s.limit), s.limit);
	check('clip selection does not insert limiter rows or send request', readRows(stateDir, workerName).length === 0 && interceptor.entries.length === 0, { rows: readRows(stateDir, workerName).length, entries: interceptor.entries.length });
	await page.setViewport(360, 800, true);
	s = await snap();
	check('limited demo explanation fits 360px viewport', s.scrollWidth <= s.clientWidth && s.bodyScrollWidth <= s.clientWidth + 1, s);
	await page.setViewport(1440, 1200, false);

	currentSection = 'simulated 429 reason messages and static retry time';
	const simulatedCases = [
		['client_minute', 42, /Short per-minute demo limit reached/i, /in 42 seconds/i],
		['client_day', 3600, /Daily demo allowance reached/i, /in 3600 seconds/i],
		['site_day', 7200, /Shared site-wide demo cap reached/i, /in 7200 seconds/i],
	];
	for (const [reason, retryAfter, phrase, waitPhrase] of simulatedCases) {
		mode = 'simulate';
		interceptor.setHandler(async (entry) => {
			await interceptor.fulfillRateLimit(entry, reason, retryAfter);
		});
		const beforeEntries = interceptor.entries.length;
		await page.click('#run-translation-demo');
		await waitDemoIdle();
		await sleep(140);
		s = await snap();
		results.notes.messages[reason] = s.statusText;
		check(`${reason}: clear distinct message shown`, phrase.test(s.statusText), s.statusText);
		check(`${reason}: earliest retry time and seconds shown`, waitPhrase.test(s.statusText) && /Try again manually at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/.test(s.statusText), s.statusText);
		check(`${reason}: result hidden, clip preserved and no limiter row`, s.resultHidden === true && s.state === 'ready' && s.clipName === 'clip-a.wav' && Boolean(s.playerSrc) && readRows(stateDir, workerName).length === 0, s);
		check(`${reason}: one explicit attempt only`, interceptor.entries.length === beforeEntries + 1, { before: beforeEntries, after: interceptor.entries.length });
		check(`${reason}: status role remains polite status`, s.statusRole === 'status' && s.statusLive === 'polite' && s.statusAtomic === 'true', s);
		const statusBefore = s.statusText;
		const entriesBefore = interceptor.entries.length;
		await page.setViewport(360, 800, true);
		s = await snap();
		check(`${reason}: blocked message fits 360px viewport`, s.scrollWidth <= s.clientWidth && s.bodyScrollWidth <= s.clientWidth + 1, s);
		await page.setViewport(1440, 1200, false);
		await sleep(1100);
		const afterWait = await snap();
		check(`${reason}: no automatic retry and no per-second status churn`, interceptor.entries.length === entriesBefore && afterWait.statusText === statusBefore, { entries: interceptor.entries.length, before: entriesBefore, afterStatus: afterWait.statusText });
		results.notes.statuses.push({ kind: `simulated-${reason}`, status: 429 });
	}

	currentSection = 'manual retry after wait and real admissions';
	mode = 'simulate';
	let firstAttemptCount = interceptor.entries.length;
	interceptor.setHandler(async (entry) => {
		const index = interceptor.entries.indexOf(entry);
		if (index === firstAttemptCount) {
			await interceptor.fulfillRateLimit(entry, 'client_minute', 1);
		} else {
			await interceptor.continue(entry);
		}
	});
	await page.click('#run-translation-demo');
	await waitDemoIdle();
	await sleep(140);
	s = await snap();
	results.notes.messages.client_minute_one_second = s.statusText;
	check('one-second simulated block shows retry in one second', /in 1 second/i.test(s.statusText) && s.resultHidden === true, s.statusText);
	check('simulated one-second block did not consume limiter slot', readRows(stateDir, workerName).length === 0);
	await sleep(1150);
	await page.evaluate(`document.cookie = 'limited_probe=1; path=/'`);
	await page.click('#run-translation-demo');
	await waitDemoResult();
	const afterManualRecovery = readRows(stateDir, workerName);
	s = await snap();
	results.notes.statuses.push({ kind: 'actual-first-allowed', status: 200 });
	check('manual retry when due hits actual server and gets 200 fixture', s.resultHidden === false && s.resultLabel === 'Simulated result' && s.resultText === EXPECTED_TEXT && afterManualRecovery.length === 1, { snap: s, rows: afterManualRecovery });
	check('first actual request sent exact audio-free fixed JSON', interceptor.entries[firstAttemptCount]?.postData === EXPECTED_BODY && interceptor.entries[firstAttemptCount]?.method === 'POST' && interceptor.entries[firstAttemptCount]?.url === `${pagesBase}/api/translate`, interceptor.entries[firstAttemptCount] && { url: interceptor.entries[firstAttemptCount].url, method: interceptor.entries[firstAttemptCount].method, postData: interceptor.entries[firstAttemptCount].postData });
	check('first actual request omits cookies, referrer and file/audio metadata', !interceptor.entries[firstAttemptCount]?.headers.cookie && !interceptor.entries[firstAttemptCount]?.headers.referer && !/clip-a|\.wav|audio|filename|size|duration|transcript/i.test(JSON.stringify(interceptor.entries[firstAttemptCount]?.headers) + String(interceptor.entries[firstAttemptCount]?.postData || '')), interceptor.entries[firstAttemptCount]?.headers);
	await page.setViewport(360, 800, true);
	s = await snap();
	check('available result state fits 360px viewport', s.scrollWidth <= s.clientWidth && s.bodyScrollWidth <= s.clientWidth + 1, s);
	await page.setViewport(1440, 1200, false);

	mode = 'continue';
	interceptor.setHandler(async (entry) => {
		await interceptor.continue(entry);
	});
	await page.click('#run-translation-demo');
	await waitDemoResult();
	check('second actual admission succeeds and inserts second row', readRows(stateDir, workerName).length === 2 && (await snap()).resultText === EXPECTED_TEXT, readRows(stateDir, workerName));
	const actualStartIndex = interceptor.entries.length - 2;
	const secondActual = interceptor.entries[interceptor.entries.length - 1];
	check('second actual request is fixed POST only', secondActual?.postData === EXPECTED_BODY && secondActual?.method === 'POST', secondActual && { method: secondActual.method, postData: secondActual.postData });
	check('second actual request omits cookies/referrer/file details', !secondActual?.headers.cookie && !secondActual?.headers.referer && !/clip-a|\.wav|audio|filename|size|duration|transcript/i.test(JSON.stringify(secondActual?.headers) + String(secondActual?.postData || '')), secondActual?.headers);

	await page.click('#run-translation-demo');
	await waitStatus(/Short per-minute demo limit reached/);
	await waitDemoIdle();
	await sleep(180);
	const afterThirdAttempt = await snap();
	results.notes.messages.real_client_minute = afterThirdAttempt.statusText;
	results.notes.statuses.push({ kind: 'actual-third-limited', status: 429 });
	check('third real click gets client_minute 429 UI with retry time', /Short per-minute demo limit reached/i.test(afterThirdAttempt.statusText) && /Try again manually at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC \(in \d+ seconds?\)/.test(afterThirdAttempt.statusText), afterThirdAttempt.statusText);
	check('real 429 keeps clip and playback intact and hides prior result', afterThirdAttempt.resultHidden === true && afterThirdAttempt.state === 'ready' && afterThirdAttempt.clipName === 'clip-a.wav' && Boolean(afterThirdAttempt.playerSrc), afterThirdAttempt);
	check('real 429 leaves exactly two limiter rows', readRows(stateDir, workerName).length === 2, readRows(stateDir, workerName));
	check('third attempt sent exact body and no audio details', interceptor.entries[interceptor.entries.length - 1]?.postData === EXPECTED_BODY, interceptor.entries[interceptor.entries.length - 1]?.postData);
	const realStatusBefore = afterThirdAttempt.statusText;
	const realEntriesBefore = interceptor.entries.length;
	await sleep(1150);
	const afterRealWait = await snap();
	check('real 429 does not auto-retry or tick status', interceptor.entries.length === realEntriesBefore && afterRealWait.statusText === realStatusBefore, { entries: interceptor.entries.length, status: afterRealWait.statusText });
	await page.evaluate(`document.cookie = 'limited_probe=; Max-Age=0; path=/'`);

	currentSection = 'reload cannot reset quota and keyboard focus';
	await page.navigate(`${pagesBase}/`);
	s = await snap();
	check('reload starts with empty client UI but server keeps rows', s.hidden === true && s.statusText === '' && readRows(stateDir, workerName).length === 2, { snap: s, rows: readRows(stateDir, workerName).length });
	await page.setFiles([fixture]);
	await waitClipReady();
	await page.evaluate(`document.getElementById('remove-audio').focus()`);
	for (let step = 0; step < 12; step += 1) {
		await page.key('Tab', 'Tab', 9);
		s = await snap();
		if (s.activeId === 'run-translation-demo') break;
	}
	check('keyboard Tab reaches Run translation demo with visible focus', s.activeId === 'run-translation-demo' && s.activeFocusVisible && s.activeOutline !== 'none' && parseFloat(s.activeOutlineWidth || '0') > 0, s);
	await page.key('Enter', 'Enter', 13);
	await waitStatus(/Short per-minute demo limit reached/);
	await waitDemoIdle();
	await sleep(160);
	s = await snap();
	check('reload cannot reset quota: server still returns 429', /Short per-minute demo limit reached/i.test(s.statusText) && readRows(stateDir, workerName).length === 2, { status: s.statusText, rows: readRows(stateDir, workerName).length });
	check('keyboard focus returns to Run control after blocked result', s.activeId === 'run-translation-demo' && s.activeFocusVisible && s.activeOutline !== 'none', s);
	check('clip remains ready after reload and blocked response', s.state === 'ready' && s.clipName === 'clip-a.wav' && Boolean(s.playerSrc), s);

	const actualApiRequests = page.apiNetRequests;
	check('every intercepted request body is exact fixed JSON', interceptor.entries.every((entry) => entry.postData === EXPECTED_BODY && entry.method === 'POST'), interceptor.entries.map((entry) => entry.postData));
	check('no intercepted request carries cookie, referrer or file/audio metadata', interceptor.entries.every((entry) => !entry.headers.cookie && !entry.headers.referer && !/clip-a|\.wav|audio|filename|size|duration|transcript/i.test(JSON.stringify(entry.headers) + String(entry.postData || ''))), interceptor.entries.map((entry) => ({ cookie: entry.headers.cookie, referer: entry.headers.referer })));
	check('network layer records same explicit attempts and no hidden posts', actualApiRequests.length === interceptor.entries.length && page.apiResponses.some((res) => res.status === 429) && page.apiResponses.some((res) => res.status === 200), { net: actualApiRequests.length, entries: interceptor.entries.length, statuses: page.apiResponses.map((res) => res.status) });
	check('no external/provider requests occurred', page.allRequests.every((request) => {
		if (/(?:^https?:\/\/)?(?:[^/]+\.)*kaspersky-labs\.com(?:[/:?#]|$)/i.test(request.url)) return true;
		if (/^(?:blob:|data:)/i.test(request.url)) return true;
		try {
			return new URL(request.url).origin === pagesBase;
		} catch {
			return false;
		}
	}), page.allRequests.filter((request) => !request.url.startsWith(pagesBase) && !/^(?:blob:|data:)/i.test(request.url)));
	check('browser flow has no exceptions', page.errors.filter((entry) => entry.type === 'exception').length === 0, page.errors);

	for (const route of [
		'/',
		'/about/',
		'/contact/',
		'/methodology/',
		'/privacy/',
		'/terms/',
		'/guides/translate-spanish-voicemail/',
		'/guides/translate-spanish-voice-messages/',
	]) {
		const res = await fetch(pagesBase + route, { signal: AbortSignal.timeout(5000) });
		const text = await res.text();
		const hasNoIndex = /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i.test(text);
		results.notes.httpStatuses.push({ route, status: res.status });
		check(`limited route ${route} returns 200 with noindex`, res.status === 200 && hasNoIndex, { status: res.status, noindex: hasNoIndex });
	}
	const privacyText = await (await fetch(`${pagesBase}/privacy/`)).text();
	const termsText = await (await fetch(`${pagesBase}/terms/`)).text();
	check('limited privacy copy explains synthetic bounded limiter rows', privacyText.includes('Limited local demo') && privacyText.includes('local-demo') && privacyText.includes('bounded admission timestamps'));
	check('limited terms copy explains local-only limits and no quota accounting', termsText.includes('Limited local demo') && termsText.includes('local-only safeguards'));
	check('eight-route checks leave limiter rows at two', readRows(stateDir, workerName).length === 2);

	await page.click('#remove-audio');
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, 5000, 'idle after remove');
	s = await snap();
	check('removing blocked clip hides demo without changing limiter rows', s.hidden === true && s.resultHidden === true && readRows(stateDir, workerName).length === 2, s);

	await page.send('Fetch.disable');
	interceptor.disable();
	results.notes.tempStateDir = stateDir;
	results.notes.workerName = workerName;
	results.notes.ports = { worker: workerPort, pages: pagesPort, chrome: chromePort };
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'limited browser test completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-100).join(''));
} finally {
	stopTree(chrome);
	stopTree(pages);
	stopTree(worker);
	await sleep(350);
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} limited browser checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 12), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
