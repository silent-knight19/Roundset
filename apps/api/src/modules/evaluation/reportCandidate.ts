import type { Connection } from 'mongoose';
import { InterviewResourceIdSchema, PremiumReportCandidateSchema, PRACTICE_ANALYTICS_LIMITS,
  type PremiumReportCandidateData } from '@roundset/contracts';
import { HttpError, NotFoundError, ServiceUnavailableError } from '../../core/errors.js';
import { runAuthTransaction } from '../auth/transaction.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { Phase3EntitlementCandidate } from '../entitlements/phase3Candidate.js';
import type { EntitlementService } from '../entitlements/service.js';
import { InterviewStore } from '../interview/store.js';
import type { InterviewRecord, QuestionRecord, ResponseRecord } from '../interview/storageSchemas.js';
import { restrictedQuestion } from '../ai/rubrics/restricted.js';
import { aggregateGroupedScore, parseGroupedScoreDetails, type GroupedScoreDetails } from './grouped.js';
import { DurableEvaluationStore } from './store.js';
import { buildPracticeAnalytics } from './practiceAnalyticsCandidate.js';

const unavailable = () => new ServiceUnavailableError('Report unavailable');
const invalid = () => new HttpError(409, 'REPORT_UNAVAILABLE', 'Detailed report unavailable');

