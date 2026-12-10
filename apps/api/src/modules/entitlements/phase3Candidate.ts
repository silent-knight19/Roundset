import { createHash } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import { planDefinition, type PlanCode } from '@roundset/contracts';
import { HttpError, ServiceUnavailableError, NotFoundError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { getUserModel } from '../identity/models/index.js';
import { IntegrityService } from '../integrity/service.js';
import { EntitlementService } from './service.js';
import { freePeriod } from './period.js';
import { usageModels, type UsageReceipt, type UsageKind } from './models.js';
import { grantModel, type PlanGrant } from './grants.js';
import { assertQuotaState, quotaAvailable, assertPlanDuration, assertPremiumPlan, MAX_ADJUSTED_CREDITS } from './quotaPolicy.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (): never => { throw new ServiceUnavailableError('Phase 3 entitlement unavailable'); };
const conflict = (): never => { throw new HttpError(409, 'STATE_CONFLICT', 'Entitlement state conflict'); };
const invalid = (): never => { throw new HttpError(400, 'INVALID_INPUT', 'Invalid entitlement operation'); };
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const creditId = (user: string, reservation: string, kind: UsageKind) => hash(['free-credit-v1', user, reservation, kind]);
const adminId = (actor: string, id: string) => hash(['entitlement-admin-v2', actor, id]);
type Period = { plan: PlanCode; key: string; endAt: Date | null };
type CreditKind = 'RESERVE' | 'COMMIT' | 'RELEASE' | 'REFUND';
export type SandboxGrant = { plan: Exclude<PlanCode, 'FREE'>; startsAt: Date; endsAt: Date | null };
const date = (v: unknown): v is Date => v instanceof Date && Number.isFinite(v.getTime());

/** Review candidate only. One ledger authority in the dedicated test database;
 * never mounted in server composition, never available in development/production.
 * Existing Free controller remains frozen until its contracts are amended. */
export class Phase3EntitlementCandidate {
  private ready = false;
  private readonly models: ReturnType<typeof usageModels>;
  private readonly grants: ReturnType<typeof grantModel>;
  private readonly integrity: IntegrityService;
  constructor(private readonly conn: Connection, private readonly now: () => Date = () => new Date()) {
    this.models = usageModels(conn); this.grants = grantModel(conn); this.integrity = new IntegrityService(conn);
  }
  private isolated() {
    if (process.env.NODE_ENV !== 'test' || this.conn.name !== 'roundset_test' || this.conn.readyState !== 1 ||
        !['127.0.0.1', 'localhost'].includes(this.conn.host) || !this.conn.db) fail();
  }
  async initialize(): Promise<void> {
    this.isolated();
    const hello = await this.conn.db!.admin().command({ hello: 1, maxTimeMS: 5000 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary || !Array.isArray(hello.hosts) ||
        hello.hosts.some((v: unknown) => typeof v !== 'string' || !/^(127\.0\.0\.1|localhost):\d+$/.test(v))) fail();
    await new EntitlementService(this.conn).initialize();
    await this.grants.createCollection(); await this.grants.createIndexes();
    const indexes = await this.grants.listIndexes();
    for (const key of [{ userId: 1 }, { grantId: 1 }]) if (!indexes.some(i => i.unique === true &&
      JSON.stringify(i.key) === JSON.stringify(key) && !i.sparse && !i.partialFilterExpression && !i.collation)) fail();
    await this.integrity.initialize();
    this.ready = true;
  }
  private check(tx: ClientSession) {
    this.isolated(); if (!this.ready || !tx.inTransaction()) fail();
  }
  private clock(): Date { const at = this.now(); if (!date(at)) fail(); return at; }
  private validateGrant(row: PlanGrant) {
    if (!['PAID_250', 'PAID_500', 'PAID_1000', 'VIP'].includes(row.plan) || !UUID.test(row.grantId) || !date(row.startsAt) ||
        (row.endsAt !== null && (!date(row.endsAt) || row.endsAt <= row.startsAt)) ||
        (row.plan !== 'VIP' && row.endsAt === null) || (row.revokedAt !== null && !date(row.revokedAt))) fail();
  }
  private async period(userId: Types.ObjectId, now: Date, tx: ClientSession): Promise<Period> {
    const grant = await this.grants.findOne({ userId }, null, { session: tx }).exec();
    if (grant) {
      this.validateGrant(grant);
      if (!grant.revokedAt && grant.startsAt <= now && (!grant.endsAt || grant.endsAt > now)) {
        return { plan: grant.plan, key: (grant.plan === 'VIP' ? 'vip:' : 'paid:') + grant.grantId, endAt: grant.endsAt };
      }
    }
    const free = freePeriod(now);
    return { plan: 'FREE', key: free.key, endAt: free.endAt };
  }
  private async row(userId: Types.ObjectId, period: Period, tx: ClientSession, create: boolean) {
    let row = await this.models.periods.findOne({ userId, periodKey: period.key }, null, { session: tx }).exec();
    if (!row && create) {
      const [inserted] = await this.models.periods.create([{ userId, periodKey: period.key, plan: period.plan,
        limit: planDefinition(period.plan).creditsPerPeriod ?? 0, adjustment: 0, reserved: 0, consumed: 0, reservations: [] }], { session: tx });
      row = inserted ?? null;
    }
    if (row) { assertQuotaState(row); if ((row.plan ?? 'FREE') !== period.plan) conflict(); }
    return row;
  }
  async lookup(claims: AccessTokenPayload) {
    return runAuthTransaction(this.conn, async tx => {
      this.check(tx); await fenceAuthorizedMutation(this.conn, claims, tx, null);
      const userId = new Types.ObjectId(claims.sub), period = await this.period(userId, this.clock(), tx);
      const row = await this.row(userId, period, tx, false);
      return { plan: period.plan, periodKey: period.key, endAt: period.endAt?.toISOString() ?? null,
        limit: period.plan === 'VIP' ? null : (row?.limit ?? planDefinition(period.plan).creditsPerPeriod!) + (row?.adjustment ?? 0),
        reserved: row?.reserved ?? 0, consumed: row?.consumed ?? 0,
        available: row ? quotaAvailable(row) : planDefinition(period.plan).creditsPerPeriod,
        premium: planDefinition(period.plan).premium };
    });
  }
  async requirePremium(claims: AccessTokenPayload, tx: ClientSession): Promise<void> {
    this.check(tx); await fenceAuthorizedMutation(this.conn, claims, tx, null);
    assertPremiumPlan((await this.period(new Types.ObjectId(claims.sub), this.clock(), tx)).plan);
  }
  async reserve(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, duration: number, consent: RequiredConsent) {
    return this.credit(claims, tx, reservationId, 'RESERVE', undefined, consent, duration);
  }
  async consume(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string, consent: RequiredConsent) {
    return this.credit(claims, tx, reservationId, 'COMMIT', periodKey, consent);
  }
  async release(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string) {
    return this.credit(claims, tx, reservationId, 'RELEASE', periodKey, null);
  }
  /** Internal settlement only: no client assertion of a system failure. */
  async refundVerified(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, periodKey: string) {
    return this.credit(claims, tx, reservationId, 'REFUND', periodKey, null);
  }
  private async credit(claims: AccessTokenPayload, tx: ClientSession, reservationId: string, kind: CreditKind,
    original: string | undefined, consent: RequiredConsent | null, duration?: number): Promise<UsageReceipt> {
    this.check(tx); if (!UUID.test(reservationId)) invalid();
    if ((kind === 'RESERVE' || kind === 'COMMIT') && !consent) throw new HttpError(403, 'CONSENT_REQUIRED', 'Current consent required');
    await fenceAuthorizedMutation(this.conn, claims, tx, consent);
    const userId = new Types.ObjectId(claims.sub), now = this.clock();
    const id = creditId(claims.sub, reservationId, kind);
    const previous = await this.models.ledger.findOne({ userId, opId: id }, null, { session: tx }).exec();
    if (previous) {
      if (previous.kind !== kind || (original !== undefined && previous.periodKey !== original) ||
          (kind === 'RESERVE' && (previous.durationMinutes ?? 15) !== duration)) conflict();
      return previous.toObject();
    }
    const active = await this.period(userId, now, tx);
    const key = original ?? active.key;
    if (kind === 'COMMIT' && key !== active.key) throw new HttpError(409, 'RESERVATION_EXPIRED', 'Reservation period expired');
    if (kind === 'RESERVE') {
      assertPlanDuration(active.plan, duration!);
      if (await this.integrity.activeCooldownUntil(claims.sub, now, tx)) throw new HttpError(403, 'INTEGRITY_COOLDOWN_ACTIVE', 'Interview cooldown active');
      if (await this.models.periods.exists({ userId, reserved: 1 }).session(tx).exec()) conflict();
    } else {
      const reserve = await this.models.ledger.findOne({ userId, periodKey: key, opId: creditId(claims.sub, reservationId, 'RESERVE'), kind: 'RESERVE' }, null, { session: tx }).exec();
      if (!reserve) conflict();
    }
    const row = kind === 'RESERVE' ? await this.row(userId, active, tx, true) :
      await this.models.periods.findOne({ userId, periodKey: key }, null, { session: tx }).exec();
    if (!row) conflict();
    const current = row!;
    assertQuotaState(current);
    let reserved = current.reserved, consumed = current.consumed, reservations = [...current.reservations];
    if (kind === 'RESERVE') {
      const available = quotaAvailable(current);
      if (available !== null && available <= 0) throw new HttpError(403, 'QUOTA_EXHAUSTED', 'Interview credit exhausted');
      reserved = 1; reservations = [reservationId];
    } else if (kind === 'REFUND') {
      const committed = await this.models.ledger.findOne({ userId, periodKey: key,
        opId: creditId(claims.sub, reservationId, 'COMMIT'), kind: 'COMMIT' }, null, { session: tx }).exec();
      if (consumed < 1 || !committed || !date(committed.createdAt)) conflict();
      const interview = await this.conn.db!.collection('interviews').findOne({
        userId, interviewId: reservationId, reservationId, periodKey: key, status: 'ABORTED_SYSTEM', slotActive: false,
        startedAt: { $type: 'date' },
      }, { session: tx, projection: { startedAt: 1, publicSequence: 1 } });
      if (!interview || !date(interview.startedAt) || interview.startedAt.getTime() !== committed!.createdAt.getTime() || !Number.isSafeInteger(interview.publicSequence) ||
          !(await this.conn.db!.collection('interviewEvents').findOne({ userId, interviewId: reservationId,
            publicSequence: interview.publicSequence, type: 'ABORTED_SYSTEM', at: { $gte: interview.startedAt, $lte: now } }, { session: tx })) ||
          await this.conn.db!.collection('interviewEvents').findOne({ userId, interviewId: reservationId, type: 'TERMINATED_INTEGRITY' }, { session: tx })) conflict();
      consumed--;
    } else {
      if (reserved !== 1 || reservations[0] !== reservationId) conflict();
      reserved = 0; reservations = [];
      if (kind === 'COMMIT') consumed++;
    }
    assertQuotaState({ ...current.toObject(), reserved, consumed, reservations });
    const changed = await this.models.periods.updateOne({ _id: current._id, userId, periodKey: key,
      reserved: current.reserved, consumed: current.consumed, adjustment: current.adjustment, reservations: current.reservations },
      { $set: { reserved, consumed, reservations } }, { session: tx }).exec();
    if (changed.modifiedCount !== 1) conflict();
    const [receipt] = await this.models.ledger.create([{ userId, periodKey: key, opId: id, kind,
      delta: kind === 'RESERVE' ? 1 : kind === 'COMMIT' ? 0 : -1, reservationId,
      ...(duration === undefined ? {} : { durationMinutes: duration }), createdAt: now }], { session: tx });
    if (!receipt) fail(); return receipt!.toObject();
  }

  private async adminFence(claims: AccessTokenPayload, target: string, tx: ClientSession): Promise<Types.ObjectId> {
    this.check(tx); if (!/^[a-f0-9]{24}$/.test(target) || claims.sub === target) invalid();
    await fenceAuthorizedMutation(this.conn, claims, tx, null);
    const users = getUserModel(this.conn);
    if (!await users.exists({ _id: claims.sub, role: 'ADMIN', accountStatus: 'ACTIVE' }).session(tx).exec()) {
      throw new HttpError(403, 'FORBIDDEN', 'Administrator required');
    }
    const targetUser = await users.findOne({ _id: target, accountStatus: 'ACTIVE', emailVerifiedAt: { $type: 'date' } }, null, { session: tx }).exec();
    if (!targetUser) throw new NotFoundError();
    const changed = await users.updateOne({ _id: targetUser._id, accountStatus: 'ACTIVE', identityVersion: targetUser.identityVersion,
      sessionEpoch: targetUser.sessionEpoch }, { $set: { updatedAt: new Date(Math.max(Date.now(), (targetUser.updatedAt?.getTime() ?? 0) + 1)) } },
      { session: tx, timestamps: false }).exec();
    if (changed.modifiedCount !== 1) conflict();
    return targetUser._id;
  }
  private async admin(claims: AccessTokenPayload, target: string, requestId: string, reason: string,
    kind: 'GRANT' | 'REVOKE' | 'ADJUST', payload: unknown,
    effect: (userId: Types.ObjectId, now: Date, tx: ClientSession) => Promise<{ periodKey: string; delta: number }>) {
    if (!UUID.test(requestId) || typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 120 || Array.from(reason).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) invalid();
    return runAuthTransaction(this.conn, async tx => {
      const userId = await this.adminFence(claims, target, tx), now = this.clock();
      const id = adminId(claims.sub, requestId), requestDigest = hash([kind, target, reason, payload]);
      const prior = await this.models.ledger.findOne({ opId: id }, null, { session: tx }).exec();
      if (prior) {
        if (prior.requestDigest !== requestDigest || prior.kind !== kind || String(prior.userId) !== target) conflict();
        return prior.toObject();
      }
      const result = await effect(userId, now, tx);
      const [receipt] = await this.models.ledger.create([{ userId, ...result, opId: id, kind,
        actorId: new Types.ObjectId(claims.sub), reason, requestDigest, createdAt: now }], { session: tx });
      if (!receipt) fail(); return receipt!.toObject();
    });
  }
  /** Sandbox manual grant, not a subscription payment event. */
  async grant(claims: AccessTokenPayload, target: string, requestId: string, reason: string, input: SandboxGrant) {
    const { plan, startsAt, endsAt } = input;
    if (!['PAID_250', 'PAID_500', 'PAID_1000', 'VIP'].includes(plan) || !date(startsAt) ||
        (endsAt !== null && (!date(endsAt) || endsAt <= startsAt)) ||
        (plan !== 'VIP' && (endsAt === null || endsAt.getTime() - startsAt.getTime() > 31 * 86400000))) invalid();
    return this.admin(claims, target, requestId, reason, 'GRANT', input, async (userId, now, tx) => {
      if (startsAt > now || (endsAt && endsAt <= now)) invalid();
      const previous = await this.grants.findOne({ userId }, null, { session: tx }).exec();
      if (previous) {
        this.validateGrant(previous);
        if (!previous.revokedAt && (!previous.endsAt || previous.endsAt > now)) conflict();
        if (previous.plan !== 'VIP' && previous.endsAt && startsAt < previous.endsAt) conflict();
      }
      if (await this.models.periods.exists({ userId, reserved: 1 }).session(tx).exec()) conflict();
      await this.grants.updateOne({ userId }, { $set: { userId, grantId: requestId, plan, startsAt, endsAt, revokedAt: null } },
        { upsert: true, session: tx, runValidators: true }).exec();
      return { periodKey: (plan === 'VIP' ? 'vip:' : 'paid:') + requestId, delta: 0 };
    });
  }
  async revoke(claims: AccessTokenPayload, target: string, requestId: string, reason: string) {
    return this.admin(claims, target, requestId, reason, 'REVOKE', null, async (userId, now, tx) => {
      const grant = await this.grants.findOne({ userId }, null, { session: tx }).exec();
      if (!grant || grant.revokedAt || (grant.endsAt && grant.endsAt <= now)) conflict();
      const g = grant!; this.validateGrant(g);
      const changed = await this.grants.updateOne({ _id: g._id, revokedAt: null }, { $set: { revokedAt: now } }, { session: tx }).exec();
      if (changed.modifiedCount !== 1) conflict();
      return { periodKey: (g.plan === 'VIP' ? 'vip:' : 'paid:') + g.grantId, delta: 0 };
    });
  }
  async adjust(claims: AccessTokenPayload, target: string, requestId: string, reason: string, delta: number) {
    if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 50) invalid();
    return this.admin(claims, target, requestId, reason, 'ADJUST', delta, async (userId, now, tx) => {
      const period = await this.period(userId, now, tx);
      if (period.plan === 'VIP') conflict();
      const row = (await this.row(userId, period, tx, true))!;
      const adjustment = row.adjustment + delta;
      if (row.limit + adjustment < row.reserved + row.consumed || row.limit + adjustment > MAX_ADJUSTED_CREDITS) conflict();
      assertQuotaState({ ...row.toObject(), adjustment });
      const changed = await this.models.periods.updateOne({ _id: row._id, adjustment: row.adjustment, reserved: row.reserved, consumed: row.consumed },
        { $set: { adjustment } }, { session: tx }).exec();
      if (changed.modifiedCount !== 1) conflict();
      return { periodKey: period.key, delta };
    });
  }
  /** Bounded detection only. Never fabricate missing immutable receipts. */
  async reconcile(claims: AccessTokenPayload, tx: ClientSession, periodKey: string) {
    this.check(tx); await fenceAuthorizedMutation(this.conn, claims, tx, null);
    const userId = new Types.ObjectId(claims.sub);
    const row = await this.models.periods.findOne({ userId, periodKey }, null, { session: tx }).exec();
    if (!row) throw new NotFoundError();
    assertQuotaState(row);
    const ledger = await this.models.ledger.find({ userId, periodKey }, null, { session: tx, maxTimeMS: 5000 }).limit(10001).exec();
    if (ledger.length > 10000) fail();
    const count = (kind: UsageKind) => ledger.filter(x => x.kind === kind).length;
    const adjustment = ledger.filter(x => x.kind === 'ADJUST').reduce((n, x) => n + x.delta, 0);
    const validReceipts = ledger.every(x => {
      if (x.kind === 'ADJUST') return Number.isSafeInteger(x.delta) && x.delta !== 0 && Math.abs(x.delta) <= 50 && !!x.actorId && !!x.reason && !!x.requestDigest;
      if (x.kind === 'GRANT' || x.kind === 'REVOKE') return x.delta === 0 && !!x.actorId && !!x.reason && !!x.requestDigest;
      if (!['RESERVE', 'COMMIT', 'RELEASE', 'REFUND'].includes(x.kind) || x.delta !== (x.kind === 'RESERVE' ? 1 : x.kind === 'COMMIT' ? 0 : -1)) return false;
      return x.reservationId ? UUID.test(x.reservationId) && x.opId === creditId(claims.sub, x.reservationId, x.kind) : row.plan === undefined && x.kind !== 'REFUND';
    });
    const chains = new Map<string, Set<UsageKind>>();
    for (const entry of ledger) {
      if (!entry.reservationId || !['RESERVE', 'COMMIT', 'RELEASE', 'REFUND'].includes(entry.kind)) continue;
      const kinds = chains.get(entry.reservationId) ?? new Set<UsageKind>();
      kinds.add(entry.kind); chains.set(entry.reservationId, kinds);
    }
    const chainValid = row.plan === undefined || [...chains].every(([id, kinds]) =>
      kinds.has('RESERVE') && !(kinds.has('COMMIT') && kinds.has('RELEASE')) &&
      (!kinds.has('REFUND') || kinds.has('COMMIT')) &&
      row.reservations.includes(id) === (!kinds.has('COMMIT') && !kinds.has('RELEASE')));
    const ok = validReceipts && chainValid && count('RESERVE') - count('COMMIT') - count('RELEASE') === row.reserved &&
      count('COMMIT') - count('REFUND') === row.consumed && adjustment === row.adjustment &&
      row.reservations.every(id => ledger.some(x => x.kind === 'RESERVE' && x.opId === creditId(claims.sub, id, 'RESERVE')) &&
        !ledger.some(x => ['COMMIT', 'RELEASE'].includes(x.kind) && x.opId === creditId(claims.sub, id, x.kind)));
    return { ok, scanned: ledger.length };
  }
}
