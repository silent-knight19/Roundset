import { INITIAL_QUESTION, nextDemoQuestion } from './scriptedInterviewer';

/** Local controller identity only; not a server interview or idempotency key. */
export type TurnRequest =
  | Readonly<{ kind: 'initial'; sessionId: number }>
  | Readonly<{ kind: 'answer'; sessionId: number; turnNumber: number; answer: string }>;

/** The source supplies unknown text to be validated by the controller.
 * Abort requests local cancellation; it does not prove remote mutation rollback.
 */
export interface TurnSource {
  request(request: TurnRequest, signal: AbortSignal): Promise<unknown>;
}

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
