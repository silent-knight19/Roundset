import { z } from 'zod';
import { ResponseMetaSchema } from '../common.js';
import {
  CandidateInterviewSnapshotSchema,
  InterviewResourceIdSchema,
  InterviewUtcTimestampSchema,
  InterviewVersionSchema,
} from './domain.js';

export const IntegrityDeviceStateSchema = z.enum(['LIVE', 'MUTED', 'ENDED', 'DENIED', 'UNAVAILABLE']);
export const IntegrityMicrophoneStateSchema = z.enum(['LIVE', 'MUTED', 'ENDED', 'DENIED', 'UNAVAILABLE', 'VOICE_OWNED']);
export const IntegrityFaceStateSchema = z.enum(['ONE_FACE', 'NO_FACE', 'MULTIPLE_FACES', 'UNAVAILABLE', 'NO_NEW_FRAME']);
export const IntegrityNoiseStateSchema = z.enum(['NONE', 'TRANSIENT', 'PERSISTENT']);
export const IntegrityRecoveryReasonSchema = z.enum(['DEVICE_MISSING', 'FULLSCREEN_EXIT', 'FACE_MISSING']);
export const IntegrityDecisionSchema = z.enum(['NONE', 'REVIEW_ONLY', 'YELLOW', 'RED', 'TERMINATE']);
export const IntegrityStatusSchema = z.enum(['MONITORING', 'RECOVERY_REQUIRED', 'TERMINATED', 'UNAVAILABLE']);

export const SubmitIntegrityObservationRequestSchema = z.object({
  epoch: InterviewResourceIdSchema,
  sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  clientDeltaMs: z.number().int().min(0).max(60_000),
  fullscreen: z.boolean(),
  tabVisible: z.boolean(),
  cameraState: IntegrityDeviceStateSchema,
  microphoneState: IntegrityMicrophoneStateSchema,
  faceState: IntegrityFaceStateSchema,
  gazeAway: z.boolean(),
  backgroundNoise: IntegrityNoiseStateSchema,
  clipboardObserved: z.boolean(),
}).strict();

export const IntegrityStatusProjectionSchema = z.object({
  status: IntegrityStatusSchema,
  epoch: InterviewResourceIdSchema.nullable(),
  nextSequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  yellow: z.number().int().min(0).max(5),
  red: z.number().int().min(0).max(2),
  recoveryRequired: z.boolean(),
  recoveryReason: IntegrityRecoveryReasonSchema.nullable(),
  recoveryDeadlineAt: InterviewUtcTimestampSchema.nullable(),
  cooldownUntil: InterviewUtcTimestampSchema.nullable(),
  terminated: z.boolean(),
  lastDecision: IntegrityDecisionSchema.nullable(),
  serverNow: InterviewUtcTimestampSchema,
  version: InterviewVersionSchema,
}).strict();

export const GetIntegrityStatusResponseDataSchema = z.object({
  integrity: IntegrityStatusProjectionSchema,
}).strict();

export const SubmitIntegrityObservationResponseDataSchema = z.object({
  integrity: IntegrityStatusProjectionSchema,
  interview: CandidateInterviewSnapshotSchema,
}).strict();

export const GetIntegrityStatusResponseSchema = z.object({
  data: GetIntegrityStatusResponseDataSchema,
  meta: ResponseMetaSchema.strict(),
}).strict();

export const SubmitIntegrityObservationResponseSchema = z.object({
  data: SubmitIntegrityObservationResponseDataSchema,
  meta: ResponseMetaSchema.strict(),
}).strict();

export type IntegrityDeviceState = z.infer<typeof IntegrityDeviceStateSchema>;
export type IntegrityMicrophoneState = z.infer<typeof IntegrityMicrophoneStateSchema>;
export type IntegrityFaceState = z.infer<typeof IntegrityFaceStateSchema>;
export type IntegrityNoiseState = z.infer<typeof IntegrityNoiseStateSchema>;
export type IntegrityRecoveryReason = z.infer<typeof IntegrityRecoveryReasonSchema>;
export type IntegrityDecision = z.infer<typeof IntegrityDecisionSchema>;
export type IntegrityStatus = z.infer<typeof IntegrityStatusSchema>;
export type SubmitIntegrityObservationRequest = z.infer<typeof SubmitIntegrityObservationRequestSchema>;
export type IntegrityStatusProjection = z.infer<typeof IntegrityStatusProjectionSchema>;
export type GetIntegrityStatusResponse = z.infer<typeof GetIntegrityStatusResponseSchema>;
export type SubmitIntegrityObservationResponse = z.infer<typeof SubmitIntegrityObservationResponseSchema>;
