import { z } from 'zod';
import { RequestIdSchema, ResponseMetaSchema } from './common.js';
import { InterviewRoleSchema, InterviewTrackSchema, InterviewTopicSchema } from './interview/enums.js';
import { InterviewRoleTracks, InterviewTrackTopics, INTERVIEW_MVP_POLICY } from './interview/domain.js';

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

export const RepositoryCandidatePaths = ['README.md', 'package.json', 'tsconfig.json', 'src/index.ts', 'src/index.js'] as const;
export const REPOSITORY_CANDIDATE_LIMITS = Object.freeze({
  maxFileBytes: 12_000, maxResponseBytes: 32_000, maxCalls: 7, deadlineMs: 8_000,
} as const);
const repoIdentity = {
  owner: z.string().min(1).max(39).regex(/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/),
  repository: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_.-]+$/).refine(v => v !== '.' && v !== '..'),
};
export const RepositoryCandidateRequestSchema = z.object(repoIdentity).strict();
export const RepositoryCandidateSchema = z.object({
  schemaVersion: z.literal('RepositoryCandidate.v1'), ...repoIdentity,
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  files: z.array(z.object({ path: z.enum(RepositoryCandidatePaths), detectedSkills: skills }).strict()).max(RepositoryCandidatePaths.length),
  detectedSkills: skills, method: z.literal('BOUNDED_PUBLIC_TEXT_MENTIONS'),
  reviewRequired: z.literal(true), execution: z.literal('NOT_EXECUTED'),
}).strict().superRefine((v, ctx) => {
  const union = new Set(v.files.flatMap(f => f.detectedSkills));
  if (new Set(v.files.map(f => f.path)).size !== v.files.length || union.size !== v.detectedSkills.length ||
      v.detectedSkills.some(s => !union.has(s)))
    ctx.addIssue({ code: 'custom', message: 'Inconsistent repository summary' });
});
export const RepositoryCandidateResponseSchema = z.object({ data: RepositoryCandidateSchema, meta: ResponseMetaSchema.strict() }).strict();
export const PersonalizationCandidateErrorSchema = z.object({ error: z.object({
  code: z.enum(['PREMIUM_REQUIRED', 'CONSENT_REQUIRED']), message: z.string().min(1).max(300), requestId: RequestIdSchema,
}).strict() }).strict();
export type RepositoryCandidateRequest = z.infer<typeof RepositoryCandidateRequestSchema>;
export type RepositoryCandidateData = z.infer<typeof RepositoryCandidateSchema>;
export type ResumeTextCandidateData = z.infer<typeof ResumeTextCandidateSchema>;
export type JdCandidateData = z.infer<typeof JdCandidateSchema>;

// Additive isolated preview DTO, not an interview-start configuration.
// Every input is an explicitly reviewed choice, never verified employment,
// repository ownership, or a trusted source reference.
const planTopics = z.array(z.object({ topic: InterviewTopicSchema,
  weight: z.number().int().min(1).max(100) }).strict()).min(1).max(5);
const planChoices = { ...roleTrack, topics: planTopics, reviewedSkills: skills, confirmed: z.literal(true) };
function validChoices(v: { role: z.infer<typeof InterviewRoleSchema>; track: z.infer<typeof InterviewTrackSchema>;
  topics: z.infer<typeof planTopics> }) {
  return InterviewRoleTracks[v.role].includes(v.track) &&
    v.topics.length === InterviewTrackTopics[v.track].length &&
    new Set(v.topics.map(t => t.topic)).size === v.topics.length &&
    v.topics.every(t => InterviewTrackTopics[v.track].includes(t.topic)) &&
    v.topics.reduce((sum, t) => sum + t.weight, 0) === 100;
}
export const PersonalizedPlanRequestSchema = z.object(planChoices).strict().refine(validChoices, 'Invalid reviewed plan');
/** Shared canonical integer allocation; callers must first validate choices. */
export function allocateReviewedTopicSlots(track: z.infer<typeof InterviewTrackSchema>, topics: z.infer<typeof planTopics>) {
  // Canonical track order breaks ties, independent of client array ordering.
  const count = INTERVIEW_MVP_POLICY.maxMainQuestions;
  const canonical = InterviewTrackTopics[track].map(topic => topics.find(t => t.topic === topic)!);
  const remaining = canonical.map(t => {
    const units = t.weight * count;
    return { topic: t.topic, count: Math.floor(units / 100), remainder: units % 100 };
  });
  const ranked = [...remaining].sort((a, b) => b.remainder - a.remainder);
  const left = count - remaining.reduce((sum, t) => sum + t.count, 0);
  for (let i = 0; i < left; i++) ranked[i]!.count++;
  return remaining.flatMap(t => Array.from({ length: t.count }, () => t.topic))
    .map((topic, i) => ({ ordinal: i + 1, topic }));
}
export const PersonalizedPlanCandidateSchema = z.object({
  schemaVersion: z.literal('PersonalizedPlanCandidate.v1'), ...planChoices,
  durationMinutes: z.literal(INTERVIEW_MVP_POLICY.durationMinutes),
  slots: z.array(z.object({ ordinal: z.number().int().min(1).max(INTERVIEW_MVP_POLICY.maxMainQuestions),
    topic: InterviewTopicSchema }).strict()).length(INTERVIEW_MVP_POLICY.maxMainQuestions),
  method: z.literal('REVIEWED_WEIGHT_ALLOCATION'), previewOnly: z.literal(true),
}).strict().superRefine((v, ctx) => {
  if (!validChoices(v) || v.slots.some((s, i) => s.ordinal !== i + 1 ||
      !v.topics.some(t => t.topic === s.topic)) ||
      (validChoices(v) && v.slots.some((s, i) => s.topic !== allocateReviewedTopicSlots(v.track, v.topics)[i]?.topic))) ctx.addIssue({ code: 'custom', message: 'Invalid plan preview' });
});
export const PersonalizedPlanResponseSchema = z.object({ data: PersonalizedPlanCandidateSchema, meta: ResponseMetaSchema.strict() }).strict();
export type PersonalizedPlanRequest = z.infer<typeof PersonalizedPlanRequestSchema>;
export type PersonalizedPlanCandidateData = z.infer<typeof PersonalizedPlanCandidateSchema>;
