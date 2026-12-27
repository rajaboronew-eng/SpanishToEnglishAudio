export type StoragePort = {
	transactionSync<T>(work: () => T): T;
	sql: {
		exec(
			query: string,
			...params: (string | number)[]
		): { toArray(): Record<string, unknown>[] };
	};
};

export type AdmissionDenialReason =
	| 'site_day'
	| 'client_day'
	| 'site_minute'
	| 'client_minute'
	| 'starts_24h'
	| 'audio_day'
	| 'audio_hour'
	| 'audio_24h';

export const ADMISSION_DENIAL_REASONS = Object.freeze([
	'site_day',
	'client_day',
	'site_minute',
	'client_minute',
	'starts_24h',
	'audio_day',
	'audio_hour',
	'audio_24h',
] as const satisfies readonly AdmissionDenialReason[]);

export type Caps = {
	minute: number;
	daily: number;
	site: number;
	siteMinute?: number;
	starts24h?: number;
	audioHourSeconds?: number;
	audioDaySeconds?: number;
	audio24hSeconds?: number;
	reservationSeconds?: number;
};

const defaults: Caps = Object.freeze({ minute: 2, daily: 5, site: 90 });
const DAY = 86_400_000;
const HOUR = 3_600_000;
const WINDOW = 60_000;

const PRIORITY: AdmissionDenialReason[] = [
	'site_day',
	'client_day',
	'site_minute',
	'client_minute',
	'starts_24h',
	'audio_day',
	'audio_hour',
	'audio_24h',
];

export type Decision =
	| { allowed: true }
	| {
			allowed: false;
			reason: AdmissionDenialReason;
			retryAfter: number;
	  };

export type LimiterCore = {
	evaluateInTransaction(client: string, now: number, reservedSeconds?: number): Decision;
	recordInTransaction(client: string, now: number, reservedSeconds?: number): void;
	admitInTransaction(client: string, now: number, reservedSeconds?: number): Decision;
	admit(client: string, reservedSeconds?: number): Decision;
};

type AdmissionRow = {
	client: string;
	at: number;
	reserved: number;
};

