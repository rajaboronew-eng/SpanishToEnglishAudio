import fs from 'node:fs';
import path from 'node:path';
import { inspectBudgetGuardEnv } from '../workers/limited/src/budgetPolicy.ts';

export const TURNSTILE_TEST_SITEKEY = '1x00000000000000000000AA';
export const TURNSTILE_ACTION = 'translation_demo';
export const TURNSTILE_PREVIEW_HOST = '127.0.0.1';
export const TURNSTILE_PREVIEW_PORTS = Object.freeze({ pages: 8793, worker: 8794 });
export const PROVIDER_CIRCUIT_PREVIEW_PORTS = Object.freeze({ pages: 8795, worker: 8796 });
export const BUDGET_GUARD_PREVIEW_PORTS = Object.freeze({ pages: 8797, worker: 8798 });
export const REQUIRED_TURNSTILE_ENV = Object.freeze({
	TURNSTILE_PROTECTED: '1',
	TURNSTILE_TEST_MODE: '1',
	LIMIT_MOCK_ADMISSIONS: '1',
	TURNSTILE_EXPECTED_ACTION: 'translation_demo',
	TURNSTILE_EXPECTED_HOSTNAME: '127.0.0.1',
});
const REQUIRED_ROUTES = [
	'index.html',
	'about/index.html',
	'contact/index.html',
	'methodology/index.html',
	'privacy/index.html',
	'terms/index.html',
	'guides/translate-spanish-voicemail/index.html',
	'guides/translate-spanish-voice-messages/index.html',
];

export function parseEnvFile(text) {
	const env = {};
	for (const line of String(text).split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;
		const index = trimmed.indexOf('=');
		if (index <= 0) continue;
		const key = trimmed.slice(0, index).trim();
		let value = trimmed.slice(index + 1).trim();
		if (
			value.length >= 2 &&
			((value.startsWith('"') && value.endsWith('"')) ||
				(value.startsWith("'") && value.endsWith("'")))
		) {
			value = value.slice(1, -1);
		}
		env[key] = value;
	}
	return env;
}

export function loadTurnstileEnvFile(filePath) {
	if (!fs.existsSync(filePath)) {
		return { ok: false, errors: ['Server local config file .turnstile.local.env is missing.'] };
	}
	const env = parseEnvFile(fs.readFileSync(filePath, 'utf8'));
	return { ok: true, env };
}

export function validateTurnstileEnv(env) {
	const errors = [];
	for (const [key, expected] of Object.entries(REQUIRED_TURNSTILE_ENV)) {
		if (env?.[key] !== expected) {
			errors.push(`Server config ${key} must be set to the expected local test value.`);
		}
	}
	if (typeof env?.TURNSTILE_SECRET !== 'string' || !/^1x0{31}AA$/.test(env.TURNSTILE_SECRET)) {
		errors.push('Server config TURNSTILE_SECRET must be the local test secret.');
	}
	return { ok: errors.length === 0, errors };
}

export function validateProviderCircuitEnv(env) {
	const result = validateTurnstileEnv(env);
	const errors = [...result.errors];
	if (env?.PROVIDER_CIRCUIT_TEST !== '1') {
		errors.push('Server config PROVIDER_CIRCUIT_TEST must be set to the isolated test value.');
	}
	return { ok: errors.length === 0, errors };
}

export function validateBudgetGuardPreviewEnv(env) {
	const result = validateProviderCircuitEnv(env);
	const errors = [...result.errors];
	if (env?.BUDGET_GUARD_TEST !== '1') {
		errors.push('Server config BUDGET_GUARD_TEST must be set to 1 for the isolated budget guard preview.');
	}
	const inspected = inspectBudgetGuardEnv(env);
	if (inspected.mode === 'invalid') {
		for (const error of inspected.errors) errors.push(`Budget guard config: ${error}`);
	} else if (inspected.mode !== 'test') {
		errors.push('Server config must enable the isolated budget guard profile.');
	}
	return { ok: errors.length === 0, errors };
}

function collectDistFiles(dir) {
	const files = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...collectDistFiles(entryPath));
		else files.push(entryPath);
	}
	return files;
}

export function validateTurnstileBuild(distDir, env) {
	const errors = [];
	if (!env || !validateTurnstileEnv(env).ok) {
		errors.push('Server config is invalid for the Turnstile test preview.');
	}
	if (!fs.existsSync(distDir)) {
		errors.push('Turnstile build output dist-turnstile is missing.');
		return { ok: false, errors };
	}
	for (const routeFile of REQUIRED_ROUTES) {
		if (!fs.existsSync(path.join(distDir, routeFile))) {
			errors.push(`Turnstile build is missing route output ${routeFile}.`);
		}
	}
	const indexPath = path.join(distDir, 'index.html');
	if (fs.existsSync(indexPath)) {
		const html = fs.readFileSync(indexPath, 'utf8');
		if (!html.includes(`data-turnstile-sitekey="${TURNSTILE_TEST_SITEKEY}"`)) {
			errors.push('Built UI is missing the expected public Turnstile test sitekey.');
		}
		if (!html.includes(`data-turnstile-action="${TURNSTILE_ACTION}"`)) {
			errors.push('Built UI is missing the expected Turnstile action.');
		}
		if (!html.includes('id="turnstile-widget"') || !html.includes('translation-demo-turnstile-note')) {
			errors.push('Built UI is missing the Turnstile widget container or notice.');
		}
		if (/<script\b[^>]*src=["'][^"']*challenges\.cloudflare\.com/i.test(html)) {
			errors.push('Built HTML must not load the Turnstile script before explicit user action.');
		}
	}
	const secret = typeof env?.TURNSTILE_SECRET === 'string' ? env.TURNSTILE_SECRET : '';
	if (secret.length > 0) {
		for (const file of collectDistFiles(distDir)) {
			let content = '';
			try {
				content = fs.readFileSync(file, 'utf8');
			} catch {
				continue;
			}
			if (content.includes(secret)) {
				errors.push('Build output contains a configured secret value.');
				break;
			}
		}
	}
	return { ok: errors.length === 0, errors };
}
