import { INITIAL_QUESTION, nextDemoQuestion } from './scriptedInterviewer';
import type { TurnSource } from './turnSource';

/** Explicitly dev/test-only. No network access and no production fallback. */
export function createScriptedTurnSource(): TurnSource {
  if (!import.meta.env.DEV) throw new Error('Scripted interviewer is development-only');
  return {
    async request(request, signal) {
      if (signal.aborted) throw new Error('Turn request cancelled');
      return request.kind === 'initial'
        ? INITIAL_QUESTION
        : nextDemoQuestion(request.answer, request.turnNumber);
    },
  };
}
