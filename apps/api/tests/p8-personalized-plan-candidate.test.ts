import { afterEach, describe, expect, it, vi } from 'vitest';
import { allocatePersonalizedPlan } from '../src/modules/personalization/planCandidate.js';
import { CreateInterviewRequestSchema, PersonalizedPlanCandidateSchema } from '@roundset/contracts';

const input = { role: 'backend_engineer', track: 'node_ts', reviewedSkills: ['REDIS', 'NODE_JS'],
  confirmed: true, topics: [{ topic: 'api_design', weight: 40 }, { topic: 'concurrency', weight: 25 },
    { topic: 'caching', weight: 10 }, { topic: 'testing', weight: 25 }] };
afterEach(() => { vi.unstubAllEnvs(); });
describe('personalized practice plan preview', () => {
  it('allocates three main slots by largest remainder with canonical tie breaking', () => {
    const result = allocatePersonalizedPlan(input);
    expect(result).toMatchObject({ durationMinutes: 15, previewOnly: true,
      reviewedSkills: ['NODE_JS', 'REDIS'], slots: [
        { ordinal: 1, topic: 'api_design' }, { ordinal: 2, topic: 'concurrency' }, { ordinal: 3, topic: 'testing' },
      ] });
    expect(allocatePersonalizedPlan({ ...input, topics: [...input.topics].reverse() })).toEqual(result);
    expect(CreateInterviewRequestSchema.safeParse(result).success).toBe(false);
    expect(JSON.stringify(result)).not.toContain('questionText');
  });
  it('rejects unknown fields, raw content, missing confirmation, invalid role/track and weights', () => {
    for (const bad of [{ ...input, confirmed: false }, { ...input, resumeText: 'private' },
      { ...input, repositoryId: 'foreign' }, { ...input, durationMinutes: 60 },
      { ...input, role: 'frontend_engineer' }, { ...input, reviewedSkills: ['REDIS', 'REDIS'] },
      { ...input, topics: input.topics.slice(0, 3) },
      { ...input, topics: input.topics.map(t => ({ ...t, weight: 20 })) },
      { ...input, topics: input.topics.map(t => ({ ...t, topic: 'caching', weight: 25 })) }]) {
      expect(() => allocatePersonalizedPlan(bad)).toThrow();
    }
  });
  it('rejects malformed output and production execution', () => {
    const result = allocatePersonalizedPlan(input);
    expect(PersonalizedPlanCandidateSchema.safeParse({ ...result, slots: result.slots.slice(1) }).success).toBe(false);
    expect(PersonalizedPlanCandidateSchema.safeParse({ ...result, previewOnly: false }).success).toBe(false);
    expect(PersonalizedPlanCandidateSchema.safeParse({ ...result, slots: result.slots.map(s => ({ ...s, topic: 'caching' })) }).success).toBe(false);
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => allocatePersonalizedPlan(input)).toThrow();
  });
  it('preserves three slots even when one topic dominates', () => {
    const result = allocatePersonalizedPlan({ ...input, topics: input.topics.map((t, i) => ({ ...t, weight: i === 0 ? 97 : 1 })) });
    expect(result.slots.map(s => s.topic)).toEqual(['api_design', 'api_design', 'api_design']);
  });
});
