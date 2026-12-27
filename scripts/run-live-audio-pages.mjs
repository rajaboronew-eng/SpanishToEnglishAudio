import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	loadLiveAudioEnvFile,
	previewConfigFor,
	validateLiveAudioBuild,
	validateLiveProfileEnv,
} from './live-audio-preview-config.mjs';
import { TURNSTILE_PREVIEW_HOST } from './turnstile-preview-config.mjs';

const profile = process.argv[2];
if (profile !== 'test' && profile !== 'live') {
	console.error('Usage: node scripts/run-live-audio-pages.mjs test|live');
	process.exit(1);
}
const config = previewConfigFor(profile);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wranglerBin = join(projectRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const distDir = join(projectRoot, config.distDir);

const loaded = loadLiveAudioEnvFile(profile);
if (!loaded.ok) {
	console.error(loaded.errors.join('\n'));
	process.exit(1);
}
let env;
let inspected;
if (profile === 'test') {
	inspected = loaded.inspected;
	if (!inspected || inspected.mode !== 'test') {
		console.error('Live audio test profile configuration is invalid.');
		process.exit(1);
	}
	env = loaded.env;
} else {
	const checked = validateLiveProfileEnv(loaded.env);
	if (!checked.ok) {
		console.error(checked.errors.join('\n'));
		process.exit(1);
	}
	inspected = checked.inspected;
	env = loaded.env;
}

const buildCheck = validateLiveAudioBuild(distDir, profile, inspected);
if (!buildCheck.ok) {
	console.error(buildCheck.errors.join('\n'));
	process.exit(1);
}
console.log(
	profile === 'test'
		? 'Live audio test preview configuration and build assertions passed. Synthetic result only; no Groq request is made.'
		: 'Live audio live preview configuration and build assertions passed. Requests may reach Groq when you click Translate.',
);
if (profile === 'live') {
	console.log(
		`Live safety cap: ${inspected.config.dispatchCap} dispatch(es). Stop with Ctrl+C.`,
	);
}

const childEnv = {
	PATH: process.env.PATH,
	SystemRoot: process.env.SystemRoot,
	ComSpec: process.env.ComSpec,
	TEMP: process.env.TEMP,
	TMP: process.env.TMP,
	USERPROFILE: process.env.USERPROFILE,
	APPDATA: process.env.APPDATA,
	LOCALAPPDATA: process.env.LOCALAPPDATA,
	Pathext: process.env.PATHEXT,
	...env,
	CLOUDFLARE_INCLUDE_PROCESS_ENV: 'true',
	WRANGLER_HIDE_BANNER: 'true',
};

const child = spawn(
	process.execPath,
	[
		wranglerBin,
		'pages',
		'dev',
		config.distDir,
		'--ip',
		TURNSTILE_PREVIEW_HOST,
		'--port',
		String(config.ports.pages),
		'--inspector-port',
		String(config.ports.pagesInspector),
		'--do',
		`USAGE=LimitedUsageCounter@${config.workerName}`,
		'--compatibility-date=2026-12-17',
		'--persist-to',
		`${config.stateRoot}/pages`,
		'--show-interactive-dev-session=false',
	],
	{
		cwd: projectRoot,
		env: childEnv,
		stdio: 'inherit',
	},
);

const stopChild = () => {
	if (!child.pid || child.exitCode !== null) return;
	if (process.platform === 'win32') {
		spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		try {
			child.kill('SIGTERM');
		} catch {}
	}
};

process.on('SIGINT', () => {
	stopChild();
	process.exit(130);
});
process.on('SIGTERM', () => {
	stopChild();
	process.exit(143);
});
child.on('error', (error) => {
	console.error(error.message);
	process.exit(1);
});
child.on('exit', (code) => {
	process.exit(code ?? 1);
});
