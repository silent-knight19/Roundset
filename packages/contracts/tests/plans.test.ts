import { describe, it, expect } from 'vitest';
import { PLAN_CATALOG, planDefinition, publicPlanCatalog, PlansDataSchema } from '../src/index.js';

describe('P3 approved catalog', () => {
  it('keeps the exact approved price, duration and credit policies', () => {
    expect(PLAN_CATALOG.map(p => [p.code, p.monthlyPriceInr, p.creditsPerPeriod])).toEqual([
      ['FREE', 0, 1], ['PAID_250', 250, 10], ['PAID_500', 500, 25], ['PAID_1000', 1000, 50], ['VIP', 0, null],
    ]);
    expect(planDefinition('FREE')).toMatchObject({ premium: false, minDurationMinutes: 15, maxDurationMinutes: 15 });
    expect(PLAN_CATALOG.filter(p => p.premium).every(p => p.minDurationMinutes === 10 && p.maxDurationMinutes === 60)).toBe(true);
    expect(planDefinition('VIP').inviteOnly).toBe(true);
    expect(Object.isFrozen(PLAN_CATALOG)).toBe(true);
    expect(PLAN_CATALOG.every(Object.isFrozen)).toBe(true);
  });
  it('rejects forged plan values, missing plans and checkout activation', () => {
    const base = publicPlanCatalog();
    expect(PlansDataSchema.safeParse({ ...base, checkoutEnabled: true }).success).toBe(false);
    expect(PlansDataSchema.safeParse({ ...base, plans: base.plans.slice(1) }).success).toBe(false);
    expect(PlansDataSchema.safeParse({ ...base, plans: base.plans.map(p => p.code === 'FREE' ? { ...p, premium: true } : p) }).success).toBe(false);
  });
});
