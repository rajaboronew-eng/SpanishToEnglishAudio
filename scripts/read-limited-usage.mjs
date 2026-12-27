import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const workerStateRoot = process.argv[2] || '.wrangler-limited-state/worker';
const workerName = process.argv[3] || 'spanish-audio-usage-limited-local';
const limiterDir = path.resolve(
	workerStateRoot,
	'v3',
	'do',
	`${workerName}-LimitedUsageCounter`,
);

if (!fs.existsSync(limiterDir)) {
	console.log(JSON.stringify({ exists: false, totalRows: 0, todayRows: 0, recentRows: 0, byClient: {} }, null, 2));
	process.exit(0);
}

const dbFile = fs
	.readdirSync(limiterDir)
	.find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');

if (!dbFile) {
	console.log(JSON.stringify({ exists: true, row: false, totalRows: 0, todayRows: 0, recentRows: 0, byClient: {} }, null, 2));
	process.exit(0);
}

const db = new DatabaseSync(path.join(limiterDir, dbFile), { readOnly: true });
try {
	let rows = [];
	try {
		rows = db
			.prepare('SELECT client, at_ms FROM demo_admissions ORDER BY at_ms ASC')
			.all();
	} catch {
		console.log(JSON.stringify({ exists: true, row: false, totalRows: 0, todayRows: 0, recentRows: 0, byClient: {} }, null, 2));
		process.exit(0);
	}
	const now = Date.now();
	const dayStart = Math.floor(now / 86_400_000) * 86_400_000;
	const recentStart = now - 60_000;
	const byClient = {};
	let todayRows = 0;
	let recentRows = 0;
	for (const row of rows) {
		const client = String(row.client);
		const at = Number(row.at_ms);
		byClient[client] = (byClient[client] || 0) + 1;
		if (at >= dayStart) todayRows += 1;
		if (at > recentStart) recentRows += 1;
	}
	console.log(
		JSON.stringify(
			{
				exists: true,
				row: rows.length > 0,
				totalRows: rows.length,
				todayRows,
				recentRows,
				byClient,
			},
			null,
			2,
		),
	);
} finally {
	db.close();
}
