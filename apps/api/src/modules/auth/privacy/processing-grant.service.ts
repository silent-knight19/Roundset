import { randomUUID } from 'node:crypto';
import mongoose, { Schema, Types, type Connection, type Model } from 'mongoose';
import type {
  PostProcessingConsentRequest,
  ProcessingGrantProjection,
} from '@roundset/contracts';
import { HttpError, ServiceUnavailableError } from '../../../core/errors.js';
import { getSecurityAuditEventModel } from '../../identity/models/index.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../authorizationFence.js';
import type { AccessTokenPayload } from '../session/types.js';
import { runAuthTransaction } from '../transaction.js';

export const AI_PROCESSING_POLICY = Object.freeze({
  policyId: 'roundset-groq-transcript',
  version: '2026-12-11-v1',
});

export const GRANT_TTL_MS = 30_000;

export interface ProcessingCapabilities {
  readonly interview: boolean;
  readonly evaluation: boolean;
  readonly browserSpeechRecognition: boolean;
}

interface IConsentScopeRecord {
  policyId?: string;
  version?: string;
  acceptedAt: Date | null;
  withdrawnAt: Date | null;
  revision: number;
}

export interface IProcessingConsent {
  userId: Types.ObjectId;
  aiProcessing: IConsentScopeRecord;
  browserSpeech: IConsentScopeRecord;
  updatedAt: Date;
}

const ScopeSubSchema = new Schema<IConsentScopeRecord>(
  {
    policyId: { type: String, trim: true },
    version: { type: String, trim: true },
    acceptedAt: { type: Date, default: null },
    withdrawnAt: { type: Date, default: null },
    revision: { type: Number, required: true, default: 0, min: 0 },
  },
  { _id: false, strict: 'throw' },
);

const ProcessingConsentSchema = new Schema<IProcessingConsent>(
  {
    userId: { type: Schema.Types.ObjectId, required: true, unique: true },
    aiProcessing: {
      type: ScopeSubSchema,
      default: () => ({ acceptedAt: null, withdrawnAt: null, revision: 0 }),
    },
    browserSpeech: {
      type: ScopeSubSchema,
      default: () => ({ acceptedAt: null, withdrawnAt: null, revision: 0 }),
    },
    updatedAt: { type: Date, required: true, default: Date.now },
  },
  { collection: 'processingConsents', strict: 'throw' },
);

export function getProcessingConsentModel(conn: Connection = mongoose.connection): Model<IProcessingConsent> {
  return (
    (conn.models.ProcessingConsent as Model<IProcessingConsent>) ||
    conn.model<IProcessingConsent>('ProcessingConsent', ProcessingConsentSchema)
  );
}

function isConsentActive(scope?: IConsentScopeRecord | null): boolean {
  if (!scope?.acceptedAt) return false;
  if (!scope.withdrawnAt) return true;
  return scope.acceptedAt.getTime() > scope.withdrawnAt.getTime();
}

export class ProcessingGrantService {
  private readonly model: Model<IProcessingConsent>;

  constructor(private readonly connection: Connection) {
    this.model = getProcessingConsentModel(connection);
  }

  async initialize(): Promise<void> {
    if (this.connection.readyState !== 1) {
      throw new ServiceUnavailableError('Processing grant storage unavailable');
    }
    await this.model.createIndexes();
  }

  private buildProjection(
    claims: AccessTokenPayload,
    p2Policy: RequiredConsent,
    capabilities: ProcessingCapabilities,
    doc: IProcessingConsent | null,
    now: Date,
  ): ProcessingGrantProjection {
    const aiAccepted = isConsentActive(doc?.aiProcessing);
    const speechAccepted = isConsentActive(doc?.browserSpeech);
    return {
      version: 1,
      userId: claims.sub,
      sessionId: claims.sid,
      serverNow: now.toISOString(),
      validUntil: new Date(now.getTime() + GRANT_TTL_MS).toISOString(),
      policyId: p2Policy.policyId,
      policyVersion: p2Policy.version,
      consent: {
        policyId: p2Policy.policyId,
        policyVersion: p2Policy.version,
        accepted: true,
      },
      availability: {
        interview: Boolean(capabilities.interview && aiAccepted),
        evaluation: Boolean(capabilities.evaluation && aiAccepted),
        browserSpeechRecognition: Boolean(capabilities.browserSpeechRecognition && speechAccepted),
      },
    };
  }

