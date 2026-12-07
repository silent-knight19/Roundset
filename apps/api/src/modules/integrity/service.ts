import { createHash, randomUUID } from 'node:crypto';
import { Types, type ClientSession, type Connection } from 'mongoose';
import {
  IntegrityStatusProjectionSchema,
  InterviewResourceIdSchema,
  SubmitIntegrityObservationRequestSchema,
  type IntegrityStatusProjection,
  type SubmitIntegrityObservationRequest,
} from '@roundset/contracts';
import { HttpError, ServiceUnavailableError } from '../../core/errors.js';
import { initialIntegrityState, warningCounts } from './policy.js';
import { initialNormalizerState, normalizeIntegritySample } from './normalizer.js';
import {
  IntegrityCooldownRecordSchema,
  IntegrityPolicyStateSchema,
  InterviewIntegrityRecordSchema,
  type IntegrityCooldownRecord,
  type InterviewIntegrityRecord,
} from './storageSchemas.js';

const INTEGRITY_COLLECTION = 'interviewIntegrity';
const COOLDOWN_COLLECTION = 'integrityCooldowns';

function unavailable(): never { throw new ServiceUnavailableError('Integrity enforcement unavailable'); }
function conflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Integrity state conflict'); }

function scope(userId: string, interviewId: string) {
  if (typeof userId !== 'string' || !/^[a-f0-9]{24}$/.test(userId) ||
      typeof interviewId !== 'string' || !InterviewResourceIdSchema.safeParse(interviewId).success) {
    conflict();
  }
  return { userId: new Types.ObjectId(userId), interviewId };
}

function withoutMongoId<T extends { _id: Types.ObjectId }>(row: T) {
  const { _id: _mongoId, ...data } = row;
  return data;
}

function sampleDigest(sample: SubmitIntegrityObservationRequest): string {
  return createHash('sha256').update(JSON.stringify(sample)).digest('hex');
}

export function projectIntegrity(
  record: InterviewIntegrityRecord | null,
  cooldownUntil: Date | null,
  now: Date,
): IntegrityStatusProjection {
  if (!record) {
    return IntegrityStatusProjectionSchema.parse({
      status: cooldownUntil && cooldownUntil.getTime() > now.getTime() ? 'TERMINATED' : 'UNAVAILABLE',
      epoch: null,
      nextSequence: 1,
      yellow: 0,
      red: 0,
      recoveryRequired: false,
      recoveryReason: null,
      recoveryDeadlineAt: null,
      cooldownUntil: cooldownUntil ? cooldownUntil.toISOString() : null,
      terminated: false,
      lastDecision: null,
      serverNow: now.toISOString(),
      version: 0,
    });
  }
  const counts = warningCounts(record.policyState);
  const terminated = record.policyState.terminatedAt !== null;
  const recordCooldown = record.policyState.cooldownUntil !== null ? new Date(record.policyState.cooldownUntil) : null;
  const effectiveCooldown = cooldownUntil && recordCooldown
    ? new Date(Math.max(cooldownUntil.getTime(), recordCooldown.getTime()))
    : (cooldownUntil ?? recordCooldown);
  const status = terminated ? 'TERMINATED'
    : record.recoveryRequired ? 'RECOVERY_REQUIRED'
    : 'MONITORING';
  return IntegrityStatusProjectionSchema.parse({
    status,
    epoch: record.epoch,
    nextSequence: record.sequence + 1,
    yellow: counts.yellow,
    red: counts.red,
    recoveryRequired: !terminated && record.recoveryRequired,
    recoveryReason: !terminated ? record.recoveryReason : null,
    recoveryDeadlineAt: !terminated && record.recoveryDeadlineAt ? record.recoveryDeadlineAt.toISOString() : null,
    cooldownUntil: effectiveCooldown ? effectiveCooldown.toISOString() : null,
    terminated,
    lastDecision: record.lastDecision,
    serverNow: now.toISOString(),
    version: record.version,
  });
}

export class IntegrityService {
  private ready = false;

  constructor(private readonly connection: Connection) {}

  private db() {
    if (this.connection.readyState !== 1 || !this.connection.db) unavailable();
    return this.connection.db;
  }

  async initialize(): Promise<void> {
    const db = this.db();
    const existing = await db.listCollections({}, { nameOnly: true }).toArray();
    if (!existing.some(c => c.name === INTEGRITY_COLLECTION)) await db.createCollection(INTEGRITY_COLLECTION);
    if (!existing.some(c => c.name === COOLDOWN_COLLECTION)) await db.createCollection(COOLDOWN_COLLECTION);

    const integrityCol = db.collection(INTEGRITY_COLLECTION);
    await integrityCol.createIndex({ userId: 1, interviewId: 1 }, { unique: true });

    const cooldownCol = db.collection(COOLDOWN_COLLECTION);
    await cooldownCol.createIndex({ userId: 1 }, { unique: true });
    await cooldownCol.createIndex({ userId: 1, cooldownUntil: -1 });

    this.ready = true;
  }

  private txCheck(tx: ClientSession) {
    if (!this.ready || !tx.inTransaction()) unavailable();
  }

  private integrityCol() {
    return this.db().collection<InterviewIntegrityRecord>(INTEGRITY_COLLECTION);
  }

  private cooldownCol() {
    return this.db().collection<IntegrityCooldownRecord>(COOLDOWN_COLLECTION);
  }

  async readRecord(userId: string, interviewId: string, tx: ClientSession): Promise<InterviewIntegrityRecord | null> {
    this.txCheck(tx);
    const raw = await this.integrityCol().findOne(scope(userId, interviewId), { session: tx });
    if (!raw) return null;
    return InterviewIntegrityRecordSchema.parse(withoutMongoId(raw));
  }

