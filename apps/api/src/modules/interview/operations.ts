import { createHash } from 'node:crypto';
import { INTERVIEW_MVP_POLICY as P, type InterviewOperationReceipt, type InterviewStatus } from '@roundset/contracts';
import { HttpError } from '../../core/errors.js';

/** Call only after strict DTO validation; canonicalize object key order, not array order. */
function canonical(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, val]) => [key, canonical(val)]));
  }
  throw new HttpError(400, 'INVALID_INPUT', 'Invalid operation payload');
}
export function operationDigest(route: string, resource: string, payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(['interview.v1', route, resource, canonical(payload)])).digest('hex');
}
export function assertReplayDigest(stored: string, supplied: string): void {
  if (stored !== supplied) throw new HttpError(409, 'REPLAY_CONFLICT', 'Operation payload changed');
}
export function advanceDomainKey(interviewId: string, closedTurnId: string): string {
  return operationDigest('ADVANCE', interviewId, [closedTurnId]);
}
export interface GenerationState {
  status: InterviewStatus;
  generationEpoch: number;
  attemptsUsedTotal: number;
  mainQuestions: number;
  followUps: number;
  operationId: string | null;
  claimNonce: string | null;
  leaseUntil: Date | null;
}
function stateConflict(): never { throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Interview state conflict'); }
/** Reserve one of the six total attempts for evaluation; actual remote attempt admission is Chat 3's responsibility. */
export function classifyGeneration(state: GenerationState, now: Date, deadline: Date): 'PENDING' | 'RETRY_ELIGIBLE' | 'TERMINAL' | 'RECOVERING' {
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(deadline.getTime()) ||
      !Number.isSafeInteger(state.generationEpoch) || state.generationEpoch < 0 ||
      !Number.isSafeInteger(state.attemptsUsedTotal) || state.attemptsUsedTotal < 0 ||
      !Number.isSafeInteger(state.mainQuestions) || state.mainQuestions < 0 || state.mainQuestions > P.maxMainQuestions ||
      !Number.isSafeInteger(state.followUps) || state.followUps < 0 || state.followUps > P.maxFollowUps ||
      (state.leaseUntil !== null && !Number.isFinite(state.leaseUntil.getTime())) ||
      (state.claimNonce === null) !== (state.leaseUntil === null)) stateConflict();
  if (!['READY', 'ACTIVE', 'RECOVERING'].includes(state.status) || now >= deadline) return 'TERMINAL';
  if (state.claimNonce && state.leaseUntil && now < state.leaseUntil) return 'PENDING';
  if (!state.operationId || state.attemptsUsedTotal >= P.maxProviderAttempts - 1 ||
      state.mainQuestions + state.followUps >= P.maxFinalizedAnswers) return 'RECOVERING';
  return 'RETRY_ELIGIBLE';
}
export function assertLiveClaim(state: GenerationState, expected: { operationId: string; nonce: string; epoch: number },
    now: Date, deadline: Date) {
  if (state.operationId !== expected.operationId || state.claimNonce !== expected.nonce ||
      state.generationEpoch !== expected.epoch || classifyGeneration(state, now, deadline) !== 'PENDING') stateConflict();
}
/** Immutable receipt only; caller must reauthorize and reproject current domain state. */
export function replayReceipt(storedDigest: string, suppliedDigest: string, receipt: InterviewOperationReceipt) {
  assertReplayDigest(storedDigest, suppliedDigest);
  return { operationId: receipt.operationId, committedOutcome: receipt.committedOutcome, committedAt: receipt.committedAt };
}