// Authored examples for the exact existing restricted catalog only. No model
// call, no invented candidate facts and no claim that this is the only answer.
const examples: Readonly<Record<string, string>> = Object.freeze({
  idempotency: 'Require an idempotency key scoped to the authenticated actor and operation. Store the canonical request fingerprint and outcome atomically with the mutation under a unique constraint. Concurrent retries replay the committed outcome; reject a reused key with a different payload. Resolve ambiguous commits by looking up the same key.',
  validation: 'Validate size, type, shape and allowed fields at the server boundary, then enforce semantic constraints and authorization against authoritative state. Reject malformed or unknown fields with a safe error. Recheck state-dependent invariants within the write transaction.',
  pagination: 'Choose a deterministic order such as createdAt descending and ID descending. Encode the last pair in an opaque validated cursor and apply a lexicographic range predicate with a matching compound index. Ties use the ID; concurrent inserts may affect visibility, so document snapshot semantics.',
  atomicity: 'Use a database conditional update that claims only an unclaimed resource, or a unique constraint in a transaction. Check the affected-row count; only one writer wins. On ambiguous commit, reconcile the durable operation receipt before retrying.',
  backpressure: 'Use bounded concurrency and a bounded queue, with admission deadlines and cancellation. Reject excess requests with a retryable overload response rather than allocate unbounded memory. Remove cancelled work and measure queue depth and latency.',
  deadlines: 'Propagate an absolute deadline through each asynchronous operation. Derive remaining time at every boundary, use cancellation where available, and fence publication against the current operation and deadline. A late completion cannot update obsolete state.',
  uniqueness: 'Create a database unique index on the canonical business identity, including tenant scope where appropriate. Clean existing duplicates before migration. Treat duplicate-key errors as conflicts or idempotent replay; an application precheck alone is race-prone.',
  indexing: 'Use the query filter, sort and selectivity to choose candidate compound indexes. Compare equality-sort-range and equality-range-sort where appropriate using explain execution statistics and representative distributions. Account for index storage and write amplification.',
  consistency: 'Define the invariants and use one atomic transaction for related state changes, with conditional version checks where concurrent updates matter. Abort on any failed invariant and reconcile ambiguous commits via a durable operation identity.',
  invalidation: 'Commit the authoritative database write before invalidating or versioning the cache entry. Use version-aware population or compare-and-set to prevent an older reader from restoring stale values. Bound TTL and handle failed invalidation without treating cache as authority.',
  stampede: 'Coalesce concurrent refreshes with a bounded per-key lock or single-flight operation and a timeout. Use bounded stale serving only if safe. Release ownership on failure, retry with jitter and avoid unbounded waiting or duplicate refreshes.',
  isolation: 'Authorize access against current server-side ownership and permissions before reading a cache. Include tenant, owner and relevant policy/version in cache keys. Invalidate on permission changes and never serve private data based solely on a cached authorization decision.',
  boundaries: 'Partition valid and invalid input classes; test missing fields, wrong types and unknown fields. At a maximum test max minus one, max and max plus one, including multibyte input if limits are byte-based. Assert safe errors and no unintended writes.',
  race_testing: 'Coordinate concurrent requests with a barrier so both contend for the same last slot. Assert exactly one success and one documented denial, then inspect the durable resource, counters and ledger for one effect and no partial loser writes.',
  failure_testing: 'Inject a timeout or lost acknowledgement after the possible commit. Retry with the same operation identity and inspect the durable receipt and side effects. Verify committed outcomes replay once and uncommitted operations recover without duplicate effects.',
});
// Concrete, criterion-specific coaching for the frozen catalog. An unmet
// score does not establish that a particular concept was absent; phrase each
// suggestion as a goal to verify, not an invented diagnosis.
const coaching: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  idempotency: ['Explain exactly how the request key is scoped and how a committed result is replayed.', 'Walk through two simultaneous retries, a conflicting payload under the same key, and a lost commit acknowledgement.'],
  validation: ['Separate structural validation from authorization and state-dependent business validation.', 'Give a malformed input and an unknown-field example; explain why both fail before the mutation.'],
  pagination: ['Show the stable sort, cursor fields and lexicographic query predicate.', 'Explain tie-breaking and what happens when new records are inserted between pages.'],
  atomicity: ['Describe the conditional database write or uniqueness constraint and how its result selects the winner.', 'Walk through two writers observing the same state and reconciliation after an unknown commit outcome.'],
  backpressure: ['State concrete concurrency and queue bounds and how incoming work is admitted.', 'Describe the full-queue response, cancellation and recovery when workers fail.'],
  deadlines: ['Propagate one absolute deadline and derive remaining time before each asynchronous operation.', 'Explain cancellation and how a publication fence rejects an obsolete late result.'],
  uniqueness: ['Specify the canonical identity and the database unique index that enforces it.', 'Explain how duplicate-key races and pre-existing duplicates during migration are handled.'],
  indexing: ['Relate equality, sort and range ordering to the actual query and index.', 'Compare execution statistics on differing selectivities and account for index write and storage cost.'],
  consistency: ['Identify the invariant and the exact set of records that must commit together.', 'Explain transaction abort, competing versions and reconciliation after an ambiguous outcome.'],
  invalidation: ['Explain the ordering of the database commit and cache invalidation or version update.', 'Walk through an old read attempting to repopulate the cache after a newer write.'],
  stampede: ['Explain how one refresh is selected and how waiting work is bounded.', 'Describe lock timeout, leader failure and safe retry or stale-serving behavior.'],
  isolation: ['Explain ownership-aware cache keys and server-side authorization before reading cached data.', 'Describe permission revocation and why a prior cache hit cannot substitute for current access checks.'],
  boundaries: ['List valid and invalid equivalence classes, including the exact maximum and adjacent inputs.', 'Include malformed, unknown and multibyte inputs and assert that rejected cases cause no mutation.'],
  race_testing: ['Describe a barrier that makes two operations compete for the same last slot.', 'Verify durable counters, receipts and resource state, including the losing operation and absence of partial writes.'],
  failure_testing: ['Describe how to inject a lost acknowledgement after the possible database commit.', 'Retry the same operation identity and verify replay, no duplicate effect and recovery of genuinely uncommitted work.'],
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const validDate = (d: Date) => Number.isFinite(d.getTime());

/** Build only from server-loaded, completed immutable history and validated
 * score details. Follow-ups contribute to the parent rubric, not extra grades. */
