import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Schema, Types, type Connection, type Model } from 'mongoose';
import { HttpError, NotFoundError, ServiceUnavailableError, UnauthorizedError } from '../../core/errors.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { bootstrapAdmin } from '../auth/privacy/operator.js';
import {
  getRegistrationAllowlistModel,
  getSecurityAuditEventModel,
  getSessionModel,
  getUserModel,
} from '../identity/models/index.js';
import type { EntitlementService, SandboxGrantInput } from '../entitlements/service.js';

export interface VipInviteDoc {
  inviteId: string;
  emailNormalized: string;
  kind: 'VIP' | 'REGISTRATION';
  codeDigest: string;
  expiresAt: Date;
  redeemedBy: Types.ObjectId | null;
  redeemedAt: Date | null;
  revokedAt: Date | null;
  createdBy: Types.ObjectId;
  reason: string;
  createdAt: Date;
}

const vipInviteSchema = new Schema<VipInviteDoc>(
  {
    inviteId: { type: String, required: true },
    emailNormalized: { type: String, required: true, lowercase: true, trim: true },
    kind: { type: String, required: true, enum: ['VIP', 'REGISTRATION'] },
    codeDigest: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    redeemedBy: { type: Schema.Types.ObjectId, default: null },
    redeemedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    reason: { type: String, required: true, maxlength: 160 },
    createdAt: { type: Date, required: true },
  },
  { collection: 'vipInvites', strict: 'throw', autoCreate: false, autoIndex: false },
);
vipInviteSchema.index({ inviteId: 1 }, { unique: true });
vipInviteSchema.index({ codeDigest: 1 }, { unique: true });
vipInviteSchema.index({ emailNormalized: 1, kind: 1, createdAt: -1 });

function vipInviteModel(conn: Connection): Model<VipInviteDoc> {
  return (conn.models.VipInvite as Model<VipInviteDoc> | undefined) ?? conn.model<VipInviteDoc>('VipInvite', vipInviteSchema);
}

function hashCode(code: string, hmacSecret: string): string {
  return createHash('sha256').update(hmacSecret + ':' + code.trim()).digest('hex');
}

export class AdminService {
  private readonly invites: Model<VipInviteDoc>;
  private initialized = false;

  constructor(
    private readonly connection: Connection,
    private readonly entitlements: EntitlementService,
    private readonly hmacSecret: string,
    private readonly bootstrapEmail?: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.invites = vipInviteModel(connection);
  }

  async initialize(): Promise<void> {
    if (this.connection.readyState !== 1) throw new ServiceUnavailableError('Admin service unavailable');
    await this.invites.createCollection();
    await this.invites.createIndexes();
    this.initialized = true;
    await this.tryBootstrapAdmin();
  }

  /** Idempotently promotes ADMIN_BOOTSTRAP_EMAIL if verified and no admin exists yet. */
  async tryBootstrapAdmin(): Promise<void> {
    if (!this.bootstrapEmail) return;
    const normalized = this.bootstrapEmail.trim().toLowerCase();
    if (!normalized) return;
    const users = getUserModel(this.connection);
    const hasAdmin = await users.exists({ role: 'ADMIN' }).exec();
    if (hasAdmin) return;
    const candidate = await users
      .findOne({ emailNormalized: normalized, accountStatus: 'ACTIVE', emailVerifiedAt: { $type: 'date' } })
      .lean()
      .exec();
    if (!candidate) return;
    await bootstrapAdmin(this.connection, String(candidate._id), 'INITIAL_ADMIN_BOOTSTRAP').catch(() => {
      // Ignore race if another instance bootstrapped concurrently
    });
  }