  async activeCooldownUntil(userId: string, now: Date, tx: ClientSession): Promise<Date | null> {
    this.txCheck(tx);
    if (typeof userId !== 'string' || !/^[a-f0-9]{24}$/.test(userId)) conflict();
    const raw = await this.cooldownCol().findOne(
      { userId: new Types.ObjectId(userId), cooldownUntil: { $gt: now } },
      { session: tx },
    );
    if (!raw) return null;
    return IntegrityCooldownRecordSchema.parse(withoutMongoId(raw)).cooldownUntil;
  }

  async ensureEpoch(userId: string, interviewId: string, tx: ClientSession): Promise<InterviewIntegrityRecord> {
    this.txCheck(tx);
    const existing = await this.readRecord(userId, interviewId, tx);
    if (existing) return existing;
    const { userId: ownerId } = scope(userId, interviewId);
    const record: InterviewIntegrityRecord = {
      userId: ownerId,
      interviewId,
      epoch: randomUUID(),
      sequence: 0,
      lastDigest: null,
      version: 0,
      policyState: IntegrityPolicyStateSchema.parse(initialIntegrityState()),
      normalizer: initialNormalizerState(),
      recoveryRequired: false,
      recoveryReason: null,
      recoveryDeadlineAt: null,
      lastDecision: null,
      incidents: [],
    };
    await this.integrityCol().insertOne(record, { session: tx });
    return record;
  }

  async getProjection(userId: string, interviewId: string, now: Date, tx: ClientSession): Promise<IntegrityStatusProjection> {
    this.txCheck(tx);
    // MongoDB does not support parallel operations on a transaction session.
    const record = await this.readRecord(userId, interviewId, tx);
    const cooldown = await this.activeCooldownUntil(userId, now, tx);
    return projectIntegrity(record, cooldown, now);
  }

  async isRecoveryRequired(userId: string, interviewId: string, tx: ClientSession): Promise<boolean> {
    const record = await this.readRecord(userId, interviewId, tx);
    return record !== null && record.policyState.terminatedAt === null && record.recoveryRequired;
  }

  async persistCooldown(userId: Types.ObjectId, interviewId: string, cooldownUntil: Date, now: Date, tx: ClientSession): Promise<void> {
    this.txCheck(tx);
    const existing = await this.cooldownCol().findOne({ userId }, { session: tx });
    if (existing) {
      const parsed = IntegrityCooldownRecordSchema.parse(withoutMongoId(existing));
      const nextUntil = new Date(Math.max(parsed.cooldownUntil.getTime(), cooldownUntil.getTime()));
      const res = await this.cooldownCol().updateOne(
        { userId, cooldownUntil: parsed.cooldownUntil },
        { $set: { cooldownUntil: nextUntil, interviewId, updatedAt: now } },
        { session: tx },
      );
      if (res.modifiedCount !== 1 && res.matchedCount !== 1) conflict();
    } else {
      await this.cooldownCol().insertOne({
        userId,
        cooldownUntil,
        interviewId,
        updatedAt: now,
      }, { session: tx });
    }
  }

  async observe(
    userId: string,
    interviewId: string,
    rawSample: SubmitIntegrityObservationRequest,
    now: Date,
    tx: ClientSession,
    onTerminate: (terminatedAt: Date, cooldownUntil: Date, tx: ClientSession) => Promise<void>,
  ): Promise<IntegrityStatusProjection> {
    this.txCheck(tx);
    const sample = SubmitIntegrityObservationRequestSchema.parse(rawSample);
    const digest = sampleDigest(sample);
    const record = await this.readRecord(userId, interviewId, tx);
    if (!record || record.epoch !== sample.epoch) conflict();

    // Idempotent replay for exact same sequence + payload digest
    if (sample.sequence === record.sequence) {
      if (record.lastDigest !== digest) conflict();
      const cooldown = await this.activeCooldownUntil(userId, now, tx);
      return projectIntegrity(record, cooldown, now);
    }

    if (sample.sequence !== record.sequence + 1) conflict();
    if (record.policyState.terminatedAt !== null) {
      const cooldown = await this.activeCooldownUntil(userId, now, tx);
      return projectIntegrity(record, cooldown, now);
    }

    const outcome = normalizeIntegritySample(record.normalizer, record.policyState, sample, now);
    const nextIncidents = [...record.incidents, ...outcome.incidents].slice(-50);
    const nextRecord: InterviewIntegrityRecord = InterviewIntegrityRecordSchema.parse({
      ...record,
      sequence: sample.sequence,
      lastDigest: digest,
      version: record.version + 1,
      policyState: outcome.policyState,
      normalizer: outcome.normalizer,
      recoveryRequired: outcome.recoveryRequired,
      recoveryReason: outcome.recoveryReason,
      recoveryDeadlineAt: outcome.recoveryDeadlineAt,
      lastDecision: outcome.decision,
      incidents: nextIncidents,
    });

    const updateRes = await this.integrityCol().replaceOne(
      { userId: record.userId, interviewId, sequence: record.sequence, version: record.version },
      nextRecord,
      { session: tx },
    );
    if (updateRes.modifiedCount !== 1) conflict();

    let cooldownDate: Date | null = null;
    if (outcome.decision === 'TERMINATE' && outcome.policyState.cooldownUntil !== null) {
      cooldownDate = new Date(outcome.policyState.cooldownUntil);
      await onTerminate(now, cooldownDate, tx);
      await this.persistCooldown(record.userId, interviewId, cooldownDate, now, tx);
    } else {
      cooldownDate = await this.activeCooldownUntil(userId, now, tx);
    }

    return projectIntegrity(nextRecord, cooldownDate, now);
  }
}
