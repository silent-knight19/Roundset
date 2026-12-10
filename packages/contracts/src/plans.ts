import { z } from 'zod';
import { PlanCodeSchema, type PlanCode } from './domain.js';
import { ResponseMetaSchema } from './common.js';

export const PlanDefinitionSchema = z.object({
  code: PlanCodeSchema, name: z.string().min(1), monthlyPriceInr: z.number().int().nonnegative(),
  creditsPerPeriod: z.number().int().positive().nullable(),
  period: z.enum(['INDIA_CALENDAR_MONTH', 'BILLING_PERIOD', 'VIP_GRANT']),
  minDurationMinutes: z.number().int().positive(), maxDurationMinutes: z.number().int().positive(),
  premium: z.boolean(), inviteOnly: z.boolean(),
}).strict();
export type PlanDefinition = z.infer<typeof PlanDefinitionSchema>;

// Product specifications, not active subscriptions or permission to collect money.
export const PLAN_CATALOG: readonly Readonly<PlanDefinition>[] = Object.freeze([
  Object.freeze({ code: 'FREE', name: 'Free', monthlyPriceInr: 0, creditsPerPeriod: 1,
    period: 'INDIA_CALENDAR_MONTH', minDurationMinutes: 15, maxDurationMinutes: 15, premium: false, inviteOnly: false } as const),
  Object.freeze({ code: 'PAID_250', name: 'Starter', monthlyPriceInr: 250, creditsPerPeriod: 10,
    period: 'BILLING_PERIOD', minDurationMinutes: 10, maxDurationMinutes: 60, premium: true, inviteOnly: false } as const),
  Object.freeze({ code: 'PAID_500', name: 'Pro', monthlyPriceInr: 500, creditsPerPeriod: 25,
    period: 'BILLING_PERIOD', minDurationMinutes: 10, maxDurationMinutes: 60, premium: true, inviteOnly: false } as const),
  Object.freeze({ code: 'PAID_1000', name: 'Premium', monthlyPriceInr: 1000, creditsPerPeriod: 50,
    period: 'BILLING_PERIOD', minDurationMinutes: 10, maxDurationMinutes: 60, premium: true, inviteOnly: false } as const),
  Object.freeze({ code: 'VIP', name: 'VIP / Demo', monthlyPriceInr: 0, creditsPerPeriod: null,
    period: 'VIP_GRANT', minDurationMinutes: 10, maxDurationMinutes: 60, premium: true, inviteOnly: true } as const),
]);

export function planDefinition(code: PlanCode): Readonly<PlanDefinition> {
  const plan = PLAN_CATALOG.find(p => p.code === code);
  if (!plan) throw new RangeError('Unknown plan');
  return plan;
}

export const PlansDataSchema = z.object({
  plans: z.array(PlanDefinitionSchema).length(5),
  checkoutEnabled: z.literal(false),
  sandboxOnly: z.literal(true),
  premiumActivationEnabled: z.literal(false),
}).strict().superRefine((value, ctx) => {
  // The public response is the approved static catalog, not arbitrary plan data.
  for (const expected of PLAN_CATALOG) {
    const actual = value.plans.filter(p => p.code === expected.code);
    if (actual.length !== 1 || Object.entries(expected).some(([key, v]) =>
      actual[0]?.[key as keyof PlanDefinition] !== v)) {
      ctx.addIssue({ code: 'custom', message: 'Unexpected plan definition' });
    }
  }
});
export const GetPlansResponseSchema = z.object({ data: PlansDataSchema, meta: ResponseMetaSchema }).strict();
export function publicPlanCatalog() {
  return PlansDataSchema.parse({ plans: PLAN_CATALOG, checkoutEnabled: false, sandboxOnly: true, premiumActivationEnabled: false });
}