export function buildReportCandidate(row: InterviewRecord, completedAt: number,
  questions: QuestionRecord[], responses: ResponseRecord[], raw: GroupedScoreDetails,
  options?: { allowRuntime?: boolean }) {
  if (!options?.allowRuntime && process.env.NODE_ENV !== 'test') throw unavailable();
  const details = parseGroupedScoreDetails(raw);
  if (row.status !== 'COMPLETED' || row.slotActive || row.claim || row.generationNeeded ||
      details.interviewId !== row.interviewId || details.completedAt !== completedAt ||
      !Number.isSafeInteger(completedAt) || questions.length !== row.mainQuestions + row.followUps ||
      responses.length !== row.finalizedAnswers || details.questions.length !== row.mainQuestions) throw invalid();
  const owned = (v: QuestionRecord | ResponseRecord) =>
    v.interviewId === row.interviewId && String(v.userId) === String(row.userId);
  if (questions.some(q => !owned(q) || !validDate(q.createdAt) || q.createdAt.getTime() > completedAt) ||
      responses.some(r => !owned(r) || !validDate(r.finalizedAt) || r.finalizedAt.getTime() > completedAt) ||
      new Set(questions.map(q => q.questionId)).size !== questions.length ||
      new Set(questions.map(q => q.turnId)).size !== questions.length ||
      new Set(questions.map(q => q.version)).size !== questions.length ||
      new Set(responses.map(r => r.turnId)).size !== responses.length ||
      new Set(responses.map(r => r.publicSequence)).size !== responses.length) throw invalid();
  const ordered = [...questions].sort((a, b) => a.version - b.version);
  const byTurn = new Map(responses.map(r => [r.turnId, r]));
  const mains = ordered.filter(q => q.proposal.schemaVersion === 'QuestionProposal.v1');
  if (mains.length !== row.mainQuestions || responses.some(r =>
    !ordered.some(q => q.turnId === r.turnId && q.questionId === r.questionId &&
      q.createdAt <= r.finalizedAt))) throw invalid();
  let parent: string | null = null;
  let lastSequence = -1;
  const transcript = ordered.map(q => {
    const main = q.proposal.schemaVersion === 'QuestionProposal.v1';
    if (q.proposal.schemaVersion === 'QuestionProposal.v1') parent = q.questionId;
    else if (q.proposal.parentQuestionId !== parent || parent === null) throw invalid();
    const r = byTurn.get(q.turnId);
    if (r && (r.publicSequence <= lastSequence || r.questionId !== q.questionId)) throw invalid();
    if (r) lastSequence = r.publicSequence;
    return { questionId: q.questionId, turnId: q.turnId, parentQuestionId: main ? null : parent,
      question: q.proposal.text, askedAt: q.createdAt.toISOString(), answer: r?.answerText ?? null,
      answeredAt: r?.finalizedAt.toISOString() ?? null };
  });
  const scores = mains.map((q, index) => {
    const d = details.questions[index];
    if (!d || d.questionId !== q.questionId || !byTurn.has(q.turnId) || q.proposal.schemaVersion !== 'QuestionProposal.v1') throw invalid();
    const expected = options?.allowRuntime ? q.proposal : restrictedQuestion(row.config, index);
    if (!options?.allowRuntime && !same(q.proposal, expected)) throw invalid();
    const concept = expected.expectedConcepts[0] ?? '';
    const example = examples[concept] ?? `Address ${expected.expectedConcepts.join(', ')} with concrete invariants, trade-offs, and failure handling.`;
    const tips = coaching[concept] ?? [
      'State the core invariant and boundary conditions explicitly.',
      'Explain failure modes, concurrency edge cases, and verification.',
    ];
    if (d.criteria.length !== expected.scoringRubric.length) throw invalid();
    const related = transcript.filter(t => t.questionId === q.questionId || t.parentQuestionId === q.questionId);
    const criteria = d.criteria.map((c, i) => {
      const rubric = expected.scoringRubric[i];
      if (!rubric || !same(rubric, { criterion: c.criterion, maxPoints: c.maxPoints, description: c.description }) ||
          c.evidence.some(e => !related.some(t => t.turnId === e.turnId && t.answer?.includes(e.quote)))) throw invalid();
      return { criterion: c.criterion, requirement: c.description, score: c.scoreTenths / 10,
        maxScore: c.maxPoints, evidence: c.evidence.map(e => ({ turnId: e.turnId, quote: e.quote })),
        improvement: c.scoreTenths < c.maxPoints * 10
          ? (tips[c.criterion === 'correctness' ? 0 : 1] ?? c.description)
          : null };
    });
    return { questionId: q.questionId, score: d.scoreTenths / 10, criteria,
      modelAnswer: example, modelAnswerSource: 'RESTRICTED_REFERENCE_V1' as const };
  });
  return PremiumReportCandidateSchema.parse({ schemaVersion: 'PremiumReportCandidate.v1', interviewId: row.interviewId,
    completedAt: new Date(completedAt).toISOString(), overallScore: aggregateGroupedScore(details),
    transcript: transcript.map(t => {
      const score = scores.find(s => s.questionId === (t.parentQuestionId ?? t.questionId));
      if (!score) throw invalid();
      return { ...t, scoredQuestionId: score.questionId,
        annotations: score.criteria.flatMap(c => c.evidence.filter(e => e.turnId === t.turnId)
          .map(e => ({ criterion: c.criterion, quote: e.quote }))) };
    }), scores, scoringPolicy: 'MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE' });
}
export type PremiumReportCandidate = PremiumReportCandidateData;

