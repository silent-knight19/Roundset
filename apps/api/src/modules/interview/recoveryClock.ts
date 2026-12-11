import { INTERVIEW_MVP_POLICY as P } from '@roundset/contracts';
import { HttpError } from '../../core/errors.js';

/** Versioned internal clock policy. V1 remains fixed-duration; V2 is the
 * owner-authorized recovery calculation, not an enabled storage or HTTP DTO.
 * Only an accepted server-side evidence resolver may supply V2 intervals. */
export const VERIFIED_RECOVERY_POLICY_V2 = Object.freeze({
  version: 2,
  plannedDurationMs: P.durationMs,
  maxPlatformPauseMs: 120_000,
  finalizationGraceMs: 0,
  maxProviderAttempts: P.maxProviderAttempts,
  maxGenerationAttempts: P.maxProviderAttempts - 1,
  maxFreshRetriesPerOperation: 1,
  maxRecoveryCycles: 2,
} as const);

// Resource bound, not a limit on the duration of one outage.
const MAX_INTERVALS = 128;
const MAX_DATE_MS = 8_640_000_000_000_000;
export interface OutageInterval { readonly startMs: number; readonly endMs: number }
interface ClockFields {
  readonly startedAtMs: number;
  readonly effectiveDeadlineAtMs: number;
  readonly hardExpiryAtMs: number;
}
export type RecoveryClockState =
  | (ClockFields & { readonly version: 1 })
  | (ClockFields & {
      readonly version: 2;
      readonly creditedPlatformPauseMs: number;
      readonly eligibleOutageIntervalUnion: readonly OutageInterval[];
    });
function conflict(): never {
  throw new HttpError(409, 'INTERVIEW_STATE_CONFLICT', 'Invalid interview recovery clock');
}
function validMs(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_DATE_MS;
}
function validateIntervals(intervals: readonly OutageInterval[], now: number): void {
  if (!Array.isArray(intervals) || intervals.length > MAX_INTERVALS) conflict();
  for (const interval of intervals) {
    if (!interval || !validMs(interval.startMs) || !validMs(interval.endMs) ||
        interval.startMs >= interval.endMs || interval.endMs > now) conflict();
  }
}
/** Canonical union uses half-open intervals and merges adjacency as well as
 * overlap. IDs are deliberately irrelevant to credit accounting. */
function canonicalUnion(intervals: readonly OutageInterval[], start: number, end: number): OutageInterval[] {
  const clipped = intervals.map(i => ({ startMs: Math.max(start, i.startMs), endMs: Math.min(end, i.endMs) }))
    .filter(i => i.startMs < i.endMs).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const union: OutageInterval[] = [];
  for (const i of clipped) {
    const previous = union.at(-1);
    if (previous && i.startMs <= previous.endMs) {
      union[union.length - 1] = { startMs: previous.startMs, endMs: Math.max(previous.endMs, i.endMs) };
    } else union.push(i);
  }
  return union;
}
function eligible(intervals: readonly OutageInterval[], start: number, hard: number) {
  const initialDeadline = start + P.durationMs;
  const maxPause = VERIFIED_RECOVERY_POLICY_V2.maxPlatformPauseMs;
  const union: OutageInterval[] = [];
  let credited = 0;
  for (const interval of canonicalUnion(intervals, start, hard)) {
    // A fault must begin while the interview is still eligible. Earlier
    // verified evidence may extend that frontier; a later unrelated fault
    // must not revive an already expired interview.
    if (interval.startMs >= initialDeadline + credited) break;
    union.push(interval);
    credited = Math.min(maxPause, credited + interval.endMs - interval.startMs);
  }
  if (union.length > MAX_INTERVALS) conflict();
  return { union, credited };
}
function sameUnion(a: readonly OutageInterval[], b: readonly OutageInterval[]): boolean {
  return a.length === b.length && a.every((x, i) => x.startMs === b[i]?.startMs && x.endMs === b[i]?.endMs);
}

/** Pure deterministic calculation; does not verify evidence or grant credit
 * by itself. Caller MUST authenticate/resolve owner-scoped durable outage
 * evidence, reject terminal/revoked sessions, and atomically persist the
 * returned union and clock under the interview CAS before using a new deadline.
 * For late/out-of-order evidence pass the complete bounded authoritative set;
 * retain source evidence not yet eligible in the durable evidence ledger.
 * Never pass browser timestamps, elapsed absence, or guessed outage ranges. */
export function resolveRecoveryClock(state: RecoveryClockState, now: number,
  verifiedIntervals: readonly OutageInterval[] = []) {
  if (!validMs(now) || !validMs(state.startedAtMs) || now < state.startedAtMs ||
      !validMs(state.effectiveDeadlineAtMs) || !validMs(state.hardExpiryAtMs)) conflict();
  validateIntervals(verifiedIntervals, now);
  const start = state.startedAtMs;
  const base = start + P.durationMs;
  if (state.version === 1) {
    if (!validMs(base) || state.effectiveDeadlineAtMs !== base || state.hardExpiryAtMs !== base ||
        verifiedIntervals.length !== 0) conflict();
    return { effectiveDeadlineAtMs: base, hardExpiryAtMs: base, creditedPlatformPauseMs: 0,
      newCreditMs: 0, eligibleOutageIntervalUnion: [] as OutageInterval[], deadlineReached: now >= base };
  }
  if (state.version !== 2) conflict();
  const hard = base + VERIFIED_RECOVERY_POLICY_V2.maxPlatformPauseMs;
  if (!validMs(hard) || state.hardExpiryAtMs !== hard ||
      !Number.isSafeInteger(state.creditedPlatformPauseMs) || state.creditedPlatformPauseMs < 0 ||
      state.creditedPlatformPauseMs > VERIFIED_RECOVERY_POLICY_V2.maxPlatformPauseMs ||
      state.effectiveDeadlineAtMs !== base + state.creditedPlatformPauseMs) conflict();
  validateIntervals(state.eligibleOutageIntervalUnion, now);
  const prior = eligible(state.eligibleOutageIntervalUnion, start, hard);
  if (prior.credited !== state.creditedPlatformPauseMs ||
      !sameUnion(prior.union, state.eligibleOutageIntervalUnion)) conflict();
  const next = eligible([...prior.union, ...verifiedIntervals], start, hard);
  if (next.credited < prior.credited) conflict();
  const deadline = base + next.credited;
  return { effectiveDeadlineAtMs: deadline, hardExpiryAtMs: hard,
    creditedPlatformPauseMs: next.credited, newCreditMs: next.credited - prior.credited,
    eligibleOutageIntervalUnion: next.union, deadlineReached: now >= deadline };
}
