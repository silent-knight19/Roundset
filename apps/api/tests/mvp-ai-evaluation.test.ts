import { describe, expect, it, vi } from 'vitest';
import { evaluateRestrictedOffline, projectFreeEvaluation, validateRestrictedEvaluation, runEvaluationFixture,
  type EvaluationPersistenceBoundary } from '../src/modules/evaluation/restricted.js';

const input = { interviewId: 'interview-1', status: 'COMPLETED', completedAt: 100,
  questions: [{ questionId: 'q1', answerText: 'Use a unique key and replay the stored outcome.',
    rubric: [{ criterion: 'correctness', maxPoints: 5, description: 'Explains uniqueness.' },
      { criterion: 'edge_cases', maxPoints: 5, description: 'Explains replay.' }] }] };
const proposal = { schemaVersion: 'RestrictedEvaluation.v1', questions: [{ questionId: 'q1',
  criteria: [{ criterion: 'correctness', scoreTenths: 50, evidenceQuotes: ['unique key'] },
    { criterion: 'edge_cases', scoreTenths: 50, evidenceQuotes: ['replay the stored outcome'] }] }] };

describe('restricted offline evaluation', () => {
  it('accepts concise full-credit evidence and computes only server aggregate', () => {
    expect(validateRestrictedEvaluation(input, proposal)).toEqual({ status: 'AVAILABLE', overallScore: 10 });
  });
  it('averages scored main questions once with tenths rounding', () => {
    const q = input.questions[0]!;
    const p = proposal.questions[0]!;
    const second = { ...p, questionId: 'q2', criteria: p.criteria.map(c => ({ ...c, scoreTenths: 23 })) };
    expect(validateRestrictedEvaluation({ ...input, questions: [q, { ...q, questionId: 'q2' }] },
      { ...proposal, questions: [p, second] })).toEqual({ status: 'AVAILABLE', overallScore: 7.3 });
  });
  it('rejects fabricated evidence, excess points, fractions and missing positive evidence', () => {
    const p = proposal.questions[0]!;
    const c = p.criteria[0]!;
    for (const changed of [{ ...c, evidenceQuotes: ['fabricated'] }, { ...c, scoreTenths: 51 },
      { ...c, scoreTenths: 1.5 }, { ...c, scoreTenths: -1 }, { ...c, evidenceQuotes: [] },
      { ...c, evidenceQuotes: [' '] }, { ...c, criterion: 'unknown' }]) {
      expect(() => validateRestrictedEvaluation(input, { ...proposal, questions: [
        { ...p, criteria: [changed, p.criteria[1]] }] })).toThrow();
    }
  });
  it('rejects unauthorized questions, duplicate criteria, injected scores and invalid completion', () => {
    const p = proposal.questions[0]!;
    for (const raw of [{ ...proposal, overallScore: 10 },
      { ...proposal, questions: [{ ...p, questionId: 'foreign' }] },
      { ...proposal, questions: [{ ...p, criteria: [p.criteria[0], p.criteria[0]] }] },
      { ...proposal, questions: [] }]) expect(() => validateRestrictedEvaluation(input, raw)).toThrow();
    expect(() => validateRestrictedEvaluation({ ...input, status: 'TERMINATED_INTEGRITY' }, proposal)).toThrow();
  });
  it('does not fabricate a score on absent or blank evidence', () => {
    expect(validateRestrictedEvaluation({ ...input, questions: [] }, proposal)).toEqual({ status: 'INSUFFICIENT_EVIDENCE', overallScore: null });
    expect(validateRestrictedEvaluation({ ...input, questions: [{ ...input.questions[0], answerText: ' ' }] }, proposal))
      .toEqual({ status: 'INSUFFICIENT_EVIDENCE', overallScore: null });
  });
  it('marks failed/expired evaluation unavailable and never retries', async () => {
    const gen = vi.fn(async () => { throw Error('private provider detail'); });
    expect(await evaluateRestrictedOffline(input, 200, () => 101, gen)).toEqual({ status: 'UNAVAILABLE', overallScore: null });
    expect(gen).toHaveBeenCalledTimes(1);
    expect(await evaluateRestrictedOffline(input, 200, () => 200, gen)).toEqual({ status: 'UNAVAILABLE', overallScore: null });
    expect(gen).toHaveBeenCalledTimes(1);
    const clock = vi.fn().mockReturnValueOnce(101).mockReturnValueOnce(200);
    expect(await evaluateRestrictedOffline(input, 200, clock, async () => proposal)).toEqual({ status: 'UNAVAILABLE', overallScore: null });
  });
  it('does not allow fixture mutation to alter the authoritative scoring input', async () => {
    const result = await evaluateRestrictedOffline(input, 200, () => 101, async snapshot => {
      snapshot.questions[0]!.answerText = 'fabricated';
      return { ...proposal, questions: [{ ...proposal.questions[0], criteria: [
        { ...proposal.questions[0]!.criteria[0], evidenceQuotes: ['fabricated'] }, proposal.questions[0]!.criteria[1] ] }] };
    });
    expect(result).toEqual({ status: 'UNAVAILABLE', overallScore: null });
  });
  it('returns stored replay or pending claim without a second mock admission', async () => {
    const request = { userId: 'user', interviewId: 'interview-1', operationId: 'op', expectedVersion: 1 };
    const claimCompleted = vi.fn<EvaluationPersistenceBoundary['claimCompleted']>()
      .mockResolvedValueOnce({ kind: 'REPLAY', result: { status: 'AVAILABLE', overallScore: 7.5 } })
      .mockResolvedValueOnce({ kind: 'PENDING' });
    const ports = { claimCompleted, publishIfCurrent: vi.fn(async () => true),
      admitAndGenerateFixture: vi.fn(async () => proposal) };
    expect(await runEvaluationFixture(request, ports, () => 101))
      .toEqual({ kind: 'COMMITTED', result: { status: 'AVAILABLE', overallScore: 7.5 } });
    expect(await runEvaluationFixture(request, ports, () => 101)).toEqual({ kind: 'PENDING' });
    expect(ports.admitAndGenerateFixture).not.toHaveBeenCalled();
    expect(ports.publishIfCurrent).not.toHaveBeenCalled();
  });
  it('never releases a computed score when the publication fence rejects it', async () => {
    const request = { userId: 'user', interviewId: 'interview-1', operationId: 'op', expectedVersion: 1 };
    const claimCompleted = vi.fn<EvaluationPersistenceBoundary['claimCompleted']>().mockResolvedValue({
      kind: 'CLAIMED', claimNonce: 'nonce', generationEpoch: 1, deadlineAt: 200,
      snapshot: { ...input, status: 'COMPLETED' },
    });
    const ports = { claimCompleted, publishIfCurrent: vi.fn(async () => false),
      admitAndGenerateFixture: vi.fn(async () => proposal) };
    expect(await runEvaluationFixture(request, ports, () => 101)).toEqual({ kind: 'STALE' });
    expect(ports.admitAndGenerateFixture).toHaveBeenCalledTimes(1);
    expect(ports.publishIfCurrent).toHaveBeenCalledTimes(1);
    ports.publishIfCurrent.mockResolvedValueOnce(true);
    expect(await runEvaluationFixture(request, ports, () => 101))
      .toEqual({ kind: 'COMMITTED', result: { status: 'AVAILABLE', overallScore: 10 } });
  });
  it('cancels a hung fixture and does not fabricate a score', async () => {
    let signal: AbortSignal | undefined;
    const result = await evaluateRestrictedOffline(input, 110, () => 101, async (_snapshot, value) => {
      signal = value;
      return new Promise(() => undefined);
    });
    expect(result).toEqual({ status: 'UNAVAILABLE', overallScore: null });
    expect(signal?.aborted).toBe(true);
  });
  it('strips all private evaluation details from free projection', () => {
    const privateResult = { status: 'AVAILABLE' as const, overallScore: 7.5, rubric: input.questions[0]?.rubric,
      evidence: proposal.questions };
    expect(projectFreeEvaluation(privateResult)).toEqual({ status: 'AVAILABLE', overallScore: 7.5 });
    expect(() => projectFreeEvaluation({ status: 'UNAVAILABLE', overallScore: 5 })).toThrow();
  });
});