/** Explicit disposable-replica composition. No application/server mounting.
 * The same transaction checks fresh session, current entitlement and ownership.
 * Reads never create scores or make AI requests. No additional stored report
 * copies; existing purge guard continues to block unhandled source data. */
export class ReportCandidateService {
  private constructor(private readonly conn: Connection, private readonly entitlements: Phase3EntitlementCandidate | EntitlementService,
    private readonly interviews: InterviewStore, private readonly evaluations: DurableEvaluationStore,
    private readonly allowRuntime = false) {}
  static async createFixture(conn: Connection) {
    if (process.env.NODE_ENV !== 'test' || conn.name !== 'roundset_test' || conn.host !== '127.0.0.1') throw unavailable();
    const evaluations = await DurableEvaluationStore.createReplicaFixture(conn);
    const interviews = new InterviewStore(conn);
    await interviews.initialize();
    const entitlements = new Phase3EntitlementCandidate(conn);
    await entitlements.initialize();
    return new ReportCandidateService(conn, entitlements, interviews, evaluations, false);
  }
  static async createProduction(conn: Connection, entitlements: EntitlementService, interviews: InterviewStore, evaluations: DurableEvaluationStore) {
    if (conn.readyState !== 1) throw unavailable();
    return new ReportCandidateService(conn, entitlements, interviews, evaluations, true);
  }
  async practiceAnalytics(claims: AccessTokenPayload) {
    if (!this.allowRuntime && process.env.NODE_ENV !== 'test') throw unavailable();
    return runAuthTransaction(this.conn, async tx => {
      await this.entitlements.requirePremium(claims, tx);
      const rows = await this.interviews.history(claims.sub, PRACTICE_ANALYTICS_LIMITS.historyRows + 1, null, tx);
      const items: Parameters<typeof buildPracticeAnalytics>[0][number][] = [];
      for (const row of rows.slice(0, PRACTICE_ANALYTICS_LIMITS.historyRows)) {
        let report: PremiumReportCandidateData | null = null;
        if (row.status === 'COMPLETED') {
          const at = (await this.interviews.completedAt(claims.sub, row.interviewId, tx)).getTime();
          const details = await this.evaluations.reportDetailsForFixture(claims.sub, row.interviewId, at, row.generationEpoch, tx);
          if (details) report = buildReportCandidate(row, at,
            await this.interviews.questions(claims.sub, row.interviewId, tx),
            await this.interviews.responses(claims.sub, row.interviewId, tx), details, { allowRuntime: this.allowRuntime });
        }
        items.push({ interviewId: row.interviewId, config: row.config, status: row.status, report });
      }
      return buildPracticeAnalytics(items, rows.length > PRACTICE_ANALYTICS_LIMITS.historyRows);
    });
  }
  async read(claims: AccessTokenPayload, interviewId: string): Promise<PremiumReportCandidate> {
    if ((!this.allowRuntime && process.env.NODE_ENV !== 'test') || !InterviewResourceIdSchema.safeParse(interviewId).success) throw unavailable();
    return runAuthTransaction(this.conn, async tx => {
      await this.entitlements.requirePremium(claims, tx);
      const row = await this.interviews.get(claims.sub, interviewId, tx);
      if (row.status !== 'COMPLETED') throw new NotFoundError();
      const completedAt = (await this.interviews.completedAt(claims.sub, interviewId, tx)).getTime();
      const details = await this.evaluations.reportDetailsForFixture(claims.sub, interviewId, completedAt, row.generationEpoch, tx);
      if (!details) throw invalid();
      const questions = await this.interviews.questions(claims.sub, interviewId, tx);
      const responses = await this.interviews.responses(claims.sub, interviewId, tx);
      const report = buildReportCandidate(row, completedAt, questions, responses, details, { allowRuntime: this.allowRuntime });
      return report;
    });
  }
}
