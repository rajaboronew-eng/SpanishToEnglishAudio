import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DIST = process.env.PHASE3D2_TEST_DIST || path.join(PROJECT_ROOT, '.wrangler', 'phase3d2-live-test-dist');
const LIVE_STYLE_DIST = process.env.PHASE3D2_LIVE_STYLE_DIST || path.join(PROJECT_ROOT, '.wrangler', 'phase3d2-live-style-dist');
const RESULTS_PATH = process.env.PHASE3D_BROWSER_RESULTS || path.join(os.tmpdir(), 'phase3d-browser-results.json');
const TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const EXPECTED_TEXT = 'See you tomorrow at three.';
const SITEKEY = '1x00000000000000000000AA';

let passed = 0;
let failed = 0;
const results = [];
function check(name, pass, detail) {
	const ok = Boolean(pass);
	results.push({ name, pass: ok, ...(ok || detail === undefined ? {} : { detail }) });
	if (ok) {
		passed += 1;
		console.log(`PASS ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
	}
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const realFetch = globalThis.fetch.bind(globalThis);

function freePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = server.address().port;
			server.close(() => resolve(port));
		});
	});
}

function stopTree(proc) {
	if (!proc || !proc.pid || proc.exitCode !== null) return;
	if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
	else {
		try {
			proc.kill('SIGTERM');
		} catch {}
	}
}

function normalizeHeaders(headers) {
	const out = {};
	for (const [key, value] of Object.entries(headers || {})) out[key.toLowerCase()] = String(value);
	return out;
}

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.woff2': 'font/woff2',
	'.txt': 'text/plain; charset=utf-8',
	'.xml': 'application/xml',
};

function startStaticServer(root, api) {
	return new Promise((resolve) => {
		const server = http.createServer((req, res) => {
			try {
				const url = new URL(req.url, 'http://127.0.0.1');
				if (url.pathname === '/api/translate-audio') {
					const chunks = [];
					req.on('data', (chunk) => chunks.push(chunk));
					req.on('end', () => {
						const rawBody = Buffer.concat(chunks);
						const entry = {
							url: `http://${req.headers.host}${req.url}`,
							method: req.method,
							headers: normalizeHeaders(req.headers),
							rawBody,
						};
						api.entries.push(entry);
						if (api.mode === 'hold') {
							api.held.push({ entry, res });
							return;
						}
						api.respond(res);
					});
					return;
				}
				let relative = decodeURIComponent(url.pathname);
				if (relative.endsWith('/')) relative += 'index.html';
				const candidate = path.resolve(root, `.${relative}`);
				if (!candidate.startsWith(root)) {
					res.writeHead(403);
					res.end('forbidden');
					return;
				}
				if (!fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
					res.writeHead(404);
					res.end('not found');
					return;
				}
				res.writeHead(200, { 'Content-Type': MIME[path.extname(candidate)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
				fs.createReadStream(candidate).pipe(res);
			} catch {
				res.writeHead(500);
				res.end('error');
			}
		});
		server.listen(0, '127.0.0.1', () => resolve(server));
	});
}

const FAKE_TURNSTILE = `(() => {
	const fake = window.__turnstileFake = { renderCalls: [], removed: [], callbacks: {}, nextId: 1, mode: window.__turnstileMode || 'pass', delayMs: 20 };
	window.turnstile = {
		render(container, options) {
			const target = typeof container === 'string' ? document.querySelector(container) : container;
			const id = 'FakeWidget' + fake.nextId++;
			const el = document.createElement('div');
			el.dataset.fakeTurnstile = id;
			el.textContent = 'Fake Turnstile';
			if (target) target.appendChild(el);
			fake.callbacks[id] = options;
			fake.renderCalls.push({ id, sitekey: options.sitekey, action: options.action, size: options.size });
			const active = () => !fake.removed.includes(id);
			window.setTimeout(() => {
				if (!active() || fake.mode === 'none') return;
				if (fake.mode === 'pass') options.callback(${JSON.stringify(TOKEN)});
				else if (fake.mode === 'error') options['error-callback'] && options['error-callback']('200500');
				else if (fake.mode === 'expired') options['expired-callback'] && options['expired-callback']();
				else if (fake.mode === 'timeout') options['timeout-callback'] && options['timeout-callback']();
			}, fake.delayMs);
			return id;
		},
		remove(id) {
			fake.removed.push(id);
			const el = document.querySelector('[data-fake-turnstile="' + id + '"]');
			if (el) el.remove();
		},
		reset() {},
	};
})();`;

function makeWav(seconds, sampleRate = 8000) {
	const frames = Math.round(seconds * sampleRate);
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
	for (let i = 0; i < frames; i += 1) buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2500), 44 + i * 2);
	return buffer;
}

function makeFixtures(dir) {
	const files = {};
	files.wav = path.join(dir, 'one-second.wav');
	fs.writeFileSync(files.wav, makeWav(1, 8000));
	files.wav2 = path.join(dir, 'two-seconds.wav');
	fs.writeFileSync(files.wav2, makeWav(2, 16000));
	files.long = path.join(dir, 'sixty-one-seconds.wav');
	fs.writeFileSync(files.long, makeWav(61, 8000));
	files.bad = path.join(dir, 'not-audio.wav');
	fs.writeFileSync(files.bad, Buffer.from('not an audio file at all'));
	files.longName = path.join(dir, 'una-grabacion-de-voz-muy-larga-para-comprobar-como-se-acorta-el-nombre-en-la-interfaz.wav');
	fs.copyFileSync(files.wav, files.longName);
	const ffmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
	if (ffmpeg.status === 0) {
		const specs = [
			['mp3', 'libmp3lame', ['-c:a', 'libmp3lame', '-b:a', '64k']],
			['m4a', 'aac', ['-c:a', 'aac', '-b:a', '64k']],
			['ogg', 'libvorbis', ['-c:a', 'libvorbis', '-q:a', '3']],
			['webm', 'libopus', ['-c:a', 'libopus', '-b:a', '32k']],
		];
		for (const [ext, , codec] of specs) {
			const out = path.join(dir, `one-second.${ext}`);
			const result = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', files.wav, ...codec, out], { encoding: 'utf8' });
			if (result.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) files[ext] = out;
		}
	}
	return files;
}

async function startChrome(debugPort, profileDir) {
	fs.mkdirSync(profileDir, { recursive: true });
	const proc = spawn(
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
			'--autoplay-policy=no-user-gesture-required',
			'--use-fake-device-for-media-stream',
			'--use-fake-ui-for-media-stream',
			`--remote-debugging-port=${debugPort}`,
			`--user-data-dir=${profileDir}`,
			'--window-size=1440,1200',
			'about:blank',
		],
		{ stdio: ['ignore', 'ignore', 'ignore'] },
	);
	const start = Date.now();
	while (Date.now() - start < 20000) {
		try {
			const response = await realFetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1000) });
			if (response.ok) return proc;
		} catch {}
		await sleep(150);
	}
	stopTree(proc);
	throw new Error('Chrome did not start');
}

