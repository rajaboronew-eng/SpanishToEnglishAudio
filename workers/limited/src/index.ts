import { DurableObject } from 'cloudflare:workers';
import { createLimiterCore, type Decision } from './limiter';
import {
	createProviderCircuit,
	type ProviderReportInput,
	type ProviderReportResult,
	type ProviderReservationResult,
} from './providerCircuit';
import { LIMITED_ADMISSION_POLICY } from './policy';
import { BUDGET_GUARD_POLICY } from './budgetPolicy';
import { createBudgetGuardCore, type BudgetGuardCore } from './budgetGuard';
import {
	LIVE_AUDIO_ADMISSION_POLICY,
	LIVE_AUDIO_PROVIDER_POLICY,
} from './liveAudioPolicy';
import { createLiveAudioGuard, type LiveAudioGuard } from './liveAudioGuard';

export class LimitedUsageCounter extends DurableObject {
	private readonly limiter: ReturnType<typeof createLimiterCore>;
	private readonly providerCircuit: ReturnType<typeof createProviderCircuit>;
	private budgetGuardCore: BudgetGuardCore | null = null;
	private budgetCircuit: ReturnType<typeof createProviderCircuit> | null = null;
	private liveAudioGuard: LiveAudioGuard | null = null;
	private liveAudioCircuit: ReturnType<typeof createProviderCircuit> | null = null;

	constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
		super(ctx, env);
		this.limiter = createLimiterCore(this.ctx.storage, LIMITED_ADMISSION_POLICY);
		this.providerCircuit = createProviderCircuit(this.ctx.storage, {
			limiter: this.limiter,
		});
	}

	admit(client: string): Decision {
		return this.limiter.admit(client);
	}

	reserveProviderAttempt(client: string): ProviderReservationResult {
		return this.providerCircuit.reserveAttempt(client);
	}

	reportProviderAttempt(report: ProviderReportInput): ProviderReportResult {
		return this.providerCircuit.reportAttempt(report);
	}

	recoverProviderConfiguration(): ProviderReportResult {
		return this.providerCircuit.recoverConfiguration();
	}

	private getBudgetGuardCore(): BudgetGuardCore {
		if (!this.budgetGuardCore) {
			this.budgetGuardCore = createBudgetGuardCore(this.ctx.storage);
		}
		return this.budgetGuardCore;
	}

	private getBudgetCircuit(): ReturnType<typeof createProviderCircuit> {
		if (!this.budgetCircuit) {
			const guard = this.getBudgetGuardCore();
			const limiter = createLimiterCore(this.ctx.storage, BUDGET_GUARD_POLICY);
			this.budgetCircuit = createProviderCircuit(this.ctx.storage, {
				limiter,
				admissionGuard: {
					beforeAdmissionInTransaction: (now, emergencyStop) =>
						guard.prepareInTransaction(now, emergencyStop),
					recordDenial: (reason) => {
						guard.recordDenial(reason);
					},
				},
			});
		}
		return this.budgetCircuit;
	}

	reserveBudgetAttempt(
		client: string,
		options: { emergencyStop?: boolean } = {},
	) {
		return this.getBudgetCircuit().reserveAttempt(client, options);
	}

	recordBudgetDenial(reason: string) {
		return this.getBudgetGuardCore().recordDenial(reason);
	}

	private getLiveAudioGuard(dispatchCap?: number): LiveAudioGuard {
		if (!this.liveAudioGuard) {
			this.liveAudioGuard = createLiveAudioGuard(this.ctx.storage, {
				dispatchCap: dispatchCap ?? 1,
			});
		} else if (dispatchCap !== undefined) {
			this.liveAudioGuard.setDispatchCap(dispatchCap);
		}
		return this.liveAudioGuard;
	}

	private getLiveAudioCircuit(dispatchCap: number): ReturnType<typeof createProviderCircuit> {
		const guard = this.getLiveAudioGuard(dispatchCap);
		if (!this.liveAudioCircuit) {
			const limiter = createLimiterCore(this.ctx.storage, LIVE_AUDIO_ADMISSION_POLICY);
			this.liveAudioCircuit = createProviderCircuit(this.ctx.storage, {
				limiter,
				policy: LIVE_AUDIO_PROVIDER_POLICY,
				admissionGuard: {
					beforeAdmissionInTransaction: (now, emergencyStop) =>
						guard.prepareInTransaction(now, emergencyStop),
					afterAdmissionInTransaction: (now) => {
						guard.afterAdmissionInTransaction(now);
					},
					recordDenial: (reason) => {
						try {
							guard.recordDenial(reason);
						} catch {}
					},
				},
			});
		}
		return this.liveAudioCircuit;
	}

	reserveLiveAudioAttempt(
		client: string,
		options: { emergencyStop?: boolean; reservedSeconds: number; dispatchCap: number },
	): ProviderReservationResult {
		if (!options || typeof options !== 'object') {
			throw Error('Invalid live audio reservation');
		}
		const circuit = this.getLiveAudioCircuit(options.dispatchCap);
		return circuit.reserveAttempt(client, {
			emergencyStop: options.emergencyStop,
			reservedSeconds: options.reservedSeconds,
		});
	}

	reportLiveAudioAttempt(report: ProviderReportInput): ProviderReportResult {
		if (!this.liveAudioCircuit) {
			throw Error('Live audio provider circuit is not initialized');
		}
		return this.liveAudioCircuit.reportAttempt(report);
	}

	recordLiveAudioDenial(reason: string, dispatchCap?: number) {
		return this.getLiveAudioGuard(dispatchCap).recordDenial(reason);
	}

	reportLiveAudioUsage(dispatchCap?: number) {
		const guard = this.getLiveAudioGuard(dispatchCap);
		const circuitStatus = this.liveAudioCircuit
			? this.liveAudioCircuit.status()
			: { applied: false, state: null, generation: null, retryAfter: null };
		return { guard: guard.report(), circuit: circuitStatus };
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