  async requireAdmin(claims: AccessTokenPayload): Promise<void> {
    if (!this.initialized) throw new ServiceUnavailableError('Admin service unavailable');
    const now = this.now();
    const userId = new Types.ObjectId(claims.sub);
    const user = await getUserModel(this.connection)
      .findOne({ _id: userId, role: 'ADMIN', accountStatus: 'ACTIVE', sessionEpoch: claims.epoch })
      .lean()
      .exec();
    if (!user) throw new HttpError(403, 'FORBIDDEN', 'Administrator access required');
    const session = await getSessionModel(this.connection)
      .exists({
        userId,
        sessionId: claims.sid,
        status: 'ACTIVE',
        epochAtIssue: claims.epoch,
        idleExpiresAt: { $gt: now },
        absoluteExpiresAt: { $gt: now },
      })
      .exec();
    if (!session) throw new UnauthorizedError();
  }

  async getOverview(claims: AccessTokenPayload) {
    await this.requireAdmin(claims);
    const users = getUserModel(this.connection);
    const db = this.connection.db;
    const [totalUsers, activeUsers, suspendedUsers, adminUsers, interviewsTotal, interviewsCompleted, providerBudgets] =
      await Promise.all([
        users.countDocuments({}).exec(),
        users.countDocuments({ accountStatus: 'ACTIVE' }).exec(),
        users.countDocuments({ accountStatus: 'SUSPENDED' }).exec(),
        users.countDocuments({ role: 'ADMIN' }).exec(),
        db ? db.collection('interviews').countDocuments({}) : 0,
        db ? db.collection('interviews').countDocuments({ status: 'COMPLETED' }) : 0,
        db ? db.collection('providerBudgets').find({}).limit(10).toArray() : [],
      ]);
    return {
      users: { total: totalUsers, active: activeUsers, suspended: suspendedUsers, admins: adminUsers },
      interviews: { total: interviewsTotal, completed: interviewsCompleted },
      providerCapacity: providerBudgets.map((b) => ({
        provider: String(b.provider ?? 'groq'),
        dayKey: String(b.dayKey ?? ''),
        requestsUsed: Number(b.requestsUsed ?? 0),
        tokensUsed: Number(b.tokensUsed ?? 0),
        inFlight: Number(b.inFlight ?? 0),
        exhaustedUntil: b.exhaustedUntil instanceof Date ? b.exhaustedUntil.toISOString() : null,
      })),
    };
  }

  async listUsers(claims: AccessTokenPayload, query?: string, limit = 50) {
    await this.requireAdmin(claims);
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const filter: Record<string, unknown> = {};
    if (query && query.trim()) {
      const escaped = query.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.emailNormalized = { $regex: escaped };
    }
    const rows = await getUserModel(this.connection)
      .find(filter, {
        _id: 1,
        emailNormalized: 1,
        displayName: 1,
        role: 1,
        accountStatus: 1,
        emailVerifiedAt: 1,
        createdAt: 1,
      })
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .lean()
      .exec();
    return rows.map((u) => ({
      id: String(u._id),
      email: u.emailNormalized,
      displayName: u.displayName ?? null,
      role: u.role,
      accountStatus: u.accountStatus,
      emailVerified: Boolean(u.emailVerifiedAt),
      createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : null,
    }));
  }

  async setAccountStatus(
    claims: AccessTokenPayload,
    targetId: string,
    status: 'ACTIVE' | 'SUSPENDED',
    reason: string,
  ) {
    await this.requireAdmin(claims);
    if (!/^[a-f0-9]{24}$/.test(targetId) || targetId === claims.sub) {
      throw new HttpError(400, 'INVALID_INPUT', 'Invalid target user');
    }
    const now = this.now();
    const users = getUserModel(this.connection);
    const target = await users.findOne({ _id: new Types.ObjectId(targetId) }).exec();
    if (!target) throw new NotFoundError('User not found');
    if (target.role === 'ADMIN' && status === 'SUSPENDED') {
      throw new HttpError(409, 'STATE_CONFLICT', 'Cannot suspend an administrator');
    }
    await users
      .updateOne(
        { _id: target._id },
        { $set: { accountStatus: status }, ...(status === 'SUSPENDED' ? { $inc: { sessionEpoch: 1 } } : {}) },
      )
      .exec();
    if (status === 'SUSPENDED') {
      await getSessionModel(this.connection)
        .updateMany({ userId: target._id, status: 'ACTIVE' }, { $set: { status: 'REVOKED', revokedAt: now, revokedReason: 'ADMIN_SUSPENDED' } })
        .exec();
    }
    await getSecurityAuditEventModel(this.connection).create({
      eventId: randomUUID(),
      eventType: status === 'SUSPENDED' ? 'USER_SUSPENDED' : 'USER_REACTIVATED',
      actorId: claims.sub,
      targetId: String(target._id),
      requestId: randomUUID(),
      outcome: 'SUCCESS',
      metadata: { reason: reason.slice(0, 120) },
      at: now,
    });
    return { userId: targetId, accountStatus: status, updatedAt: now.toISOString() };
  }

