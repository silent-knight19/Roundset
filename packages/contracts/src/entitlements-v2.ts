import { z } from 'zod';
import { PlanCodeSchema } from './domain.js';
import { planDefinition } from './plans.js';
import { ResponseMetaSchema } from './common.js';

const periodKey = z.string().min(1).max(80);
export const EntitlementV2DataSchema = z.object({
  plan: PlanCodeSchema, periodKey, endAt: z.string().datetime().nullable(),
  limit: z.number().int().min(0).max(100).nullable(), reserved: z.number().int().min(0).max(1),
  consumed: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  available: z.number().int().min(0).max(100).nullable(), premium: z.boolean(),
  candidateOnly: z.literal(true),
}).strict().superRefine((p, ctx) => {
  const invalid = () => ctx.addIssue({ code: 'custom', message: 'Invalid entitlement projection' });
  if (p.premium !== planDefinition(p.plan).premium) invalid();
  if (p.plan === 'VIP') {
    if (p.limit !== null || p.available !== null || !/^vip:[0-9a-f-]{36}$/i.test(p.periodKey)) invalid();
  } else if (p.endAt === null || p.limit === null || p.available === null ||
      p.consumed + p.reserved + p.available !== p.limit ||
      (p.plan === 'FREE' ? !/^\d{4}-(0[1-9]|1[0-2])@Asia\/Kolkata$/.test(p.periodKey) : !/^paid:[0-9a-f-]{36}$/i.test(p.periodKey))) invalid();
});
export const GetEntitlementV2ResponseSchema = z.object({ data: EntitlementV2DataSchema, meta: ResponseMetaSchema }).strict();
export const AdminEntitlementTargetSchema = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }).strict();
export const EntitlementAdminKeySchema = z.string().uuid();
const reason = z.string().min(5).max(120).refine(s => s.trim().length >= 5 &&
  !Array.from(s).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127));
export const AdminSandboxGrantSchema = z.object({
  plan: z.enum(['PAID_250', 'PAID_500', 'PAID_1000', 'VIP']),
  startsAt: z.string().datetime(), endsAt: z.string().datetime().nullable(), reason,
}).strict().refine(v => (v.plan === 'VIP' || v.endsAt !== null) &&
  (v.endsAt === null || Date.parse(v.endsAt) > Date.parse(v.startsAt)));
export const AdminQuotaAdjustmentSchema = z.object({ delta: z.number().int().min(-50).max(50).refine(v => v !== 0), reason }).strict();
export const AdminEntitlementRevokeSchema = z.object({ reason }).strict();
export const AdminEntitlementReceiptResponseSchema = z.object({
  data: z.object({ operationId: EntitlementAdminKeySchema, effect: z.enum(['GRANT', 'ADJUST', 'REVOKE']),
    periodKey, delta: z.number().int().min(-50).max(50), recordedAt: z.string().datetime(), candidateOnly: z.literal(true),
  }).strict(),
  meta: ResponseMetaSchema,
}).strict();
