import { INTERVIEW_MVP_POLICY, InterviewTrackTopics, PersonalizationSkillSchema,
  PersonalizedPlanRequestSchema, PersonalizedPlanCandidateSchema, allocateReviewedTopicSlots } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';

/** Deterministic preview only. No question text, AI calls, persistence,
 * owner references, rubric selection or interview lifecycle mutation. */
export function allocatePersonalizedPlan(raw: unknown) {
  if (process.env.NODE_ENV !== 'test') throw new ServiceUnavailableError('Personalization unavailable');
  const parsed = PersonalizedPlanRequestSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidInputError('Invalid reviewed plan');
  const { role, track, topics, reviewedSkills, confirmed } = parsed.data;
  const canonical = InterviewTrackTopics[track].map(topic => topics.find(t => t.topic === topic)!);
  const slots = allocateReviewedTopicSlots(track, topics);
  return PersonalizedPlanCandidateSchema.parse({
    schemaVersion: 'PersonalizedPlanCandidate.v1', role, track, topics: canonical,
    reviewedSkills: PersonalizationSkillSchema.options.filter(s => reviewedSkills.includes(s)),
    confirmed, durationMinutes: INTERVIEW_MVP_POLICY.durationMinutes,
    slots, method: 'REVIEWED_WEIGHT_ALLOCATION', previewOnly: true,
  });
}
