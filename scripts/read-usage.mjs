import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const workerStateRoot = process.argv[2] || '.wrangler-usage-state/worker';
const workerName = process.argv[3] || 'spanish-audio-usage-local';
const counterDir = path.resolve(
	workerStateRoot,
	'v3',
	'do',
	`${workerName}-UsageCounter`,
);

if (!fs.existsSync(counterDir)) {
	console.log(JSON.stringify({ exists: false, acceptedCount: 0, utcDay: null }, null, 2));
	process.exit(0);
}

const dbFile = fs
	.readdirSync(counterDir)
	.find((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite');

if (!dbFile) {
	console.log(JSON.stringify({ exists: true, row: false, acceptedCount: 0, utcDay: null }, null, 2));
	process.exit(0);
}

const db = new DatabaseSync(path.join(counterDir, dbFile), { readOnly: true });
try {
	const row = db
		.prepare('SELECT id, utc_day, accepted_count FROM mock_demo_accepted_daily WHERE id = 1')
		.get();
	if (!row) {
		console.log(JSON.stringify({ exists: true, row: false, acceptedCount: 0, utcDay: null }, null, 2));
	} else {
		console.log(
			JSON.stringify(
				{
					exists: true,
					row: true,
					id: Number(row.id),
					utcDay: String(row.utc_day),
					acceptedCount: Number(row.accepted_count),
				},
				null,
				2,
			),
		);
	}
} finally {
	db.close();
}