async function createPage(debugPort, origin, { disableScripts = false } = {}) {
	const response = await realFetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' });
	const info = await response.json();
	const ws = new WebSocket(info.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', reject, { once: true });
	});
	let nextId = 1;
	const pending = new Map();
	const listeners = new Map();
	const page = { id: info.id, errors: [], scriptEntries: [] };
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
			page.errors.push({ text: msg.params.exceptionDetails.text, description: msg.params.exceptionDetails.exception?.description || '' });
		}
		const arr = listeners.get(msg.method);
		if (arr) for (const fn of [...arr]) fn(msg.params);
	});
	const on = (method, fn) => {
		const arr = listeners.get(method) || [];
		arr.push(fn);
		listeners.set(method, arr);
		return () => listeners.set(method, (listeners.get(method) || []).filter((item) => item !== fn));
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
	page.evaluate = async (expression) => {
		const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
		if (result.exceptionDetails) throw new Error(`Evaluation failed: ${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description || ''}`);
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
		await sleep(150);
	};
	page.click = async (selector) => {
		const rect = await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
		if (!rect) throw new Error(`missing ${selector}`);
		await sleep(80);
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
		await sleep(50);
		const count = await page.evaluate(`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`);
		if (count > 0) await page.evaluate(`document.getElementById('audio-file-input').dispatchEvent(new Event('change', { bubbles: true }))`);
		await sleep(100);
	};
	page.setViewport = async (width, height, mobile = false) => {
		await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile, screenWidth: width, screenHeight: height });
		await sleep(120);
	};
	page.screenshot = async (name) => {
		const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
		const dir = path.join(PROJECT_ROOT, 'screenshots', 'phase3d2');
		fs.mkdirSync(dir, { recursive: true });
		const target = path.join(dir, `${name}.png`);
		fs.writeFileSync(target, Buffer.from(shot.data, 'base64'));
		return target;
	};
	page.setFakeMode = async (mode) => {
		await page.evaluate(`(() => { window.__turnstileMode = ${JSON.stringify(mode)}; if (window.__turnstileFake) window.__turnstileFake.mode = ${JSON.stringify(mode)}; return true; })()`);
	};
	on('Fetch.requestPaused', (params) => {
		void (async () => {
			const url = params.request.url;
			if (url.includes('challenges.cloudflare.com/turnstile/v0/api.js')) {
				page.scriptEntries.push(url);
				await send('Fetch.fulfillRequest', {
					requestId: params.requestId,
					responseCode: 200,
					responseHeaders: [
						{ name: 'Content-Type', value: 'application/javascript; charset=utf-8' },
						{ name: 'Cache-Control', value: 'no-store' },
						{ name: 'Access-Control-Allow-Origin', value: '*' },
					],
					body: Buffer.from(FAKE_TURNSTILE, 'utf8').toString('base64'),
				});
				return;
			}
			await send('Fetch.continueRequest', { requestId: params.requestId });
		})().catch(() => {});
	});
	await send('Page.enable');
	await send('Runtime.enable');
	await send('Network.enable');
	await send('DOM.enable');
	try {
		await send('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite', 'audioCapture'] });
	} catch {}
	await send('Fetch.enable', {
		patterns: [
			{ urlPattern: '*challenges.cloudflare.com/turnstile/v0/api.js*', requestStage: 'Request' },
		],
	});
	if (disableScripts) await send('Emulation.setScriptExecutionDisabled', { value: true });
	await page.navigate(`${origin}/`);
	return page;
}

