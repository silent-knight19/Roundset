import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Schema, Types, type Connection, type Model } from 'mongoose';
import {
  planDefinition,
  SandboxWebhookEventSchema,
  type SandboxBillingTransaction,
  type SandboxCheckoutRequest,
  type SandboxPaidPlan,
} from '@roundset/contracts';
import { HttpError, NotFoundError, ServiceUnavailableError } from '../../core/errors.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import type { EntitlementService } from '../entitlements/service.js';

const SANDBOX_NOTICE = 'Sandbox demo billing only — no real payment charged.' as const;
const BILLING_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

export interface BillingTransactionDoc {
  transactionId: string;
  userId: Types.ObjectId;
  idempotencyDigest: string;
  plan: SandboxPaidPlan;
  amountInr: number;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'REFUNDED';
  provider: 'SANDBOX';
  periodStartsAt: Date | null;
  periodEndsAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BillingWebhookReceiptDoc {
  eventId: string;
  transactionId: string;
  eventType: string;
  receivedAt: Date;
}

const txSchema = new Schema<BillingTransactionDoc>(
  {
    transactionId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    idempotencyDigest: { type: String, required: true },
    plan: { type: String, required: true, enum: ['PAID_250', 'PAID_500', 'PAID_1000'] },
    amountInr: { type: Number, required: true },
    status: { type: String, required: true, enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED'] },
    provider: { type: String, required: true, enum: ['SANDBOX'] },
    periodStartsAt: { type: Date, default: null },
    periodEndsAt: { type: Date, default: null },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { collection: 'billingTransactions', strict: 'throw', autoCreate: false, autoIndex: false },
);
txSchema.index({ transactionId: 1 }, { unique: true });
txSchema.index({ idempotencyDigest: 1 }, { unique: true });
txSchema.index({ userId: 1, createdAt: -1 });

const webhookSchema = new Schema<BillingWebhookReceiptDoc>(
  {
    eventId: { type: String, required: true },
    transactionId: { type: String, required: true },
    eventType: { type: String, required: true },
    receivedAt: { type: Date, required: true },
  },
  { collection: 'billingWebhookEvents', strict: 'throw', autoCreate: false, autoIndex: false },
);
webhookSchema.index({ eventId: 1 }, { unique: true });

function billingModels(conn: Connection) {
  return {
    tx:
      (conn.models.BillingTransaction as Model<BillingTransactionDoc> | undefined) ??
      conn.model<BillingTransactionDoc>('BillingTransaction', txSchema),
    webhooks:
      (conn.models.BillingWebhookReceipt as Model<BillingWebhookReceiptDoc> | undefined) ??
      conn.model<BillingWebhookReceiptDoc>('BillingWebhookReceipt', webhookSchema),
  };
}

function toDto(doc: BillingTransactionDoc): SandboxBillingTransaction {
  return {
    transactionId: doc.transactionId,
    plan: doc.plan,
    amountInr: doc.amountInr,
    status: doc.status,
    provider: 'SANDBOX',
    sandboxNotice: SANDBOX_NOTICE,
    periodStartsAt: doc.periodStartsAt ? doc.periodStartsAt.toISOString() : null,
    periodEndsAt: doc.periodEndsAt ? doc.periodEndsAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
  };
}

export class SandboxBillingService {
  private readonly models: ReturnType<typeof billingModels>;
  private initialized = false;

  constructor(
    private readonly connection: Connection,
    private readonly entitlements: EntitlementService,
    private readonly webhookSecret: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.models = billingModels(connection);
  }

  async initialize(): Promise<void> {
    if (this.connection.readyState !== 1) throw new ServiceUnavailableError('Billing unavailable');
    await this.models.tx.createCollection();
    await this.models.webhooks.createCollection();
    await Promise.all([this.models.tx.createIndexes(), this.models.webhooks.createIndexes()]);
    this.initialized = true;
  }

  private assertInit() {
    if (!this.initialized) throw new ServiceUnavailableError('Billing unavailable');
  }

  async checkout(
    claims: AccessTokenPayload,
    idempotencyKey: string,
    input: SandboxCheckoutRequest,
  ): Promise<{ transaction: SandboxBillingTransaction; activated: boolean }> {
    this.assertInit();
    if (!/^[0-9a-f-]{36}$/i.test(idempotencyKey)) {
      throw new HttpError(400, 'INVALID_INPUT', 'Valid UUID idempotency-key header required');
    }
    const userId = new Types.ObjectId(claims.sub);
    const idempotencyDigest = createHash('sha256')
      .update(JSON.stringify([claims.sub, idempotencyKey]))
      .digest('hex');

    const existing = await this.models.tx.findOne({ idempotencyDigest }).lean().exec();
    if (existing) {
      if (existing.plan !== input.plan) {
        throw new HttpError(409, 'REPLAY_CONFLICT', 'Idempotency key reused with different plan');
      }
      return { transaction: toDto(existing), activated: existing.status === 'SUCCEEDED' };
    }

    const def = planDefinition(input.plan);
    const now = this.now();
    const transactionId = randomUUID();
    const succeeded = input.outcome === 'SUCCEEDED';
    const startsAt = succeeded ? now : null;
    const endsAt = succeeded ? new Date(now.getTime() + BILLING_PERIOD_MS) : null;

    if (succeeded && startsAt && endsAt) {
      await this.entitlements.grantPlan(
        claims.sub,
        claims.sub,
        transactionId,
        `Sandbox ${input.plan} checkout`,
        { plan: input.plan, startsAt, endsAt },
        { allowSelf: true },
      );
    }

    const doc: BillingTransactionDoc = {
      transactionId,
      userId,
      idempotencyDigest,
      plan: input.plan,
      amountInr: def.monthlyPriceInr,
      status: succeeded ? 'SUCCEEDED' : 'FAILED',
      provider: 'SANDBOX',
      periodStartsAt: startsAt,
      periodEndsAt: endsAt,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await this.models.tx.create(doc);
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code?: number }).code : undefined;
      if (code === 11000) {
        const raced = await this.models.tx.findOne({ idempotencyDigest }).lean().exec();
        if (raced) return { transaction: toDto(raced), activated: raced.status === 'SUCCEEDED' };
      }
      throw err;
    }

    return { transaction: toDto(doc), activated: succeeded };
  }

  async processSignedWebhook(rawBody: Buffer, signatureHeader: string | undefined): Promise<{ accepted: boolean; duplicate: boolean }> {
    this.assertInit();
    if (!signatureHeader || !/^sha256=[a-f0-9]{64}$/i.test(signatureHeader)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid webhook signature');
    }
    const expected = 'sha256=' + createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    const a = Buffer.from(signatureHeader.toLowerCase());
    const b = Buffer.from(expected.toLowerCase());
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid webhook signature');
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new HttpError(400, 'INVALID_INPUT', 'Malformed webhook JSON');
    }
    const event = SandboxWebhookEventSchema.safeParse(parsedJson);
    if (!event.success) throw new HttpError(400, 'INVALID_INPUT', 'Invalid webhook payload');
    const eventId = String(event.data.eventId);
    const transactionId = String(event.data.transactionId);

    const seen = await this.models.webhooks.findOne({ eventId: { $eq: eventId } }).lean().exec();
    if (seen) return { accepted: true, duplicate: true };

    const tx = await this.models.tx.findOne({ transactionId: { $eq: transactionId } }).exec();
    if (!tx) throw new NotFoundError('Transaction not found');

    const now = this.now();
    if (event.data.eventType === 'payment.succeeded' && tx.status === 'PENDING') {
      const startsAt = now;
      const endsAt = new Date(now.getTime() + BILLING_PERIOD_MS);
      await this.entitlements.grantPlan(
        String(tx.userId),
        String(tx.userId),
        tx.transactionId,
        `Sandbox webhook ${tx.plan}`,
        { plan: tx.plan, startsAt, endsAt },
        { allowSelf: true },
      );
      tx.status = 'SUCCEEDED';
      tx.periodStartsAt = startsAt;
      tx.periodEndsAt = endsAt;
      tx.updatedAt = now;
      await tx.save();
    } else if (event.data.eventType === 'payment.failed' && tx.status === 'PENDING') {
      tx.status = 'FAILED';
      tx.updatedAt = now;
      await tx.save();
    } else if (event.data.eventType === 'subscription.cancelled' && tx.status === 'SUCCEEDED') {
      await this.entitlements
        .revokePlan(String(tx.userId), String(tx.userId), event.data.eventId, 'Sandbox webhook cancellation')
        .catch(() => {
          // Already revoked
        });
      tx.status = 'CANCELLED';
      tx.updatedAt = now;
      await tx.save();
    }

    await this.models.webhooks.create({
      eventId: event.data.eventId,
      transactionId: event.data.transactionId,
      eventType: event.data.eventType,
      receivedAt: now,
    });
    return { accepted: true, duplicate: false };
  }

  async cancelActive(claims: AccessTokenPayload, idempotencyKey: string, reason: string): Promise<{ cancelled: boolean; recordedAt: string }> {
    this.assertInit();
    if (!/^[0-9a-f-]{36}$/i.test(idempotencyKey)) {
      throw new HttpError(400, 'INVALID_INPUT', 'Valid UUID idempotency-key header required');
    }
    const receipt = await this.entitlements.revokePlan(claims.sub, claims.sub, idempotencyKey, reason);
    await this.models.tx
      .updateMany({ userId: new Types.ObjectId(claims.sub), status: 'SUCCEEDED' }, { $set: { status: 'CANCELLED', updatedAt: this.now() } })
      .exec();
    return { cancelled: true, recordedAt: receipt.createdAt.toISOString() };
  }

  async history(claims: AccessTokenPayload): Promise<SandboxBillingTransaction[]> {
    this.assertInit();
    const rows = await this.models.tx
      .find({ userId: new Types.ObjectId(claims.sub) })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean()
      .exec();
    return rows.map(toDto);
  }
}
