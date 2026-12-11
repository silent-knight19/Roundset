import { InterviewConfigSchema, PremiumReportCandidateSchema, PracticeAnalyticsCandidateSchema,
  PRACTICE_ANALYTICS_LIMITS as L, type InterviewConfig, type PremiumReportCandidateData,
  type PracticeAnalyticsCandidateData } from '@roundset/contracts';
import { ServiceUnavailableError } from '../../core/errors.js';

type Item = { interviewId: string; config: InterviewConfig; status: string; report: PremiumReportCandidateData | null };
type Cohort = PracticeAnalyticsCandidateData['cohorts'][number];
const unavailable = () => new ServiceUnavailableError('Practice analytics unavailable');
function order(a: { completedAt: string; interviewId: string }, b: typeof a) {
  return Date.parse(b.completedAt) - Date.parse(a.completedAt) ||
    (a.interviewId < b.interviewId ? 1 : a.interviewId > b.interviewId ? -1 : 0);
}
/** Internal projection of receipt-bound reports, not arbitrary user/model
 * scores. No cross-cohort comparison, no raw transcript output or mastery
 * estimates. Missing detail is not a zero score. */
export function buildPracticeAnalytics(items: readonly Item[], hasOlderHistory: boolean): PracticeAnalyticsCandidateData {
  if (process.env.NODE_ENV !== 'test' || items.length > L.historyRows ||
      new Set(items.map(i => i.interviewId)).size !== items.length) throw unavailable();
  const groups = new Map<string, { config: InterviewConfig; reports: PremiumReportCandidateData[] }>();
  let completed = 0, integrityTerminated = 0, other = 0, withoutDetailedEvaluation = 0;
  for (const item of items) {
    const config = InterviewConfigSchema.parse(item.config);
    if (item.status !== 'COMPLETED') {
      if (item.report !== null) throw unavailable();
      if (item.status === 'TERMINATED_INTEGRITY') integrityTerminated++;
      else other++;
      continue;
    }
    completed++;
    if (item.report === null) { withoutDetailedEvaluation++; continue; }
    const report = PremiumReportCandidateSchema.parse(item.report);
    if (report.interviewId !== item.interviewId) throw unavailable();
    const key = JSON.stringify([config.role, config.track, config.topic, config.difficulty,
      config.mode, config.durationMinutes, report.scores.length]);
    const group = groups.get(key) ?? { config, reports: [] };
    group.reports.push(report); groups.set(key, group);
  }
  const cohorts: Cohort[] = [];
  for (const group of groups.values()) {
    const reports = [...group.reports].sort(order);
    const latest = reports[0]!;
    const attempts = reports.map(r => ({ interviewId: r.interviewId, completedAt: r.completedAt, score: r.overallScore }));
    const scores = attempts.map(a => Math.round(a.score * 10));
    // Select only an actual unmet rubric criterion from the latest attempt;
    // compare normalized gaps, stable question/criterion order on ties.
    const gaps = latest.scores.flatMap((q, i) => q.criteria.flatMap(c =>
      c.improvement === null ? [] : [{ questionOrdinal: i + 1, criterion: c.criterion,
        score: c.score, maxScore: c.maxScore, guidance: c.improvement }]));
    gaps.sort((a, b) => (b.maxScore * 10 - Math.round(b.score * 10)) * a.maxScore -
      (a.maxScore * 10 - Math.round(a.score * 10)) * b.maxScore);
    cohorts.push({ config: group.config, mainQuestionCount: latest.scores.length, attempts,
      averageScore: Math.round(scores.reduce((n, v) => n + v, 0) / scores.length) / 10,
      changeTenths: scores.length >= 2 ? scores[0]! - scores[1]! : null,
      latestPracticeFocus: gaps[0] ?? null });
  }
  cohorts.sort((a, b) => order(a.attempts[0]!, b.attempts[0]!));
  return PracticeAnalyticsCandidateSchema.parse({ schemaVersion: 'PracticeAnalyticsCandidate.v1',
    scope: 'RECENT_HISTORY_ONLY', scoringPolicy: 'MAIN_QUESTIONS_WITH_FOLLOW_UP_EVIDENCE',
    scanned: items.length, completed, integrityTerminated, other, withoutDetailedEvaluation,
    hasOlderHistory, cohorts, coachingMethod: 'CURATED_RUBRIC_GUIDANCE', mastery: 'NOT_ESTIMATED' });
}