  async grantEntitlement(
    claims: AccessTokenPayload,
    targetId: string,
    requestId: string,
    reason: string,
    input: SandboxGrantInput,
  ) {
    await this.requireAdmin(claims);
    const receipt = await this.entitlements.grantPlan(targetId, claims.sub, requestId, reason, input);
    await getSecurityAuditEventModel(this.connection).create({
      eventId: randomUUID(),
      eventType: 'ADMIN_ENTITLEMENT_GRANTED',
      actorId: claims.sub,
      targetId: targetId,
      requestId,
      outcome: 'SUCCESS',
      metadata: { plan: input.plan, reason: reason.slice(0, 120) },
      at: this.now(),
    });
    return receipt;
  }

  async revokeEntitlement(claims: AccessTokenPayload, targetId: string, requestId: string, reason: string) {
    await this.requireAdmin(claims);
    const receipt = await this.entitlements.revokePlan(targetId, claims.sub, requestId, reason);
    await getSecurityAuditEventModel(this.connection).create({
      eventId: randomUUID(),
      eventType: 'ADMIN_ENTITLEMENT_REVOKED',
      actorId: claims.sub,
      targetId: targetId,
      requestId,
      outcome: 'SUCCESS',
      metadata: { reason: reason.slice(0, 120) },
      at: this.now(),
    });
    return receipt;
  }

  async adjustQuota(claims: AccessTokenPayload, targetId: string, requestId: string, reason: string, delta: number) {
    await this.requireAdmin(claims);
    const receipt = await this.entitlements.adjustCredits(targetId, claims.sub, requestId, reason, delta);
    await getSecurityAuditEventModel(this.connection).create({
      eventId: randomUUID(),
      eventType: 'ADMIN_QUOTA_ADJUSTED',
      actorId: claims.sub,
      targetId: targetId,
      requestId,
      outcome: 'SUCCESS',
      metadata: { delta, reason: reason.slice(0, 120) },
      at: this.now(),
    });
    return receipt;
  }

  async issueInvite(
    claims: AccessTokenPayload,
    input: { email: string; kind: 'VIP' | 'REGISTRATION'; expiresInDays: number; reason: string },
  ) {
    await this.requireAdmin(claims);
    const emailNormalized = input.email.trim().toLowerCase();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + input.expiresInDays * 86_400_000);
    const inviteId = randomUUID();
    const rawCode = 'RS-' + randomBytes(12).toString('hex').toUpperCase();
    const codeDigest = hashCode(rawCode, this.hmacSecret);

    await this.invites.create({
      inviteId,
      emailNormalized,
      kind: input.kind,
      codeDigest,
      expiresAt,
      redeemedBy: null,
      redeemedAt: null,
      revokedAt: null,
      createdBy: new Types.ObjectId(claims.sub),
      reason: input.reason.slice(0, 160),
      createdAt: now,
    });

    await getRegistrationAllowlistModel(this.connection)
      .updateOne(
        { emailNormalized },
        { $set: { emailNormalized, expiresAt, createdBy: claims.sub } },
        { upsert: true },
      )
      .exec();

