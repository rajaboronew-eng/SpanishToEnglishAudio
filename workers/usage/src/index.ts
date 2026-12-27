import { DurableObject } from 'cloudflare:workers';

const COUNTER_ROW_ID = 1;

function currentUtcDay(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

export interface UsageIncrement {
	utcDay: string;
	acceptedCount: number;
}

export class UsageCounter extends DurableObject {
	constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
		super(ctx, env);
		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS mock_demo_accepted_daily (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				utc_day TEXT NOT NULL CHECK (length(utc_day) = 10),
				accepted_count INTEGER NOT NULL CHECK (accepted_count >= 0)
			)
		`);
		this.ctx.storage.sql.exec(
			`INSERT OR IGNORE INTO mock_demo_accepted_daily (id, utc_day, accepted_count)
			 VALUES (?, ?, 0)`,
			COUNTER_ROW_ID,
			currentUtcDay(),
		);
	}

	recordAccepted(): UsageIncrement {
		const utcDay = currentUtcDay();
		const row = this.ctx.storage.sql
			.exec(
				`INSERT INTO mock_demo_accepted_daily (id, utc_day, accepted_count)
				 VALUES (?, ?, 1)
				 ON CONFLICT(id) DO UPDATE SET
					utc_day = excluded.utc_day,
					accepted_count = CASE
						WHEN mock_demo_accepted_daily.utc_day = excluded.utc_day
							THEN mock_demo_accepted_daily.accepted_count + 1
						ELSE 1
					END
				 RETURNING utc_day, accepted_count`,
				COUNTER_ROW_ID,
				utcDay,
			)
			.one();
		return {
			utcDay: String(row.utc_day),
			acceptedCount: Number(row.accepted_count),
		};
	}
}

export default {
	async fetch(): Promise<Response> {
		return new Response(JSON.stringify({ error: 'not_found' }), {
			status: 404,
			headers: {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
			},
		});
	},
};
