import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WRANGLER_BIN = path.join(PROJECT_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const ASTRO_BIN = path.join(PROJECT_ROOT, 'node_modules', 'astro', 'bin', 'astro.mjs');
const CHROME_PATH =
	process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const RESULTS_PATH =
	process.env.PHASE3C3_BROWSER_RESULTS || path.join(os.tmpdir(), 'phase3c3-browser-results.json');
const TEST_DIST = path.join(PROJECT_ROOT, '.wrangler', 'phase3c3-test-dist');
const EXPECTED_BODY = '{"mode":"mock"}';
const EXPECTED_TEXT = 'Please leave the package at the front desk.';

const results = {
	checks: [],
	failures: [],
	notes: {
		observed: {},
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

function buildTestDist() {
	const result = spawnSync(
		process.execPath,
		[ASTRO_BIN, 'build', '--outDir', TEST_DIST],
		{
			cwd: PROJECT_ROOT,
			env: {
				...process.env,
				PUBLIC_ENABLE_MOCK_API: 'true',
				PUBLIC_ENABLE_LIMITED_DEMO: 'true',
			},
			encoding: 'utf8',
		},
	);
	if (result.status !== 0) {
		throw new Error(`Temporary build failed:\n${result.stdout}\n${result.stderr}`);
	}
}

function buildWavBytes({ sampleRate = 8000, channels = 1, bitsPerSample = 16, frames = 8000 } = {}) {
	const blockAlign = channels * (bitsPerSample / 8);
	const dataSize = frames * blockAlign;
	const buffer = Buffer.alloc(44 + dataSize);
	buffer.write('RIFF', 0);
	buffer.writeUInt32LE(36 + dataSize, 4);
	buffer.write('WAVE', 8);
	buffer.write('fmt ', 12);
	buffer.writeUInt32LE(16, 16);
	buffer.writeUInt16LE(1, 20);
	buffer.writeUInt16LE(channels, 22);
	buffer.writeUInt32LE(sampleRate, 24);
	buffer.writeUInt32LE(sampleRate * blockAlign, 28);
	buffer.writeUInt16LE(blockAlign, 32);
	buffer.writeUInt16LE(bitsPerSample, 34);
	buffer.write('data', 36);
	buffer.writeUInt32LE(dataSize, 40);
	for (let i = 0; i < frames; i += 1) {
		const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 3000);
		if (bitsPerSample === 16) {
			buffer.writeInt16LE(sample, 44 + i * 2);
		} else if (bitsPerSample === 8) {
			buffer[44 + i] = sample + 128;
		}
	}
	return buffer;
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

const INIT_BASE = `(() => {
	const qa = window.__qa = { created: [], revoked: [], live: new Set(), createCalls: 0, revokeCalls: 0 };
	const origCreate = URL.createObjectURL.bind(URL);
	URL.createObjectURL = function (obj) {
		const url = origCreate(obj);
		qa.createCalls += 1;
		qa.created.push(url);
		qa.live.add(url);
		return url;
	};
	const origRevoke = URL.revokeObjectURL.bind(URL);
	URL.revokeObjectURL = function (url) {
		qa.revokeCalls += 1;
		qa.revoked.push(url);
		qa.live.delete(url);
		return origRevoke(url);
	};
	window.__forceUnknownDuration = false;
	const durationDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'duration');
	if (durationDescriptor && typeof durationDescriptor.get === 'function') {
		Object.defineProperty(HTMLMediaElement.prototype, 'duration', {
			configurable: true,
			get() {
				return window.__forceUnknownDuration ? Infinity : durationDescriptor.get.call(this);
			},
		});
	}
	const origSlice = Blob.prototype.slice;
	Blob.prototype.slice = function (...args) {
		const sliced = origSlice.apply(this, args);
		try {
			if (this instanceof File && this.name && this.name.startsWith('slow-')) {
				const originalArrayBuffer = sliced.arrayBuffer.bind(sliced);
				Object.defineProperty(sliced, 'arrayBuffer', {
					configurable: true,
					value: () => new Promise((resolve, reject) => {
						setTimeout(() => originalArrayBuffer().then(resolve, reject), 1300);
					}),
				});
			}
		} catch {}
		return sliced;
	};
	return true;
})()`;

const INIT_STUB = `${INIT_BASE};
(() => {
	window.__fakeNow = 0;
	Object.defineProperty(Performance.prototype, 'now', {
		configurable: true,
		value: function () { return window.__fakeNow; },
	});
	const stub = window.__stub = {
		config: { frames: 8000, sampleRate: 8000, channels: 1, bitsPerSample: 16, split: 3, stopDelayMs: 0, mimeType: 'audio/wav' },
		gumCalls: 0,
		recorderStarted: 0,
		recorderStops: 0,
		trackStops: 0,
		tracks: [],
		recorder: null,
	};
	function makeWavBuffer(frames, sampleRate, channels, bitsPerSample) {
		const blockAlign = channels * (bitsPerSample / 8);
		const dataSize = frames * blockAlign;
		const buffer = new ArrayBuffer(44 + dataSize);
		const view = new DataView(buffer);
		const bytes = new Uint8Array(buffer);
		function writeText(offset, text) {
			for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
		}
		writeText(0, 'RIFF');
		view.setUint32(4, 36 + dataSize, true);
		writeText(8, 'WAVE');
		writeText(12, 'fmt ');
		view.setUint32(16, 16, true);
		view.setUint16(20, 1, true);
		view.setUint16(22, channels, true);
		view.setUint32(24, sampleRate, true);
		view.setUint32(28, sampleRate * blockAlign, true);
		view.setUint16(32, blockAlign, true);
		view.setUint16(34, bitsPerSample, true);
		writeText(36, 'data');
		view.setUint32(40, dataSize, true);
		if (bitsPerSample === 16) {
			for (let i = 0; i < frames; i += 1) {
				view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 3000), true);
			}
		}
		return buffer;
	}
	function makeTrack() {
		const track = {
			readyState: 'live',
			stop() {
				if (track.readyState === 'ended') return;
				track.readyState = 'ended';
				stub.trackStops += 1;
			},
			addEventListener() {},
			removeEventListener() {},
		};
		stub.tracks.push(track);
		return track;
	}
	function makeStream() {
		const track = makeTrack();
		return { getTracks: () => [track], getAudioTracks: () => [track] };
	}
	Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
		configurable: true,
		writable: true,
		value: () => {
			stub.gumCalls += 1;
			return Promise.resolve(makeStream());
		},
	});
	class StubRecorder {
		static isTypeSupported() { return true; }
		constructor(stream, options) {
			this.stream = stream;
			this.mimeType = stub.config.mimeType || (options && options.mimeType) || 'audio/wav';
			this.state = 'inactive';
			this.ondataavailable = null;
			this.onstop = null;
			this.onerror = null;
			stub.recorder = this;
		}
		start() {
			stub.recorderStarted += 1;
			this.state = 'recording';
		}
		stop() {
			if (this.state === 'inactive') return;
			stub.recorderStops += 1;
			this.state = 'inactive';
			const config = { ...stub.config };
			const finish = () => {
				const buffer = makeWavBuffer(config.frames, config.sampleRate, config.channels, config.bitsPerSample);
				const total = buffer.byteLength;
				const split = Math.max(1, config.split || 1);
				for (let index = 0; index < split; index += 1) {
					const start = Math.floor((total * index) / split);
					const end = Math.floor((total * (index + 1)) / split);
					const chunk = new Blob([new Uint8Array(buffer.slice(start, end))], { type: config.mimeType || 'audio/wav' });
					if (typeof this.ondataavailable === 'function') this.ondataavailable({ data: chunk });
				}
				if (typeof this.onstop === 'function') this.onstop({});
			};
			if (config.stopDelayMs > 0) setTimeout(finish, config.stopDelayMs);
			else finish();
		}
	}
	Object.defineProperty(window, 'MediaRecorder', {
		configurable: true,
		writable: true,
		value: StubRecorder,
	});
	return true;
})()`;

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

async function openPage(debugPort, origin, initScript = INIT_BASE) {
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
	page.waitFor = async (expression, timeout = 10000, label = expression) => {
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
	page.setFiles = async (filePaths) => {
		const rootDoc = await send('DOM.getDocument', { depth: 0, pierce: true });
		const node = await send('DOM.querySelector', { nodeId: rootDoc.root.nodeId, selector: '#audio-file-input' });
		if (!node.nodeId) throw new Error('file input not found');
		await send('DOM.setFileInputFiles', { files: filePaths, nodeId: node.nodeId });
		await sleep(35);
		const count = await page.evaluate(`document.getElementById('audio-file-input').files ? document.getElementById('audio-file-input').files.length : 0`);
		if (count > 0 || filePaths.length === 0) {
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
	if (initScript) await send('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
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
		disable() {
			off();
		},
	};
}

const UI = `(() => {
	const $ = (id) => document.getElementById(id);
	const local = $('local-audio');
	const player = $('local-audio-player');
	const active = document.activeElement;
	return {
		state: local ? local.dataset.state : null,
		source: $('local-audio-source')?.textContent || '',
		emptyHidden: $('local-audio-empty')?.hidden,
		clipHidden: $('local-audio-clip')?.hidden,
		name: $('local-audio-name')?.textContent || '',
		meta: $('local-audio-meta')?.textContent || '',
		playerSrc: player ? player.getAttribute('src') : '',
		playerPaused: player ? player.paused : null,
		playerCurrent: player ? player.currentTime : null,
		errorHidden: $('local-audio-error')?.hidden,
		errorText: $('local-audio-error')?.textContent || '',
		errorRole: $('local-audio-error')?.getAttribute('role'),
		statusText: $('local-audio-status')?.textContent || '',
		statusRole: $('local-audio-status')?.getAttribute('role'),
		demoHidden: $('translation-demo') ? $('translation-demo').hidden : null,
		demoStatus: $('translation-demo-status')?.textContent || '',
		demoResultHidden: $('translation-demo-result')?.hidden,
		demoResultText: $('translation-demo-text')?.textContent || '',
		uploadLimits: $('upload-limits')?.textContent.trim() || '',
		recordLimits: $('record-limits')?.textContent.trim() || '',
		timerLimit: document.querySelector('.record-timer__limit')?.textContent.trim() || '',
		exampleEnglish: $('example-english')?.textContent.trim() || '',
		resetText: $('reset-preview')?.textContent.trim() || '',
		activeId: active ? active.id || active.tagName.toLowerCase() : '',
		activeOutline: active ? getComputedStyle(active).outlineStyle : '',
		activeOutlineWidth: active ? getComputedStyle(active).outlineWidth : '',
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
		bodyScrollWidth: document.body.scrollWidth,
	};
})()`;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase3c3-browser-test-'));
const fixturesDir = path.join(stateDir, 'fixtures');
fs.mkdirSync(fixturesDir, { recursive: true });
const fixtures = {
	valid: path.join(fixturesDir, 'valid-1.wav'),
	valid2: path.join(fixturesDir, 'valid-2.wav'),
	under: path.join(fixturesDir, 'valid-59.999.wav'),
	exact: path.join(fixturesDir, 'valid-60.wav'),
	over: path.join(fixturesDir, 'valid-60.001.wav'),
	max: path.join(fixturesDir, 'max-valid.wav'),
	overMax: path.join(fixturesDir, 'over-max.wav'),
	zero: path.join(fixturesDir, 'zero-data.wav'),
	empty: path.join(fixturesDir, 'empty.mp3'),
	text: path.join(fixturesDir, 'notes.mp3'),
	html: path.join(fixturesDir, 'markup.mp3'),
	image: path.join(fixturesDir, 'picture.mp3'),
	video: path.join(fixturesDir, 'video.mp4'),
	noExtAudio: path.join(fixturesDir, 'noext-audio'),
	noExtText: path.join(fixturesDir, 'noext-text'),
	notesTxt: path.join(fixturesDir, 'notes.txt'),
	corrupt: path.join(fixturesDir, 'corrupt.mp3'),
	corruptWav: path.join(fixturesDir, 'corrupt-wav.wav'),
	slow: path.join(fixturesDir, 'slow-valid.wav'),
	drop: path.join(fixturesDir, 'drop-valid.wav'),
	webm: path.join(fixturesDir, 'recording.webm'),
};
const valid1Bytes = buildWavBytes({ frames: 8000 });
fs.writeFileSync(fixtures.valid, valid1Bytes);
fs.writeFileSync(fixtures.valid2, buildWavBytes({ frames: 16000 }));
fs.writeFileSync(fixtures.under, buildWavBytes({ frames: 479992 }));
fs.writeFileSync(fixtures.exact, buildWavBytes({ frames: 480000 }));
fs.writeFileSync(fixtures.over, buildWavBytes({ frames: 480008 }));
const maxBytes = buildWavBytes({ sampleRate: 48000, channels: 2, frames: 2621429 });
fs.writeFileSync(fixtures.max, maxBytes);
fs.writeFileSync(fixtures.overMax, Buffer.concat([maxBytes, Buffer.from([1])]));
fs.writeFileSync(fixtures.zero, buildWavBytes({ frames: 0 }));
fs.writeFileSync(fixtures.empty, Buffer.alloc(0));
fs.writeFileSync(fixtures.text, Buffer.from('This is not audio at all, only renamed text.', 'utf8'));
fs.writeFileSync(fixtures.html, Buffer.from('<!doctype html><html><body>not audio</body></html>', 'utf8'));
fs.writeFileSync(fixtures.image, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-data')]));
fs.writeFileSync(fixtures.video, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftyp', 'ascii'), Buffer.from('avc1', 'ascii'), Buffer.alloc(16)]));
fs.writeFileSync(fixtures.noExtAudio, valid1Bytes);
fs.writeFileSync(fixtures.noExtText, Buffer.from('Text without extension or MIME hint.', 'utf8'));
fs.writeFileSync(fixtures.notesTxt, Buffer.from('Notes text file', 'utf8'));
fs.writeFileSync(fixtures.corrupt, Buffer.from([0x13, 0x37, 0x00, 0xde, 0xad, 0xbe, 0xef]));
const corruptWav = valid1Bytes.subarray(0, 120);
const corruptWavMutable = Buffer.from(corruptWav);
corruptWavMutable.writeUInt32LE(corruptWavMutable.length - 8, 4);
fs.writeFileSync(fixtures.corruptWav, corruptWavMutable);
fs.writeFileSync(fixtures.slow, valid1Bytes);
fs.writeFileSync(fixtures.drop, valid1Bytes);
const dropBase64 = valid1Bytes.toString('base64');

const workerName = `spanish-audio-3c3-browser-${process.pid}-${Date.now()}`;
const [workerPort, pagesPort, workerInspector, pagesInspector, chromePort] = await allocatePorts(5);
let worker = null;
let pages = null;
let chrome = null;

try {
	buildTestDist();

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
			TEST_DIST,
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
	const rowsNow = () => readRows(stateDir, workerName);
	const readUi = (page) => page.evaluate(UI);
	const waitError = (page, pattern, timeout = 12000) =>
		page.waitFor(`!document.getElementById('local-audio-error').hidden && new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}).test(document.getElementById('local-audio-error').textContent)`, timeout, `error ${pattern}`);
	const waitReady = (page, timeout = 12000) =>
		page.waitFor(`document.getElementById('local-audio').dataset.state === 'ready'`, timeout, 'clip ready');
	const waitIdle = (page, timeout = 8000) =>
		page.waitFor(`document.getElementById('local-audio').dataset.state === 'idle'`, timeout, 'clip idle');

	chrome = await startChrome(chromePort, path.join(stateDir, 'chrome-profile'));

	currentSection = 'file chooser, header probes, drop and invalid replacement';
	const filePage = await openPage(chromePort, pagesBase, INIT_BASE);
	let ui = await readUi(filePage);
	check('shared policy labels are shown in the UI', ui.uploadLimits.includes('10 MiB') && ui.uploadLimits.includes('60 seconds') && ui.recordLimits.includes('60 seconds') && ui.timerLimit === 'of 1:00 max', ui);
	check('static example remains present', ui.exampleEnglish === 'The meeting isn’t at two. It’s at three.' && ui.resetText === 'Reset example');
	check('initial limiter rows are zero', rowsNow().length === 0);

	await filePage.setFiles([fixtures.empty]);
	await waitError(filePage, /That file is empty/);
	ui = await readUi(filePage);
	check('zero-byte file is rejected before clip creation', ui.state === 'idle' && ui.clipHidden === true && ui.demoHidden === true && /That file is empty/.test(ui.errorText), ui);
	check('empty file creates no object URL or admission', (await filePage.evaluate(`window.__qa.createCalls`)) === 0 && rowsNow().length === 0);

	for (const [label, fixture, pattern] of [
		['HTML renamed to mp3', fixtures.html, /looks like text or web markup/],
		['plain text renamed to mp3', fixtures.text, /looks like text or web markup/],
		['missing-MIME text', fixtures.noExtText, /looks like text or web markup/],
		['PNG image renamed to mp3', fixtures.image, /looks like an image/],
		['positive video MP4 track', fixtures.video, /positively identified video/],
	]) {
		await filePage.setFiles([fixture]);
		await waitError(filePage, pattern);
		ui = await readUi(filePage);
		check(`${label} rejected with clear error and no clip`, ui.state === 'idle' && ui.clipHidden === true && ui.demoHidden === true && pattern.test(ui.errorText), { name: fixture, error: ui.errorText, state: ui.state });
		check(`${label} adds no object URL or admission`, (await filePage.evaluate(`window.__qa.createCalls`)) === 0 && rowsNow().length === 0);
	}

	await filePage.setFiles([fixtures.noExtAudio]);
	await waitReady(filePage);
	ui = await readUi(filePage);
	check('valid WAV without extension or MIME is accepted by content probe', ui.state === 'ready' && ui.name === 'noext-audio' && ui.demoHidden === false && ui.meta.includes('WAV'), ui);
	check('missing-MIME valid file adds no admission', rowsNow().length === 0 && filePage.apiNetRequests.length === 0);
	await filePage.evaluate(`document.getElementById('local-audio-player').play()`);
	await sleep(250);
	ui = await readUi(filePage);
	check('valid local clip plays original audio', ui.errorHidden === true && (ui.playerPaused === false || ui.playerCurrent > 0), { paused: ui.playerPaused, current: ui.playerCurrent });
	await filePage.evaluate(`document.getElementById('local-audio-player').pause()`);

	const dropPayload = (name, type, base64) => `(() => {
		const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));
		const file = new File([bytes], ${JSON.stringify(name)}, { type: ${JSON.stringify(type)} });
		const dt = new DataTransfer();
		dt.items.add(file);
		const upload = document.getElementById('upload');
		const ev = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'dataTransfer', { value: dt });
		upload.dispatchEvent(ev);
		return true;
	})()`;
	await filePage.evaluate(dropPayload('dropped.wav', 'audio/wav', dropBase64));
	await waitReady(filePage);
	ui = await readUi(filePage);
	const droppedUrl = ui.playerSrc;
	check('valid dropped WAV becomes current clip', ui.name === 'dropped.wav' && ui.demoHidden === false && rowsNow().length === 0, ui);

	const dropMultiple = `(() => {
		const dt = new DataTransfer();
		dt.items.add(new File([new Uint8Array([1])], 'multi-a.wav', { type: 'audio/wav' }));
		dt.items.add(new File([new Uint8Array([2])], 'multi-b.wav', { type: 'audio/wav' }));
		const ev = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'dataTransfer', { value: dt });
		document.getElementById('upload').dispatchEvent(ev);
		return true;
	})()`;
	await filePage.evaluate(dropMultiple);
	await waitError(filePage, /Choose one audio file at a time/);
	ui = await readUi(filePage);
	check('multiple dropped files rejected before probe and preserve previous clip', ui.state === 'ready' && ui.name === 'dropped.wav' && ui.playerSrc === droppedUrl && ui.errorText.includes('Your current audio was kept.') && rowsNow().length === 0, ui);

	await filePage.evaluate(`(() => {
		const ev = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] } });
		document.getElementById('upload').dispatchEvent(ev);
		return true;
	})()`);
	await waitError(filePage, /Folders can/);
	ui = await readUi(filePage);
	check('folder drop rejected before probe and preserves previous clip', ui.state === 'ready' && ui.name === 'dropped.wav' && ui.playerSrc === droppedUrl && ui.errorText.includes('Your current audio was kept.'), ui);

	const previousName = ui.name;
	const previousSrc = ui.playerSrc;
	await filePage.setFiles([fixtures.over]);
	await waitError(filePage, /60\.001 seconds/);
	ui = await readUi(filePage);
	results.notes.observed.overDurationMessage = ui.errorText;
	check('60.001-second WAV is rejected as too long', /above the 60 seconds limit/.test(ui.errorText) && /60\.001 seconds/.test(ui.errorText), ui.errorText);
	check('failed over-duration replacement retains previous clip and playback', ui.state === 'ready' && ui.name === previousName && ui.playerSrc === previousSrc && ui.demoHidden === false && ui.errorText.includes('Your current audio was kept.'), ui);

	await filePage.setFiles([fixtures.overMax]);
	await waitError(filePage, /above the 10 MiB limit/);
	ui = await readUi(filePage);
	check('10,485,761-byte file is rejected before costly work and previous clip kept', ui.state === 'ready' && ui.name === previousName && ui.playerSrc === previousSrc && /10,485,761 bytes|10\.0 MiB/.test(ui.errorText) && /above the 10 MiB limit/.test(ui.errorText), ui);

	await filePage.setFiles([fixtures.corrupt]);
	await waitError(filePage, /browser couldn’t play|damaged|supported/);
	ui = await readUi(filePage);
	check('corrupt binary with audio hint is rejected and previous clip kept', ui.state === 'ready' && ui.name === previousName && ui.playerSrc === previousSrc && rowsNow().length === 0, ui);

	await filePage.setFiles([fixtures.corruptWav]);
	await waitError(filePage, /browser couldn’t play|damaged|supported/);
	ui = await readUi(filePage);
	check('structurally corrupt WAV is rejected and previous clip kept', ui.state === 'ready' && ui.name === previousName && ui.playerSrc === previousSrc && rowsNow().length === 0, { ui, error: ui.errorText });

	await filePage.setFiles([fixtures.notesTxt]);
	await waitError(filePage, /looks like text or web markup/);
	ui = await readUi(filePage);
	check('text/plain notes file rejected despite generic text hint', ui.state === 'ready' && ui.name === previousName && ui.errorText.includes('Your current audio was kept.'), ui);

	currentSection = 'duration boundaries and size boundaries';
	await filePage.click('#remove-audio');
	await waitIdle(filePage);
	await filePage.setFiles([fixtures.exact]);
	await waitReady(filePage);
	ui = await readUi(filePage);
	check('exactly 60.000-second WAV is accepted with demo available', ui.state === 'ready' && ui.errorHidden === true && ui.demoHidden === false && rowsNow().length === 0, ui);
	const exactSrc = ui.playerSrc;
	await filePage.setFiles([fixtures.over]);
	await waitError(filePage, /60\.001 seconds/);
	ui = await readUi(filePage);
	check('60.001 seconds remains rejected beside accepted 60-second clip', ui.state === 'ready' && ui.name === 'valid-60.wav' && ui.playerSrc === exactSrc, ui);
	await filePage.click('#remove-audio');
	await waitIdle(filePage);
	await filePage.setFiles([fixtures.over]);
	await waitError(filePage, /60\.001 seconds/);
	ui = await readUi(filePage);
	check('over-duration file with no previous clip stays idle and blocks demo', ui.state === 'idle' && ui.clipHidden === true && ui.demoHidden === true, ui);
	await filePage.setFiles([fixtures.under]);
	await waitReady(filePage);
	ui = await readUi(filePage);
	check('59.999-second WAV is accepted', ui.state === 'ready' && ui.errorHidden === true && ui.demoHidden === false, ui);
	await filePage.click('#remove-audio');
	await waitIdle(filePage);
	await filePage.setFiles([fixtures.zero]);
	await waitError(filePage, /no playable audio|empty|damaged/i);
	ui = await readUi(filePage);
	check('zero-duration WAV rejected with no clip or demo', ui.state === 'idle' && ui.clipHidden === true && ui.demoHidden === true, ui);
	await filePage.setFiles([fixtures.max]);
	await waitReady(filePage, 15000);
	ui = await readUi(filePage);
	results.notes.observed.maxFile = { name: ui.name, meta: ui.meta, state: ui.state };
	check('exactly 10,485,760-byte playable WAV is accepted', ui.state === 'ready' && ui.name === 'max-valid.wav' && ui.demoHidden === false && /WAV/.test(ui.meta) && /0:\d{2}|1:00/.test(ui.meta), ui);
	await filePage.click('#remove-audio');
	await waitIdle(filePage);

	currentSection = 'replacement races, removal during validation and pagehide';
	await filePage.setFiles([fixtures.valid2]);
	await waitReady(filePage);
	ui = await readUi(filePage);
	const raceBaseName = ui.name;
	await filePage.setFiles([fixtures.slow]);
	await filePage.waitFor(`document.getElementById('local-audio').dataset.state === 'probing'`, 3000, 'slow A probing');
	await filePage.setFiles([fixtures.valid]);
	await waitReady(filePage);
	ui = await readUi(filePage);
	const fastUrl = ui.playerSrc;
	check('fast B wins while slow A validation is still pending', ui.name === 'valid-1.wav' && ui.state === 'ready' && ui.errorHidden === true, ui);
	await sleep(1600);
	ui = await readUi(filePage);
	check('late slow A result is ignored and does not replace fast B', ui.name === 'valid-1.wav' && ui.playerSrc === fastUrl && ui.errorHidden === true, ui);
	check('replacement race leaves one live object URL', (await filePage.evaluate(`window.__qa.live.size`)) === 1, await filePage.evaluate(`[...window.__qa.live]`));

	await filePage.setFiles([fixtures.slow]);
	await filePage.waitFor(`document.getElementById('local-audio').dataset.state === 'probing'`, 3000, 'slow A probing before remove');
	await filePage.click('#remove-audio');
	await waitIdle(filePage);
	ui = await readUi(filePage);
	check('removing clip during validation cancels probe and clears clip/demo', ui.state === 'idle' && ui.clipHidden === true && ui.demoHidden === true && ui.errorHidden === true && /file check was canceled/.test(ui.statusText), ui);
	await sleep(1600);
	ui = await readUi(filePage);
	check('late result after removal during validation is ignored', ui.state === 'idle' && ui.name === '' && !ui.playerSrc && (await filePage.evaluate(`window.__qa.live.size`)) === 0, ui);

	await filePage.setFiles([fixtures.valid2]);
	await waitReady(filePage);
	await filePage.setFiles([fixtures.slow]);
	await filePage.waitFor(`document.getElementById('local-audio').dataset.state === 'probing'`, 3000, 'slow A probing before pagehide');
	await filePage.evaluate(`window.dispatchEvent(new PageTransitionEvent('pagehide'))`);
	await sleep(1600);
	ui = await readUi(filePage);
	check('pagehide during validation cancels probe and releases clip/URL', ui.state === 'idle' && ui.clipHidden === true && ui.demoHidden === true && (await filePage.evaluate(`window.__qa.live.size`)) === 0, ui);
	check('browser file validation flow adds zero admissions', rowsNow().length === 0 && filePage.apiNetRequests.length === 0, { rows: rowsNow().length, api: filePage.apiNetRequests.length });
	results.notes.observed.raceBaseName = raceBaseName;

	currentSection = 'unknown duration prevents demo submission';
	const unknownPage = await openPage(chromePort, pagesBase, INIT_BASE);
	await unknownPage.setFiles([validFixturesPath()]);
	await waitReady(unknownPage);
	const unknownPrior = await readUi(unknownPage);
	await unknownPage.evaluate(`window.__forceUnknownDuration = true`);
	await unknownPage.setFiles([fixtures.valid2]);
	await waitError(unknownPage, /length of that file couldn’t be confirmed/i);
	const unknownUi = await readUi(unknownPage);
	check('unknown duration is explained and does not replace previous valid clip', unknownUi.state === 'ready' && unknownUi.name === 'valid-1.wav' && unknownUi.playerSrc === unknownPrior.playerSrc && unknownUi.errorText.includes('length of that file couldn’t be confirmed') && unknownUi.errorText.includes('Your current audio was kept.'), unknownUi);
	await unknownPage.click('#remove-audio');
	await waitIdle(unknownPage);
	await unknownPage.setFiles([fixtures.valid2]);
	await waitError(unknownPage, /length of that file couldn’t be confirmed/i);
	const unknownIdle = await readUi(unknownPage);
	check('unknown-duration import with no prior clip stays idle with demo blocked', unknownIdle.state === 'idle' && unknownIdle.demoHidden === true && unknownIdle.clipHidden === true, unknownIdle);
	check('unknown duration import adds zero admissions', rowsNow().length === 0);

	currentSection = 'stub recording limits, exact boundaries and stop latency';
	const stubPage = await openPage(chromePort, pagesBase, INIT_STUB);
	await stubPage.click('label[for="mode-record"]');
	await stubPage.evaluate(`window.__fakeNow = 0; window.__forceUnknownDuration = true; window.__stub.config = { frames: 8000, sampleRate: 8000, channels: 1, bitsPerSample: 16, split: 3, stopDelayMs: 1200, mimeType: 'audio/wav' };`);
	await stubPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'stub start enabled');
	await stubPage.click('#start-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 4000, 'stub recording');
	await stubPage.evaluate(`window.__fakeNow = 59999`);
	await stubPage.click('#stop-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'finalizing'`, 2000, 'finalizing after explicit stop');
	await waitReady(stubPage, 8000);
	ui = await readUi(stubPage);
	results.notes.observed.stopLatencyRecording = { meta: ui.meta, status: ui.statusText, error: ui.errorText, demoHidden: ui.demoHidden };
	check('recording stop latency excluded: 59.999s capture remains valid after 1.2s finalization delay', ui.state === 'ready' && ui.errorHidden === true && ui.demoHidden === false && !/60\.001|60\.002/.test(ui.errorText), ui);
	check('recorded multi-chunk Blob shows duration and format rather than technical byte counts', ui.meta.includes('WAV') && /0:59|1:00/.test(ui.meta) && !/KiB|MiB|bytes/.test(ui.meta), ui);
	check('recording, preview and playback add zero admissions', rowsNow().length === 0 && stubPage.apiNetRequests.length === 0);
	await stubPage.evaluate(`document.getElementById('local-audio-player').play()`);
	await sleep(200);
	ui = await readUi(stubPage);
	check('recorded fallback clip remains playable locally', ui.errorHidden === true && (ui.playerPaused === false || ui.playerCurrent > 0), { paused: ui.playerPaused, current: ui.playerCurrent });

	await stubPage.navigate(`${pagesBase}/`);
	await stubPage.click('label[for="mode-record"]');
	await stubPage.evaluate(`window.__fakeNow = 0; window.__forceUnknownDuration = true; window.__stub.config = { frames: 8000, sampleRate: 8000, channels: 1, bitsPerSample: 16, split: 2, stopDelayMs: 0, mimeType: 'audio/wav' };`);
	await stubPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'stub start enabled 2');
	await stubPage.click('#start-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 4000, 'stub recording 2');
	await stubPage.evaluate(`window.__fakeNow = 60000`);
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'finalizing'`, 3000, 'auto-stop exact');
	await waitReady(stubPage, 8000);
	ui = await readUi(stubPage);
	results.notes.observed.exactAutoStop = { meta: ui.meta, status: ui.statusText, error: ui.errorText, demoHidden: ui.demoHidden };
	check('exactly 60.000-second auto-stop remains valid and demo available', ui.state === 'ready' && ui.errorHidden === true && ui.demoHidden === false && ui.statusText.includes('60-second limit reached'), ui);
	check('exact auto-stop adds zero admissions and no request', rowsNow().length === 0 && stubPage.apiNetRequests.length === 0);

	await stubPage.navigate(`${pagesBase}/`);
	await stubPage.click('label[for="mode-record"]');
	await stubPage.evaluate(`window.__fakeNow = 0; window.__forceUnknownDuration = true; window.__stub.config = { frames: 8000, sampleRate: 8000, channels: 1, bitsPerSample: 16, split: 2, stopDelayMs: 0, mimeType: 'audio/wav' };`);
	await stubPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'stub start enabled 3');
	await stubPage.click('#start-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 4000, 'stub recording 3');
	await stubPage.evaluate(`window.__fakeNow = 60001`);
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'finalizing'`, 3000, 'auto-stop over');
	await waitReady(stubPage, 8000);
	ui = await readUi(stubPage);
	results.notes.observed.overAutoStop = { meta: ui.meta, status: ui.statusText, error: ui.errorText, demoHidden: ui.demoHidden };
	check('60.001-second take stays playable locally but blocks demo with clear message', ui.state === 'ready' && ui.playerSrc && ui.demoHidden === true && !ui.errorHidden && /60\.001 seconds/.test(ui.errorText) && /longer than 60 seconds/.test(ui.errorText) && /shorter clip/.test(ui.errorText), ui);
	await stubPage.evaluate(`document.getElementById('local-audio-player').play()`);
	await sleep(200);
	ui = await readUi(stubPage);
	check('over-limit recording remains playable for local review', ui.errorHidden === false && (ui.playerPaused === false || ui.playerCurrent > 0), { paused: ui.playerPaused, current: ui.playerCurrent });
	check('over-limit recording adds zero admissions and no request', rowsNow().length === 0 && stubPage.apiNetRequests.length === 0);

	await stubPage.navigate(`${pagesBase}/`);
	await stubPage.click('label[for="mode-record"]');
	await stubPage.evaluate(`window.__fakeNow = 0; window.__forceUnknownDuration = false; window.__stub.config = { frames: 480008, sampleRate: 8000, channels: 1, bitsPerSample: 16, split: 2, stopDelayMs: 0, mimeType: 'audio/wav' };`);
	await stubPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'stub start enabled 4');
	await stubPage.click('#start-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 4000, 'stub recording 4');
	await stubPage.evaluate(`window.__fakeNow = 10000`);
	await stubPage.click('#stop-recording');
	await waitReady(stubPage, 10000);
	ui = await readUi(stubPage);
	results.notes.observed.knownOverDuration = { meta: ui.meta, error: ui.errorText, demoHidden: ui.demoHidden };
	check('known metadata duration over 60s overrides shorter elapsed fallback', ui.state === 'ready' && ui.demoHidden === true && /60\.001 seconds/.test(ui.errorText) && /longer than 60 seconds/.test(ui.errorText), ui);
	check('known over-limit recording adds zero admissions', rowsNow().length === 0);

	await stubPage.navigate(`${pagesBase}/`);
	await stubPage.click('label[for="mode-record"]');
	await stubPage.evaluate(`window.__fakeNow = 0; window.__forceUnknownDuration = false; window.__stub.config = { frames: 2621430, sampleRate: 48000, channels: 2, bitsPerSample: 16, split: 2, stopDelayMs: 0, mimeType: 'audio/wav' };`);
	await stubPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'stub start enabled oversize');
	await stubPage.click('#start-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 4000, 'stub recording oversize');
	await stubPage.evaluate(`window.__fakeNow = 10000`);
	await stubPage.click('#stop-recording');
	await waitReady(stubPage, 20000);
	ui = await readUi(stubPage);
	results.notes.observed.oversizeRecording = { meta: ui.meta, error: ui.errorText, demoHidden: ui.demoHidden };
	check('recording final Blob over 10 MiB stays playable locally but blocks demo', ui.state === 'ready' && Boolean(ui.playerSrc) && ui.demoHidden === true && /larger than 10 MiB/.test(ui.errorText) && /shorter clip/.test(ui.errorText), ui);
	check('oversized recording adds zero admissions', rowsNow().length === 0);

	await stubPage.navigate(`${pagesBase}/`);
	await stubPage.click('label[for="mode-record"]');
	await stubPage.evaluate(`window.__fakeNow = 0; window.__forceUnknownDuration = true; window.__stub.config = { frames: 8000, sampleRate: 8000, channels: 1, bitsPerSample: 16, split: 1, stopDelayMs: 0, mimeType: 'audio/wav' };`);
	await stubPage.waitFor(`!document.getElementById('start-recording').disabled`, 5000, 'stub start enabled 5');
	await stubPage.click('#start-recording');
	await stubPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 4000, 'stub recording 5');
	await stubPage.click('#cancel-recording');
	await waitIdle(stubPage);
	ui = await readUi(stubPage);
	const stubState = await stubPage.evaluate(`({ trackStops: window.__stub.trackStops, recorderStops: window.__stub.recorderStops, states: window.__stub.tracks.map((t) => t.readyState) })`);
	check('canceling recording cleans up stream and leaves no clip or admission', ui.statusText.includes('Recording canceled') && ui.demoHidden === true && stubState.trackStops >= 1 && stubState.states.every((state) => state === 'ended') && rowsNow().length === 0, { ui, stubState });

	currentSection = 'actual Chrome MediaRecorder WebM recording and standalone import';
	const realRecordPage = await openPage(chromePort, pagesBase, INIT_BASE);
	await realRecordPage.click('label[for="mode-record"]');
	await realRecordPage.waitFor(`!document.getElementById('start-recording').disabled`, 6000, 'real start enabled');
	await realRecordPage.click('#start-recording');
	await realRecordPage.waitFor(`document.getElementById('local-audio').dataset.state === 'recording'`, 6000, 'real recording');
	await sleep(900);
	await realRecordPage.click('#stop-recording');
	await waitReady(realRecordPage, 12000);
	ui = await readUi(realRecordPage);
	results.notes.observed.realRecording = { name: ui.name, meta: ui.meta, errorHidden: ui.errorHidden, demoHidden: ui.demoHidden, status: ui.statusText };
	check('actual browser WebM recording becomes playable clip using elapsed fallback when needed', ui.state === 'ready' && ui.name === 'New recording' && ui.errorHidden === true && ui.demoHidden === false, ui);
	const realMetadata = await realRecordPage.evaluate(`(async () => {
		const src = document.getElementById('local-audio-player').src;
		const audio = document.createElement('audio');
		audio.preload = 'metadata';
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, 4000);
			const done = () => { clearTimeout(timer); resolve(); };
			audio.addEventListener('loadedmetadata', done, { once: true });
			audio.addEventListener('error', done, { once: true });
			audio.src = src;
			audio.load();
		});
		const value = audio.duration;
		audio.remove();
		return { duration: Number.isFinite(value) ? value : String(value), finite: Number.isFinite(value) };
	})()`);
	results.notes.observed.realRecordingMetadataDuration = realMetadata;
	check('actual browser recording playback metadata observed', typeof realMetadata.duration === 'string' || realMetadata.duration > 0, realMetadata);
	const recordedBase64 = await realRecordPage.evaluate(`(async () => {
		const response = await fetch(document.getElementById('local-audio-player').src);
		const bytes = new Uint8Array(await response.arrayBuffer());
		let binary = '';
		for (let i = 0; i < bytes.length; i += 0x8000) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		}
		return btoa(binary);
	})()`);
	fs.writeFileSync(fixtures.webm, Buffer.from(recordedBase64, 'base64'));
	await realRecordPage.evaluate(`document.getElementById('local-audio-player').play()`);
	await sleep(250);
	ui = await readUi(realRecordPage);
	check('actual WebM recording plays locally and adds zero admissions', ui.errorHidden === true && (ui.playerPaused === false || ui.playerCurrent > 0) && rowsNow().length === 0, { paused: ui.playerPaused, current: ui.playerCurrent, rows: rowsNow().length });

	await realRecordPage.click('#remove-audio');
	await waitIdle(realRecordPage);
	await realRecordPage.setFiles([fixtures.webm]);
	await realRecordPage.waitFor(`document.getElementById('local-audio').dataset.state !== 'probing'`, 12000, 'standalone WebM probe complete');
	ui = await readUi(realRecordPage);
	results.notes.observed.standaloneWebm = { state: ui.state, name: ui.name, meta: ui.meta, errorHidden: ui.errorHidden, error: ui.errorText, demoHidden: ui.demoHidden };
	const webmAccepted = ui.state === 'ready' && ui.name === 'recording.webm' && ui.demoHidden === false;
	const webmUnknownRejected = ui.state === 'idle' && ui.errorHidden === false && /length of that file couldn’t be confirmed/.test(ui.errorText) && ui.demoHidden === true;
	check('standalone browser-produced WebM either uses bounded duration fallback or rejects unconfirmed length', webmAccepted || webmUnknownRejected, results.notes.observed.standaloneWebm);
	check('standalone WebM validation adds zero admissions', rowsNow().length === 0);

	currentSection = 'limited admission integration after zero-consumption media work';
	await realRecordPage.setFiles([fixtures.valid]);
	await waitReady(realRecordPage);
	const interceptor = setupInterceptor(realRecordPage);
	await interceptor.enable();
	interceptor.setHandler(async (entry) => {
		await interceptor.continue(entry);
	});
	await realRecordPage.click('#run-translation-demo');
	await realRecordPage.waitFor(`!document.getElementById('translation-demo-result').hidden`, 8000, 'first demo result');
	let rows = rowsNow();
	check('first explicit demo click after media workflows adds exactly one row', rows.length === 1 && rows[0].client === 'local-demo', rows);
	await realRecordPage.click('#run-translation-demo');
	await realRecordPage.waitFor(`!document.getElementById('translation-demo-result').hidden && document.getElementById('translation-demo-text').textContent === ${JSON.stringify(EXPECTED_TEXT)}`, 8000, 'second demo result');
	rows = rowsNow();
	check('second explicit demo click adds second row and keeps fixture', rows.length === 2, rows);
	await realRecordPage.click('#run-translation-demo');
	await realRecordPage.waitFor(`document.getElementById('translation-demo-status').textContent.includes('Short per-minute demo limit reached')`, 8000, 'third click limited');
	ui = await readUi(realRecordPage);
	rows = rowsNow();
	results.notes.observed.limitedAdmission = { rows: rows.length, status: ui.demoStatus, errorHidden: ui.errorHidden, demoStatus: ui.demoStatus };
	check('third click receives real 2/minute 429 UI and rows remain two', rows.length === 2 && /Short per-minute demo limit reached/.test(ui.demoStatus) && /Try again manually/.test(ui.demoStatus), ui);
	check('admission requests send only fixed JSON and no media/file details', interceptor.entries.length === 3 && interceptor.entries.every((entry) => entry.postData === EXPECTED_BODY && entry.method === 'POST' && !entry.headers.cookie && !entry.headers.referer && !/valid-1|\.wav|audio|filename|size|duration|transcript|recording/i.test(JSON.stringify(entry.headers) + String(entry.postData || ''))), interceptor.entries.map((entry) => ({ postData: entry.postData, headers: entry.headers })));
	check('demo click keeps validated clip ready and no external requests', ui.state === 'ready' && ui.name === 'valid-1.wav' && realRecordPage.allRequests.every((request) => {
		if (/(?:^https?:\/\/)?(?:[^/]+\.)*kaspersky-labs\.com(?:[/:?#]|$)/i.test(request.url)) return true;
		if (/^(?:blob:|data:)/i.test(request.url)) return true;
		try {
			return new URL(request.url).origin === pagesBase;
		} catch {
			return false;
		}
	}), realRecordPage.allRequests.filter((request) => !request.url.startsWith(pagesBase) && !/^(?:blob:|data:)/i.test(request.url)));
	interceptor.disable();
	await realRecordPage.send('Fetch.disable');

	currentSection = 'routes, responsive layout, keyboard and static example';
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
		check(`route ${route} returns 200 with noindex`, res.status === 200 && hasNoIndex, { status: res.status, noindex: hasNoIndex });
		for (const [width, height, mobile] of [[360, 800, true], [768, 900, false], [1440, 1200, false]]) {
			await realRecordPage.setViewport(width, height, mobile);
			await realRecordPage.navigate(pagesBase + route);
			const dims = await realRecordPage.evaluate(`({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScrollWidth: document.body.scrollWidth })`);
			check(`${route} has no horizontal overflow at ${width}px`, dims.scrollWidth <= dims.clientWidth && dims.bodyScrollWidth <= dims.clientWidth + 1, dims);
		}
	}
	await realRecordPage.setViewport(1440, 1200, false);
	await realRecordPage.navigate(`${pagesBase}/`);
	await realRecordPage.setFiles([fixtures.valid]);
	await waitReady(realRecordPage);
	ui = await readUi(realRecordPage);
	check('static example and Reset example remain available with validated clip', ui.exampleEnglish === 'The meeting isn’t at two. It’s at three.' && ui.resetText === 'Reset example', ui);
	await realRecordPage.evaluate(`document.getElementById('remove-audio').focus()`);
	for (let step = 0; step < 12; step += 1) {
		await realRecordPage.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
		await realRecordPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
		await sleep(120);
		ui = await readUi(realRecordPage);
		if (ui.activeId === 'run-translation-demo') break;
	}
	check('keyboard Tab reaches demo control with visible focus on validated clip', ui.activeId === 'run-translation-demo' && ui.activeOutline !== 'none' && parseFloat(ui.activeOutlineWidth || '0') > 0, ui);
	check('responsive route checks and final interactions leave limiter rows at two', rowsNow().length === 2, rowsNow());

	await realRecordPage.send('Fetch.disable');
	const errors = filePage.errors.filter((entry) => entry.type === 'exception');
	const stubErrors = stubPage.errors.filter((entry) => entry.type === 'exception');
	const realErrors = realRecordPage.errors.filter((entry) => entry.type === 'exception');
	check('browser validation flows have no exceptions', errors.length === 0 && stubErrors.length === 0 && realErrors.length === 0, { file: errors, stub: stubErrors, real: realErrors });

	results.notes.tempStateDir = stateDir;
	results.notes.workerName = workerName;
	results.notes.ports = { worker: workerPort, pages: pagesPort, chrome: chromePort };
} catch (error) {
	results.failures.push({
		section: currentSection,
		name: 'audio validation browser test completed without unexpected exception',
		pass: false,
		detail: error?.stack || String(error),
	});
	console.error(error?.stack || error);
	console.error(logs.slice(-120).join(''));
} finally {
	stopTree(chrome);
	stopTree(pages);
	stopTree(worker);
	await sleep(350);
	results.notes.completedAt = new Date().toISOString();
	fs.writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2));
	const passed = results.checks.length - results.failures.length;
	console.log(`\n${passed}/${results.checks.length} audio validation browser checks passed`);
	console.log(`Results: ${RESULTS_PATH}`);
	if (results.failures.length) console.log(JSON.stringify(results.failures.slice(0, 12), null, 2));
	process.exit(results.failures.length ? 1 : 0);
}

function validFixturesPath() {
	return fixtures.valid;
}
