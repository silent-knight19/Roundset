import { z } from 'zod';
import { ResponseMetaSchema } from './common.js';

export const SandboxPaidPlanSchema = z.enum(['PAID_250', 'PAID_500', 'PAID_1000']);
export type SandboxPaidPlan = z.infer<typeof SandboxPaidPlanSchema>;

export const SandboxCheckoutRequestSchema = z
  .object({
    plan: SandboxPaidPlanSchema,
    outcome: z.enum(['SUCCEEDED', 'FAILED']).default('SUCCEEDED'),
  })
  .strict();
export type SandboxCheckoutRequest = z.infer<typeof SandboxCheckoutRequestSchema>;

export const SandboxBillingTransactionSchema = z
  .object({
    transactionId: z.string().uuid(),
    plan: SandboxPaidPlanSchema,
    amountInr: z.number().int().positive(),
    status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED']),
    provider: z.literal('SANDBOX'),
    sandboxNotice: z.literal('Sandbox demo billing only — no real payment charged.'),
    periodStartsAt: z.string().datetime().nullable(),
    periodEndsAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type SandboxBillingTransaction = z.infer<typeof SandboxBillingTransactionSchema>;

export const SandboxCheckoutResponseSchema = z
  .object({
    data: z
      .object({
        transaction: SandboxBillingTransactionSchema,
        activated: z.boolean(),
      })
      .strict(),
    meta: ResponseMetaSchema.strict(),
  })
  .strict();

export const SandboxBillingHistoryResponseSchema = z
  .object({
    data: z
      .object({
        items: z.array(SandboxBillingTransactionSchema),
        sandboxOnly: z.literal(true),
      })
      .strict(),
    meta: ResponseMetaSchema.strict(),
  })
  .strict();

export const SandboxCancelRequestSchema = z
  .object({
    reason: z.string().trim().min(3).max(120).default('User requested sandbox cancellation'),
  })
  .strict();

export const SandboxCancelResponseSchema = z
  .object({
    data: z
      .object({
        cancelled: z.boolean(),
        recordedAt: z.string().datetime(),
      })
      .strict(),
    meta: ResponseMetaSchema.strict(),
  })
  .strict();

export const SandboxWebhookEventSchema = z
  .object({
    eventId: z.string().uuid(),
    eventType: z.enum(['payment.succeeded', 'payment.failed', 'subscription.cancelled']),
    transactionId: z.string().uuid(),
    occurredAt: z.string().datetime(),
  })
  .strict();
export type SandboxWebhookEvent = z.infer<typeof SandboxWebhookEventSchema>;
