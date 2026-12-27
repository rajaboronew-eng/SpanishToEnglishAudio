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
	process.env.PHASE3C6_BROWSER_RESULTS ||
	path.join(os.tmpdir(), 'phase3c6-budget-guard-browser-results.json');
const TEST_DIST = path.join(PROJECT_ROOT, '.wrangler', 'phase3c6-browser-test-dist');
const TEST_SITEKEY = '1x00000000000000000000AA';
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';
const FIXTURE = {
	mode: 'mock',
	sourceLanguage: 'es',
	targetLanguage: 'en',
	text: EXPECTED_TEXT,
};

const results = { checks: [], failures: [], notes: { tokens: {}, messages: {} } };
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
	for (let index = 0; index < count; index += 1) ports.push(await freePort());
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
	if (result.status !== 0) {
		throw new Error(`Temporary budget-guard browser build failed:\n${result.stdout}\n${result.stderr}`);
	}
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
		buffer.writeInt16LE(
			Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2500),
			44 + i * 2,
		);
	}
	return buffer;
}

const FAKE_SCRIPT = `(() => {
	const fake = window.__turnstileFake = {
		renderCalls: [],
		removed: [],
		callbacks: {},
		nextId: 1,
		delayMs: 35,
	};
	window.turnstile = {
		render(container, options) {
			const target = typeof container === 'string' ? document.querySelector(container) : container;
			const id = 'FakeBudgetWidget' + fake.nextId++;
			const element = document.createElement('div');
			element.dataset.turnstileWidget = id;
			element.textContent = 'Fake Turnstile verification widget';
			if (target) target.appendChild(element);
			fake.callbacks[id] = options.callback;
			fake.renderCalls.push({ id, sitekey: options.sitekey, action: options.action, size: options.size });
			const active = () => !fake.removed.includes(id);
			window.setTimeout(() => {
				if (active()) options.callback('budget-token-' + id);
			}, fake.delayMs);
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

async function createPage(debugPort, origin) {
	const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, {
		method: 'PUT',
	});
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
		allRequests: [],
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
			page.errors.push({
				type: 'exception',
				text: message.params.exceptionDetails.text,
				description: message.params.exceptionDetails.exception?.description || '',
			});
		}
		if (message.method === 'Network.requestWillBeSent') {
			const request = message.params.request;
			const record = {
				url: request.url,
				method: request.method,
				postData: request.postData ?? null,
				headers: normalizeHeaders(request.headers),
			};
			page.requests.push(record);
			page.allRequests.push(record);
		}
		const list = listeners.get(message.method);
		if (list) for (const fn of [...list]) fn(message.params);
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
		const result = await send('Runtime.evaluate', {
			expression,
			awaitPromise: true,
			returnByValue: true,
			userGesture: true,
		});
		if (result.exceptionDetails) {
			throw new Error(
				`Evaluation failed: ${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description || ''}`,
			);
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
		const rect = await page.evaluate(
			`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
		);
		if (!rect) throw new Error(`missing ${selector}`);
		await sleep(100);
		await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
		await send('Input.dispatchMouseEvent', {
			type: 'mousePressed',
			x: rect.x,
			y: rect.y,
			button: 'left',
			clickCount: 1,
		});
		await send('Input.dispatchMouseEvent', {
			type: 'mouseReleased',
			x: rect.x,
			y: rect.y,
			button: 'left',
			clickCount: 1,
		});
		await sleep(80);
	};
	page.setFiles = async (filePaths) => {
		const rootDoc = await send('DOM.getDocument', { depth: 0, pierce: true });
		const node = await send('DOM.querySelector', {
			nodeId: rootDoc.root.nodeId,
			selector: '#audio-file-input',
		});
		if (!node.nodeId) throw new Error('file input not found');
		await send('DOM.setFileInputFiles', { files: filePaths, nodeId: node.nodeId });
		await sleep(35);
		const count = await page.evaluate(
			`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`,
		);
		if (count > 0) {
			await page.evaluate(
				`document.getElementById('audio-file-input').dispatchEvent(new Event('change', { bubbles: true }))`,
			);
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
		await send('Input.dispatchKeyEvent', {
			type: 'rawKeyDown',
			key,
			code,
			windowsVirtualKeyCode: keyCode,
			nativeVirtualKeyCode: keyCode,
		});
		if (key === 'Enter') {
			await send('Input.dispatchKeyEvent', {
				type: 'char',
				key,
				text: '\r',
				unmodifiedText: '\r',
				windowsVirtualKeyCode: keyCode,
				nativeVirtualKeyCode: keyCode,
			});
		}
		await send('Input.dispatchKeyEvent', {
			type: 'keyUp',
			key,
			code,
			windowsVirtualKeyCode: keyCode,
			nativeVirtualKeyCode: keyCode,
		});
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
						const fetched = await send('Fetch.getRequestPostData', {
							requestId: params.requestId,
						});
						entry.postData = fetched.postData ?? null;
					}
				} catch {}
				const spec = page.apiQueue.shift() ?? { status: 200, body: FIXTURE };
				const status = spec.status ?? 200;
				const body = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body ?? FIXTURE);
				const headers = {
					'Content-Type': 'application/json',
					'Cache-Control': 'no-store',
					...(spec.headers ?? {}),
				};
				try {
					await send('Fetch.fulfillRequest', {
						requestId: params.requestId,
						responseCode: status,
						responseHeaders: Object.entries(headers).map(([name, value]) => ({
							name,
							value: String(value),
						})),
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
		clipMeta: $('local-audio-meta')?.textContent || '',
		playerSrc: player.getAttribute('src'),
		playerError: player.error ? player.error.code : null,
		demoHidden: $('translation-demo').hidden,
		demoDisabled: $('run-translation-demo').disabled,
		cancelHidden: $('cancel-translation-demo').hidden,
		demoStatus: status.textContent,
		demoTone: status.dataset.tone || '',
		statusRole: status.getAttribute('role'),
		statusLive: status.getAttribute('aria-live'),
		statusAtomic: status.getAttribute('aria-atomic'),
		widgetHidden: widget ? widget.hidden : null,
		widgetChildren: widget ? widget.children.length : 0,
		resultHidden: result.hidden,
		resultText: $('translation-demo-text').textContent,
		activeId: document.activeElement
			? document.activeElement.id || document.activeElement.tagName.toLowerCase()
			: '',
		activeFocusVisible: document.activeElement?.matches
			? document.activeElement.matches(':focus-visible')
			: false,
		activeOutline: document.activeElement
			? getComputedStyle(document.activeElement).outlineStyle
			: '',
		activeOutlineWidth: document.activeElement
			? getComputedStyle(document.activeElement).outlineWidth
			: '',
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
		bodyScrollWidth: document.body.scrollWidth,
		storage: {
			local: Object.keys(localStorage),
			session: Object.keys(sessionStorage),
			cookie: document.cookie,
		},
		example: $('example-english')?.textContent.trim() || '',
		reset: $('reset-preview')?.textContent.trim() || '',
		scriptTags: [...document.querySelectorAll('script[src*="challenges.cloudflare.com"]')].map(
			(script) => script.src,
		),
	};
})()`;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c6-browser-test-'));
const fixture = path.join(stateDir, 'valid.wav');
fs.writeFileSync(fixture, makeWav(8000));
const [pagesPort, pagesInspector, chromePort] = await allocatePorts(3);
let pages = null;
let chrome = null;
let mainPage = null;
let layoutPage = null;

async function loadClip(page) {
	await page.setFiles([fixture]);
	await page.waitFor(
		`document.getElementById('local-audio').dataset.state === 'ready'`,
		10000,
		'clip ready',
	);
}

async function fakeInfo(page) {
	return page.evaluate(`window.__turnstileFake ? ({
		renderCalls: window.__turnstileFake.renderCalls,
		removed: window.__turnstileFake.removed,
	}) : null`);
}

function preservedClip(snap) {
	return (
		snap.clipState === 'ready' &&
		snap.clipName === 'valid.wav' &&
		typeof snap.playerSrc === 'string' &&
		snap.playerSrc.startsWith('blob:') &&
		snap.playerError === null &&
		snap.demoHidden === false &&
		snap.demoDisabled === false &&
		snap.cancelHidden === true &&
		snap.widgetHidden === true &&
		snap.widgetChildren === 0
	);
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
			env: {
				...process.env,
				WRANGLER_HIDE_BANNER: 'true',
				WRANGLER_REGISTRY_PATH: path.join(stateDir, 'registry'),
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
		'pages',
	);
	await waitForHttp(`http://127.0.0.1:${pagesPort}/`, (response) => response.status === 200);
	const base = `http://127.0.0.1:${pagesPort}`;
	chrome = await startChrome(chromePort, path.join(stateDir, 'chrome-profile'));
	mainPage = await createPage(chromePort, base);
	await loadClip(mainPage);

	currentSection = 'budget guard messages, playback preservation and fresh verification retries';
	queueApi(mainPage, { status: 200, body: FIXTURE });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(
		`!document.getElementById('translation-demo-result').hidden`,
		8000,
		'initial success',
	);
	let snap = await mainPage.evaluate(SNAP);
	check(
		'initial success establishes a result and clip before budget guard errors',
		snap.resultHidden === false &&
			snap.resultText === EXPECTED_TEXT &&
			snap.clipState === 'ready' &&
			snap.clipName === 'valid.wav' &&
			snap.demoHidden === false &&
			snap.demoStatus.includes('Simulated result ready'),
		snap,
	);

	const rateCases = [
		{
			reason: 'site_minute',
			retryAfter: 17,
			phrases: [
				'Shared site-wide per-minute demo guard reached',
				'8 accepted requests in a rolling 60 seconds',
				'reserves 60 simulated seconds per accepted mock request',
			],
		},
		{
			reason: 'starts_24h',
			retryAfter: 3600,
			phrases: [
				'Rolling 24-hour start guard reached',
				'90 accepted requests in a rolling 24 hours',
				'reserves 60 simulated seconds per accepted mock request',
			],
		},
		{
			reason: 'audio_day',
			retryAfter: 120,
			phrases: [
				'UTC-day simulated audio allowance reached',
				'reserves 60 simulated seconds per accepted mock request',
				'5,400 simulated audio seconds per UTC day',
			],
		},
		{
			reason: 'audio_hour',
			retryAfter: 240,
			phrases: [
				'Rolling-hour simulated audio allowance reached',
				'reserves 60 simulated seconds per accepted mock request',
				'1,620 simulated audio seconds in a rolling hour',
			],
		},
		{
			reason: 'audio_24h',
			retryAfter: 480,
			phrases: [
				'Rolling 24-hour simulated audio allowance reached',
				'reserves 60 simulated seconds per accepted mock request',
				'5,400 simulated audio seconds in a rolling 24 hours',
			],
		},
	];
	for (const spec of rateCases) {
		const before = mainPage.apiEntries.length;
		queueApi(mainPage, {
			status: 429,
			body: { error: spec.reason },
			headers: { 'Retry-After': String(spec.retryAfter) },
		});
		await mainPage.click('#run-translation-demo');
		await mainPage.waitFor(
			`document.getElementById('translation-demo-status').textContent.includes('No paid provider is called')`,
			8000,
			`${spec.reason} message`,
		);
		await mainPage.waitFor(
			`!document.getElementById('run-translation-demo').disabled`,
			5000,
			`${spec.reason} idle`,
		);
		await sleep(140);
		snap = await mainPage.evaluate(SNAP);
		const fake = await fakeInfo(mainPage);
		const tokens = apiTokens(mainPage);
		const text = snap.demoStatus;
		results.notes.messages[spec.reason] = text;
		check(
			`${spec.reason}: clear simulated budget guard message with policy values`,
			snap.demoTone === 'error' &&
				spec.phrases.every((phrase) => text.includes(phrase)) &&
				text.includes('No paid provider is called') &&
				text.includes('Run translation demo requests fresh verification') &&
				text.includes(`(in ${spec.retryAfter} seconds)`) &&
				/at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/.test(text),
			text,
		);
		check(
			`${spec.reason}: keeps audio/playback and clears prior sample`,
			preservedClip(snap) && snap.resultHidden === true && snap.resultText === '' && snap.statusRole === 'status' && snap.statusLive === 'polite' && snap.statusAtomic === 'true',
			snap,
		);
		check(
			`${spec.reason}: one explicit API attempt with fresh verification`,
			mainPage.apiEntries.length === before + 1 &&
				fake.renderCalls.length === before + 1 &&
				fake.removed.length === before + 1 &&
				tokens.length === before + 1 &&
				new Set(tokens).size === tokens.length,
			{ api: mainPage.apiEntries.length, before, renders: fake.renderCalls.length, tokens: tokens.length },
		);
		if (spec.reason === 'site_minute') {
			const statusBefore = text;
			await sleep(1100);
			const afterWait = await mainPage.evaluate(SNAP);
			check(
				'site_minute 429 does not tick or auto-retry',
				afterWait.demoStatus === statusBefore && mainPage.apiEntries.length === before + 1,
				{ statusSame: afterWait.demoStatus === statusBefore, api: mainPage.apiEntries.length },
			);
		}
	}

	const unavailableCases = [
		{
			key: 'emergency-stop',
			error: 'emergency_stop',
			phrases: [
				'budget guard emergency stop is active',
				'no simulated reservation was made',
				'No paid provider is called',
				'Your audio was kept and local playback is unaffected',
				'Try again manually after the operator clears the stop',
				'choosing Run translation demo, which requests fresh verification',
			],
		},
		{
			key: 'budget-guard-unavailable',
			error: 'budget_guard_unavailable',
			phrases: [
				'budget guard is unavailable or misconfigured',
				'no simulated reservation was made',
				'No paid provider is called',
				'Your audio was kept and local playback is unaffected',
				'Try again later by choosing Run translation demo, which requests fresh verification',
			],
		},
	];
	for (const spec of unavailableCases) {
		const before = mainPage.apiEntries.length;
		queueApi(mainPage, { status: 503, body: { error: spec.error } });
		await mainPage.click('#run-translation-demo');
		await mainPage.waitFor(
			`document.getElementById('translation-demo-status').textContent.includes('${spec.phrases[0]}')`,
			8000,
			`${spec.error} message`,
		);
		await mainPage.waitFor(
			`!document.getElementById('run-translation-demo').disabled`,
			5000,
			`${spec.error} idle`,
		);
		await sleep(140);
		snap = await mainPage.evaluate(SNAP);
		const fake = await fakeInfo(mainPage);
		const tokens = apiTokens(mainPage);
		const text = snap.demoStatus;
		results.notes.messages[spec.key] = text;
		check(
			`${spec.key}: stable no-reservation message explains manual fresh-verification retry`,
			snap.demoTone === 'error' &&
				spec.phrases.every((phrase) => text.includes(phrase)) &&
				!/\(in \d+ seconds?\)/.test(text) &&
				!/ UTC/.test(text) &&
				!/secret|credential|401|403/i.test(text),
			text,
		);
		check(
			`${spec.key}: preserves clip/playback and hides prior result`,
			preservedClip(snap) && snap.resultHidden === true && snap.resultText === '' && snap.statusRole === 'status' && snap.statusLive === 'polite' && snap.statusAtomic === 'true',
			snap,
		);
		check(
			`${spec.key}: one explicit API attempt with fresh verification`,
			mainPage.apiEntries.length === before + 1 &&
				fake.renderCalls.length === before + 1 &&
				fake.removed.length === before + 1 &&
				tokens.length === before + 1 &&
				new Set(tokens).size === tokens.length,
			{ api: mainPage.apiEntries.length, before, renders: fake.renderCalls.length, tokens: tokens.length },
		);
		if (spec.key === 'emergency-stop') {
			const statusBefore = text;
			await sleep(1100);
			const afterWait = await mainPage.evaluate(SNAP);
			check(
				'emergency stop does not tick or auto-retry',
				afterWait.demoStatus === statusBefore && mainPage.apiEntries.length === before + 1,
				{ statusSame: afterWait.demoStatus === statusBefore, api: mainPage.apiEntries.length },
			);
		}
	}

	const apiBeforeRecovery = mainPage.apiEntries.length;
	const tokensBeforeRecovery = apiTokens(mainPage);
	queueApi(mainPage, { status: 200, body: FIXTURE });
	await mainPage.click('#run-translation-demo');
	await mainPage.waitFor(
		`!document.getElementById('translation-demo-result').hidden`,
		8000,
		'manual recovery after budget guard errors',
	);
	await sleep(120);
	snap = await mainPage.evaluate(SNAP);
	const fakeAfterRecovery = await fakeInfo(mainPage);
	const tokensAfterRecovery = apiTokens(mainPage);
	const lastToken = tokensAfterRecovery.at(-1);
	results.notes.tokens.main = tokensAfterRecovery;
	check(
		'manual retry after budget guard errors requests fresh verification and returns fixture',
		snap.demoTone === '' &&
			snap.demoStatus.includes('Simulated result ready') &&
			snap.resultHidden === false &&
			snap.resultText === EXPECTED_TEXT &&
			preservedClip(snap) &&
			mainPage.apiEntries.length === apiBeforeRecovery + 1 &&
			fakeAfterRecovery.renderCalls.length === mainPage.apiEntries.length &&
			fakeAfterRecovery.removed.length === fakeAfterRecovery.renderCalls.length &&
			Boolean(lastToken) &&
			!tokensBeforeRecovery.includes(lastToken) &&
			new Set(tokensAfterRecovery).size === tokensAfterRecovery.length,
		{ snap, api: mainPage.apiEntries.length, tokens: tokensAfterRecovery, fake: fakeAfterRecovery },
	);
	check(
		'all API attempts are exact fixed POST JSON with a unique bounded token and no cookie/referrer/audio details',
		mainPage.apiEntries.length === 9 &&
			mainPage.apiEntries.every(
				(entry) =>
					entry.method === 'POST' &&
					entry.postData === EXPECTED_BODY &&
					entry.headers['x-turnstile-token']?.length > 0 &&
					entry.headers['x-turnstile-token']?.length <= 2048 &&
					!entry.headers.cookie &&
					!entry.headers.referer &&
					!/valid\.wav|audio|filename|duration|transcript/i.test(
						JSON.stringify(entry.headers) + String(entry.postData || ''),
					),
			),
		mainPage.apiEntries.map((entry) => ({ method: entry.method, postData: entry.postData, tokenLength: entry.headers['x-turnstile-token']?.length })),
	);
	check(
		'tokens never appear in request URLs/bodies or browser storage',
		!mainPage.requests.some((request) =>
			tokensAfterRecovery.some(
				(token) =>
					token &&
					(request.url.includes(token) || String(request.postData || '').includes(token)),
			),
		) &&
			snap.storage.local.length === 0 &&
			snap.storage.session.length === 0 &&
			snap.storage.cookie === '',
		snap.storage,
	);

	currentSection = '360/768/1440 responsive budget guard UI, keyboard recovery and static no-JS';
	layoutPage = await createPage(chromePort, base);
	await loadClip(layoutPage);
	await layoutPage.setViewport(360, 800, true);
	queueApi(layoutPage, { status: 503, body: { error: 'emergency_stop' } });
	await layoutPage.click('#run-translation-demo');
	await layoutPage.waitFor(
		`document.getElementById('translation-demo-status').textContent.includes('emergency stop is active')`,
		8000,
		'mobile budget guard message',
	);
	await layoutPage.waitFor(
		`!document.getElementById('run-translation-demo').disabled`,
		5000,
		'mobile budget guard idle',
	);
	await sleep(120);
	snap = await layoutPage.evaluate(SNAP);
	let fake = await fakeInfo(layoutPage);
	check(
		'360px budget guard emergency message has no horizontal overflow and uses compact widget',
		snap.scrollWidth <= snap.clientWidth &&
			snap.bodyScrollWidth <= snap.clientWidth + 1 &&
			preservedClip(snap) &&
			snap.resultHidden === true &&
			fake.renderCalls[0].size === 'compact',
		{
			scrollWidth: snap.scrollWidth,
			clientWidth: snap.clientWidth,
			bodyScrollWidth: snap.bodyScrollWidth,
			widgetSize: fake.renderCalls[0]?.size,
		},
	);
	await layoutPage.setViewport(768, 900, false);
	await sleep(120);
	snap = await layoutPage.evaluate(SNAP);
	check(
		'768px budget guard error state has no horizontal overflow',
		snap.scrollWidth <= snap.clientWidth && snap.bodyScrollWidth <= snap.clientWidth + 1 && preservedClip(snap),
		{ scrollWidth: snap.scrollWidth, clientWidth: snap.clientWidth },
	);
	await layoutPage.setViewport(1440, 1200, false);
	snap = await layoutPage.evaluate(SNAP);
	check(
		'1440px budget guard error state has no horizontal overflow',
		snap.scrollWidth <= snap.clientWidth && snap.bodyScrollWidth <= snap.clientWidth + 1 && preservedClip(snap),
		{ scrollWidth: snap.scrollWidth, clientWidth: snap.clientWidth },
	);
	await layoutPage.evaluate(`document.getElementById('remove-audio').focus()`);
	for (let step = 0; step < 12; step += 1) {
		await layoutPage.key('Tab', 'Tab', 9);
		snap = await layoutPage.evaluate(SNAP);
		if (snap.activeId === 'run-translation-demo') break;
	}
	check(
		'keyboard Tab reaches Run with visible focus after budget guard error',
		snap.activeId === 'run-translation-demo' &&
			snap.activeFocusVisible &&
			snap.activeOutline !== 'none' &&
			parseFloat(snap.activeOutlineWidth || '0') > 0,
		snap,
	);
	queueApi(layoutPage, { status: 200, body: FIXTURE });
	await layoutPage.key('Enter', 'Enter', 13);
	await layoutPage.waitFor(
		`!document.getElementById('translation-demo-result').hidden`,
		8000,
		'keyboard recovery after budget guard error',
	);
	snap = await layoutPage.evaluate(SNAP);
	fake = await fakeInfo(layoutPage);
	const layoutTokens = apiTokens(layoutPage);
	check(
		'keyboard Enter triggers fresh verification and manual recovery after budget guard error',
		snap.resultHidden === false &&
			snap.resultText === EXPECTED_TEXT &&
			preservedClip(snap) &&
			layoutPage.apiEntries.length === 2 &&
			fake.renderCalls.length === 2 &&
			fake.removed.length === 2 &&
			layoutTokens[0] !== layoutTokens[1] &&
			Boolean(layoutTokens[1]),
		{ snap, tokens: layoutTokens, fake },
	);

	const noJsPage = await createPage(chromePort, base);
	const noJsSnap = await noJsPage.evaluate(SNAP);
	check(
		'no-JS keeps static example and hides budget demo/Turnstile scripts or API calls',
		noJsSnap.example === 'The meeting isn’t at two. It’s at three.' &&
			noJsSnap.reset === 'Reset example' &&
			noJsSnap.demoHidden === true &&
			noJsSnap.widgetHidden === true &&
			noJsSnap.scriptTags.length === 0 &&
			noJsPage.scriptEntries.length === 0 &&
			noJsPage.apiEntries.length === 0,
		noJsSnap,
	);

	currentSection = 'offline browser request invariants, noindex routes and regressions';
	const allPages = [mainPage, layoutPage, noJsPage];
	check(
		'budget guard browser flows have no uncaught exceptions',
		allPages.flatMap((page) => page.errors.filter((error) => error.type === 'exception')).length === 0,
		allPages.flatMap((page) => page.errors),
	);
	check(
		'budget guard browser flows make no third-party translation requests',
		allPages.every((page) =>
			page.allRequests.every((request) => {
				if (/(?:^https?:\/\/)?(?:[^/]+\.)*kaspersky-labs\.com(?:[/:?#]|$)/i.test(request.url)) return true;
				if (/^(?:blob:|data:)/i.test(request.url)) return true;
				if (request.url.startsWith('https://challenges.cloudflare.com/turnstile/v0/api.js')) return true;
				try {
					return new URL(request.url).origin === base;
				} catch {
					return false;
				}
			}),
		),
		allPages.flatMap((page) => page.allRequests.map((request) => request.url)),
	);
	check(
		'budget guard messages mention no paid provider and explicit fresh verification retries',
		mainPage.apiEntries.length === 9 &&
			layoutPage.apiEntries.length === 2 &&
			noJsPage.apiEntries.length === 0 &&
			layoutTokens.length === 2 &&
			new Set(layoutTokens).size === 2,
		{ main: mainPage.apiEntries.length, layout: layoutPage.apiEntries.length, noJs: noJsPage.apiEntries.length },
	);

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
		const response = await fetch(base + route, { signal: AbortSignal.timeout(5000) });
		const text = await response.text();
		const noIndex = /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i.test(text);
		check(
			`budget guard route ${route} returns 200 with noindex`,
			response.status === 200 && noIndex,
			{ status: response.status, noindex: noIndex },
		);
	}

	results.notes.tokens.layout = layoutTokens;
	results.notes.completedAt = new Date().toISOString();
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'Budget guard browser test completed without exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-100).join(''));
} finally {
	for (const page of [mainPage, layoutPage]) {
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
	console.log(`\n${passed}/${results.checks.length} budget guard browser checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 12), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
