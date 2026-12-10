import { z } from 'zod';
import { ResponseMetaSchema } from '../common.js';
import { InterviewResourceIdSchema as id, InterviewPublicSequenceSchema as sequence,
  InterviewUtcTimestampSchema as timestamp } from './domain.js';

// Isolated review candidate: limits are provisional transport/storage bounds,
// not an approved duration, plan, privacy or interview policy change.
export const CODE_CANDIDATE_LIMITS = Object.freeze({ maxCharacters: 12_000, maxUtf8Bytes: 32_000,
  maxRevisionsPerTurn: 60, maxRequestBytes: 64 * 1024, maxResponseBytes: 80 * 1024 } as const);
export const CodeCandidateLanguageSchema = z.enum(['JAVA', 'JAVASCRIPT', 'TYPESCRIPT', 'PYTHON', 'CPP']);
const source = z.string().max(CODE_CANDIDATE_LIMITS.maxCharacters).refine(s =>
  new TextEncoder().encode(s).byteLength <= CODE_CANDIDATE_LIMITS.maxUtf8Bytes &&
  !s.includes(String.fromCharCode(0)) && !/[\uD800-\uDFFF]/u.test(s), 'Invalid source encoding or size');
const revision = z.number().int().min(0).max(CODE_CANDIDATE_LIMITS.maxRevisionsPerTurn);
const binding = { questionId: id, turnId: id, expectedSequence: sequence };
export const ReadCodeCandidateSchema = z.object(binding).strict();
export const ReadCodeCandidateQuerySchema = z.object({ questionId: id, turnId: id,
  expectedSequence: z.string().max(16).regex(/^(0|[1-9]\d*)$/).transform(Number).pipe(sequence),
}).strict();
export const SaveCodeCandidateSchema = z.object({ ...binding, expectedRevision: revision,
  language: CodeCandidateLanguageSchema, source }).strict();
export const CodeCandidateSnapshotSchema = z.object({ schemaVersion: z.literal('CodeSnapshotCandidate.v1'),
  interviewId: id, questionId: id, turnId: id, publicSequence: sequence,
  revision: revision.min(1), language: CodeCandidateLanguageSchema, source, savedAt: timestamp }).strict();
export const ReadCodeCandidateResponseSchema = z.object({ data: CodeCandidateSnapshotSchema.nullable(),
  meta: ResponseMetaSchema.strict() }).strict();
export const SaveCodeCandidateResponseSchema = z.object({ data: CodeCandidateSnapshotSchema,
  meta: ResponseMetaSchema.strict() }).strict();
export type CodeCandidateLanguage = z.infer<typeof CodeCandidateLanguageSchema>;
export type ReadCodeCandidate = z.infer<typeof ReadCodeCandidateSchema>;
export type SaveCodeCandidate = z.infer<typeof SaveCodeCandidateSchema>;
export type CodeCandidateSnapshot = z.infer<typeof CodeCandidateSnapshotSchema>;
