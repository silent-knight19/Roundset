import { z } from 'zod';
import { ResponseMetaSchema } from './common.js';
import { InterviewRoleSchema, InterviewTrackSchema, InterviewTopicSchema } from './interview/enums.js';
import { InterviewRoleTracks, InterviewTrackTopics } from './interview/domain.js';

export const PERSONALIZATION_CANDIDATE_LIMITS = Object.freeze({
  maxCharacters: 12_000, maxUtf8Bytes: 32_000, maxRequestBytes: 64 * 1024,
} as const);
export const PersonalizationSkillSchema = z.enum([
  'REST_API', 'HTTP', 'TYPESCRIPT', 'JAVASCRIPT', 'NODE_JS', 'REACT',
  'CONCURRENCY', 'REDIS', 'CACHING', 'TESTING', 'SQL', 'DATA_MODELING', 'DISTRIBUTED_SYSTEMS',
]);
export type PersonalizationSkill = z.infer<typeof PersonalizationSkillSchema>;
const skills = z.array(PersonalizationSkillSchema).max(PersonalizationSkillSchema.options.length)
  .refine(v => new Set(v).size === v.length, 'Duplicate skill');
const text = z.string().min(1).max(PERSONALIZATION_CANDIDATE_LIMITS.maxCharacters).refine(v =>
  v.trim().length > 0 && new TextEncoder().encode(v).byteLength <= PERSONALIZATION_CANDIDATE_LIMITS.maxUtf8Bytes &&
  !v.includes(String.fromCharCode(0)) && !/[\uD800-\uDFFF]/u.test(v), 'Invalid text');
export const ResumeTextCandidateRequestSchema = z.object({ extractedText: text }).strict();
export const ResumeTextCandidateSchema = z.object({
  schemaVersion: z.literal('ResumeTextCandidate.v1'), detectedSkills: skills,
  reviewRequired: z.literal(true), evidenceType: z.literal('KEYWORD_MENTION_ONLY'),
}).strict();
const roleTrack = { role: InterviewRoleSchema, track: InterviewTrackSchema };
export const JdCandidateRequestSchema = z.object({ ...roleTrack, jobDescription: text,
  reviewedSkills: skills }).strict().refine(v => InterviewRoleTracks[v.role].includes(v.track), 'Invalid role/track');
export const JdCandidateSchema = z.object({
  schemaVersion: z.literal('JdCandidate.v1'), ...roleTrack,
  mentionedSkills: skills, matchingSkills: skills, unconfirmedSkills: skills,
  topics: z.array(z.object({ topic: InterviewTopicSchema, weight: z.number().int().min(1).max(100) }).strict()).min(1).max(5),
  reviewRequired: z.literal(true), method: z.literal('KEYWORD_PRACTICE_SUGGESTION'),
}).strict().superRefine((v, ctx) => {
  const all = new Set(v.mentionedSkills), matched = new Set(v.matchingSkills), unconfirmed = new Set(v.unconfirmedSkills);
  if (!InterviewRoleTracks[v.role].includes(v.track) ||
      matched.size + unconfirmed.size !== all.size ||
      [...matched].some(s => !all.has(s) || unconfirmed.has(s)) ||
      [...unconfirmed].some(s => !all.has(s)) ||
      new Set(v.topics.map(t => t.topic)).size !== v.topics.length ||
      v.topics.some(t => !InterviewTrackTopics[v.track].includes(t.topic)) ||
      v.topics.reduce((n, t) => n + t.weight, 0) !== 100)
    ctx.addIssue({ code: 'custom', message: 'Inconsistent personalization proposal' });
});
export const ResumeTextCandidateResponseSchema = z.object({ data: ResumeTextCandidateSchema, meta: ResponseMetaSchema.strict() }).strict();
export const JdCandidateResponseSchema = z.object({ data: JdCandidateSchema, meta: ResponseMetaSchema.strict() }).strict();
export type JdCandidateRequest = z.infer<typeof JdCandidateRequestSchema>;
