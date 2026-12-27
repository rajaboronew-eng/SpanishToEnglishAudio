import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const PAGES_DIST_DIR = process.env.PHASE3C_USAGE_DIST || 'dist-mock';
const CHROME_PATH =
	process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const RESULTS_PATH =
	process.env.PHASE3C_BROWSER_RESULTS || path.join(os.tmpdir(), 'phase3c-browser-results.json');
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';
const ROUTES = [
	'/',
	'/about/',
	'/contact/',
	'/methodology/',
	'/privacy/',
	'/terms/',
	'/guides/translate-spanish-voicemail/',
	'/guides/translate-spanish-voice-messages/',
];

const results = {
	checks: [],
	failures: [],
	notes: {
		baselineCounter: null,
		finalCounter: null,
		counterSequence: [],
		httpStatuses: [],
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

function counterDbPath(stateDir, workerName) {
	const dir = path.join(stateDir, 'worker', 'v3', 'do', `${workerName}-UsageCounter`);
	if (!fs.existsSync(dir)) return null;
	const file = fs.readdirSync(dir).find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');
	return file ? path.join(dir, file) : null;
}

function readCounter(stateDir, workerName) {
	const dbPath = counterDbPath(stateDir, workerName);
	if (!dbPath) return { exists: false, acceptedCount: 0, utcDay: null };
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db
			.prepare('SELECT id, utc_day, accepted_count FROM mock_demo_accepted_daily WHERE id = 1')
			.get();
		if (!row) return { exists: true, acceptedCount: 0, utcDay: null };
		return {
			exists: true,
			id: Number(row.id),
			utcDay: String(row.utc_day),
			acceptedCount: Number(row.accepted_count),
		};
	} finally {
		db.close();
	}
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
		if (msg.method === 'Log.entryAdded' && ['error', 'warning'].includes(msg.params.entry.level)) {
			errors.push({ type: `log.${msg.params.entry.level}`, text: msg.params.entry.text, url: msg.params.entry.url || '' });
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
				fromDiskCache: msg.params.response.fromDiskCache,
				fromServiceWorker: msg.params.response.fromServiceWorker,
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
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Network.enable');
	await send('DOM.enable');
	await send('Log.enable');
	try {
		await send('Browser.grantPermissions', { origin, permissions: ['audioCapture'] });
	} catch {}
	if (origin) await page.navigate(`${origin}/`);
	return page;
}

function normalizeHeaders(headers) {
	const out = {};
	for (const [key, value] of Object.entries(headers || {})) out[key.toLowerCase()] = String(value);
	return out;
}

function setupInterceptor(page) {
	const entries = [];
	const errors = [];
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
			} catch (error) {
				errors.push(String(error?.message || error));
			}
		})();
	});
	return {
		entries,
		errors,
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
		async fulfill(entry, text) {
			await page.send('Fetch.fulfillRequest', {
				requestId: entry.params.requestId,
				responseCode: 200,
				responseHeaders: [
					{ name: 'Content-Type', value: 'application/json' },
					{ name: 'Cache-Control', value: 'no-store' },
				],
				body: Buffer.from(
					JSON.stringify({ mode: 'mock', sourceLanguage: 'es', targetLanguage: 'en', text }),
					'utf8',
				).toString('base64'),
			});
		},
		disable() {
			off();
		},
	};
}

