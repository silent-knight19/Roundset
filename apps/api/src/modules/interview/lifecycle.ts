import { CandidateInterviewSnapshotSchema, InterviewHistoryItemSchema, INTERVIEW_MVP_POLICY as P,
  isTerminalInterviewStatus, type CandidateInterviewSnapshot, type InterviewHistoryItem,
  type InterviewStatus, type InterviewConfig, type CandidateQuestion } from '@roundset/contracts';
import { HttpError } from '../../core/errors.js';
import { computePreStartCutoff } from '../ai/deadlines.js';
import { resolveRecoveryClock } from './recoveryClock.js';

function conflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Interview state conflict'); }
export interface InterviewClockState {
  status: InterviewStatus;
  periodEndAt: Date;
  reservationExpiresAt: Date;
  readyExpiresAt: Date | null;
  startedAt: Date | null;
  effectiveDeadlineAt: Date | null;
  hardExpiryAt: Date | null;
  finalizedAnswers: number;
}
function ms(date: Date): number {
  const value = date.getTime();
  if (!Number.isFinite(value)) conflict();
  return value;
}
export function preflightExpiry(now: Date, periodEndAt: Date): Date {
  const end = Math.min(ms(now) + P.preflightTtlMs, ms(periodEndAt));
  if (end <= ms(now)) conflict();
  return new Date(end);
}
export function readyExpiry(now: Date, reservationExpiresAt: Date, periodEndAt: Date): Date {
  const end = Math.min(ms(now) + P.readyTtlMs, ms(reservationExpiresAt), ms(periodEndAt));
  if (end <= ms(now)) conflict();
  return new Date(end);
}
export function startLease(now: Date, state: InterviewClockState, requestDeadline: Date): Date {
  if (state.status !== 'READY' || !state.readyExpiresAt) conflict();
  const lease = new Date(Math.min(ms(now) + P.startLeaseMaxMs, ms(state.readyExpiresAt),
    ms(state.reservationExpiresAt), ms(state.periodEndAt), ms(requestDeadline)));
  computePreStartCutoff({ readyExpiresAt: state.readyExpiresAt, reservationExpiresAt: state.reservationExpiresAt,
    controllerLeaseUntil: lease, requestDeadline }, ms(now), P.startCutoffGuardMs);
  return lease;
}
/** Must run late inside the Q1 publication transaction with a fresh server clock. */
export function publicationClock(state: InterviewClockState, decisionAt: Date, leaseUntil: Date) {
  if (state.status !== 'READY' || !state.readyExpiresAt || state.startedAt !== null ||
      state.effectiveDeadlineAt !== null || state.hardExpiryAt !== null) conflict();
  const now = ms(decisionAt);
  // The claim already reserves headroom, but publication must also enforce
  // the original READY/reservation/month boundaries independently. A valid
  // lease alone cannot establish that the business-effective start is lawful.
  const originalCutoff = Math.min(ms(state.readyExpiresAt), ms(state.reservationExpiresAt),
    ms(state.periodEndAt));
  if (now >= ms(leaseUntil) || now >= originalCutoff ||
      originalCutoff - now < P.startCutoffGuardMs) {
    throw new HttpError(409, 'RESERVATION_EXPIRED', 'Reservation expired');
  }
  const deadline = new Date(now + P.durationMs);
  return { startedAt: new Date(now), effectiveDeadlineAt: deadline, hardExpiryAt: new Date(deadline) };
}
/** A pure classifier: callers must apply its decision and quota effect under CAS. */
export function resolveTerminal(state: InterviewClockState, now: Date, complete = false):
    { status: InterviewStatus; releaseReservation: boolean; clearSlot: boolean } {
  const t = ms(now);
  if (isTerminalInterviewStatus(state.status)) return { status: state.status, releaseReservation: false, clearSlot: false };
  if (state.status === 'PREFLIGHT' || state.status === 'READY') {
    const end = Math.min(ms(state.periodEndAt), ms(state.reservationExpiresAt),
      state.status === 'READY' ? ms(state.readyExpiresAt ?? new Date(NaN)) : Infinity);
    if (t >= end) return { status: 'ABORTED_PREFLIGHT', releaseReservation: true, clearSlot: true };
    if (complete) conflict();
  } else if (state.status === 'ACTIVE' || state.status === 'RECOVERING') {
    if (!state.startedAt || !state.effectiveDeadlineAt || !state.hardExpiryAt ||
        !Number.isInteger(state.finalizedAnswers) || state.finalizedAnswers < 0 ||
        state.finalizedAnswers > P.maxFinalizedAnswers) conflict();
    // Every existing V1 caller shares the same clock resolver. V1 never
    // receives outage intervals; V2 storage/authority must be accepted first.
    const clock = resolveRecoveryClock({ version: 1, startedAtMs: ms(state.startedAt),
      effectiveDeadlineAtMs: ms(state.effectiveDeadlineAt), hardExpiryAtMs: ms(state.hardExpiryAt) }, t);
    if (complete || clock.deadlineReached) {
      return { status: state.finalizedAnswers > 0 ? 'COMPLETED' : 'EXPIRED',
        releaseReservation: false, clearSlot: true };
    }
  } else if (complete) conflict();
  return { status: state.status, releaseReservation: false, clearSlot: false };
}
export function abortPreStart(status: InterviewStatus) {
  if (status === 'ACTIVE' || status === 'RECOVERING') {
    throw new HttpError(409, 'INTERVIEW_ALREADY_STARTED', 'Interview already started');
  }
  if (status !== 'PREFLIGHT' && status !== 'READY') conflict();
  return { status: 'ABORTED_PREFLIGHT' as const, releaseReservation: true, clearSlot: true };
}
export function assertAnswerWindow(state: InterviewClockState, now: Date) {
  if (state.status !== 'ACTIVE') conflict();
  if (resolveTerminal(state, now).clearSlot) throw new HttpError(409, 'INTERVIEW_EXPIRED', 'Interview expired');
  if (state.finalizedAnswers >= P.maxFinalizedAnswers) conflict();
}
export interface ProjectionInput {
  interviewId: string;
  status: InterviewStatus;
  stateVersion: number;
  publicSequence: number;
  startedAt: Date | null;
  effectiveDeadlineAt: Date | null;
  currentQuestion: CandidateQuestion | null;
}
export function projectSnapshot(row: ProjectionInput, now: Date): CandidateInterviewSnapshot {
  const question = row.status === 'ACTIVE' && row.effectiveDeadlineAt && ms(now) < ms(row.effectiveDeadlineAt)
    ? row.currentQuestion : null;
  return CandidateInterviewSnapshotSchema.parse({
    interviewId: row.interviewId, status: row.status, version: row.stateVersion,
    publicSequence: row.publicSequence, serverNow: now.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null, effectiveDeadlineAt: row.effectiveDeadlineAt?.toISOString() ?? null,
    currentQuestion: question ? { questionId: question.questionId, turnId: question.turnId,
      text: question.text, type: question.type } : null,
  });
}
export function projectHistory(row: ProjectionInput & { config: InterviewConfig; createdAt: Date }, now: Date): InterviewHistoryItem {
  const { currentQuestion: _question, ...snapshot } = projectSnapshot({ ...row, currentQuestion: null }, now);
  const c = row.config;
  return InterviewHistoryItemSchema.parse({ ...snapshot, config: { role: c.role, track: c.track, topic: c.topic,
    difficulty: c.difficulty, mode: c.mode, durationMinutes: c.durationMinutes },
    createdAt: row.createdAt.toISOString(), overallScore: null });
}
