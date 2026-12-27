import { spawn, spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	TURNSTILE_PREVIEW_HOST,
	TURNSTILE_PREVIEW_PORTS,
	loadTurnstileEnvFile,
	validateTurnstileBuild,
	validateTurnstileEnv,
} from './turnstile-preview-config.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wranglerBin = join(projectRoot, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const envPath = join(projectRoot, '.turnstile.local.env');
const distDir = join(projectRoot, 'dist-turnstile');

const loaded = loadTurnstileEnvFile(envPath);
if (!loaded.ok) {
	console.error(loaded.errors.join('\n'));
	process.exit(1);
}
const config = loaded.env;
const envCheck = validateTurnstileEnv(config);
if (!envCheck.ok) {
	console.error(envCheck.errors.join('\n'));
	process.exit(1);
}
const buildCheck = validateTurnstileBuild(distDir, config);
if (!buildCheck.ok) {
	console.error(buildCheck.errors.join('\n'));
	process.exit(1);
}
console.log('Turnstile test preview configuration and build assertions passed.');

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
	...config,
	CLOUDFLARE_INCLUDE_PROCESS_ENV: 'true',
	WRANGLER_HIDE_BANNER: 'true',
};

const child = spawn(
	process.execPath,
	[
		wranglerBin,
		'pages',
		'dev',
		'dist-turnstile',
		'--ip',
		TURNSTILE_PREVIEW_HOST,
		'--port',
		String(TURNSTILE_PREVIEW_PORTS.pages),
		'--inspector-port',
		'9236',
		'--do',
		'USAGE=LimitedUsageCounter@spanish-audio-usage-limited-turnstile-local',
		'--binding',
		'LIMIT_MOCK_ADMISSIONS=1',
		'--compatibility-date=2026-12-17',
		'--persist-to',
		'.wrangler-turnstile-state/pages',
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