    await getSecurityAuditEventModel(this.connection).create({
      eventId: randomUUID(),
      eventType: 'ADMIN_INVITE_ISSUED',
      actorId: claims.sub,
      requestId: inviteId,
      outcome: 'SUCCESS',
      metadata: { inviteId, kind: input.kind },
      at: now,
    });

    return {
      inviteId,
      email: emailNormalized,
      kind: input.kind,
      code: rawCode,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async listInvites(claims: AccessTokenPayload) {
    await this.requireAdmin(claims);
    const rows = await this.invites.find({}).sort({ createdAt: -1 }).limit(100).lean().exec();
    return rows.map((r) => ({
      inviteId: r.inviteId,
      email: r.emailNormalized,
      kind: r.kind,
      expiresAt: r.expiresAt.toISOString(),
      redeemedAt: r.redeemedAt ? r.redeemedAt.toISOString() : null,
      revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  async revokeInvite(claims: AccessTokenPayload, inviteId: string, reason: string) {
    await this.requireAdmin(claims);
    const now = this.now();
    const updated = await this.invites
      .findOneAndUpdate({ inviteId, revokedAt: null, redeemedAt: null }, { $set: { revokedAt: now } }, { returnDocument: 'after' })
      .lean()
      .exec();
    if (!updated) throw new NotFoundError('Active invite not found');
    await getSecurityAuditEventModel(this.connection).create({
      eventId: randomUUID(),
      eventType: 'ADMIN_INVITE_REVOKED',
      actorId: claims.sub,
      requestId: inviteId,
      outcome: 'SUCCESS',
      metadata: { inviteId, reason: reason.slice(0, 120) },
      at: now,
    });
    return { inviteId, revokedAt: now.toISOString() };
  }

  /** Redeems a single-use email-bound VIP invite for the currently authenticated user. */
  async redeemVipInvite(claims: AccessTokenPayload, code: string) {
    if (!this.initialized) throw new ServiceUnavailableError('Admin service unavailable');
    const user = await getUserModel(this.connection)
      .findOne({ _id: new Types.ObjectId(claims.sub), accountStatus: 'ACTIVE', emailVerifiedAt: { $type: 'date' } })
      .lean()
      .exec();
    if (!user?.emailNormalized) throw new UnauthorizedError();
    const now = this.now();
    const codeDigest = hashCode(code, this.hmacSecret);
    const invite = await this.invites
      .findOneAndUpdate(
        {
          codeDigest,
          emailNormalized: user.emailNormalized,
          kind: 'VIP',
          revokedAt: null,
          redeemedAt: null,
          expiresAt: { $gt: now },
        },
        { $set: { redeemedBy: user._id, redeemedAt: now } },
        { returnDocument: 'after' },
      )
      .lean()
      .exec();
    if (!invite) throw new HttpError(403, 'FORBIDDEN', 'Invalid, expired, or mismatched VIP invite code');
    await this.entitlements.grantPlan(
      claims.sub,
      claims.sub,
      invite.inviteId,
      'Redeemed VIP invitation',
      { plan: 'VIP', startsAt: now, endsAt: null },
      { allowSelf: true },
    );
    return { redeemed: true, plan: 'VIP' as const, inviteId: invite.inviteId };
  }

  async listAuditEvents(claims: AccessTokenPayload, limit = 50) {
    await this.requireAdmin(claims);
    const rows = await getSecurityAuditEventModel(this.connection)
      .find({}, { _id: 0, eventId: 1, eventType: 1, actorId: 1, targetId: 1, at: 1, metadata: 1 })
      .sort({ at: -1 })
      .limit(Math.min(Math.max(1, limit), 100))
      .lean()
      .exec();
    return rows.map((r) => ({
      eventId: r.eventId,
      eventType: r.eventType,
      actorId: r.actorId ?? null,
      targetUserId: r.targetId ?? null,
      occurredAt: r.at ? new Date(r.at).toISOString() : null,
      metadata: r.metadata ?? null,
    }));
  }
}
