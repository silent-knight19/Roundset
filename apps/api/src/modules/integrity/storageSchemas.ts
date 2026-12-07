import { Types } from 'mongoose';
import { z } from 'zod';
import {
  IntegrityDecisionSchema,
  IntegrityRecoveryReasonSchema,
  InterviewResourceIdSchema as id,
  InterviewVersionSchema as version,
} from '@roundset/contracts';
import { INTEGRITY_LIMITS } from './policy.js';

const owner = z.instanceof(Types.ObjectId);
const date = z.date();
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const IntegrityPolicyStateSchema = z.object({
  groups: z.array(z.object({ id, severity: z.enum(['YELLOW', 'RED']) }).strict()).max(7),
  noiseSeen: z.boolean(),
  lastDecisionAt: integer,
  terminatedAt: integer.nullable(),
  cooldownUntil: integer.nullable(),
}).strict().refine(
  s => new Set(s.groups.map(g => g.id)).size === s.groups.length &&
    (s.terminatedAt === null ? s.cooldownUntil === null : s.cooldownUntil === s.terminatedAt + INTEGRITY_LIMITS.cooldownMs),
  { message: 'Invalid integrity policy state' },
);

export const IntegrityNormalizerStateSchema = z.object({
  lastSampleAt: date.nullable(),
  fullscreenGroupId: id.nullable(),
  fullscreenStartedAt: date.nullable(),
  fullscreenContinuousMs: integer,
  deviceGroupId: id.nullable(),
  deviceStartedAt: date.nullable(),
  deviceContinuousMs: integer,
  faceGroupId: id.nullable(),
  faceStartedAt: date.nullable(),
  faceContinuousMs: integer,
  multiFaceGroupId: id.nullable(),
  multiFaceStreak: integer,
  noiseGroupId: id.nullable(),
  silenceMs: integer,
}).strict();

export const IntegrityIncidentRecordSchema = z.object({
  sequence: integer,
  kind: z.enum([
    'FULLSCREEN_EXIT', 'TAB_SWITCH', 'DEVICE_MISSING', 'FACE_MISSING',
    'MULTIPLE_FACES', 'BACKGROUND_VOICE', 'CLIPBOARD', 'GAZE',
  ]),
  decision: IntegrityDecisionSchema,
  at: date,
  groupId: id,
}).strict();

export const InterviewIntegrityRecordSchema = z.object({
  userId: owner,
  interviewId: id,
  epoch: id,
  sequence: integer,
  lastDigest: digest.nullable(),
  version,
  policyState: IntegrityPolicyStateSchema,
  normalizer: IntegrityNormalizerStateSchema,
  recoveryRequired: z.boolean(),
  recoveryReason: IntegrityRecoveryReasonSchema.nullable(),
  recoveryDeadlineAt: date.nullable(),
  lastDecision: IntegrityDecisionSchema.nullable(),
  incidents: z.array(IntegrityIncidentRecordSchema).max(50),
}).strict();

export const IntegrityCooldownRecordSchema = z.object({
  userId: owner,
  cooldownUntil: date,
  interviewId: id,
  updatedAt: date,
}).strict();

export type IntegrityPolicyState = z.infer<typeof IntegrityPolicyStateSchema>;
export type IntegrityNormalizerState = z.infer<typeof IntegrityNormalizerStateSchema>;
export type IntegrityIncidentRecord = z.infer<typeof IntegrityIncidentRecordSchema>;
export type InterviewIntegrityRecord = z.infer<typeof InterviewIntegrityRecordSchema>;
export type IntegrityCooldownRecord = z.infer<typeof IntegrityCooldownRecordSchema>;
