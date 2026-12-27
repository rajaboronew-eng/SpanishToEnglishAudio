import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter, blocked } from './limiter.ts';
import { LIMITED_ADMISSION_POLICY } from './policy.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture(config, path = ':memory:') {
	const db = new DatabaseSync(path);
	const store = {
		sql: {
			exec(q, ...args) {
				const stmt = db.prepare(q);
				if (stmt.columns().length) {
					return { toArray: () => stmt.all(...args) };
				}
				stmt.run(...args);
				return { toArray: () => [] };
			},
		},
		transactionSync(fn) {
			db.exec('BEGIN IMMEDIATE');
			try {
				const v = fn();
				db.exec('COMMIT');
				return v;
			} catch (e) {
				db.exec('ROLLBACK');
				throw e;
			}
		},
	};
	let now = 0;
	const admit = createLimiter(store, config, () => now);
	return {
		at(t, id = 'a') {
			now = t;
			return admit(id);
		},
		admitAt(t, id = 'a') {
			now = t;
			return admit(id);
		},
		count() {
			return db.prepare('SELECT COUNT(*) n FROM demo_admissions').get().n;
		},
		countFor(id) {
			return db.prepare('SELECT COUNT(*) n FROM demo_admissions WHERE client = ?').get(id).n;
		},
		removeOne(id) {
			db.prepare('DELETE FROM demo_admissions WHERE rowid = (SELECT rowid FROM demo_admissions WHERE client = ? LIMIT 1)').run(id);
		},
		close() {
			db.close();
		},
	};
}

test('server policy uses the required defaults', () => {
	assert.deepEqual({ ...LIMITED_ADMISSION_POLICY }, { minute: 2, daily: 5, site: 90 });
});

test('blocked returns stable reasons and positive integer Retry-After', async () => {
	for (const [reason, retryAfter] of [
		['client_minute', 1],
		['client_day', 3600],
		['site_day', 86400],
	]) {
		const response = blocked({ allowed: false, reason, retryAfter });
		assert.equal(response.status, 429);
		assert.equal(response.headers.get('retry-after'), String(retryAfter));
		assert.equal(response.headers.get('cache-control'), 'no-store');
		assert.equal(response.headers.get('access-control-allow-origin'), null);
		assert.deepEqual(await response.json(), { error: reason });
	}
});

test('25 calls at the same timestamp', () => {
	const f = fixture();
	const results = Array.from({ length: 25 }, () => f.at(0));
	assert.equal(results.filter((x) => x.allowed).length, 2);
	assert.equal(f.count(), 2);
	f.close();
});

test('rolling window and HTTP error', async () => {
	const f = fixture();
	f.at(0);
	f.at(100);
	const r = blocked(f.at(59999));
	assert.equal(r.status, 429);
	assert.equal(r.headers.get('retry-after'), '1');
	assert.equal(r.headers.get('cache-control'), 'no-store');
	assert.equal((await r.json()).error, 'client_minute');
	assert.ok(f.at(60000).allowed);
	f.close();
});

test('fifth succeeds and sixth fails, independent clients', () => {
	const f = fixture();
	for (const t of [0, 0, 61000, 61000, 122000]) assert.ok(f.at(t).allowed);
	assert.equal(f.at(122001).reason, 'client_day');
	assert.ok(f.at(122001, 'b').allowed);
	assert.equal(f.count(), 6);
	f.close();
});

test('two client keys have separate minute and daily allowances', () => {
	const f = fixture();
	assert.ok(f.at(0, 'alice').allowed);
	assert.ok(f.at(0, 'alice').allowed);
	assert.equal(f.at(1000, 'alice').reason, 'client_minute');
	assert.ok(f.at(1000, 'bob').allowed);
	assert.ok(f.at(1000, 'bob').allowed);
	assert.equal(f.at(2000, 'bob').reason, 'client_minute');
	assert.ok(f.at(60000, 'alice').allowed);
	assert.equal(f.at(60000, 'bob').reason, 'client_minute');
	assert.ok(f.at(61000, 'bob').allowed);
	assert.equal(f.count(), 6);
	f.close();
});

test('site request 90 succeeds and 91 fails', () => {
	const f = fixture();
	for (let i = 0; i < 90; i++) assert.ok(f.at(0, 'c' + i).allowed);
	assert.equal(f.at(0, 'extra').reason, 'site_day');
	assert.equal(f.at(0, 'extra').retryAfter, 86400);
	assert.equal(f.count(), 90);
	assert.equal(f.countFor('extra'), 0);
	f.close();
});

test('89 prior admissions race for last global slot, exactly one succeeds', () => {
	const f = fixture();
	for (let i = 0; i < 89; i++) assert.ok(f.at(0, 'prior' + i).allowed);
	const eligible = ['raceA', 'raceB', 'raceC', 'raceD', 'raceE'];
	const results = eligible.map((id) => f.at(0, id));
	const accepted = eligible.filter((_, index) => results[index].allowed);
	assert.equal(accepted.length, 1);
	assert.equal(f.count(), 90);
	for (let index = 0; index < eligible.length; index++) {
		const id = eligible[index];
		const result = results[index];
		if (result.allowed) {
			assert.equal(f.countFor(id), 1);
		} else {
			assert.equal(result.reason, 'site_day');
			assert.ok(Number.isSafeInteger(result.retryAfter) && result.retryAfter > 0);
			assert.equal(f.countFor(id), 0);
		}
	}
	f.close();
});

test('site-wide denial leaves an individual daily allowance unchanged', () => {
	const f = fixture();
	const freshTimes = [100000, 160001, 220002, 280003];
	for (const t of freshTimes) assert.ok(f.at(t, 'fresh').allowed);
	for (let i = 0; i < 86; i++) assert.ok(f.at(341000, 'other' + i).allowed);
	assert.equal(f.count(), 90);
	const denied = f.at(341000, 'fresh');
	assert.equal(denied.allowed, false);
	assert.equal(denied.reason, 'site_day');
	assert.equal(f.countFor('fresh'), 4);
	f.removeOne('other0');
	assert.equal(f.count(), 89);
	assert.ok(f.at(341000, 'fresh').allowed);
	assert.equal(f.countFor('fresh'), 5);
	f.close();
});

test('midnight preserves rolling limit and uses longest wait', () => {
	const f = fixture({ minute: 2, daily: 2, site: 90 });
	const day = 86400000;
	f.at(day - 10000);
	f.at(day - 9000);
	assert.equal(f.at(day - 8000).retryAfter, 58);
	assert.equal(f.at(day).retryAfter, 50);
	assert.ok(f.at(day + 50000).allowed);
	assert.ok(f.at(day + 51000).allowed);
	assert.equal(f.count(), 2);
	f.close();
});

test('restart retains usage', () => {
	const dir = mkdtempSync(join(tmpdir(), 'limit-'));
	try {
		const path = join(dir, 'test.sqlite');
		const a = fixture(undefined, path);
		a.at(0);
		a.at(0);
		a.close();
		const b = fixture(undefined, path);
		assert.equal(b.at(1).reason, 'client_minute');
		b.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('invalid settings fail closed', () => {
	assert.throws(() => createLimiter({}, { minute: 0, daily: 5, site: 90 }));
	assert.throws(() => createLimiter({}, { minute: 2, daily: 1.5, site: 90 }));
	assert.throws(() => createLimiter({}, { minute: 2, daily: 5, site: Number.NaN }));
});
