import { isTerminalInterviewStatus, type CandidateInterviewSnapshot } from '@roundset/contracts';
import type { TurnSource, TurnRequest } from '../voice/turnSource';
import { InterviewClientError, type InterviewClient } from './interviewClient';
import { TERMINAL_VOICE_TURN } from '../voice/turnOutcome';
import { newerSnapshot, pollNext, remainingMs } from './recovery';

/**
 * Interview source. No runtime dependency on the laboratory or media adapters.
 * Terminal projections are an explicit local completion signal, not question text.
 */
export function createInterviewVoiceTurnSource(options: {
  client: InterviewClient;
  interviewId: string;
  processingAllowed: () => boolean;
  onSnapshot: (snapshot: CandidateInterviewSnapshot) => void;
}): TurnSource {
  const { client, interviewId, processingAllowed, onSnapshot } = options;
  let session: number | null = null;
  let snapshot: CandidateInterviewSnapshot | null = null;
  let observedAt = 0;
  let turnNumber = 0;
  let inFlight = false;
  let blocked = false;
  function check(request: TurnRequest, signal: AbortSignal) {
    if (signal.aborted || !client.isCurrent() || session !== request.sessionId) throw new InterviewClientError('stale');
    if (!processingAllowed()) throw new InterviewClientError('rejected', 'AI_PRIVACY_INELIGIBLE');
  }
  function publish(request: TurnRequest, value: CandidateInterviewSnapshot, signal: AbortSignal) {
    check(request, signal);
    if (value.interviewId !== interviewId || !newerSnapshot(snapshot, value)) throw new InterviewClientError('stale');
    snapshot = value;
    observedAt = performance.now();
    onSnapshot(value);
  }
  function playable(value: CandidateInterviewSnapshot | null) {
    if (!value || value.status !== 'ACTIVE' || !value.currentQuestion || !value.effectiveDeadlineAt ||
      remainingMs(value, observedAt, performance.now()) === 0) throw new InterviewClientError('rejected');
    return value.currentQuestion;
  }
  return {
    async request(request, signal) {
      if (inFlight || blocked || signal.aborted || !client.isCurrent() || !processingAllowed()) throw new InterviewClientError('rejected');
      if (request.kind === 'initial') {
        if (session !== null && request.sessionId <= session) throw new InterviewClientError('stale');
        session = request.sessionId; turnNumber = 0;
      }
      check(request, signal);
      inFlight = true;
      try {
        if (request.kind === 'initial') {
          const current = await client.snapshot(interviewId, signal);
          publish(request, current, signal);
          if (isTerminalInterviewStatus(current.status)) return TERMINAL_VOICE_TURN;
          return playable(current).text;
        }
        if (request.turnNumber !== turnNumber + 1) throw new InterviewClientError('rejected');
        const before = snapshot;
        const question = playable(before);
        // Read current owner-authorized state before accepting an answer. Do not
        // submit against a locally remembered question after another tab advanced it.
        const fresh = await client.snapshot(interviewId, signal);
        publish(request, fresh, signal);
        if (isTerminalInterviewStatus(fresh.status)) return TERMINAL_VOICE_TURN;
        if (!before || fresh.currentQuestion?.questionId !== question.questionId ||
          fresh.currentQuestion.turnId !== question.turnId || fresh.publicSequence !== before.publicSequence) {
          blocked = true;
          throw new InterviewClientError('stale');
        }
        playable(fresh);
        const finalize = client.finalize(interviewId, question.turnId, {
          questionId: question.questionId, answerText: request.answer, revision: 0, expectedSequence: fresh.publicSequence,
        });
        blocked = true; // Until a new committed question is observed, never replay automatically.
        const finalized = await finalize.run(signal);
        publish(request, finalized.interview, signal);
        if (isTerminalInterviewStatus(finalized.interview.status)) return TERMINAL_VOICE_TURN;
        if (finalized.interview.status !== 'ACTIVE' || finalized.interview.currentQuestion !== null ||
          finalized.interview.publicSequence !== fresh.publicSequence + 1) throw new InterviewClientError('uncertain');
        check(request, signal);
        if (remainingMs(finalized.interview, observedAt, performance.now()) === 0) throw new InterviewClientError('uncertain');
        const intent = finalized.interview.recovery;
        if (intent && (intent.kind !== 'ADVANCE' || intent.closedTurnId !== question.turnId || intent.revision !== 0)) throw new InterviewClientError('uncertain');
        const advanced = await client.advance(interviewId, intent?.kind === 'ADVANCE' ? intent.closedTurnId : question.turnId, { expectedSequence: finalized.interview.publicSequence }).run(signal);
        const operationId = 'generationStatus' in advanced ? advanced.operationId : advanced.operationReceipt.operationId;
        if (intent && operationId !== intent.operationId) throw new InterviewClientError('uncertain');
        publish(request, advanced.interview, signal);
        const latest = 'generationStatus' in advanced ?
          (await pollNext(client, interviewId, advanced.pollAfter, signal, value => { if (value.recovery && value.recovery.operationId !== operationId) throw new InterviewClientError('uncertain'); publish(request, value, signal); }))?.interview :
          advanced.interview;
        if (latest && isTerminalInterviewStatus(latest.status)) return TERMINAL_VOICE_TURN;
        const next = playable(latest ?? null);
        if (next.questionId === question.questionId || next.turnId === question.turnId) throw new InterviewClientError('uncertain');
        check(request, signal);
        turnNumber = request.turnNumber; blocked = false;
        return next.text;
      } catch (error) {
        // Unknown mutations never become an automatic retry. Reconcile only if
        // still authorized and not cancelled; otherwise the owner must recover.
        if (blocked && snapshot && client.isCurrent() && !signal.aborted && processingAllowed()) {
          try {
            const resolved = await client.reconcile(interviewId, { expectedVersion: snapshot.version }).run(signal);
            publish(request, resolved.interview, signal);
          } catch { /* recovery remains required */ }
        }
        throw error;
      } finally { inFlight = false; }
    },
  };
}
