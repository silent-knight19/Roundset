import { createHash } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { FreeEntitlementDataSchema, InterviewResourceIdSchema, type FreeEntitlementData } from '@roundset/contracts';
import { HttpError, ServiceUnavailableError, UnauthorizedError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { getUserModel, getSessionModel } from '../identity/models/index.js';
import { freePeriod } from './period.js';
import { usageModels, type UsageKind, type UsagePeriod, type UsageReceipt } from './models.js';

function unavailable(): never { throw new ServiceUnavailableError('Entitlement unavailable'); }
function conflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Reservation state conflict'); }
function validPeriod(p: UsagePeriod): void {
  if ((p.plan !== undefined && p.plan !== 'FREE') || p.limit !== 1 || p.adjustment !== 0 || ![0, 1].includes(p.reserved) ||
      ![0, 1].includes(p.consumed) || p.reserved + p.consumed > 1 ||
      !Array.isArray(p.reservations) || p.reservations.length !== p.reserved ||
      p.reservations.some(id => !InterviewResourceIdSchema.safeParse(id).success)) unavailable();
}
function opId(user: string, reservation: string, kind: UsageKind): string {
  return createHash('sha256').update(JSON.stringify(['free-credit-v1', user, reservation, kind])).digest('hex');
}

export class EntitlementService {
  private readonly models: ReturnType<typeof usageModels>;
  private initialized = false;
  constructor(private readonly connection: Connection, private readonly now: () => Date = () => new Date()) {
    this.models = usageModels(connection);
  }

  /** Explicit setup on the isolated database, never implicit index repair in a mutation. */
  async initialize(): Promise<void> {
    if (this.connection.readyState !== 1) unavailable();
    await this.models.periods.createCollection();
    await this.models.ledger.createCollection();
    await this.models.periods.createIndexes();
    await this.models.ledger.createIndexes();
    const [periods, ledger] = await Promise.all([this.models.periods.listIndexes(), this.models.ledger.listIndexes()]);
    const exact = (index: { key?: unknown; unique?: boolean; sparse?: boolean; partialFilterExpression?: unknown; collation?: unknown }, key: object) =>
      index.unique === true && JSON.stringify(index.key) === JSON.stringify(key) &&
      !index.sparse && !index.partialFilterExpression && !index.collation;
    if (!periods.some(i => exact(i, { userId: 1, periodKey: 1 })) ||
        !ledger.some(i => exact(i, { opId: 1 }))) unavailable();
    this.initialized = true;
  }

  /** Read-only lookup; fresh authority and quota projection in one snapshot. */
  async lookup(claims: AccessTokenPayload): Promise<FreeEntitlementData> {
    return runAuthTransaction(this.connection, async tx => {
      const now = this.now();
      if (typeof claims.sub !== 'string' || !/^[a-f0-9]{24}$/.test(claims.sub) ||
          typeof claims.sid !== 'string' || !/^[0-9a-f-]{36}$/i.test(claims.sid) ||
          !Number.isSafeInteger(claims.epoch) || claims.epoch < 1 || !Number.isFinite(claims.exp) ||
          claims.exp <= Math.floor(now.getTime() / 1000)) throw new UnauthorizedError();
      const userId = new Types.ObjectId(claims.sub);
      const user = await getUserModel(this.connection).findOne({ _id: userId, accountStatus: 'ACTIVE',
        sessionEpoch: claims.epoch, emailVerifiedAt: { $type: 'date' } }, null, { session: tx }).exec();
      if (!user?.emailNormalized) throw new UnauthorizedError();
      const active = await getSessionModel(this.connection).exists({ userId, sessionId: claims.sid, status: 'ACTIVE',
        epochAtIssue: claims.epoch, idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } }).session(tx).exec();
      if (!active) throw new UnauthorizedError();
      const period = freePeriod(now);
      const row = await this.models.periods.findOne({ userId, periodKey: period.key }, null, { session: tx }).exec();
      if (row) validPeriod(row);
      const reserved = row?.reserved ?? 0, consumed = row?.consumed ?? 0;
      return FreeEntitlementDataSchema.parse({ plan: 'FREE', periodKey: period.wireKey,
        limit: 1, reserved, consumed, available: 1 - reserved - consumed });
    });
  }

  /**
   * All mutations join a caller-owned transaction; no HTTP route exposes these.
   * Caller must couple reservation/settlement to its interview CAS and abort
   * on any exception. A receipt is an immutable effect, not current playability.
   */
  async reserve(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, consent: RequiredConsent) {
    return this.mutate(claims, tx, reservationId, 'RESERVE', undefined, consent);
  }
  async consume(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string,
    consent: RequiredConsent) {
    // The committed receipt createdAt is the sole business-effective startDecisionAt.
    // Controller must validate its READY/lease guard and use this exact timestamp
    // for Q1 and deadlines in the same transaction; it must abort on a failed guard.
    return this.mutate(claims, tx, reservationId, 'COMMIT', periodKey, consent);
  }
  async release(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string) {
    return this.mutate(claims, tx, reservationId, 'RELEASE', periodKey, null);
  }

  private async mutate(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, kind: UsageKind,
    originalPeriod: string | undefined, consent: RequiredConsent | null): Promise<UsageReceipt> {
    if (!this.initialized || !tx.inTransaction()) unavailable();
    if (typeof reservationId !== 'string' || !InterviewResourceIdSchema.safeParse(reservationId).success) throw new HttpError(400, 'INVALID_INPUT', 'Invalid reservation');
    if (kind !== 'RELEASE' && !consent) throw new HttpError(403, 'FORBIDDEN', 'Current consent required');
    await fenceAuthorizedMutation(this.connection, claims, tx, consent);
    const now = this.now(), current = freePeriod(now);
    const userId = new Types.ObjectId(claims.sub);
    const key = originalPeriod ?? current.key;
    const id = opId(claims.sub, reservationId, kind);
    const prior = await this.models.ledger.findOne({ userId, opId: id }, null, { session: tx }).exec();
    if (prior) {
      if ((kind !== 'RESERVE' && prior.periodKey !== key) || prior.kind !== kind) throw new HttpError(409, 'REPLAY_CONFLICT', 'Reservation replay conflict');
      return prior.toObject();
    }
    if (typeof key !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])@Asia\/Kolkata$/.test(key)) conflict();
    if (kind === 'COMMIT' && key !== current.key) {
      throw new HttpError(409, 'RESERVATION_EXPIRED', 'Reservation period expired');
    }
    if (kind !== 'RESERVE') {
      const reserved = await this.models.ledger.exists({ userId, periodKey: key,
        opId: opId(claims.sub, reservationId, 'RESERVE'), kind: 'RESERVE' }).session(tx).exec();
      if (!reserved) conflict();
    }
    let row = await this.models.periods.findOne({ userId, periodKey: key }, null, { session: tx }).exec();
    if (!row && kind === 'RESERVE') {
      const [created] = await this.models.periods.create([{ userId, periodKey: key, limit: 1, adjustment: 0,
        reserved: 0, consumed: 0, reservations: [] }], { session: tx });
      row = created ?? null;
    }
    if (!row) conflict();
    validPeriod(row);
    if (kind === 'RESERVE' && row.reserved + row.consumed >= 1) {
      throw new HttpError(403, 'QUOTA_EXHAUSTED', 'Monthly interview credit exhausted');
    }
    if (kind !== 'RESERVE' && (row.reserved !== 1 || row.reservations[0] !== reservationId)) conflict();
    const update = await this.models.periods.updateOne({
      _id: row._id, userId, periodKey: key, limit: 1, adjustment: 0,
      reserved: row.reserved, consumed: row.consumed, reservations: row.reservations,
    }, { $set: { reserved: kind === 'RESERVE' ? 1 : 0,
      consumed: kind === 'COMMIT' ? 1 : row.consumed,
      reservations: kind === 'RESERVE' ? [reservationId] : [] } }, { session: tx }).exec();
    if (update.modifiedCount !== 1) conflict();
    const [receipt] = await this.models.ledger.create([{ userId, periodKey: key, opId: id, kind,
      delta: kind === 'RESERVE' ? 1 : kind === 'RELEASE' ? -1 : 0, createdAt: now }], { session: tx });
    if (!receipt) unavailable();
    return receipt.toObject();
  }
}
