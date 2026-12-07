import { describe, it, expect } from 'vitest';
import { CandidateInterviewSnapshotSchema, InterviewHistoryItemSchema, GetInterviewNextResponseDataSchema,
  InterviewRecoveryV1Schema } from '@roundset/contracts';

const base = { interviewId: 'interview', status: 'ACTIVE', version: 7, publicSequence: 3,
  serverNow: '2026-12-07T10:00:01.000Z', startedAt: '2026-12-07T10:00:00.000Z',
  effectiveDeadlineAt: '2026-12-07T10:15:00.000Z', currentQuestion: null };
const advance = { version: 1, kind: 'ADVANCE', operationId: 'operation', closedTurnId: 'turn', revision: 1 };
describe('D-02 additive candidate recovery v1', () => {
  it('accepts legacy snapshot and authoritative closed turn', () => {
    expect(CandidateInterviewSnapshotSchema.safeParse(base).success).toBe(true);
    expect(CandidateInterviewSnapshotSchema.parse({ ...base, recovery: advance }).recovery).toEqual(advance);
    expect(GetInterviewNextResponseDataSchema.safeParse({ generationStatus: 'LEASE_EXPIRED',
      interview: { ...base, recovery: advance } }).success).toBe(true);
  });
  it('accepts START only in READY and never invents a closed turn', () => {
    const ready = { ...base, status: 'READY', startedAt: null, effectiveDeadlineAt: null };
    const recovery = { version: 1, kind: 'START', operationId: 'start-op' };
    expect(CandidateInterviewSnapshotSchema.safeParse({ ...ready, recovery }).success).toBe(true);
    expect(CandidateInterviewSnapshotSchema.safeParse({ ...base, recovery }).success).toBe(false);
    expect(CandidateInterviewSnapshotSchema.safeParse({ ...ready, recovery: advance }).success).toBe(false);
  });
  it.each([{ claimNonce: 'private' }, { rubric: 'private' }, { payloadDigest: 'private' },
    { provider: 'GROQ' }, { version: 2 }, { closedTurnId: '' }, { revision: -1 }])('rejects unsafe recovery fields %j', patch => {
    expect(InterviewRecoveryV1Schema.safeParse({ ...advance, ...patch }).success).toBe(false);
  });
  it('never exposes stale recovery on terminal, expired or playable snapshots', () => {
    for (const patch of [{ status: 'COMPLETED' }, { serverNow: base.effectiveDeadlineAt },
      { currentQuestion: { questionId: 'q', turnId: 'open', text: 'Explain your design.', type: 'CONCEPTUAL' } }]) {
      expect(CandidateInterviewSnapshotSchema.safeParse({ ...base, ...patch, recovery: advance }).success).toBe(false);
    }
  });
  it('history never carries recovery or question fields', () => {
    const { currentQuestion: _q, ...rest } = base;
    const history = { ...rest, config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
      difficulty: 'EASY', mode: 'TEXT', durationMinutes: 15 }, createdAt: base.startedAt, overallScore: null };
    expect(InterviewHistoryItemSchema.safeParse(history).success).toBe(true);
    expect(InterviewHistoryItemSchema.safeParse({ ...history, recovery: advance }).success).toBe(false);
  });
});
