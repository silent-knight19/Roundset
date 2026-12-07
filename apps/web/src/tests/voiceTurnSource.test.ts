import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScriptedTurnSource } from '../lib/voice/scriptedTurnSource';
import { INITIAL_QUESTION } from '../lib/voice/scriptedInterviewer';

describe('development-only scripted turn source', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('supplies deterministic initial and follow-up questions asynchronously', async () => {
    const source = createScriptedTurnSource();
    const signal = new AbortController().signal;
    await expect(source.request({ kind: 'initial', sessionId: 1 }, signal)).resolves.toBe(INITIAL_QUESTION);
    await expect(source.request({ kind: 'answer', sessionId: 1, turnNumber: 1, answer: 'interface' }, signal)).resolves.toContain('real Java design');
  });

  it('rejects an already cancelled request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(createScriptedTurnSource().request({ kind: 'initial', sessionId: 1 }, controller.signal)).rejects.toThrow('cancelled');
  });

  it('refuses the scripted source when DEV is false', () => {
    vi.stubEnv('DEV', false);
    expect(() => createScriptedTurnSource()).toThrow('development-only');
  });
});