function parseCanonicalWavBytes(bytes) {
	if (!Buffer.isBuffer(bytes)) return { ok: false };
	const ascii = (start, length) => bytes.subarray(start, start + length).toString('ascii');
	if (bytes.length < 44 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WAVE' || ascii(12, 4) !== 'fmt ' || ascii(36, 4) !== 'data') return { bytes, ok: false, debug: { len: bytes.length, riff: ascii(0, 4), wave: ascii(8, 4), fmt: ascii(12, 4), data: ascii(36, 4) } };
	return {
		bytes,
		ok: true,
		riffSize: bytes.readUInt32LE(4),
		fmtSize: bytes.readUInt32LE(16),
		format: bytes.readUInt16LE(20),
		channels: bytes.readUInt16LE(22),
		sampleRate: bytes.readUInt32LE(24),
		byteRate: bytes.readUInt32LE(28),
		blockAlign: bytes.readUInt16LE(32),
		bits: bytes.readUInt16LE(34),
		dataSize: bytes.readUInt32LE(40),
		frames: bytes.readUInt32LE(40) / 2,
	};
}

function snapshotExpr() {
	return `(() => {
		const $ = (id) => document.getElementById(id);
		const root = $('live-audio-translation');
		return {
			exists: Boolean(root),
			hidden: root ? root.hidden : null,
			profile: root ? root.dataset.liveAudioProfile : null,
			state: root ? root.dataset.state : null,
			busy: root ? root.getAttribute('aria-busy') : null,
			translateDisabled: $('live-audio-translate')?.disabled,
			cancelHidden: $('live-audio-cancel')?.hidden,
			status: $('live-audio-status')?.textContent || '',
			statusTone: $('live-audio-status')?.dataset.tone || '',
			resultHidden: $('live-audio-result')?.hidden,
			resultLabel: $('live-audio-result-label')?.textContent || '',
			resultText: $('live-audio-result-text')?.textContent || '',
			resultNote: $('live-audio-result-note')?.textContent || '',
			clipState: $('local-audio')?.dataset.state,
			clipName: $('local-audio-name')?.textContent || '',
			storage: { local: Object.keys(localStorage), session: Object.keys(sessionStorage), cookie: document.cookie },
			fakeCalls: window.__turnstileFake ? window.__turnstileFake.renderCalls.slice() : [],
			scrollWidth: document.documentElement.scrollWidth,
			clientWidth: document.documentElement.clientWidth,
			bodyScrollWidth: document.body.scrollWidth,
		};
	})()`;
}

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3d-browser-'));
const fixtures = makeFixtures(stateDir);
const api = {
	entries: [],
	held: [],
	mode: 'success',
	status: 200,
	body: JSON.stringify({ mode: 'test', text: EXPECTED_TEXT }),
	headers: {},
	respond(res) {
		if (res.destroyed || res.writableEnded) return;
		res.writeHead(this.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...this.headers });
		res.end(this.body);
	},
};
function respondHeld(index, body, status = 200) {
	const held = api.held.splice(index, 1)[0];
	if (!held || held.res.destroyed || held.res.writableEnded) return false;
	held.res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	held.res.end(body);
	return true;
}
const [chromePort] = [await freePort()];
let server = null;
let liveStyleServer = null;
let chrome = null;
let page = null;
try {
	const buildEnv = { ...process.env };
	for (const key of ['PUBLIC_ENABLE_MOCK_API', 'PUBLIC_ENABLE_LIMITED_DEMO', 'PUBLIC_ENABLE_LIVE_AUDIO_TEST', 'PUBLIC_ENABLE_LIVE_AUDIO', 'PUBLIC_ENABLE_TURNSTILE_TEST']) delete buildEnv[key];
	buildEnv.PUBLIC_ENABLE_TURNSTILE_TEST = 'true';
	buildEnv.PUBLIC_TURNSTILE_SITEKEY = SITEKEY;
	buildEnv.PUBLIC_ENABLE_LIVE_AUDIO_TEST = 'true';
	const build = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'node_modules', 'astro', 'bin', 'astro.mjs'), 'build', '--outDir', DIST], { cwd: PROJECT_ROOT, encoding: 'utf8', env: buildEnv });
	check('isolated test-profile build succeeds with all pages', build.status === 0 && ['index.html', 'privacy', 'terms', 'contact', 'about', 'methodology', 'guides'].every((part) => fs.existsSync(path.join(DIST, part === 'index.html' ? 'index.html' : part))), { status: build.status, stderr: build.stderr.slice(-500) });
	server = await startStaticServer(DIST, api);
	const origin = `http://127.0.0.1:${server.address().port}`;
	chrome = await startChrome(chromePort, path.join(stateDir, 'chrome'));
	page = await createPage(chromePort, origin);
	try { await page.send('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }); } catch {}
	await page.waitFor(`document.getElementById('live-audio-translation') && document.getElementById('live-audio-translation').dataset.state === 'idle'`, 10000, 'live audio idle');

	let snap = await page.evaluate(snapshotExpr());
	const liveSectionText = await page.evaluate(`document.getElementById('live-audio-translation')?.textContent || ''`);
	check('opt-in audio section exists for test profile and starts hidden until a clip is chosen', snap.exists && snap.hidden === true && snap.profile === 'test' && snap.state === 'idle', snap);
	check('hidden section already contains truthful synthetic test notice', /synthetic/i.test(liveSectionText) && /Groq/i.test(liveSectionText), liveSectionText.slice(0, 300));
	check('translate button and cancel control start disabled/hidden', snap.translateDisabled === true && snap.cancelHidden === true, snap);
	check('empty page has no overflow at desktop width', snap.scrollWidth <= snap.clientWidth && snap.bodyScrollWidth <= snap.clientWidth + 1, snap);

	await page.setFiles([fixtures.wav]);
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 15000, 'WAV clip ready');
	await page.waitFor(`document.getElementById('live-audio-translation').hidden === false`, 5000, 'audio section visible after clip');
	await page.waitFor(`document.getElementById('live-audio-translate').disabled === false`, 5000, 'translate enabled');
	await page.click('#live-audio-translate');
	await page.waitFor(`document.getElementById('live-audio-result').hidden === false`, 20000, 'result visible');
	snap = await page.evaluate(snapshotExpr());
	check('synthetic result is displayed as text with explicit non-Groq label', snap.resultLabel.includes('Synthetic') && snap.resultText === EXPECTED_TEXT && /not a translation/i.test(snap.resultNote) && /no Groq request/i.test(snap.resultNote), snap);
	const resultLayout = await page.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		const setup = $('setup-view');
		const upload = $('input-setup');
		const result = $('live-audio-result');
		const text = $('live-audio-result-text');
		const copy = $('live-audio-copy');
		const fonts = { text: getComputedStyle(text).fontSize, heading: getComputedStyle($('live-audio-result-label')).fontSize, lineHeight: getComputedStyle(text).lineHeight };
		const r = (el) => { const b = el.getBoundingClientRect(); return { width: b.width, height: b.height }; };
		return { setupHidden: setup.hidden, inputHidden: upload.hidden, resultHidden: result.hidden, newHidden: $('new-translation').hidden, copyText: copy.textContent.trim(), copyHeight: r(copy).height, textText: text.textContent, textWhiteSpace: getComputedStyle(text).whiteSpace, textRect: r(text), fonts };
	})()`);
	check('success view hides setup and shows New translation plus prominent Copy text', resultLayout.setupHidden === true && resultLayout.inputHidden === true && resultLayout.resultHidden === false && resultLayout.newHidden === false && /Copy text/i.test(resultLayout.copyText) && resultLayout.copyHeight >= 44, resultLayout);
	check('English result is complete safe text with 1.55 line height and no truncation', resultLayout.textText === EXPECTED_TEXT && resultLayout.textWhiteSpace === 'pre-wrap' && parseFloat(resultLayout.fonts.text) >= 16 && Math.abs(parseFloat(resultLayout.fonts.lineHeight) / parseFloat(resultLayout.fonts.text) - 1.55) < 0.03, resultLayout);
	check('fake Turnstile rendered with audio action and test sitekey', snap.fakeCalls.length === 1 && snap.fakeCalls[0].action === 'translation_audio' && snap.fakeCalls[0].sitekey === SITEKEY, snap.fakeCalls);
	check('one browser request was sent', api.entries.length === 1, api.entries);
	const entry = api.entries[0];
	const wav = parseCanonicalWavBytes(entry?.rawBody);
	check('request is same-origin POST with exact raw audio/wav headers', entry && entry.headers.origin === origin && entry.headers['content-type']?.startsWith('audio/wav') && entry.method === 'POST' && entry.url === `${origin}/api/translate-audio`, entry?.headers);
	check('request headers include temporary token and omit browser-supplied extras', entry?.headers['x-turnstile-token'] === TOKEN && !('cookie' in (entry?.headers || {})) && !('x-filename' in (entry?.headers || {})), entry?.headers);
	check('uploaded body is canonical 16 kHz mono 16-bit one-chunk WAV with one second of frames', wav?.ok && wav.format === 1 && wav.channels === 1 && wav.sampleRate === 16000 && wav.bits === 16 && wav.fmtSize === 16 && wav.riffSize === 32036 && wav.dataSize === 32000 && wav.frames === 16000 && entry.rawBody.length === 32044 && entry.headers['content-length'] === '32044', { ok: wav?.ok, wav: wav && { ...wav, bytes: undefined }, contentLength: entry?.headers['content-length'], rawLength: entry?.rawBody?.length });
	check('browser kept result out of local/session storage and cookies', snap.storage.local.length === 0 && snap.storage.session.length === 0 && snap.storage.cookie === '', snap.storage);
	check('faithful original clip name is not sent in request URL or body headers', !entry?.url.includes('one-second') && !JSON.stringify(entry?.headers || {}).includes('one-second'));

	const afterSuccessText = snap.resultText;
	await page.click('#live-audio-copy');
	await page.waitFor(`document.getElementById('live-audio-copy-label').textContent === 'Copied' || /copied|selected/i.test(document.getElementById('live-audio-status').textContent)`, 5000, 'copy feedback');
	const copySnap = await page.evaluate(snapshotExpr());
	check('copy control copies or selects the result text with accessible feedback', copySnap.resultText === EXPECTED_TEXT && (/Copied|clipboard/i.test(copySnap.status) || /copied|selected/i.test(copySnap.status)), copySnap);
	await page.click('#live-audio-clear');
	await page.waitFor(`document.getElementById('live-audio-confirm').hidden === false`, 5000, 'clear confirmation visible');
	const confirmBefore = await page.evaluate(`({ resultHidden: document.getElementById('live-audio-result').hidden, text: document.getElementById('live-audio-confirm-text').textContent, discard: document.getElementById('live-audio-confirm-discard').textContent, clipState: document.getElementById('local-audio').dataset.state })`);
	check('clear text asks compact confirmation before discarding an unrecoverable result', confirmBefore.resultHidden === false && /Clear this text/i.test(confirmBefore.text) && /recoverable/i.test(confirmBefore.text) && /Clear text/i.test(confirmBefore.discard) && confirmBefore.clipState === 'ready', confirmBefore);
	await page.click('#live-audio-confirm-keep');
	await page.waitFor(`document.getElementById('live-audio-confirm').hidden === true`, 5000, 'confirmation canceled');
	const kept = await page.evaluate(`({ resultHidden: document.getElementById('live-audio-result').hidden, text: document.getElementById('live-audio-result-text').textContent })`);
	check('Keep result preserves the text and closes confirmation', kept.resultHidden === false && kept.text === EXPECTED_TEXT, kept);
	await page.click('#live-audio-clear');
	await page.waitFor(`document.getElementById('live-audio-confirm').hidden === false`, 5000, 'clear confirmation visible 2');
	await page.click('#live-audio-confirm-discard');
	await page.waitFor(`document.getElementById('live-audio-result').hidden === true`, 5000, 'result cleared');
	snap = await page.evaluate(snapshotExpr());
	check('clear control hides result, keeps original audio and announces clearing', snap.resultHidden === true && snap.resultText === '' && snap.clipState === 'ready' && /cleared/i.test(snap.status), snap);

	await page.setFiles([fixtures.wav2]);
	await page.waitFor(`document.getElementById('live-audio-result').hidden === true && document.getElementById('local-audio').dataset.state === 'ready'`, 15000, 'clip replacement clears result');
	await page.setFiles([fixtures.mp3 || fixtures.wav]);
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 20000, 'MP3 clip ready');
	await page.setFakeMode('error');
	await page.click('#live-audio-translate');
	await page.waitFor(`document.getElementById('live-audio-status').dataset.tone === 'error'`, 10000, 'verification error shown');
	snap = await page.evaluate(snapshotExpr());
	check('denied verification shows error without uploading or substituting text', api.entries.length === 1 && snap.resultHidden === true && snap.status.toLowerCase().includes('verification') && snap.status.toLowerCase().includes('nothing was uploaded'), { apiCount: api.entries.length, snap });
	check('previous successful result is not left visible after failure', snap.resultText === '' && snap.resultText !== afterSuccessText, snap);

	await page.setFakeMode('pass');
	api.mode = 'hold';
	await page.click('#live-audio-translate');
	await page.waitFor(`document.getElementById('live-audio-translation').dataset.state === 'sending'`, 20000, 'sending state');
	const busy = await page.evaluate(snapshotExpr());
	check('active request shows busy state and cancellation control', busy.busy === 'true' && busy.cancelHidden === false && busy.translateDisabled === true, busy);
	await page.click('#live-audio-cancel');
	await page.waitFor(`document.getElementById('live-audio-translation').dataset.state === 'ready'`, 10000, 'cancel restores ready');
	snap = await page.evaluate(snapshotExpr());
	check('cancel returns to ready without showing result', snap.resultHidden === true && snap.status.toLowerCase().includes('cancel'), snap);
	if (api.held.length > 0) {
		respondHeld(0, JSON.stringify({ mode: 'test', text: 'stale result must not appear' }));
		await sleep(400);
	}
	snap = await page.evaluate(snapshotExpr());
	check('late completion after cancel cannot populate stale result', snap.resultHidden === true && !snap.resultText.includes('stale'), snap);
	const afterCancelRequests = api.entries.length;
	check('canceling after dispatch did not create an extra automatic request', afterCancelRequests === 2, { afterCancelRequests });
	api.mode = 'success';

	await page.click('#remove-audio');
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, 5000, 'previous clip removed');
	await page.setFiles([fixtures.long]);
	await page.waitFor(`document.getElementById('local-audio-error').hidden === false`, 15000, 'over-limit clip rejected');
	await page.waitFor(`document.getElementById('live-audio-translate').disabled === true`, 5000, 'over-limit translate disabled');
	snap = await page.evaluate(snapshotExpr());
	const limitError = await page.evaluate(`document.getElementById('local-audio-error').textContent`);
	check('over-limit clip is rejected locally and cannot be submitted', api.entries.length === afterCancelRequests && snap.translateDisabled === true && /minute|60|too long|above/i.test(limitError), { snap, limitError });

	await page.setFiles([fixtures.bad]);
	await page.waitFor(`document.getElementById('local-audio-error').hidden === false`, 15000, 'malformed local audio handled');
	await page.waitFor(`document.getElementById('live-audio-translate').disabled === true`, 5000, 'malformed translate disabled');
	check('malformed audio is never uploaded', api.entries.length === afterCancelRequests, api.entries.length);

	await page.setFiles([fixtures.wav]);
	await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready' && document.getElementById('live-audio-translate').disabled === false`, 15000, 'valid clip restored after malformed');
	api.status = 429;
	api.headers = { 'Retry-After': '60' };
	api.body = JSON.stringify({ error: 'provider_throttled' });
	const beforeRateLimit = api.entries.length;
	await page.click('#live-audio-translate');
	await page.waitFor(`document.getElementById('live-audio-status').dataset.tone === 'error' && /rate limit/i.test(document.getElementById('live-audio-status').textContent)`, 15000, '429 error shown');
	await sleep(500);
	snap = await page.evaluate(snapshotExpr());
	check('429 shows manual retry guidance without automatic retry or substituted result', api.entries.length === beforeRateLimit + 1 && snap.resultHidden === true && /No automatic retry/i.test(snap.status) && /60 seconds|1 minute/.test(snap.status), { entries: api.entries.length, snap });
	api.status = 200;
	api.headers = {};
	api.body = JSON.stringify({ mode: 'test', text: EXPECTED_TEXT });

	for (const [name, file] of Object.entries(fixtures)) {
		if (name === 'long' || name === 'bad' || name === 'wav2') continue;
		await page.setFiles([file]);
		try {
			await page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready' && document.getElementById('live-audio-translate').disabled === false`, 20000, `${name} ready`);
			check(`${name.toUpperCase()} fixture decodes and becomes eligible for translation`, true);
		} catch {
			check(`${name.toUpperCase()} fixture decodes and becomes eligible for translation`, false, await page.evaluate(snapshotExpr()));
		}
	}

	const routes = ['/', '/about/', '/contact/', '/methodology/', '/privacy/', '/terms/', '/guides/translate-spanish-voicemail/', '/guides/translate-spanish-voice-messages/'];
	for (const route of routes) {
		const response = await realFetch(`${origin}${route}`, { signal: AbortSignal.timeout(5000) });
		const html = await response.text();
		const noindex = /<meta[^>]+name="robots"[^>]+content="noindex, nofollow"/i.test(html);
		check(`route ${route} returns 200 with noindex`, response.status === 200 && noindex, { status: response.status, noindex });
		for (const [width, height, mobile] of [[360, 800, true], [768, 900, false], [1440, 1200, false]]) {
			await page.setViewport(width, height, mobile);
			await page.navigate(`${origin}${route}`);
			const dims = await page.evaluate(`({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth })`);
			check(`${route} has no horizontal overflow at ${width}px`, dims.scrollWidth <= dims.clientWidth && dims.bodyScrollWidth <= dims.clientWidth + 1, dims);
		}
		await page.setViewport(1440, 1200, false);
	}

	const visualPage = await createPage(chromePort, origin);
	api.entries.length = 0;
	api.held.length = 0;
	api.mode = 'success';
	api.status = 200;
	api.headers = {};
	api.body = JSON.stringify({ mode: 'test', text: EXPECTED_TEXT });
	await visualPage.waitFor(`document.getElementById('live-audio-translation').dataset.state === 'idle'`, 10000, 'visual page idle');
	const viewports = [[360, 800, true], [768, 900, false], [1440, 1200, false]];
	async function captureState(label, scrollSelector = '#translator') {
		for (const [width, height, mobile] of viewports) {
			await visualPage.setViewport(width, height, mobile);
			await visualPage.evaluate(`(() => { const target = document.querySelector(${JSON.stringify(scrollSelector)}); if (target) target.scrollIntoView({ block: 'start', behavior: 'instant' }); else window.scrollTo(0, 0); })()`);
			await sleep(100);
			const dims = await visualPage.evaluate(`({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth })`);
			await visualPage.screenshot(`${label}-${width}`);
			check(`${label} has no horizontal overflow at ${width}px`, dims.scrollWidth <= dims.clientWidth && dims.bodyScrollWidth <= dims.clientWidth + 1, dims);
		}
		await visualPage.setViewport(1440, 1200, false);
	}

	const emptyUi = await visualPage.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		const visible = (id) => { const el = $(id); if (!el) return false; const r = el.getBoundingClientRect(); return !el.hidden && r.width > 0 && r.height > 0; };
		const focusable = [...document.querySelectorAll('a[href],button,input:not([type="hidden"]),summary')].filter((el) => {
			const r = el.getBoundingClientRect();
			if (r.width === 0 || r.height === 0) return false;
			if (el.disabled) return false;
			if (el.closest('[hidden]')) return false;
			return true;
		});
		return {
			uploadTitle: $('upload-title')?.textContent.trim() || '',
			chooseText: $('choose-audio')?.textContent.trim() || '',
			limitsText: $('upload-limits')?.textContent.replace(/\\s+/g, ' ').trim() || '',
			exampleHref: $('try-example')?.getAttribute('href') || '',
			exampleVisible: visible('try-example'),
			langPairText: document.querySelector('.lang-pair')?.textContent.replace(/\\s+/g, ' ').trim() || '',
			langPairCount: document.querySelectorAll('.lang-pair').length,
			modeLabels: [...document.querySelectorAll('.mode-option')].map((el) => el.textContent.trim()),
			localHidden: $('local-audio')?.hidden,
			liveRootHidden: $('live-audio-translation')?.hidden,
			resultHidden: $('live-audio-result')?.hidden,
			chooseVisible: visible('choose-audio'),
			badFocusable: focusable.filter((el) => el.tabIndex < 0 || el.closest('[aria-hidden="true"]')).length,
		};
	})()`);
	check('empty view is one clear drop area with concise exact copy and try-example link', emptyUi.uploadTitle === 'Drop an audio file here' && emptyUi.chooseText === 'Choose audio file' && emptyUi.limitsText === 'Up to 60 seconds · 10 MiB max' && emptyUi.exampleVisible === true && emptyUi.exampleHref === '#results' && emptyUi.langPairCount === 1 && /Spanish/.test(emptyUi.langPairText) && /English/.test(emptyUi.langPairText) && emptyUi.modeLabels.join(',') === 'Upload audio,Record voice', emptyUi);
	check('empty view hides playback, result and live controls and has no hidden focus targets', emptyUi.localHidden === true && emptyUi.liveRootHidden === true && emptyUi.resultHidden === true && emptyUi.chooseVisible === true && emptyUi.badFocusable === 0, emptyUi);
	await captureState('01-empty');

	await visualPage.click('#try-example');
	await sleep(260);
	const exampleUi = await visualPage.evaluate(`({ hash: location.hash, focused: document.activeElement?.id || '', english: document.getElementById('example-english')?.textContent.trim() || '', clipHidden: document.getElementById('local-audio-clip')?.hidden })`);
	check('Try an example quiet link reaches the separate static example without touching audio', exampleUi.hash === '#results' && exampleUi.focused === 'example-heading' && exampleUi.english === 'The meeting isn’t at two. It’s at three.' && exampleUi.clipHidden === true, exampleUi);
	await visualPage.evaluate(`window.scrollTo(0, 0)`);

	await visualPage.setFiles([fixtures.longName]);
	await visualPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 15000, 'long-name clip ready');
	await visualPage.waitFor(`document.getElementById('live-audio-translate').disabled === false`, 5000, 'long-name translate enabled');
	const readyUi = await visualPage.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		const longName = ${JSON.stringify(path.basename(fixtures.longName))};
		const shown = $('local-audio-name');
		const player = $('local-audio-player');
		return {
			longName,
			shownName: shown.textContent,
			title: shown.getAttribute('title'),
			aria: shown.getAttribute('aria-label'),
			meta: $('local-audio-meta').textContent,
			inputHidden: $('input-setup').hidden,
			replaceVisible: !$('replace-audio').hidden && $('replace-audio').getBoundingClientRect().width > 0,
			replaceText: $('replace-audio').textContent.trim(),
			removeVisible: $('remove-audio').getBoundingClientRect().width > 0,
			playerControls: player.controls,
			clipVisible: !$('local-audio-clip').hidden,
			liveVisible: !$('live-audio-translation').hidden,
			translateClass: $('live-audio-translate').className,
			translateText: $('live-audio-translate').textContent.trim(),
			verifyNote: $('live-audio-verify-note').textContent.trim(),
		};
	})()`);
	check('ready clip replaces the drop zone with compact original playback, Replace and Remove', readyUi.inputHidden === true && readyUi.clipVisible === true && readyUi.playerControls === true && readyUi.replaceVisible === true && readyUi.removeVisible === true && readyUi.replaceText === 'Replace' && /0:01/.test(readyUi.meta) && readyUi.liveVisible === true, readyUi);
	check('long filename is shortened visually but retains extension and full accessible name', readyUi.shownName !== readyUi.longName && readyUi.shownName.endsWith('.wav') && readyUi.title === readyUi.longName && readyUi.aria === readyUi.longName, readyUi);
	check('test mode keeps one compact label and uses primary synthetic action', /primary/.test(readyUi.translateClass) && readyUi.translateText === 'Run synthetic audio test' && /synthetic/i.test(readyUi.verifyNote) && /no Groq/i.test(readyUi.verifyNote), readyUi);
	await captureState('02-ready');

	await visualPage.click('#replace-audio');
	await visualPage.waitFor(`document.getElementById('input-setup').hidden === false`, 5000, 'replace opens input setup');
	const replaceUi = await visualPage.evaluate(`({ inputHidden: document.getElementById('input-setup').hidden, clipVisible: !document.getElementById('local-audio-clip').hidden, modeRecordVisible: document.querySelector('label[for="mode-record"]').getBoundingClientRect().width > 0, replaceText: document.getElementById('replace-audio').textContent.trim() })`);
	check('Replace reopens both input modes while keeping the previous clip visible', replaceUi.inputHidden === false && replaceUi.clipVisible === true && replaceUi.modeRecordVisible === true && replaceUi.replaceText === 'Cancel', replaceUi);
	await visualPage.click('label[for="mode-record"]');
	await visualPage.waitFor(`!document.getElementById('start-recording').disabled`, 6000, 'record enabled via replace');
	await visualPage.click('#start-recording');
	await visualPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 6000, 'recording state');
	const recordingUi = await visualPage.evaluate(`({ timerVisible: !document.getElementById('record-timer').hidden, stopVisible: !document.getElementById('stop-recording').hidden, cancelVisible: !document.getElementById('cancel-recording').hidden, recordVisible: !document.getElementById('record').hidden })`);
	check('recording shows concise timer, Stop, Cancel and keeps previous clip state recoverable', recordingUi.timerVisible === true && recordingUi.stopVisible === true && recordingUi.cancelVisible === true && recordingUi.recordVisible === true, recordingUi);
	await captureState('03-recording');
	await visualPage.click('#cancel-recording');
	await visualPage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, 10000, 'recording canceled back to ready');
	const canceledRecord = await visualPage.evaluate(`({ name: document.getElementById('local-audio-name').textContent, inputHidden: document.getElementById('input-setup').hidden, clipVisible: !document.getElementById('local-audio-clip').hidden })`);
	check('canceling replacement recording restores previous clip and hides setup', canceledRecord.name === readyUi.shownName && canceledRecord.inputHidden === true && canceledRecord.clipVisible === true, canceledRecord);

	api.mode = 'hold';
	await visualPage.setFakeMode('pass');
	await visualPage.click('#live-audio-translate');
	await visualPage.waitFor(`document.getElementById('live-audio-translation').dataset.state === 'sending'`, 20000, 'visual pending sending');
	const pendingUi = await visualPage.evaluate(`({ status: document.getElementById('live-audio-status').textContent, cancelHidden: document.getElementById('live-audio-cancel').hidden, translateHidden: document.getElementById('live-audio-translate').hidden, translateDisabled: document.getElementById('live-audio-translate').disabled, clipVisible: !document.getElementById('local-audio-clip').hidden, resultHidden: document.getElementById('live-audio-result').hidden })`);
	check('pending view keeps clip, shows short pending status with Cancel and no fake percentage', /Translating|Uploading test audio/.test(pendingUi.status) && !/%/.test(pendingUi.status) && pendingUi.cancelHidden === false && pendingUi.translateHidden === true && pendingUi.translateDisabled === true && pendingUi.clipVisible === true && pendingUi.resultHidden === true, pendingUi);
	await captureState('04-pending');
	await visualPage.click('#live-audio-cancel');
	await visualPage.waitFor(`document.getElementById('live-audio-translation').dataset.state === 'ready'`, 10000, 'visual pending canceled');
	api.mode = 'success';
	api.held.length = 0;

	api.status = 503;
	api.headers = { 'Retry-After': '30' };
	api.body = JSON.stringify({ error: 'provider_unavailable' });
	await visualPage.click('#live-audio-translate');
	await visualPage.waitFor(`document.getElementById('live-audio-status').dataset.tone === 'error' && /temporarily unavailable/i.test(document.getElementById('live-audio-status').textContent)`, 15000, 'visual error status');
	const errorUi = await visualPage.evaluate(`({ status: document.getElementById('live-audio-status').textContent, clipVisible: !document.getElementById('local-audio-clip').hidden, resultHidden: document.getElementById('live-audio-result').hidden, cancelHidden: document.getElementById('live-audio-cancel').hidden, translateHidden: document.getElementById('live-audio-translate').hidden })`);
	check('error view preserves original clip and gives specific no-auto-retry guidance', errorUi.clipVisible === true && errorUi.resultHidden === true && errorUi.cancelHidden === true && errorUi.translateHidden === false && /temporarily unavailable/i.test(errorUi.status) && /No automatic retry/i.test(errorUi.status), errorUi);
	await captureState('05-error');

	const longResultText = 'See you tomorrow at three.\n\nThis is a deliberately long result paragraph to check natural wrapping, full line breaks, and safe text rendering without truncation or invented paragraphs. https://example.com/' + 'x'.repeat(96) + '\nFinal line with "quotes", <tags> & ampersands.';
	api.status = 200;
	api.headers = {};
	api.body = JSON.stringify({ mode: 'test', text: longResultText });
	await visualPage.click('#live-audio-translate');
	await visualPage.waitFor(`document.getElementById('live-audio-result').hidden === false`, 20000, 'long result visible');
	const resultUi = await visualPage.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		const text = $('live-audio-result-text');
		const style = getComputedStyle(text);
		const details = $('live-audio-details');
		return {
			resultText: text.textContent,
			label: $('live-audio-result-label').textContent,
			labelTag: $('live-audio-result-label').tagName,
			newVisible: $('new-translation').hidden === false,
			copyText: $('live-audio-copy').textContent.trim(),
			clearText: $('live-audio-clear').textContent.trim(),
			setupHidden: $('setup-view').hidden,
			inputHidden: $('input-setup').hidden,
			resultVisible: $('live-audio-result').getBoundingClientRect().height > 0,
			textOverflow: text.scrollWidth > text.clientWidth + 1,
			whiteSpace: style.whiteSpace,
			fontSize: style.fontSize,
			lineHeight: style.lineHeight,
			detailsSummary: details.querySelector('summary')?.textContent.trim() || '',
			detailsText: details.textContent,
			active: document.activeElement?.id || '',
			pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
		};
	})()`);
	check('success view shows one English result with New translation, Copy text and secondary Clear text', resultUi.labelTag === 'H2' && resultUi.newVisible === true && /Copy text/i.test(resultUi.copyText) && resultUi.clearText === 'Clear text' && resultUi.setupHidden === true && resultUi.inputHidden === true && resultUi.resultVisible === true && resultUi.pageOverflow === false, resultUi);
	check('long result keeps exact text, line breaks, safe wrapping and no truncation', resultUi.resultText === longResultText && resultUi.whiteSpace === 'pre-wrap' && !resultUi.textOverflow && Math.abs(parseFloat(resultUi.lineHeight) / parseFloat(resultUi.fontSize) - 1.55) < 0.03 && !/<(?:script|img|b|i)>/i.test(resultUi.resultText), { len: resultUi.resultText.length, expectedLen: longResultText.length, textOverflow: resultUi.textOverflow, whiteSpace: resultUi.whiteSpace, lineHeight: resultUi.lineHeight, fontSize: resultUi.fontSize });
	check('result view offers native Translation details with accuracy guidance and privacy link', resultUi.detailsSummary === 'Translation details' && /names, numbers, dates/i.test(resultUi.detailsText) && /How audio and text are handled/.test(resultUi.detailsText), resultUi);
	const resultShot = await visualPage.screenshot('06-result-1440');
	check('long result screenshot captured', fs.existsSync(resultShot));
	check('success view clears transient original-audio status notices', (await visualPage.evaluate(`document.getElementById('local-audio-status').textContent`)) === '');
	await captureState('06-result', '#live-audio-result');

	await visualPage.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 600, deviceScaleFactor: 2, mobile: false, screenWidth: 1440, screenHeight: 1200 });
	await visualPage.evaluate(`window.scrollTo(0, 0)`);
	await sleep(140);
	const zoomUi = await visualPage.evaluate(`({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth, resultVisible: document.getElementById('live-audio-result').getBoundingClientRect().height > 0 })`);
	await visualPage.screenshot('06-result-zoom200');
	check('200% zoom equivalent keeps result readable without horizontal overflow', zoomUi.resultVisible === true && zoomUi.scrollWidth <= zoomUi.clientWidth && zoomUi.bodyScrollWidth <= zoomUi.clientWidth + 1, zoomUi);
	await visualPage.setViewport(1440, 1200, false);

	await visualPage.evaluate(`navigator.clipboard.writeText = () => Promise.reject(new Error('clipboard blocked'))`);
	await visualPage.click('#live-audio-copy');
	await visualPage.waitFor(`/selected for manual copying/i.test(document.getElementById('live-audio-status').textContent)`, 5000, 'copy fallback feedback');
	const fallbackCopy = await visualPage.evaluate(`({ selected: window.getSelection()?.toString() || '', label: document.getElementById('live-audio-copy-label').textContent, status: document.getElementById('live-audio-status').textContent })`);
	check('blocked clipboard falls back to selecting the exact result for manual copying', fallbackCopy.selected === longResultText && fallbackCopy.label === 'Copy text' && /selected for manual copying/i.test(fallbackCopy.status), { selectedLength: fallbackCopy.selected.length, expectedLength: longResultText.length, label: fallbackCopy.label, status: fallbackCopy.status });
	await visualPage.evaluate(`getSelection()?.removeAllRanges()`);

	const entriesBeforeNew = api.entries.length;
	await visualPage.click('#new-translation');
	await visualPage.waitFor(`document.getElementById('live-audio-confirm').hidden === false`, 5000, 'new translation confirmation visible');
	const newConfirm = await visualPage.evaluate(`({ text: document.getElementById('live-audio-confirm-text').textContent, discard: document.getElementById('live-audio-confirm-discard').textContent, resultHidden: document.getElementById('live-audio-result').hidden, focus: document.activeElement?.id || '' })`);
	check('New translation asks compact confirmation before discarding a potentially unrecoverable result', /Start a new translation/i.test(newConfirm.text) && /recoverable/i.test(newConfirm.text) && /Discard and start over/i.test(newConfirm.discard) && newConfirm.resultHidden === false && newConfirm.focus === 'live-audio-confirm-keep', newConfirm);
	await visualPage.click('#live-audio-confirm-keep');
	await visualPage.waitFor(`document.getElementById('live-audio-confirm').hidden === true`, 5000, 'new translation confirmation kept');
	const keptResult = await visualPage.evaluate(`({ resultHidden: document.getElementById('live-audio-result').hidden, text: document.getElementById('live-audio-result-text').textContent })`);
	check('Keep result preserves the long result', keptResult.resultHidden === false && keptResult.text === longResultText, keptResult);
	await visualPage.click('#new-translation');
	await visualPage.waitFor(`document.getElementById('live-audio-confirm').hidden === false`, 5000, 'new translation confirmation visible 2');
	await visualPage.click('#live-audio-confirm-discard');
	await visualPage.waitFor(`document.getElementById('local-audio').dataset.state === 'idle' && document.getElementById('live-audio-result').hidden === true`, 8000, 'new translation restored input');
	const resetUi = await visualPage.evaluate(`({ state: document.getElementById('local-audio').dataset.state, setupHidden: document.getElementById('setup-view').hidden, inputHidden: document.getElementById('input-setup').hidden, resultHidden: document.getElementById('live-audio-result').hidden, newHidden: document.getElementById('new-translation').hidden, focus: document.activeElement?.id || '', playerSrc: document.getElementById('local-audio-player').getAttribute('src'), chooseVisible: document.getElementById('choose-audio').getBoundingClientRect().width > 0 })`);
	check('New translation clears clip and result, releases sources, restores setup and focuses Choose audio file', resetUi.state === 'idle' && resetUi.setupHidden === false && resetUi.inputHidden === false && resetUi.resultHidden === true && resetUi.newHidden === true && resetUi.focus === 'choose-audio' && !resetUi.playerSrc && resetUi.chooseVisible === true && api.entries.length === entriesBeforeNew, { resetUi, entries: api.entries.length, entriesBeforeNew });
	await visualPage.screenshot('07-restored-empty-1440');

	await visualPage.navigate(`${origin}/?deep=record#record`);
	await visualPage.waitFor(`document.getElementById('mode-record').checked === true && document.getElementById('record').hidden === false`, 8000, 'record deep link');
	const deepRecord = await visualPage.evaluate(`({ checked: document.getElementById('mode-record').checked, recordHidden: document.getElementById('record').hidden, uploadHidden: document.getElementById('upload').hidden, scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })`);
	check('record deep link selects Record voice without overflow', deepRecord.checked === true && deepRecord.recordHidden === false && deepRecord.uploadHidden === true && deepRecord.scrollWidth <= deepRecord.clientWidth, deepRecord);
	await visualPage.navigate(`${origin}/?deep=upload#upload`);
	await visualPage.waitFor(`document.getElementById('mode-upload').checked === true && document.getElementById('upload').hidden === false`, 8000, 'upload deep link');
	const deepUpload = await visualPage.evaluate(`({ checked: document.getElementById('mode-upload').checked, uploadHidden: document.getElementById('upload').hidden, recordHidden: document.getElementById('record').hidden })`);
	check('upload deep link selects Upload audio', deepUpload.checked === true && deepUpload.uploadHidden === false && deepUpload.recordHidden === true, deepUpload);

	const noJsPage = await createPage(chromePort, origin, { disableScripts: true });
	const noJs = await noJsPage.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		return {
			example: $('example-english')?.textContent.trim() || '',
			reset: $('reset-preview')?.textContent.trim() || '',
			uploadVisible: $('upload').getBoundingClientRect().height > 0,
			localHidden: $('local-audio')?.hidden,
			liveRootHidden: $('live-audio-translation')?.hidden,
			resultHidden: $('live-audio-result')?.hidden,
			noscriptPresent: Boolean(document.querySelector('noscript')),
		};
	})()`);
	check('no-JS keeps static example and input markup without initialized live state', noJs.example === 'The meeting isn’t at two. It’s at three.' && noJs.reset === 'Reset example' && noJs.uploadVisible === true && noJs.localHidden === true && noJs.liveRootHidden === true && noJs.resultHidden === true && noJs.noscriptPresent === true && noJsPage.scriptEntries.length === 0 && api.entries.length === entriesBeforeNew, { noJs, scripts: noJsPage.scriptEntries.length, api: api.entries.length });

	const liveBuildEnv = { ...process.env };
	for (const key of ['PUBLIC_ENABLE_MOCK_API', 'PUBLIC_ENABLE_LIMITED_DEMO', 'PUBLIC_ENABLE_LIVE_AUDIO_TEST', 'PUBLIC_ENABLE_LIVE_AUDIO', 'PUBLIC_ENABLE_TURNSTILE_TEST']) delete liveBuildEnv[key];
	liveBuildEnv.PUBLIC_ENABLE_TURNSTILE_TEST = 'true';
	liveBuildEnv.PUBLIC_TURNSTILE_SITEKEY = SITEKEY;
	liveBuildEnv.PUBLIC_ENABLE_LIVE_AUDIO = 'true';
	const liveBuild = spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'node_modules', 'astro', 'bin', 'astro.mjs'), 'build', '--outDir', LIVE_STYLE_DIST], { cwd: PROJECT_ROOT, encoding: 'utf8', env: liveBuildEnv });
	check('isolated live-style fixture build succeeds without server secrets', liveBuild.status === 0 && fs.existsSync(path.join(LIVE_STYLE_DIST, 'index.html')) && !fs.readFileSync(path.join(LIVE_STYLE_DIST, 'index.html'), 'utf8').includes('GROQ_API_KEY'), { status: liveBuild.status, stderr: liveBuild.stderr.slice(-400) });
	const liveApi = {
		entries: [],
		status: 200,
		body: JSON.stringify({ mode: 'live', text: 'See you tomorrow at three.' }),
		headers: {},
		respond(res) {
			if (res.destroyed || res.writableEnded) return;
			res.writeHead(this.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...this.headers });
			res.end(this.body);
		},
	};
	liveStyleServer = await startStaticServer(LIVE_STYLE_DIST, liveApi);
	const liveOrigin = `http://127.0.0.1:${liveStyleServer.address().port}`;
	const livePage = await createPage(chromePort, liveOrigin);
	await livePage.waitFor(`document.getElementById('live-audio-translation').dataset.state === 'idle'`, 10000, 'live-style idle');
	const liveEmpty = await livePage.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		return {
			profile: $('live-audio-translation').dataset.liveAudioProfile,
			badge: document.querySelector('.preview-badge').textContent.replace(/\\s+/g, ' ').trim(),
			buttonText: $('live-audio-translate').textContent.trim(),
			buttonClass: $('live-audio-translate').className,
			verify: $('live-audio-verify-note').textContent.trim(),
			detail: $('live-audio-detail').textContent.replace(/\\s+/g, ' ').trim(),
			privacyHref: document.querySelector('#live-audio-detail a').getAttribute('href'),
			sectionText: $('live-audio-translation').textContent,
		};
	})()`);
	check('live-style fixture uses live profile, exact disclosure and primary Translate to English', liveEmpty.profile === 'live' && /sends audio to Groq/i.test(liveEmpty.badge) && liveEmpty.buttonText === 'Translate to English' && /primary/.test(liveEmpty.buttonClass) && liveEmpty.verify === 'Cloudflare verifies your request. Your audio is sent to Groq for translation.' && /leaves this device/i.test(liveEmpty.detail) && /one request/i.test(liveEmpty.detail) && /cannot be recalled/i.test(liveEmpty.detail) && liveEmpty.privacyHref === '/privacy/#processing' && !/synthetic/i.test(liveEmpty.sectionText), liveEmpty);
	await livePage.setFiles([fixtures.wav]);
	await livePage.waitFor(`document.getElementById('local-audio').dataset.state === 'ready' && document.getElementById('live-audio-translate').disabled === false`, 15000, 'live-style ready');
	check('live-style selection does not dispatch until explicit action', liveApi.entries.length === 0);
	await livePage.setFakeMode('pass');
	await livePage.click('#live-audio-translate');
	await livePage.waitFor(`document.getElementById('live-audio-result').hidden === false`, 20000, 'live-style result visible');
	const liveResult = await livePage.evaluate(`(() => {
		const $ = (id) => document.getElementById(id);
		return {
			label: $('live-audio-result-label').textContent,
			text: $('live-audio-result-text').textContent,
			note: $('live-audio-result-note').textContent,
			setupHidden: $('setup-view').hidden,
			badge: document.querySelector('.preview-badge').textContent,
			visibleText: document.getElementById('translator').innerText,
			resultHeadingVisible: $('live-audio-result-label').getBoundingClientRect().height > 0,
		};
	})()`);
	check('live-style result is labelled English translation with generated-context details and no synthetic label', liveResult.label === 'English translation' && liveResult.text === 'See you tomorrow at three.' && /Generated by Groq Whisper Large V3/i.test(liveResult.note) && liveResult.setupHidden === true && liveResult.resultHeadingVisible === true && !/synthetic/i.test(liveResult.badge) && !/synthetic/i.test(liveResult.visibleText), liveResult);
	check('live-style fixture sends exactly one mocked local API request and zero real provider requests', liveApi.entries.length === 1 && liveApi.entries[0].method === 'POST' && liveApi.entries[0].headers['content-type']?.startsWith('audio/wav') && liveApi.entries[0].rawBody.length === 32044 && liveApi.entries[0].headers.origin === liveOrigin, { entries: liveApi.entries.length, method: liveApi.entries[0]?.method, headers: liveApi.entries[0]?.headers, length: liveApi.entries[0]?.rawBody?.length });
	await livePage.setViewport(360, 800, true);
	await livePage.screenshot('08-live-style-result-360');
	await livePage.setViewport(1440, 1200, false);
	await livePage.screenshot('08-live-style-result-1440');

	await page.setViewport(1440, 1200, false);
	await page.navigate(`${origin}/`);
	const html = await realFetch(`${origin}/`, { signal: AbortSignal.timeout(5000) }).then((res) => res.text());
	check('test-profile HTML explicitly states no Groq request is made', /does not (call|make).*Groq|not from Groq|no Groq/i.test(html), html.slice(0, 500));
	check('test-profile HTML does not claim real audio translation is active', !/uploads? (your )?recording to Groq/i.test(html));
	check('browser emitted no uncaught runtime exceptions', page.errors.length === 0, page.errors.slice(0, 5));
} catch (error) {
	check('browser test completed without unexpected exception', false, { message: String(error?.stack || error) });
} finally {
	try {
		if (page) await page.send('Browser.close');
	} catch {}
	stopTree(chrome);
	if (server) await new Promise((resolve) => server.close(resolve));
	if (liveStyleServer) await new Promise((resolve) => liveStyleServer.close(resolve));
	fs.writeFileSync(RESULTS_PATH, JSON.stringify({ checks: results, passed, failed }, null, 2));
}

console.log(`\n${passed}/${passed + failed} live audio browser checks passed.`);
console.log(`Results: ${RESULTS_PATH}`);
process.exit(failed ? 1 : 0);
