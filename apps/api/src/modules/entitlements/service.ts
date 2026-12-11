import { createHash } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import {
  FreeEntitlementDataSchema,
  InterviewResourceIdSchema,
  planDefinition,
  type FreeEntitlementData,
  type PlanCode,
} from '@roundset/contracts';
import { HttpError, NotFoundError, ServiceUnavailableError, UnauthorizedError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { getUserModel, getSessionModel } from '../identity/models/index.js';
import { IntegrityService } from '../integrity/service.js';
import { freePeriod } from './period.js';
import { usageModels, type UsageKind, type UsagePeriod, type UsageReceipt } from './models.js';
import { grantModel, type PlanGrant } from './grants.js';
import {
  assertPlanDuration,
  assertPremiumPlan,
  assertQuotaState,
  MAX_ADJUSTED_CREDITS,
  quotaAvailable,
} from './quotaPolicy.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type PeriodInfo = { plan: PlanCode; key: string; wireKey: string; endAt: Date | null };
export type SandboxGrantInput = { plan: Exclude<PlanCode, 'FREE'>; startsAt: Date; endsAt: Date | null };
export interface EntitlementSnapshotV2 {
  plan: PlanCode;
  periodKey: string;
  endAt: string | null;
  limit: number | null;
  reserved: number;
  consumed: number;
  available: number | null;
  premium: boolean;
}

function unavailable(): never {
  throw new ServiceUnavailableError('Entitlement unavailable');
}
function conflict(): never {
  throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Reservation state conflict');
}
function invalid(): never {
  throw new HttpError(400, 'INVALID_INPUT', 'Invalid entitlement operation');
}
const dateValid = (v: unknown): v is Date => v instanceof Date && Number.isFinite(v.getTime());
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

function opId(user: string, reservation: string, kind: UsageKind): string {
  return digest(['free-credit-v1', user, reservation, kind]);
}
function adminOpId(actor: string, id: string): string {
  return digest(['entitlement-admin-v2', actor, id]);
}

function validFreePeriod(p: UsagePeriod): void {
  if (
    (p.plan !== undefined && p.plan !== 'FREE') ||
    p.limit !== 1 ||
    p.adjustment !== 0 ||
    ![0, 1].includes(p.reserved) ||
    ![0, 1].includes(p.consumed) ||
    p.reserved + p.consumed > 1 ||
    !Array.isArray(p.reservations) ||
    p.reservations.length !== p.reserved ||
    p.reservations.some((id) => !InterviewResourceIdSchema.safeParse(id).success)
  ) {
    unavailable();
  }
}

export class EntitlementService {
  private readonly models: ReturnType<typeof usageModels>;
  private readonly grants: ReturnType<typeof grantModel>;
  private readonly integrity: IntegrityService;
  private initialized = false;

  constructor(private readonly connection: Connection, private readonly now: () => Date = () => new Date()) {
    this.models = usageModels(connection);
    this.grants = grantModel(connection);
    this.integrity = new IntegrityService(connection);
  }

  /** Explicit setup on the database, never implicit index repair in a mutation. */
  async initialize(): Promise<void> {
    if (this.connection.readyState !== 1) unavailable();
    await this.models.periods.createCollection();
    await this.models.ledger.createCollection();
    await this.grants.createCollection();
    await Promise.all([
      this.models.periods.createIndexes(),
      this.models.ledger.createIndexes(),
      this.grants.createIndexes(),
    ]);
    const [periods, ledger, grants] = await Promise.all([
      this.models.periods.listIndexes(),
      this.models.ledger.listIndexes(),
      this.grants.listIndexes(),
    ]);
    const exact = (
      index: { key?: unknown; unique?: boolean; sparse?: boolean; partialFilterExpression?: unknown; collation?: unknown },
      key: object,
    ) =>
      index.unique === true &&
      JSON.stringify(index.key) === JSON.stringify(key) &&
      !index.sparse &&
      !index.partialFilterExpression &&
      !index.collation;
    if (
      !periods.some((i) => exact(i, { userId: 1, periodKey: 1 })) ||
      !ledger.some((i) => exact(i, { opId: 1 })) ||
      !grants.some((i) => exact(i, { userId: 1 })) ||
      !grants.some((i) => exact(i, { grantId: 1 }))
    ) {
      unavailable();
    }
    await this.integrity.initialize().catch(() => {
      // IntegrityService initializes its own collections when ready; ignore if already initialized
    });
    this.initialized = true;
  }

  private validateGrantRow(row: PlanGrant): void {
    if (
      !['PAID_250', 'PAID_500', 'PAID_1000', 'VIP'].includes(row.plan) ||
      !UUID_RE.test(row.grantId) ||
      !dateValid(row.startsAt) ||
      (row.endsAt !== null && (!dateValid(row.endsAt) || row.endsAt <= row.startsAt)) ||
      (row.plan !== 'VIP' && row.endsAt === null) ||
      (row.revokedAt !== null && !dateValid(row.revokedAt))
    ) {
      unavailable();
    }
  }

  private async activePeriod(userId: Types.ObjectId, now: Date, tx: ClientSession): Promise<PeriodInfo> {
    const grant = await this.grants.findOne({ userId }, null, { session: tx }).exec();
    if (grant) {
      this.validateGrantRow(grant);
      if (!grant.revokedAt && grant.startsAt <= now && (!grant.endsAt || grant.endsAt > now)) {
        const key = (grant.plan === 'VIP' ? 'vip:' : 'paid:') + grant.grantId;
        return { plan: grant.plan, key, wireKey: key, endAt: grant.endsAt };
      }
    }
    const free = freePeriod(now);
    return { plan: 'FREE', key: free.key, wireKey: free.wireKey, endAt: free.endAt };
  }

  private async verifyClaimsInTx(claims: AccessTokenPayload, now: Date, tx: ClientSession): Promise<Types.ObjectId> {
    if (
      typeof claims.sub !== 'string' ||
      !/^[a-f0-9]{24}$/.test(claims.sub) ||
      typeof claims.sid !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(claims.sid) ||
      !Number.isSafeInteger(claims.epoch) ||
      claims.epoch < 1 ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= Math.floor(now.getTime() / 1000)
    ) {
      throw new UnauthorizedError();
    }
    const userId = new Types.ObjectId(claims.sub);
    const user = await getUserModel(this.connection)
      .findOne({ _id: userId, accountStatus: 'ACTIVE', sessionEpoch: claims.epoch, emailVerifiedAt: { $type: 'date' } }, null, { session: tx })
      .exec();
    if (!user?.emailNormalized) throw new UnauthorizedError();
    const active = await getSessionModel(this.connection)
      .exists({
        userId,
        sessionId: claims.sid,
        status: 'ACTIVE',
        epochAtIssue: claims.epoch,
        idleExpiresAt: { $gt: now },
        absoluteExpiresAt: { $gt: now },
      })
      .session(tx)
      .exec();
    if (!active) throw new UnauthorizedError();
    return userId;
  }

  /** Read-only Free-compatible lookup; preserved for existing /entitlements/me contract. */
  async lookup(claims: AccessTokenPayload): Promise<FreeEntitlementData> {
    return runAuthTransaction(this.connection, async (tx) => {
      const now = this.now();
      const userId = await this.verifyClaimsInTx(claims, now, tx);
      const period = freePeriod(now);
      const row = await this.models.periods.findOne({ userId, periodKey: period.key }, null, { session: tx }).exec();
      if (row) validFreePeriod(row);
      const reserved = row?.reserved ?? 0;
      const consumed = row?.consumed ?? 0;
      return FreeEntitlementDataSchema.parse({
        plan: 'FREE',
        periodKey: period.wireKey,
        limit: 1,
        reserved,
        consumed,
        available: 1 - reserved - consumed,
      });
    });
  }

  /** Full Phase 3 entitlement snapshot across FREE, PAID_250/500/1000, and VIP. */
  async lookupV2(claims: AccessTokenPayload): Promise<EntitlementSnapshotV2> {
    return runAuthTransaction(this.connection, async (tx) => {
      const now = this.now();
      const userId = await this.verifyClaimsInTx(claims, now, tx);
      const period = await this.activePeriod(userId, now, tx);
      const row = await this.models.periods.findOne({ userId, periodKey: period.key }, null, { session: tx }).exec();
      if (row) {
        assertQuotaState(row);
        if ((row.plan ?? 'FREE') !== period.plan) conflict();
      }
      const def = planDefinition(period.plan);
      const reserved = row?.reserved ?? 0;
      const consumed = row?.consumed ?? 0;
      const limit = period.plan === 'VIP' ? null : (row?.limit ?? def.creditsPerPeriod ?? 0) + (row?.adjustment ?? 0);
      const available = row ? quotaAvailable(row) : def.creditsPerPeriod;
      return {
        plan: period.plan,
        periodKey: period.key,
        endAt: period.endAt ? period.endAt.toISOString() : null,
        limit,
        reserved,
        consumed,
        available,
        premium: def.premium,
      };
    });
  }

  /** Checks whether the authenticated user currently holds an active premium (PAID_* or VIP) plan. */
  async requirePremium(claims: AccessTokenPayload, tx: ClientSession): Promise<PlanCode> {
    if (!this.initialized || !tx.inTransaction()) unavailable();
    await fenceAuthorizedMutation(this.connection, claims, tx, null);
    const period = await this.activePeriod(new Types.ObjectId(claims.sub), this.now(), tx);
    assertPremiumPlan(period.plan);
    return period.plan;
  }

  /** Non-transactional helper for read endpoints that need current plan tier. */
  async currentPlan(claims: AccessTokenPayload): Promise<PlanCode> {
    const snap = await this.lookupV2(claims);
    return snap.plan;
  }

  async reserve(
    claims: AccessTokenPayload,
    tx: ClientSession,
    reservationId: string,
    consent: RequiredConsent,
    durationMinutes = 15,
  ): Promise<UsageReceipt> {
    return this.mutate(claims, tx, reservationId, 'RESERVE', undefined, consent, durationMinutes);
  }

  async consume(
    claims: AccessTokenPayload,
    tx: ClientSession,
    reservationId: string,
    periodKey: string,
    consent: RequiredConsent,
  ): Promise<UsageReceipt> {
    return this.mutate(claims, tx, reservationId, 'COMMIT', periodKey, consent);
  }

  async release(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string): Promise<UsageReceipt> {
    return this.mutate(claims, tx, reservationId, 'RELEASE', periodKey, null);
  }

  async refundVerified(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string): Promise<UsageReceipt> {
    return this.mutate(claims, tx, reservationId, 'REFUND', periodKey, null);
  }

  private async mutate(
    claims: AccessTokenPayload,
    tx: ClientSession,
    reservationId: string,
    kind: 'RESERVE' | 'COMMIT' | 'RELEASE' | 'REFUND',
    originalPeriod: string | undefined,
    consent: RequiredConsent | null,
    durationMinutes?: number,
  ): Promise<UsageReceipt> {
    if (!this.initialized || !tx.inTransaction()) unavailable();
    if (typeof reservationId !== 'string' || !InterviewResourceIdSchema.safeParse(reservationId).success) {
      throw new HttpError(400, 'INVALID_INPUT', 'Invalid reservation');
    }
    if ((kind === 'RESERVE' || kind === 'COMMIT') && !consent) {
      throw new HttpError(403, 'FORBIDDEN', 'Current consent required');
    }
    await fenceAuthorizedMutation(this.connection, claims, tx, consent);
    const now = this.now();
    const userId = new Types.ObjectId(claims.sub);
    const id = opId(claims.sub, reservationId, kind);
    const prior = await this.models.ledger.findOne({ userId, opId: id }, null, { session: tx }).exec();
    if (prior) {
      if (
        (kind !== 'RESERVE' && originalPeriod !== undefined && prior.periodKey !== originalPeriod) ||
        prior.kind !== kind
      ) {
        throw new HttpError(409, 'REPLAY_CONFLICT', 'Reservation replay conflict');
      }
      return prior.toObject();
    }

    const active = await this.activePeriod(userId, now, tx);
    const key = originalPeriod ?? active.key;
    if (kind === 'COMMIT' && key !== active.key) {
      throw new HttpError(409, 'RESERVATION_EXPIRED', 'Reservation period expired');
    }
    if (kind === 'RESERVE') {
      assertPlanDuration(active.plan, durationMinutes ?? 15);
      if (await this.models.periods.exists({ userId, reserved: 1 }).session(tx).exec()) {
        conflict();
      }
    } else {
      const reservedReceipt = await this.models.ledger
        .exists({ userId, periodKey: key, opId: opId(claims.sub, reservationId, 'RESERVE'), kind: 'RESERVE' })
        .session(tx)
        .exec();
      if (!reservedReceipt) conflict();
    }

    let row = await this.models.periods.findOne({ userId, periodKey: key }, null, { session: tx }).exec();
    if (!row && kind === 'RESERVE') {
      const baseLimit = planDefinition(active.plan).creditsPerPeriod ?? 0;
      const [created] = await this.models.periods.create(
        [{ userId, periodKey: key, plan: active.plan, limit: baseLimit, adjustment: 0, reserved: 0, consumed: 0, reservations: [] }],
        { session: tx },
      );
      row = created ?? null;
    }
    if (!row) conflict();
    assertQuotaState(row);
    if (kind === 'RESERVE' && (row.plan ?? 'FREE') !== active.plan) conflict();

    let nextReserved = row.reserved;
    let nextConsumed = row.consumed;
    let nextReservations = [...row.reservations];

    if (kind === 'RESERVE') {
      const available = quotaAvailable(row);
      if (available !== null && available <= 0) {
        throw new HttpError(403, 'QUOTA_EXHAUSTED', 'Monthly interview credit exhausted');
      }
      nextReserved = 1;
      nextReservations = [reservationId];
    } else if (kind === 'REFUND') {
      const committed = await this.models.ledger
        .findOne({ userId, periodKey: key, opId: opId(claims.sub, reservationId, 'COMMIT'), kind: 'COMMIT' }, null, { session: tx })
        .exec();
      if (row.consumed < 1 || !committed || !dateValid(committed.createdAt)) conflict();
      nextConsumed = row.consumed - 1;
    } else {
      if (row.reserved !== 1 || row.reservations[0] !== reservationId) conflict();
      nextReserved = 0;
      nextReservations = [];
      if (kind === 'COMMIT') nextConsumed = row.consumed + 1;
    }

    assertQuotaState({ ...row.toObject(), reserved: nextReserved, consumed: nextConsumed, reservations: nextReservations });
    const update = await this.models.periods
      .updateOne(
        {
          _id: row._id,
          userId,
          periodKey: key,
          reserved: row.reserved,
          consumed: row.consumed,
          adjustment: row.adjustment,
          reservations: row.reservations,
        },
        { $set: { reserved: nextReserved, consumed: nextConsumed, reservations: nextReservations } },
        { session: tx },
      )
      .exec();
    if (update.modifiedCount !== 1) conflict();

    const [receipt] = await this.models.ledger
      .create(
        [
          {
            userId,
            periodKey: key,
            opId: id,
            kind,
            delta: kind === 'RESERVE' ? 1 : kind === 'COMMIT' ? 0 : -1,
            reservationId,
            ...(durationMinutes === undefined ? {} : { durationMinutes }),
            createdAt: now,
          },
        ],
        { session: tx },
      );
    if (!receipt) unavailable();
    return receipt.toObject();
  }

  /** Grants a paid or VIP plan (used by both Admin and Sandbox Billing). */
  async grantPlan(
    targetUserId: string,
    actorId: string,
    requestId: string,
    reason: string,
    input: SandboxGrantInput,
    options?: { allowSelf?: boolean },
  ): Promise<UsageReceipt> {
    if (!this.initialized) unavailable();
    if (!UUID_RE.test(requestId) || !/^[a-f0-9]{24}$/.test(targetUserId) || !/^[a-f0-9]{24}$/.test(actorId)) invalid();
    if (!options?.allowSelf && actorId === targetUserId) invalid();
    const { plan, startsAt, endsAt } = input;
    if (
      !['PAID_250', 'PAID_500', 'PAID_1000', 'VIP'].includes(plan) ||
      !dateValid(startsAt) ||
      (endsAt !== null && (!dateValid(endsAt) || endsAt <= startsAt)) ||
      (plan !== 'VIP' && (endsAt === null || endsAt.getTime() - startsAt.getTime() > 31 * 86400000))
    ) {
      invalid();
    }

    return runAuthTransaction(this.connection, async (tx) => {
      const now = this.now();
      const userId = new Types.ObjectId(targetUserId);
      const id = adminOpId(actorId, requestId);
      const requestDigest = digest(['GRANT', targetUserId, reason, input]);
      const prior = await this.models.ledger.findOne({ opId: id }, null, { session: tx }).exec();
      if (prior) {
        if (prior.requestDigest !== requestDigest || prior.kind !== 'GRANT' || String(prior.userId) !== targetUserId) conflict();
        return prior.toObject();
      }
      const user = await getUserModel(this.connection)
        .findOne({ _id: userId, accountStatus: 'ACTIVE', emailVerifiedAt: { $type: 'date' } }, null, { session: tx })
        .exec();
      if (!user) throw new NotFoundError('User not found');
      if (await this.models.periods.exists({ userId, reserved: 1 }).session(tx).exec()) conflict();

      await this.grants
        .updateOne(
          { userId },
          { $set: { userId, grantId: requestId, plan, startsAt, endsAt, revokedAt: null } },
          { upsert: true, session: tx, runValidators: true },
        )
        .exec();

      const periodKey = (plan === 'VIP' ? 'vip:' : 'paid:') + requestId;
      const [receipt] = await this.models.ledger.create(
        [
          {
            userId,
            periodKey,
            opId: id,
            kind: 'GRANT',
            delta: 0,
            actorId: new Types.ObjectId(actorId),
            reason: reason.slice(0, 120),
            requestDigest,
            createdAt: now,
          },
        ],
        { session: tx },
      );
      if (!receipt) unavailable();
      return receipt.toObject();
    });
  }

  /** Revokes an active Paid or VIP grant (used by Admin and Sandbox Billing cancellation). */
  async revokePlan(targetUserId: string, actorId: string, requestId: string, reason: string): Promise<UsageReceipt> {
    if (!this.initialized) unavailable();
    if (!UUID_RE.test(requestId) || !/^[a-f0-9]{24}$/.test(targetUserId) || !/^[a-f0-9]{24}$/.test(actorId)) invalid();
    return runAuthTransaction(this.connection, async (tx) => {
      const now = this.now();
      const userId = new Types.ObjectId(targetUserId);
      const id = adminOpId(actorId, requestId);
      const requestDigest = digest(['REVOKE', targetUserId, reason]);
      const prior = await this.models.ledger.findOne({ opId: id }, null, { session: tx }).exec();
      if (prior) {
        if (prior.requestDigest !== requestDigest || prior.kind !== 'REVOKE' || String(prior.userId) !== targetUserId) conflict();
        return prior.toObject();
      }
      const grant = await this.grants.findOne({ userId }, null, { session: tx }).exec();
      if (!grant || grant.revokedAt || (grant.endsAt && grant.endsAt <= now)) conflict();
      this.validateGrantRow(grant);
      const changed = await this.grants
        .updateOne({ _id: grant._id, revokedAt: null }, { $set: { revokedAt: now } }, { session: tx })
        .exec();
      if (changed.modifiedCount !== 1) conflict();
      const periodKey = (grant.plan === 'VIP' ? 'vip:' : 'paid:') + grant.grantId;
      const [receipt] = await this.models.ledger.create(
        [
          {
            userId,
            periodKey,
            opId: id,
            kind: 'REVOKE',
            delta: 0,
            actorId: new Types.ObjectId(actorId),
            reason: reason.slice(0, 120),
            requestDigest,
            createdAt: now,
          },
        ],
        { session: tx },
      );
      if (!receipt) unavailable();
      return receipt.toObject();
    });
  }

  /** Adjusts quota credits for a user's current period (Admin only). */
  async adjustCredits(targetUserId: string, actorId: string, requestId: string, reason: string, delta: number): Promise<UsageReceipt> {
    if (!this.initialized) unavailable();
    if (!UUID_RE.test(requestId) || !Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 50) invalid();
    return runAuthTransaction(this.connection, async (tx) => {
      const now = this.now();
      const userId = new Types.ObjectId(targetUserId);
      const id = adminOpId(actorId, requestId);
      const requestDigest = digest(['ADJUST', targetUserId, reason, delta]);
      const prior = await this.models.ledger.findOne({ opId: id }, null, { session: tx }).exec();
      if (prior) {
        if (prior.requestDigest !== requestDigest || prior.kind !== 'ADJUST' || String(prior.userId) !== targetUserId) conflict();
        return prior.toObject();
      }
      const period = await this.activePeriod(userId, now, tx);
      if (period.plan === 'VIP') conflict();
      let row = await this.models.periods.findOne({ userId, periodKey: period.key }, null, { session: tx }).exec();
      if (!row) {
        const [created] = await this.models.periods.create(
          [
            {
              userId,
              periodKey: period.key,
              plan: period.plan,
              limit: planDefinition(period.plan).creditsPerPeriod ?? 0,
              adjustment: 0,
              reserved: 0,
              consumed: 0,
              reservations: [],
            },
          ],
          { session: tx },
        );
        row = created ?? null;
      }
      if (!row) unavailable();
      const adjustment = row.adjustment + delta;
      if (row.limit + adjustment < row.reserved + row.consumed || row.limit + adjustment > MAX_ADJUSTED_CREDITS) conflict();
      assertQuotaState({ ...row.toObject(), adjustment });
      const changed = await this.models.periods
        .updateOne(
          { _id: row._id, adjustment: row.adjustment, reserved: row.reserved, consumed: row.consumed },
          { $set: { adjustment } },
          { session: tx },
        )
        .exec();
      if (changed.modifiedCount !== 1) conflict();
      const [receipt] = await this.models.ledger.create(
        [
          {
            userId,
            periodKey: period.key,
            opId: id,
            kind: 'ADJUST',
            delta,
            actorId: new Types.ObjectId(actorId),
            reason: reason.slice(0, 120),
            requestDigest,
            createdAt: now,
          },
        ],
        { session: tx },
      );
      if (!receipt) unavailable();
      return receipt.toObject();
    });
  }
}
