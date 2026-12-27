import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const CHROME_PATH =
	process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const RESULTS_PATH =
	process.env.PHASE3C4_TURNSTILE_EXTERNAL_RESULTS ||
	path.join(os.tmpdir(), 'phase3c4-turnstile-external-results.json');
const DIST_DIR = process.env.PHASE3C_TURNSTILE_DIST || 'dist-turnstile';
const ENV_PATH = path.join(PROJECT_ROOT, '.turnstile.local.env');
const DUMMY_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';

const guard = await import(
	pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'turnstile-preview-config.mjs')).href
);

const results = { checks: [], failures: [], notes: { externalCalls: [] } };
function check(name, pass, detail) {
	const ok = Boolean(pass);
	const entry = { name, pass: ok };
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
function minimalEnv() {
	return {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		ComSpec: process.env.ComSpec,
		TEMP: process.env.TEMP,
		TMP: process.env.TMP,
		USERPROFILE: process.env.USERPROFILE,
		APPDATA: process.env.APPDATA,
		LOCALAPPDATA: process.env.LOCALAPPDATA,
		Pathext: process.env.PATHEXT,
		WRANGLER_HIDE_BANNER: 'true',
	};
}
function startProcess(command, args, options, label) {
	const proc = spawn(command, args, options);
	proc.stdout?.on('data', (chunk) => logs.push(`[${label}] ${String(chunk)}`));
	proc.stderr?.on('data', (chunk) => logs.push(`[${label}] ${String(chunk)}`));
	return proc;
}
const logs = [];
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

async function startProtectedSession(label, config) {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase3c4-external-${label}-`));
	const workerName = `spanish-audio-turnstile-external-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`;
	const [workerPort, pagesPort, workerInspector, pagesInspector] = await allocatePorts(4);
	const registryPath = path.join(stateDir, 'registry');
	const worker = startProcess(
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
		{ cwd: PROJECT_ROOT, env: { ...minimalEnv(), WRANGLER_REGISTRY_PATH: registryPath }, stdio: ['ignore', 'pipe', 'pipe'] },
		`${label}-worker`,
	);
	await waitForHttp(`http://127.0.0.1:${workerPort}/`, (res) => res.status === 404);
	const pages = startProcess(
		process.execPath,
		[
			WRANGLER_BIN,
			'pages',
			'dev',
			DIST_DIR,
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
				...minimalEnv(),
				...config,
				CLOUDFLARE_INCLUDE_PROCESS_ENV: 'true',
				WRANGLER_REGISTRY_PATH: registryPath,
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		},
		`${label}-pages`,
	);
	await waitForHttp(`http://127.0.0.1:${pagesPort}/`, (res) => res.status === 200);
	return {
		stateDir,
		workerName,
		worker,
		pages,
		base: `http://127.0.0.1:${pagesPort}`,
		workerBase: `http://127.0.0.1:${workerPort}`,
		rows: () => readRows(stateDir, workerName),
		stop: async () => {
			stopTree(pages);
			stopTree(worker);
			await sleep(300);
		},
	};
}

async function postTranslate(base, tokenHeader) {
	const headers = { 'Content-Type': 'application/json', Origin: base };
	if (tokenHeader !== null) headers['X-Turnstile-Token'] = tokenHeader;
	const response = await fetch(`${base}/api/translate`, {
		method: 'POST',
		headers,
		body: EXPECTED_BODY,
		signal: AbortSignal.timeout(20000),
	});
	const raw = await response.text();
	let json = null;
	try {
		json = raw ? JSON.parse(raw) : null;
	} catch {}
	return { status: response.status, headers: Object.fromEntries(response.headers.entries()), raw, json };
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
			'--hide-scrollbars',
			'--use-fake-device-for-media-stream',
			'--use-fake-ui-for-media-stream',
			'--autoplay-policy=no-user-gesture-required',
			`--remote-debugging-port=${debugPort}`,
			`--user-data-dir=${profileDir}`,
			'--window-size=1280,1100',
			'about:blank',
		],
		{ stdio: ['ignore', 'pipe', 'pipe'] },
		'chrome',
	);
	await waitForHttp(`http://127.0.0.1:${debugPort}/json/version`, (res) => res.ok);
	return proc;
}