function isPositiveInteger(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function validateConfig(config: Caps): {
	extended: boolean;
	audioConfigured: boolean;
	reservationSeconds: number;
} {
	if (!config || typeof config !== 'object') throw Error('Invalid admission policy');
	if (![config.minute, config.daily, config.site].every(isPositiveInteger)) {
		throw Error('Invalid admission policy');
	}
	const optional = [
		config.siteMinute,
		config.starts24h,
		config.audioHourSeconds,
		config.audioDaySeconds,
		config.audio24hSeconds,
		config.reservationSeconds,
	];
	for (const value of optional) {
		if (value !== undefined && !isPositiveInteger(value)) {
			throw Error('Invalid admission policy');
		}
	}
	const audioConfigured =
		config.audioHourSeconds !== undefined ||
		config.audioDaySeconds !== undefined ||
		config.audio24hSeconds !== undefined ||
		config.reservationSeconds !== undefined;
	if (audioConfigured) {
		if (
			!isPositiveInteger(config.audioHourSeconds) ||
			!isPositiveInteger(config.audioDaySeconds) ||
			!isPositiveInteger(config.audio24hSeconds) ||
			!isPositiveInteger(config.reservationSeconds)
		) {
			throw Error('Invalid admission audio policy');
		}
		if (
			config.reservationSeconds > config.audioHourSeconds ||
			config.reservationSeconds > config.audioDaySeconds ||
			config.reservationSeconds > config.audio24hSeconds
		) {
			throw Error('Invalid admission audio reservation');
		}
	}
	const extended =
		audioConfigured || config.siteMinute !== undefined || config.starts24h !== undefined;
	return {
		extended,
		audioConfigured,
		reservationSeconds: audioConfigured ? (config.reservationSeconds as number) : 0,
	};
}

export function createLimiterCore(
	store: StoragePort,
	config: Caps = defaults,
	clock: () => number = Date.now,
): LimiterCore {
	const { minute, daily, site } = config;
	const { extended, audioConfigured, reservationSeconds } = validateConfig(config);
	const siteMinute = config.siteMinute;
	const starts24h = config.starts24h;
	const audioHourSeconds = config.audioHourSeconds;
	const audioDaySeconds = config.audioDaySeconds;
	const audio24hSeconds = config.audio24hSeconds;
	const sql = store.sql;
	sql.exec('CREATE TABLE IF NOT EXISTS demo_admissions (client TEXT NOT NULL, at_ms INTEGER NOT NULL)');

	if (extended) {
		const columns = sql.exec('PRAGMA table_info(demo_admissions)').toArray();
		const names = columns.map((column) => String(column.name));
		if (!names.includes('reserved_seconds')) {
			sql.exec('ALTER TABLE demo_admissions ADD COLUMN reserved_seconds INTEGER NOT NULL DEFAULT 0');
		}
	}

	function assertClient(client: string): void {
		if (!/^[a-zA-Z0-9_-]{1,64}$/.test(client)) throw Error('Invalid internal client');
	}

	function assertClock(now: number): void {
		if (!Number.isSafeInteger(now) || now < 0) throw Error('Invalid server clock');
	}

	function assertReservedSeconds(value: number): void {
		if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid reserved audio seconds');
		if (!audioConfigured && value !== 0) throw Error('Invalid reserved audio seconds');
		if (audioConfigured && value > reservationSeconds) {
			throw Error('Invalid reserved audio seconds');
		}
	}

	function readRows(now: number): AdmissionRow[] {
		const day = Math.floor(now / DAY) * DAY;
		if (extended) {
			const retentionCutoff = now - DAY;
			sql.exec('DELETE FROM demo_admissions WHERE at_ms <= ?', retentionCutoff);
		} else {
			const cutoff = now - WINDOW;
			sql.exec('DELETE FROM demo_admissions WHERE at_ms < ? AND at_ms <= ?', day, cutoff);
		}
		const rawRows = extended
			? sql
					.exec(
						'SELECT client, at_ms, reserved_seconds FROM demo_admissions ORDER BY at_ms ASC, rowid ASC',
					)
					.toArray()
			: sql
					.exec('SELECT client, at_ms FROM demo_admissions ORDER BY at_ms ASC, rowid ASC')
					.toArray();
		return rawRows.map((row) => {
			const client = row.client;
			const at = Number(row.at_ms);
			const reserved = extended ? Number(row.reserved_seconds) : 0;
			if (
				typeof client !== 'string' ||
				!Number.isSafeInteger(at) ||
				at < 0 ||
				!Number.isSafeInteger(reserved) ||
				reserved < 0
			) {
				throw Error('Invalid admission row');
			}
			return { client, at, reserved };
		});
	}

	function evaluateInTransaction(
		client: string,
		now: number,
		reservedSeconds = reservationSeconds,
	): Decision {
		assertClient(client);
		assertClock(now);
		assertReservedSeconds(reservedSeconds);
		const day = Math.floor(now / DAY) * DAY;
		const dayReset = day + DAY;
		const minuteCutoff = now - WINDOW;
		const hourCutoff = now - HOUR;
		const dayCutoff = now - DAY;
		const rows = readRows(now);

		const clientAll = rows.filter((row) => row.client === client);
		const rowsToday = rows.filter((row) => row.at >= day);
		const clientToday = rowsToday.filter((row) => row.client === client);
		const recentRows = rows.filter((row) => row.at > minuteCutoff);
		const recentClient = clientAll.filter((row) => row.at > minuteCutoff);
		const dayRows24h = rows.filter((row) => row.at > dayCutoff);

		const candidates: Partial<Record<AdmissionDenialReason, number>> = {};

		if (rowsToday.length >= site) candidates.site_day = dayReset;
		if (clientToday.length >= daily) candidates.client_day = dayReset;

		if (siteMinute !== undefined && recentRows.length >= siteMinute) {
			const index = recentRows.length - siteMinute;
			candidates.site_minute = recentRows[index].at + WINDOW;
		}
		if (recentClient.length >= minute) {
			const index = recentClient.length - minute;
			candidates.client_minute = recentClient[index].at + WINDOW;
		}
		if (starts24h !== undefined && dayRows24h.length >= starts24h) {
			const index = dayRows24h.length - starts24h;
			candidates.starts_24h = dayRows24h[index].at + DAY;
		}

		if (audioConfigured) {
			const audioDay = rowsToday.reduce((sum, row) => sum + row.reserved, 0);
			if (audioDay + reservedSeconds > (audioDaySeconds as number)) {
				candidates.audio_day = dayReset;
			}

			const audioHourRows = rows.filter((row) => row.at > hourCutoff && row.reserved > 0);
			const hourDeadline = rollingAudioDeadline(
				audioHourRows,
				audioHourSeconds as number,
				reservedSeconds,
				HOUR,
			);
			if (hourDeadline !== null) candidates.audio_hour = hourDeadline;

			const audio24Rows = dayRows24h.filter((row) => row.reserved > 0);
			const day24Deadline = rollingAudioDeadline(
				audio24Rows,
				audio24hSeconds as number,
				reservedSeconds,
				DAY,
			);
			if (day24Deadline !== null) candidates.audio_24h = day24Deadline;
		}

		let selectedReason: AdmissionDenialReason | null = null;
		let selectedDeadline = -1;
		for (const reason of PRIORITY) {
			const deadline = candidates[reason];
			if (deadline === undefined) continue;
			if (deadline > selectedDeadline) {
				selectedReason = reason;
				selectedDeadline = deadline;
			}
		}
		if (selectedReason !== null) {
			return {
				allowed: false,
				reason: selectedReason,
				retryAfter: Math.max(1, Math.ceil((selectedDeadline - now) / 1000)),
			};
		}
		return { allowed: true };
	}

	function rollingAudioDeadline(
		rows: AdmissionRow[],
		capSeconds: number,
		reservedSeconds: number,
		windowMs: number,
	): number | null {
		let remaining = rows.reduce((sum, row) => sum + row.reserved, 0);
		if (!Number.isSafeInteger(remaining)) throw Error('Invalid reserved audio total');
		if (remaining + reservedSeconds <= capSeconds) return null;
		for (const row of rows) {
			remaining -= row.reserved;
			if (remaining + reservedSeconds <= capSeconds) return row.at + windowMs;
		}
		throw Error('Invalid admission audio policy');
	}

	function recordInTransaction(
		client: string,
		now: number,
		reservedSeconds = reservationSeconds,
	): void {
		assertClient(client);
		assertClock(now);
		assertReservedSeconds(reservedSeconds);
		if (extended) {
			sql.exec(
				'INSERT INTO demo_admissions(client, at_ms, reserved_seconds) VALUES(?, ?, ?)',
				client,
				now,
				reservedSeconds,
			);
		} else {
			sql.exec('INSERT INTO demo_admissions(client, at_ms) VALUES(?, ?)', client, now);
		}
	}

	function admitInTransaction(
		client: string,
		now: number,
		reservedSeconds = reservationSeconds,
	): Decision {
		const decision = evaluateInTransaction(client, now, reservedSeconds);
		if (decision.allowed) recordInTransaction(client, now, reservedSeconds);
		return decision;
	}

	return {
		evaluateInTransaction,
		recordInTransaction,
		admitInTransaction,
		admit(client: string, reservedSeconds = reservationSeconds): Decision {
			return store.transactionSync<Decision>(() => {
				const now = clock();
				return admitInTransaction(client, now, reservedSeconds);
			});
		},
	};
}

export function createLimiter(
	store: StoragePort,
	config: Caps = defaults,
	clock: () => number = Date.now,
) {
	const core = createLimiterCore(store, config, clock);
	return function admit(client: string, reservedSeconds?: number): Decision {
		return core.admit(client, reservedSeconds);
	};
}

export function blocked(decision: Extract<Decision, { allowed: false }>): Response {
	return Response.json(
		{ error: decision.reason },
		{
			status: 429,
			headers: {
				'Retry-After': String(decision.retryAfter),
				'Cache-Control': 'no-store',
			},
		},
	);
}
