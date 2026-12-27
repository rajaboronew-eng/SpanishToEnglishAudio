export const PROVIDER_CIRCUIT_POLICY = Object.freeze({
	failureThreshold: 3,
	initialCooldownMs: 30_000,
	maxCooldownMs: 300_000,
	providerTimeoutMs: 8_000,
	probeLeaseMs: 15_000,
	retryAfterFallbackSeconds: 30,
	maxAttemptRows: 512,
});

export type ProviderCircuitPolicy = {
	failureThreshold: number;
	initialCooldownMs: number;
	maxCooldownMs: number;
	providerTimeoutMs: number;
	probeLeaseMs: number;
	retryAfterFallbackSeconds: number;
	maxAttemptRows: number;
};