async function openPage(debugPort, url) {
	const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
	const info = await res.json();
	const ws = new WebSocket(info.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	let nextId = 1;
	const pending = new Map();
	const listeners = new Map();
	const requests = [];
	const errors = [];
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
			errors.push(msg.params.exceptionDetails.text);
		}
		if (msg.method === 'Network.requestWillBeSent') {
			requests.push({
				url: msg.params.request.url,
				method: msg.params.request.method,
				type: msg.params.type,
				postData: msg.params.request.postData ?? null,
				headers: normalizeHeaders(msg.params.request.headers),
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
	const page = {
		id: info.id,
		ws,
		requests,
		errors,
		apiEntries: [],
		send,
		on,
	};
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
		let last = '';
		while (Date.now() - start < timeout) {
			try {
				if (await page.evaluate(`Boolean(${expression})`)) return true;
			} catch (error) {
				last = String(error?.message || error);
			}
			await sleep(80);
		}
		throw new Error(`Timed out waiting for ${label}${last ? ` (${last})` : ''}`);
	};
	page.navigate = async (target) => {
		const loaded = once('Page.loadEventFired', 15000);
		await send('Page.navigate', { url: target });
		await loaded;
		await page.waitFor(`document.readyState === 'complete'`, 8000, 'document complete');
		await sleep(200);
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
		await send('DOM.setFileInputFiles', { files: filePaths, nodeId: node.nodeId });
		await sleep(35);
		const count = await page.evaluate(`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`);
		if (count > 0) {
			await page.evaluate(`document.getElementById('audio-file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
		}
		await sleep(40);
	};
	page.interceptApi = async () => {
		page.disabled = page.on('Fetch.requestPaused', (params) => {
			const entry = {
				params,
				url: params.request.url,
				method: params.request.method,
				headers: normalizeHeaders(params.request.headers),
				postData: params.request.postData ?? null,
			};
			page.apiEntries.push(entry);
			void (async () => {
				if (entry.postData === null) {
					try {
						const fetched = await send('Fetch.getRequestPostData', { requestId: params.requestId });
						entry.postData = fetched.postData ?? null;
					} catch {}
				}
				try {
					await send('Fetch.continueRequest', { requestId: params.requestId });
				} catch {}
			})();
		});
		await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/translate*', requestStage: 'Request' }] });
	};
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Network.enable');
	await send('DOM.enable');
	try {
		await send('Browser.grantPermissions', { origin: new URL(url).origin, permissions: ['audioCapture'] });
	} catch {}
	await page.navigate(url);
	return page;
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

if (!fs.existsSync(ENV_PATH)) {
	console.log('SKIPPED external Turnstile checks: .turnstile.local.env is missing.');
	process.exit(0);
}
if (!fs.existsSync(path.join(PROJECT_ROOT, DIST_DIR))) {
	console.error(`Missing Turnstile build output ${DIST_DIR}. Run npm run build:turnstile first.`);
	process.exit(1);
}
const config = guard.parseEnvFile(fs.readFileSync(ENV_PATH, 'utf8'));
const envValidation = guard.validateTurnstileEnv(config);
check('local server Turnstile configuration is valid', envValidation.ok, envValidation.errors);

const passSecret = config.TURNSTILE_SECRET;
const failSecret = `2x${'0'.repeat(31)}AA`;
const duplicateSecret = `3x${'0'.repeat(31)}AA`;

let activeSession = null;
let chrome = null;
try {
	const httpSession = await startProtectedSession('http-pass', config);
	activeSession = httpSession;
	results.notes.passSession = { base: httpSession.base, stateDir: httpSession.stateDir };
	const first = await postTranslate(httpSession.base, DUMMY_TOKEN);
	results.notes.externalCalls.push({ kind: 'siteverify-pass-http', status: first.status });
	check('real Wrangler protected request with test key admits fixture (row 1)', first.status === 200 && first.json?.text === EXPECTED_TEXT && httpSession.rows().length === 1, { status: first.status, rows: httpSession.rows().length, raw: first.raw });
	const second = await postTranslate(httpSession.base, DUMMY_TOKEN);
	results.notes.externalCalls.push({ kind: 'siteverify-pass-http', status: second.status });
	check('second verified request admits second row', second.status === 200 && httpSession.rows().length === 2, { status: second.status, rows: httpSession.rows().length });
	const third = await postTranslate(httpSession.base, DUMMY_TOKEN);
	results.notes.externalCalls.push({ kind: 'siteverify-pass-http', status: third.status });
	check('third verified request preserves 2/minute 429 and leaves two rows', third.status === 429 && third.json?.error === 'client_minute' && Number(third.headers['retry-after']) >= 1 && httpSession.rows().length === 2, { status: third.status, retryAfter: third.headers['retry-after'], rows: httpSession.rows().length });
	const missing = await postTranslate(httpSession.base, null);
	check('missing token is 400 with no new row', missing.status === 400 && missing.json?.error === 'verification_token_invalid' && httpSession.rows().length === 2, { status: missing.status, raw: missing.raw });
	const malformed = await postTranslate(httpSession.base, `${DUMMY_TOKEN},${DUMMY_TOKEN}`);
	check('combined token header is 400 with no new row', malformed.status === 400 && malformed.json?.error === 'verification_token_invalid' && httpSession.rows().length === 2, { status: malformed.status, raw: malformed.raw });
	await httpSession.stop();
	activeSession = null;

	const failSession = await startProtectedSession('http-fail', { ...config, TURNSTILE_SECRET: failSecret });
	activeSession = failSession;
	const failed = await postTranslate(failSession.base, DUMMY_TOKEN);
	results.notes.externalCalls.push({ kind: 'siteverify-fail-http', status: failed.status });
	check('official always-fail dummy secret returns 403 and zero rows', failed.status === 403 && failed.json?.error === 'verification_failed' && failSession.rows().length === 0, { status: failed.status, raw: failed.raw, rows: failSession.rows().length });
	await failSession.stop();
	activeSession = null;

	const duplicateSession = await startProtectedSession('http-duplicate', { ...config, TURNSTILE_SECRET: duplicateSecret });
	activeSession = duplicateSession;
	const duplicate = await postTranslate(duplicateSession.base, DUMMY_TOKEN);
	results.notes.externalCalls.push({ kind: 'siteverify-duplicate-http', status: duplicate.status });
	check('official duplicate/spent dummy secret returns 403 and zero rows', duplicate.status === 403 && duplicate.json?.error === 'verification_failed' && duplicateSession.rows().length === 0, { status: duplicate.status, raw: duplicate.raw, rows: duplicateSession.rows().length });
	await duplicateSession.stop();
	activeSession = null;

	const browserSession = await startProtectedSession('browser', config);
	activeSession = browserSession;
	const [chromePort] = await allocatePorts(1);
	const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c4-turnstile-chrome-'));
	chrome = await startChrome(chromePort, profileDir);
	const page = await openPage(chromePort, `${browserSession.base}/`);
	const fixturePath = path.join(browserSession.stateDir, 'valid-turnstile.wav');
	fs.writeFileSync(fixturePath, makeWav());
	await page.setFiles([fixturePath]);
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 12000, 'clip ready');
	await page.evaluate(`document.getElementById('local-audio-player').play()`);
	await sleep(250);
	await page.evaluate(`document.getElementById('local-audio-player').pause()`);
	const beforeRun = page.requests.filter((r) => {
		try {
			return new URL(r.url).hostname.endsWith('cloudflare.com');
		} catch {
			return false;
		}
	});
	const beforeRunApi = page.requests.filter((r) => r.url.includes('/api/translate'));
	const beforeRunState = await page.evaluate(`({ hidden: document.getElementById('translation-demo').hidden, demoStatus: document.getElementById('translation-demo-status').textContent, note: document.getElementById('translation-demo-turnstile-note')?.textContent.trim() || '' })`);
	check('Turnstile build shows pre-action Cloudflare notice and audio-stays notice', beforeRunState.note.includes('Cloudflare Turnstile receives a verification request') && beforeRunState.note.includes('Your audio stays on this device'), beforeRunState);
	check('no Cloudflare script or iframe traffic before explicit Run action', beforeRun.length === 0, beforeRun.map((r) => r.url));
	check('file selection and playback make no API request or admission', beforeRunApi.length === 0 && browserSession.rows().length === 0, { api: beforeRunApi.length, rows: browserSession.rows().length });

	await page.interceptApi();
	const clickStartedAt = Date.now();
	await page.click('#run-translation-demo');
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 5000, 'clip still ready');
	await page.waitFor(`!document.getElementById('translation-demo-result').hidden || document.getElementById('translation-demo-status').dataset.tone === 'error'`, 45000, 'real Turnstile result or error');
	await sleep(300);
	const afterFirst = await page.evaluate(`(() => ({
		resultHidden: document.getElementById('translation-demo-result').hidden,
		resultText: document.getElementById('translation-demo-text').textContent,
		status: document.getElementById('translation-demo-status').textContent,
		statusTone: document.getElementById('translation-demo-status').dataset.tone || '',
		widgetHidden: document.getElementById('turnstile-widget')?.hidden,
		widgetChildren: document.getElementById('turnstile-widget')?.children.length || 0,
		runDisabled: document.getElementById('run-translation-demo').disabled,
		clipName: document.getElementById('local-audio-name').textContent,
		playerSrc: document.getElementById('local-audio-player').getAttribute('src'),
		storage: { local: Object.keys(localStorage), session: Object.keys(sessionStorage), cookie: document.cookie },
	}))()`);
	const firstApi = page.apiEntries[0];
	const firstToken = firstApi?.headers['x-turnstile-token'] || '';
	const firstTokenPresent = firstToken.length > 0 && firstToken.length <= 2048;
	const tokenInUrl = page.requests.some((r) => r.url.includes(firstToken)) || page.requests.some((r) => String(r.postData || '').includes(firstToken));
	const externalRequests = page.requests.filter((r) => {
		if (/^(?:blob:|data:)/i.test(r.url)) return false;
		if (/(?:^https?:\/\/)?(?:[^/]+\.)*kaspersky-labs\.com(?:[/:?#]|$)/i.test(r.url)) return false;
		try {
			const host = new URL(r.url).hostname;
			return host !== '127.0.0.1';
		} catch {
			return false;
		}
	});
	const externalHosts = [...new Set(externalRequests.map((r) => { try { return new URL(r.url).hostname; } catch { return ''; } }))];
	const externalNonCloudflare = externalRequests.filter((r) => { try { return !new URL(r.url).hostname.endsWith('cloudflare.com'); } catch { return true; } });
	results.notes.externalCalls.push({ kind: 'real-widget-and-siteverify-browser', elapsedMs: Date.now() - clickStartedAt, status: firstApi?.postData === EXPECTED_BODY ? 200 : 0 });
	results.notes.browser = {
		externalHosts,
		externalRequestCount: externalRequests.length,
		apiEntries: page.apiEntries.length,
		firstTokenLength: firstToken.length,
		tokenPresent: firstTokenPresent,
		tokenInUrlOrPostData: tokenInUrl,
		widgetState: afterFirst.widgetHidden,
		rows: browserSession.rows().length,
	};
	check('real browser widget loads only after Run and produces result fixture', afterFirst.resultHidden === false && afterFirst.resultText === EXPECTED_TEXT && afterFirst.clipName === 'valid-turnstile.wav', afterFirst);
	check('external traffic consists of Cloudflare Turnstile verification requests only', externalRequests.length > 0 && externalNonCloudflare.length === 0 && externalHosts.every((host) => host.endsWith('cloudflare.com')), { hosts: externalHosts, nonCloudflare: externalNonCloudflare.map((r) => r.url) });
	check('one explicit Run sends exactly one fixed JSON POST with token header', page.apiEntries.length === 1 && firstApi?.postData === EXPECTED_BODY && firstApi?.method === 'POST' && firstApi?.url.endsWith('/api/translate') && firstTokenPresent, { api: page.apiEntries.length, body: firstApi?.postData, tokenLength: firstToken.length });
	check('token is not in URL/body/storage and request has no audio/file metadata', !tokenInUrl && afterFirst.storage.local.length === 0 && afterFirst.storage.session.length === 0 && afterFirst.storage.cookie === '' && !/valid-turnstile|\.wav|audio|filename|size|duration|transcript/i.test(JSON.stringify(firstApi?.headers) + String(firstApi?.postData || '')), { tokenInUrl, storage: afterFirst.storage });
	check('real verification admits exactly one synthetic client row', browserSession.rows().length === 1 && browserSession.rows()[0].client === 'local-demo', browserSession.rows());
	check('widget is removed/hidden and Run re-enabled after success', afterFirst.widgetHidden === true && Number(afterFirst.widgetChildren) === 0 && afterFirst.runDisabled === false, afterFirst);

	await page.click('#run-translation-demo');
	await page.waitFor(`document.getElementById('run-translation-demo').disabled`, 5000, 'second verification pending');
	await page.waitFor(`!document.getElementById('translation-demo-result').hidden`, 45000, 'second widget result');
	await sleep(250);
	check('second explicit Run requires fresh verification and admits second row', page.apiEntries.length === 2 && page.apiEntries[1].postData === EXPECTED_BODY && browserSession.rows().length === 2, { api: page.apiEntries.length, rows: browserSession.rows().length });
	check('second request has token header and fresh widget lifecycle', (page.apiEntries[1].headers['x-turnstile-token'] || '').length > 0 && (await page.evaluate(`document.getElementById('turnstile-widget').hidden`)) === true, page.apiEntries[1] && { tokenLength: (page.apiEntries[1].headers['x-turnstile-token'] || '').length });

	await page.click('#run-translation-demo');
	await page.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Short per-minute demo limit reached')`, 45000, 'third verified 429');
	await page.waitFor(`!document.getElementById('run-translation-demo').disabled`, 5000, 'run idle after 429');
	await sleep(300);
	const thirdState = await page.evaluate(`({ status: document.getElementById('translation-demo-status').textContent, resultHidden: document.getElementById('translation-demo-result').hidden, widgetHidden: document.getElementById('turnstile-widget').hidden, clipName: document.getElementById('local-audio-name').textContent, runDisabled: document.getElementById('run-translation-demo').disabled })`);
	check('third verified request returns real 429 and leaves two rows', page.apiEntries.length === 3 && browserSession.rows().length === 2 && /Short per-minute demo limit reached/.test(thirdState.status) && thirdState.resultHidden === true && thirdState.clipName === 'valid-turnstile.wav', { state: thirdState, api: page.apiEntries.length, rows: browserSession.rows().length });
	check('widget removed after 429 and no automatic retry/resubmission', thirdState.widgetHidden === true && thirdState.runDisabled === false && page.apiEntries.length === 3, thirdState);
	await sleep(1500);
	check('no hidden automatic verification or POST after 429', page.apiEntries.length === 3 && browserSession.rows().length === 2, { api: page.apiEntries.length, rows: browserSession.rows().length });
	check('browser flow has no exceptions', page.errors.length === 0, page.errors);
	check('token never appears in reported evidence', !JSON.stringify(results).includes(firstToken) || firstToken === '', true);

	await page.send('Fetch.disable');
	await page.disabled?.();
	results.notes.browserSession = { base: browserSession.base, stateDir: browserSession.stateDir };
	await browserSession.stop();
	activeSession = null;
} catch (error) {
	results.failures.push({ name: 'external Turnstile test completed without exception', detail: error?.stack || String(error) });
	console.error(error?.stack || error);
	console.error(logs.slice(-80).join(''));
} finally {
	if (chrome) {
		stopTree(chrome);
		await sleep(300);
	}
	if (activeSession) await activeSession.stop();
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} external Turnstile checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 8), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}
