import { isTerminalInterviewStatus, type CandidateInterviewSnapshot, type FreeInterviewResultData, type GetInterviewNextResponse } from '@roundset/contracts';
import { InterviewClientError, type InterviewClient } from './interviewClient';

export function remainingMs(snapshot: CandidateInterviewSnapshot, observedAt: number, now: number): number | null {
  if (!snapshot.effectiveDeadlineAt) return null;
  return Math.max(0, Date.parse(snapshot.effectiveDeadlineAt) - Date.parse(snapshot.serverNow) - Math.max(0, now - observedAt));
}
export function newerSnapshot(previous: CandidateInterviewSnapshot | null, incoming: CandidateInterviewSnapshot): boolean {
  if (!previous) return true;
  if (incoming.interviewId !== previous.interviewId || incoming.version < previous.version ||
      incoming.publicSequence < previous.publicSequence || Date.parse(incoming.serverNow) < Date.parse(previous.serverNow)) return false;
  if (isTerminalInterviewStatus(previous.status) && incoming.status !== previous.status) return false;
  // The approved free policy does not permit browser or server pause extensions.
  if (previous.startedAt !== null && (incoming.startedAt !== previous.startedAt ||
      incoming.effectiveDeadlineAt !== previous.effectiveDeadlineAt)) return false;
  if (incoming.version === previous.version) {
    if (incoming.status !== previous.status || incoming.publicSequence !== previous.publicSequence) return false;
    if (previous.currentQuestion && incoming.currentQuestion &&
      (incoming.currentQuestion.questionId !== previous.currentQuestion.questionId ||
       incoming.currentQuestion.turnId !== previous.currentQuestion.turnId ||
       incoming.currentQuestion.text !== previous.currentQuestion.text)) return false;
  }
  if (incoming.version === previous.version && previous.recovery && incoming.recovery &&
      recoveryIdentity(previous) !== recoveryIdentity(incoming)) return false;
  return true;
}
/** Bind retry eligibility to the exact validated server projection. */
export function recoveryIdentity(snapshot: CandidateInterviewSnapshot): string | null {
  const intent = snapshot.recovery;
  if (!intent) return null;
  return JSON.stringify([snapshot.interviewId, snapshot.version, snapshot.publicSequence,
    intent.kind, intent.operationId, intent.kind === 'ADVANCE' ? intent.closedTurnId : null,
    intent.kind === 'ADVANCE' ? intent.revision : null]);
}
export function waitForPoll(seconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new InterviewClientError('cancelled')); return; }
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new InterviewClientError('cancelled')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, seconds * 1000);
    signal.addEventListener('abort', abort, { once: true });
  });
}
/** Read-only polling, bounded to six reads; never dispatches an AI mutation. */
export async function pollNext(client: InterviewClient, id: string, firstDelay: number, signal: AbortSignal,
  observe: (snapshot: CandidateInterviewSnapshot) => void): Promise<GetInterviewNextResponse['data'] | null> {
  let delay = firstDelay;
  let latest: GetInterviewNextResponse['data'] | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    await waitForPoll(delay, signal);
    latest = await client.next(id, signal);
    observe(latest.interview);
    if (latest.generationStatus !== 'PENDING') return latest;
    delay = latest.pollAfter ?? 1;
  }
  return latest;
}
export async function pollResult(client: InterviewClient, id: string, delay: number, signal: AbortSignal): Promise<FreeInterviewResultData> {
  let result: FreeInterviewResultData = { status: 'PENDING', overallScore: null };
  for (let attempt = 0; attempt < 6; attempt++) {
    await waitForPoll(delay, signal);
    result = await client.result(id, signal);
    if (result.status !== 'PENDING') return result;
  }
  return result;
}