  async getProcessingGrant(
    claims: AccessTokenPayload,
    p2Policy: RequiredConsent,
    capabilities: ProcessingCapabilities,
  ): Promise<ProcessingGrantProjection> {
    return runAuthTransaction(this.connection, async (session) => {
      await fenceAuthorizedMutation(this.connection, claims, session, p2Policy);
      const doc = await this.model.findOne({ userId: new Types.ObjectId(claims.sub) }, null, { session }).exec();
      return this.buildProjection(claims, p2Policy, capabilities, doc, new Date());
    });
  }

  async updateProcessingConsent(
    claims: AccessTokenPayload,
    p2Policy: RequiredConsent,
    capabilities: ProcessingCapabilities,
    input: PostProcessingConsentRequest,
    requestId: string,
  ): Promise<ProcessingGrantProjection> {
    if (input.scope === 'AI_PROCESSING' && input.action === 'ACCEPT') {
      if (
        input.policyId !== AI_PROCESSING_POLICY.policyId ||
        input.policyVersion !== AI_PROCESSING_POLICY.version
      ) {
        throw new HttpError(400, 'CONSENT_REQUIRED', 'Current AI processing policyId and policyVersion are required');
      }
    }

    return runAuthTransaction(this.connection, async (session) => {
      await fenceAuthorizedMutation(this.connection, claims, session, p2Policy);
      const userId = new Types.ObjectId(claims.sub);
      const now = new Date();
      const auditModel = getSecurityAuditEventModel(this.connection);

      if (input.scope === 'AI_PROCESSING') {
        if (input.action === 'ACCEPT') {
          await this.model.updateOne(
            { userId },
            {
              $set: {
                'aiProcessing.policyId': AI_PROCESSING_POLICY.policyId,
                'aiProcessing.version': AI_PROCESSING_POLICY.version,
                'aiProcessing.acceptedAt': now,
                'aiProcessing.withdrawnAt': null,
                updatedAt: now,
              },
              $inc: { 'aiProcessing.revision': 1 },
            },
            { upsert: true, session },
          ).exec();
          await auditModel.create([{
            eventId: randomUUID(),
            eventType: 'CONSENT_ACCEPTED',
            actorId: claims.sub,
            targetId: claims.sub,
            requestId,
            outcome: 'SUCCESS',
            at: now,
            metadata: {
              userId: claims.sub,
              policyId: AI_PROCESSING_POLICY.policyId,
              consentVersion: AI_PROCESSING_POLICY.version,
              consentAt: now,
            },
          }], { session });
        } else {
          await this.model.updateOne(
            { userId },
            {
              $set: { 'aiProcessing.withdrawnAt': now, updatedAt: now },
              $inc: { 'aiProcessing.revision': 1 },
            },
            { upsert: true, session },
          ).exec();
          await auditModel.create([{
            eventId: randomUUID(),
            eventType: 'PROCESSING_CONSENT_WITHDRAWN',
            actorId: claims.sub,
            targetId: claims.sub,
            requestId,
            outcome: 'SUCCESS',
            at: now,
            metadata: { userId: claims.sub, scope: 'AI_PROCESSING' },
          }], { session });
        }
      } else {
        if (input.action === 'ACCEPT') {
          await this.model.updateOne(
            { userId },
            {
              $set: {
                'browserSpeech.acceptedAt': now,
                'browserSpeech.withdrawnAt': null,
                updatedAt: now,
              },
              $inc: { 'browserSpeech.revision': 1 },
            },
            { upsert: true, session },
          ).exec();
          await auditModel.create([{
            eventId: randomUUID(),
            eventType: 'BROWSER_SPEECH_CONSENT_ACCEPTED',
            actorId: claims.sub,
            targetId: claims.sub,
            requestId,
            outcome: 'SUCCESS',
            at: now,
            metadata: { userId: claims.sub, scope: 'BROWSER_SPEECH' },
          }], { session });
        } else {
          await this.model.updateOne(
            { userId },
            {
              $set: { 'browserSpeech.withdrawnAt': now, updatedAt: now },
              $inc: { 'browserSpeech.revision': 1 },
            },
            { upsert: true, session },
          ).exec();
          await auditModel.create([{
            eventId: randomUUID(),
            eventType: 'BROWSER_SPEECH_CONSENT_WITHDRAWN',
            actorId: claims.sub,
            targetId: claims.sub,
            requestId,
            outcome: 'SUCCESS',
            at: now,
            metadata: { userId: claims.sub, scope: 'BROWSER_SPEECH' },
          }], { session });
        }
      }

      const updated = await this.model.findOne({ userId }, null, { session }).exec();
      return this.buildProjection(claims, p2Policy, capabilities, updated, now);
    });
  }
}