const DEMO_SNAPSHOT = `(() => {
	const $ = (id) => document.getElementById(id);
	const root = $('translation-demo');
	const result = $('translation-demo-result');
	const status = $('translation-demo-status');
	const local = $('local-audio');
	return {
		exists: Boolean(root),
		hidden: root ? root.hidden : null,
		statusText: status ? status.textContent : '',
		resultHidden: result ? result.hidden : null,
		resultLabel: document.querySelector('.local-demo__result-label')?.textContent.trim() || '',
		resultText: $('translation-demo-text')?.textContent || '',
		resultNote: document.querySelector('.local-demo__result-note')?.textContent.trim() || '',
		explain: $('translation-demo-explain')?.textContent.trim() || '',
		runText: $('run-translation-demo')?.textContent.trim() || '',
		runDisabled: $('run-translation-demo')?.disabled,
		cancelHidden: $('cancel-translation-demo')?.hidden,
		copyLabel: $('copy-translation-demo-label')?.textContent.trim() || '',
		state: local?.dataset.state,
		clipName: $('local-audio-name')?.textContent || '',
		playerSrc: $('local-audio-player')?.getAttribute('src') || '',
		localStatus: $('local-audio-status')?.textContent || '',
		localError: $('local-audio-error')?.textContent || '',
		errorHidden: $('local-audio-error')?.hidden,
		exampleEnglish: $('example-english')?.textContent.trim() || '',
		exampleCopy: $('copy-example-label')?.textContent.trim() || '',
		resetText: $('reset-preview')?.textContent.trim() || '',
		hash: location.hash,
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
		bodyTextHasStale: document.body.textContent.includes('STALE') || document.body.textContent.includes('OLD CANCELLED'),
	};
})()`;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c-browser-test-'));
const workerName = `spanish-audio-usage-browser-${process.pid}-${Date.now()}`;
const fixtureA = path.join(stateDir, 'clip-a.wav');
const fixtureB = path.join(stateDir, 'clip-b.wav');
fs.writeFileSync(fixtureA, createWav(440));
fs.writeFileSync(fixtureB, createWav(660));
const [workerPort, pagesPort, workerInspectorPort, pagesInspectorPort, chromePort] =
	await allocatePorts(5);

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
			'workers/usage/wrangler.jsonc',
			'--name',
			workerName,
			'--ip',
			'127.0.0.1',
			'--port',
			String(workerPort),
			'--inspector-port',
			String(workerInspectorPort),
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
			String(pagesInspectorPort),
			'--do',
			`USAGE=UsageCounter@${workerName}`,
			'--binding',
			'TRACK_MOCK_USAGE=1',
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
	await sleep(150);

	const counterNow = () => readCounter(stateDir, workerName);
	const recordCounter = (label) => {
		const value = counterNow();
		results.notes.counterSequence.push({ label, ...value });
		return value;
	};
	const waitClipReady = () => page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'clip ready');
	const waitDemoResult = () => page.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'demo result');
	const waitDemoIdle = () => page.waitFor(`!document.getElementById('run-translation-demo').disabled && document.getElementById('cancel-translation-demo').hidden`, 6000, 'demo idle');
	const waitPending = () => page.waitFor(`document.getElementById('run-translation-demo').disabled && !document.getElementById('cancel-translation-demo').hidden`, 5000, 'demo pending');
	const snap = () => page.evaluate(DEMO_SNAPSHOT);

	const baseline = recordCounter('baseline');
	results.notes.baselineCounter = baseline.acceptedCount;
	check('isolated browser counter baseline is zero', baseline.acceptedCount === 0, baseline);

	currentSection = 'browser initial and file selection';
	let demoSnap = await snap();
	check('demo control exists and is hidden before clip', demoSnap.exists === true && demoSnap.hidden === true, demoSnap);
	check('static example and controls remain present', demoSnap.exampleEnglish === 'The meeting isn’t at two. It’s at three.' && demoSnap.exampleCopy === 'Copy English text' && demoSnap.resetText === 'Reset example', demoSnap);
	check('page load causes no API request', interceptor.entries.length === 0 && page.apiNetRequests.length === 0, { intercepted: interceptor.entries.length, network: page.apiNetRequests.length });
	check('page load does not increment counter', counterNow().acceptedCount === 0);

	await page.setFiles([fixtureA]);
	await waitClipReady();
	demoSnap = await snap();
	check('selected synthetic file becomes ready local clip', demoSnap.state === 'ready' && demoSnap.clipName === 'clip-a.wav' && Boolean(demoSnap.playerSrc), demoSnap);
	check('file selection shows demo with required text', demoSnap.hidden === false && demoSnap.runText === 'Run translation demo' && demoSnap.explain === 'This demo requests a fixed example. Your audio stays on this device.', demoSnap);
	check('file selection alone sends no demo request', interceptor.entries.length === 0 && page.apiNetRequests.length === 0, { intercepted: interceptor.entries.length, network: page.apiNetRequests.length });
	check('file selection alone does not increment counter', counterNow().acceptedCount === 0, counterNow());

	await page.click('#try-example');
	await sleep(200);
	check('opening fixed example sends no request or count', interceptor.entries.length === 0 && counterNow().acceptedCount === 0);
	await page.click('#reset-preview');
	await sleep(180);
	demoSnap = await snap();
	check('Reset example keeps selected clip ready', demoSnap.state === 'ready' && demoSnap.clipName === 'clip-a.wav' && demoSnap.hidden === false, demoSnap);

	currentSection = 'chosen file explicit demo click';
	await page.evaluate(`document.cookie = 'demo_probe=1; path=/'`);
	interceptor.setHandler(async (entry) => {
		await interceptor.continue(entry);
	});
	await page.click('#run-translation-demo');
	await waitDemoResult();
	const firstEntry = interceptor.entries[0];
	const afterFileClick = recordCounter('after chosen file demo');
	results.notes.finalCounter = afterFileClick;
	check('one explicit click sends one fixed POST', interceptor.entries.length === 1 && firstEntry?.url === `${pagesBase}/api/translate` && firstEntry?.method === 'POST' && firstEntry?.postData === EXPECTED_BODY, { count: interceptor.entries.length, entry: firstEntry && { url: firstEntry.url, method: firstEntry.method, postData: firstEntry.postData } });
	check('chosen file POST omits cookies, referrer and file/audio details', !firstEntry?.headers.cookie && !firstEntry?.headers.referer && !/clip-a|\.wav|audio|filename|size|duration|transcript/i.test(JSON.stringify(firstEntry?.headers) + String(firstEntry?.postData || '')), firstEntry?.headers);
	check('chosen file network had exactly one API request', page.apiNetRequests.length === 1 && page.apiNetRequests[0].postData === EXPECTED_BODY, page.apiNetRequests);
	check('actual endpoint responds 200 for chosen clip', page.apiResponses.length === 1 && page.apiResponses[0].status === 200, page.apiResponses);
	demoSnap = await snap();
	check('chosen file result is labeled simulated fixture', demoSnap.resultHidden === false && demoSnap.resultLabel === 'Simulated result' && demoSnap.resultText === EXPECTED_TEXT && demoSnap.resultNote === 'This text is a sample. It does not come from your recording.', demoSnap);
	check('chosen file demo increments SQLite counter by one', afterFileClick.acceptedCount === 1, afterFileClick);
	check('chosen file clip remains ready and result is separate from static example', demoSnap.state === 'ready' && demoSnap.clipName === 'clip-a.wav' && demoSnap.exampleEnglish === 'The meeting isn’t at two. It’s at three.', demoSnap);
	await page.evaluate(`document.cookie = 'demo_probe=; Max-Age=0; path=/'`);
	await page.click('#reset-preview');
	await sleep(160);
	demoSnap = await snap();
	check('Reset example keeps clip, result and counter intact', demoSnap.state === 'ready' && demoSnap.resultHidden === false && demoSnap.resultText === EXPECTED_TEXT && counterNow().acceptedCount === 1, demoSnap);

	currentSection = 'synthetic recording and explicit demo click';
	await page.click('#replace-audio');
	await page.click('label[for="mode-record"]');
	await sleep(180);
	check('mode switch invalidates prior result without counting', (await snap()).resultHidden === true && counterNow().acceptedCount === 1, await snap());
	await page.waitFor(`!document.getElementById('start-recording').disabled`, 6000, 'start recording enabled');
	await page.click('#start-recording');
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 6000, 'recording state');
	await sleep(800);
	check('recording in progress sends no demo request or count', interceptor.entries.length === 1 && counterNow().acceptedCount === 1, { entries: interceptor.entries.length, counter: counterNow() });
	await page.click('#stop-recording');
	await waitClipReady();
	demoSnap = await snap();
	check('synthetic recording produces ready New recording clip', demoSnap.state === 'ready' && demoSnap.clipName === 'New recording' && demoSnap.hidden === false, demoSnap);
	check('recording and finalizing do not increment counter', counterNow().acceptedCount === 1 && interceptor.entries.length === 1, { counter: counterNow(), entries: interceptor.entries.length });
	await page.click('#run-translation-demo');
	await waitDemoResult();
	const secondEntry = interceptor.entries[1];
	const afterRecordingClick = recordCounter('after recorded clip demo');
	results.notes.finalCounter = afterRecordingClick;
	check('recorded clip explicit click sends one fixed POST', interceptor.entries.length === 2 && secondEntry?.postData === EXPECTED_BODY && secondEntry?.method === 'POST', { entries: interceptor.entries.length, second: secondEntry && { postData: secondEntry.postData, method: secondEntry.method } });
	check('recorded clip POST contains no audio/file details', !secondEntry?.headers.cookie && !secondEntry?.headers.referer && !/New recording|clip-|\.wav|\.webm|audio|filename|size|duration|transcript/i.test(JSON.stringify(secondEntry?.headers) + String(secondEntry?.postData || '')), secondEntry?.headers);
	check('recorded clip result is fixture and counter becomes two', (await snap()).resultText === EXPECTED_TEXT && afterRecordingClick.acceptedCount === 2, { snap: await snap(), counter: afterRecordingClick });
	check('recorded clip network responses total two 200s', page.apiResponses.filter((r) => r.status === 200).length === 2, page.apiResponses);

	currentSection = 'cancellation, retry and stale response protection';
	let mode = 'continue';
	const held = [];
	interceptor.setHandler(async (entry) => {
		if (mode === 'hold') {
			held.push(entry);
			return;
		}
		await interceptor.continue(entry);
	});
	mode = 'hold';
	await page.click('#run-translation-demo');
	await waitPending();
	const pendingCount = counterNow().acceptedCount;
	check('pending held request has not yet incremented counter', pendingCount === 2 && interceptor.entries.length === 3, { counter: pendingCount, entries: interceptor.entries.length });
	await page.click('#cancel-translation-demo');
	await waitDemoIdle();
	demoSnap = await snap();
	check('cancelling pending demo keeps clip and counter', demoSnap.statusText.includes('canceled') && demoSnap.state === 'ready' && demoSnap.clipName === 'New recording' && demoSnap.resultHidden === true && counterNow().acceptedCount === 2, demoSnap);
	mode = 'continue';
	await page.click('#run-translation-demo');
	await waitDemoResult();
	const afterRetry = recordCounter('after cancel retry');
	results.notes.finalCounter = afterRetry;
	check('manual retry after cancel sends one POST and increments once', interceptor.entries.length === 4 && interceptor.entries[3].postData === EXPECTED_BODY && afterRetry.acceptedCount === 3, { entries: interceptor.entries.length, counter: afterRetry });
	check('retry result is fixture with clip preserved', (await snap()).resultText === EXPECTED_TEXT && (await snap()).clipName === 'New recording', await snap());

	mode = 'hold';
	await page.click('#run-translation-demo');
	await waitPending();
	await page.setFiles([fixtureB]);
	await waitClipReady();
	demoSnap = await snap();
	check('replacement clip invalidates pending result and stays ready', demoSnap.clipName === 'clip-b.wav' && demoSnap.resultHidden === true && demoSnap.statusText === '' && demoSnap.runDisabled === false, demoSnap);
	const staleEntry = held[held.length - 1];
	try {
		await interceptor.fulfill(staleEntry, 'STALE REPLACED RESPONSE');
	} catch {}
	await sleep(350);
	demoSnap = await snap();
	const afterStale = counterNow();
	check('stale response never appears after clip replacement', demoSnap.resultHidden === true && demoSnap.resultText === '' && demoSnap.bodyTextHasStale === false, demoSnap);
	check('stale simulated response does not increment SQLite counter', afterStale.acceptedCount === 3, afterStale);
	mode = 'continue';
	await page.click('#run-translation-demo');
	await waitDemoResult();
	const afterFresh = recordCounter('after fresh post-stale request');
	results.notes.finalCounter = afterFresh;
	check('fresh explicit click after stale invalidation increments once', interceptor.entries.length === 6 && interceptor.entries[5].postData === EXPECTED_BODY && afterFresh.acceptedCount === 4, { entries: interceptor.entries.length, counter: afterFresh });
	check('fresh result is fixture beside replacement clip', (await snap()).resultText === EXPECTED_TEXT && (await snap()).clipName === 'clip-b.wav', await snap());

	currentSection = 'clip lifecycle, routes and requests';
	await page.click('#remove-audio');
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, 5000, 'idle after remove');
	demoSnap = await snap();
	check('removing clip hides demo and clears result without changing counter', demoSnap.hidden === true && demoSnap.resultHidden === true && counterNow().acceptedCount === 4, demoSnap);

	for (const route of ROUTES) {
		const res = await fetch(pagesBase + route, { signal: AbortSignal.timeout(5000) });
		const text = await res.text();
		const hasNoIndex = /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i.test(text);
		results.notes.httpStatuses.push({ route, status: res.status });
		check(`tracked route ${route} returns 200 with noindex`, res.status === 200 && hasNoIndex, { status: res.status, noindex: hasNoIndex });
	}
	check('route checks do not send demo requests or change counter', interceptor.entries.length === 6 && page.apiNetRequests.length === 6 && counterNow().acceptedCount === 4, { entries: interceptor.entries.length, net: page.apiNetRequests.length, counter: counterNow() });

	const external = page.allRequests.filter((request) => {
		if (/(?:^https?:\/\/)?(?:[^/]+\.)*kaspersky-labs\.com(?:[/:?#]|$)/i.test(request.url)) return false;
		if (/^(?:blob:|data:)/i.test(request.url)) return false;
		try {
			return new URL(request.url).origin !== pagesBase;
		} catch {
			return true;
		}
	});
	check('browser made no external or provider requests', external.length === 0, external);
	const exceptions = page.errors.filter((entry) => entry.type === 'exception');
	check('browser flow has no exceptions', exceptions.length === 0, exceptions);

	await page.setViewport(360, 800, true);
	await page.navigate(`${pagesBase}/`);
	await page.setFiles([fixtureA]);
	await waitClipReady();
	await page.click('#run-translation-demo');
	await waitDemoResult();
	demoSnap = await snap();
	check('tracked demo result fits 360px viewport', demoSnap.scrollWidth <= demoSnap.clientWidth, { scrollWidth: demoSnap.scrollWidth, clientWidth: demoSnap.clientWidth });
	const finalCounter = recordCounter('final counter after mobile extra request');
	results.notes.finalCounter = finalCounter;
	check('mobile extra explicit demo request increments once', finalCounter.acceptedCount === 5, finalCounter);

	await page.send('Fetch.disable');
	interceptor.disable();
	await page.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
	results.notes.tempStateDir = stateDir;
	results.notes.workerName = workerName;
	results.notes.ports = { worker: workerPort, pages: pagesPort, chrome: chromePort };
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'browser test completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-100).join(''));
} finally {
	stopTree(chrome);
	stopTree(pages);
	stopTree(worker);
	await sleep(400);
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} browser checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 12), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
