import { INTERVIEW_MVP_POLICY, InterviewTrackTopics, PersonalizationSkillSchema,
  PersonalizedPlanRequestSchema, PersonalizedPlanCandidateSchema } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';

/** Deterministic preview only. No question text, AI calls, persistence,
 * owner references, rubric selection or interview lifecycle mutation. */
export function allocatePersonalizedPlan(raw: unknown) {
  if (process.env.NODE_ENV !== 'test') throw new ServiceUnavailableError('Personalization unavailable');
  const parsed = PersonalizedPlanRequestSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidInputError('Invalid reviewed plan');
  const { role, track, topics, reviewedSkills, confirmed } = parsed.data;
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
  const slots = remaining.flatMap(t => Array.from({ length: t.count }, () => t.topic))
    .map((topic, i) => ({ ordinal: i + 1, topic }));
  return PersonalizedPlanCandidateSchema.parse({
    schemaVersion: 'PersonalizedPlanCandidate.v1', role, track, topics: canonical,
    reviewedSkills: PersonalizationSkillSchema.options.filter(s => reviewedSkills.includes(s)),
    confirmed, durationMinutes: INTERVIEW_MVP_POLICY.durationMinutes,
    slots, method: 'REVIEWED_WEIGHT_ALLOCATION', previewOnly: true,
  });
}
