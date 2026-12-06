import { describe, expect, it } from 'vitest';
import { ProviderBudgetConfigSchema } from '../src/modules/ai/budget/ledger.js';
const good = { provider: 'GROQ', accountId: 'fixture-account', policyVersion: 'test-v1',
  limits: { rpm: 4, tpm: 1000, rpd: 10, tpd: 10000, concurrency: 2,
    syntheticRpm: 1, syntheticTpm: 100, syntheticRpd: 2, syntheticTpd: 1000,
    syntheticConcurrency: 1, maxLeaseMs: 10000, maxPermitMs: 1000 } };
describe('AI account budget configuration', () => {
  it('requires explicit positive bounded limits and no credential identity', () => {
    expect(ProviderBudgetConfigSchema.safeParse(good).success).toBe(true);
    expect(ProviderBudgetConfigSchema.safeParse({ ...good, apiKey: 'fixture' }).success).toBe(false);
    expect(ProviderBudgetConfigSchema.safeParse({ ...good, provider: 'CLOUDFLARE' }).success).toBe(false);
    for (const limits of [{ rpm: 0 }, { syntheticRpm: 5 }, { rpd: 10001 }, { maxPermitMs: 20000 },
      { tpm: Infinity }, { concurrency: 1.5 }]) {
      expect(ProviderBudgetConfigSchema.safeParse({ ...good, limits: { ...good.limits, ...limits } }).success).toBe(false);
    }
  });
});
