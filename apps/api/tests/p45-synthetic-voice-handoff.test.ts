import { describe, expect, it } from 'vitest';
import { syntheticVoiceHandoff, type SyntheticBenchmarkResult } from '../src/modules/ai/providers/groqRuntime.js';

const cases = ['QUESTION', 'FOLLOW_UP', 'NEXT_QUESTION', 'EVALUATION'] as const;
function successful(): SyntheticBenchmarkResult[] {
  return cases.map(kind => ({ case: kind, outcome: 'SUCCESS', dispatchStarted: true,
    httpStatus: 200, outputValidated: true, inputTokens: 10, outputTokens: 5, tokens: 15,
    latencyMs: 20, limits: null, ...(kind === 'EVALUATION' ? { qualityMatch: true } : {}) }));
}
describe('synthetic provider-to-voice handoff', () => {
  it('publishes only the three exact restricted public questions', () => {
    const result = syntheticVoiceHandoff(successful());
    expect(result.questions).toEqual([
      { case: 'QUESTION', text: 'How would you make a retried API mutation idempotent?' },
      { case: 'FOLLOW_UP', text: 'What happens when the same key is reused with a different payload?' },
      { case: 'NEXT_QUESTION', text: 'How would you validate input at an API boundary?' },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/inputTokens|outputTokens|answerText|usage/);
  });
  it('refuses partial, reordered, unknown-usage, failed or out-of-band evaluation runs', () => {
    expect(() => syntheticVoiceHandoff(successful().slice(0, 3))).toThrow();
    expect(() => syntheticVoiceHandoff(successful().reverse())).toThrow();
    for (const patch of [{ tokens: null }, { outputValidated: false }, { dispatchStarted: false },
      { httpStatus: 429 }, { outcome: 'QUALITY_MISMATCH' }, { qualityMatch: false }]) {
      const rows = successful();
      rows[3] = { ...rows[3]!, ...patch };
      expect(() => syntheticVoiceHandoff(rows)).toThrow();
    }
  });
});
