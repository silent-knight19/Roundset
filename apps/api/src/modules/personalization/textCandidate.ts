import type { Connection } from 'mongoose';
import { InterviewTrackTopics, JdCandidateRequestSchema, JdCandidateSchema, PersonalizationSkillSchema,
  ResumeTextCandidateRequestSchema, ResumeTextCandidateSchema,
  type InterviewTopic, type PersonalizationSkill } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../../core/errors.js';
import { fenceAuthorizedMutation, type RequiredConsent } from '../auth/authorizationFence.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { Phase3EntitlementCandidate } from '../entitlements/phase3Candidate.js';
import type { EntitlementService } from '../entitlements/service.js';
import { scanRepositoryFixture, type RepositoryFixtureTransport } from './repositoryCandidate.js';
import { RepositoryLiveCandidate } from './repositoryLiveCandidate.js';
import { allocatePersonalizedPlan } from './planCandidate.js';

const aliases: Record<PersonalizationSkill, RegExp> = {
  REST_API: /\b(?:rest(?:ful)?|apis?)\b/i, HTTP: /\bhttps?\b/i,
  TYPESCRIPT: /\btypescript\b/i, JAVASCRIPT: /\bjavascript\b/i,
  NODE_JS: /\bnode(?:\.js|js)\b/i, REACT: /\breact(?:\.js|js)?\b/i,
  CONCURRENCY: /\b(?:concurrency|concurrent|multithreading|race conditions?)\b/i,
  REDIS: /\bredis\b/i, CACHING: /\b(?:cache|caches|caching)\b/i,
  TESTING: /\b(?:testing|unit tests?|integration tests?|jest|vitest)\b/i,
  SQL: /\b(?:sql|postgresql|mysql)\b/i,
  DATA_MODELING: /\b(?:data model(?:ing|ling)?|database design|schema design)\b/i,
  DISTRIBUTED_SYSTEMS: /\bdistributed systems?\b/i,
};
const topicSkills: Record<InterviewTopic, readonly PersonalizationSkill[]> = {
  api_design: ['REST_API', 'HTTP', 'NODE_JS', 'REACT'],
  concurrency: ['CONCURRENCY', 'DISTRIBUTED_SYSTEMS'],
  caching: ['REDIS', 'CACHING'],
  testing: ['TESTING'],
  data_modeling: ['SQL', 'DATA_MODELING'],
};
const unavailable = () => new ServiceUnavailableError('Personalization unavailable');
function isolated(allowRuntime = false) { if (!allowRuntime && process.env.NODE_ENV !== 'test') throw unavailable(); }
function mentions(text: string) {
  // Fixed regexes only. No user-supplied pattern, parser, execution or inference.
  return PersonalizationSkillSchema.options.filter(s => aliases[s].test(text));
}
export function extractResumeMentions(raw: unknown, allowRuntime = false) {
  isolated(allowRuntime);
  const input = ResumeTextCandidateRequestSchema.safeParse(raw);
  if (!input.success) throw new InvalidInputError('Invalid extracted text');
  return ResumeTextCandidateSchema.parse({ schemaVersion: 'ResumeTextCandidate.v1',
    detectedSkills: mentions(input.data.extractedText), reviewRequired: true, evidenceType: 'KEYWORD_MENTION_ONLY' });
}
export function suggestPracticeTopics(raw: unknown, allowRuntime = false) {
  isolated(allowRuntime);
  const input = JdCandidateRequestSchema.safeParse(raw);
  if (!input.success) throw new InvalidInputError('Invalid job description');
  const { role, track, jobDescription, reviewedSkills } = input.data;
  const mentionedSkills = mentions(jobDescription);
  const reviewed = new Set(reviewedSkills);
  const matchingSkills = mentionedSkills.filter(s => reviewed.has(s));
  const unconfirmedSkills = mentionedSkills.filter(s => !reviewed.has(s));
  const scores = InterviewTrackTopics[track].map(topic => ({
    topic, score: 1 + topicSkills[topic].filter(s => mentionedSkills.includes(s)).length +
      topicSkills[topic].filter(s => unconfirmedSkills.includes(s)).length,
  }));
  const sum = scores.reduce((n, s) => n + s.score, 0);
  // Allocate positive integer percentages by largest remainder, stable on ties.
  const parts = scores.map((s, i) => {
    const exact = (100 - scores.length) * s.score / sum;
    return { topic: s.topic, weight: 1 + Math.floor(exact), remainder: exact - Math.floor(exact), i };
  });
  const remaining = 100 - parts.reduce((n, p) => n + p.weight, 0);
  const ranked = [...parts].sort((a, b) => b.remainder - a.remainder || a.i - b.i);
  for (let i = 0; i < remaining; i++) ranked[i]!.weight++;
  return JdCandidateSchema.parse({ schemaVersion: 'JdCandidate.v1', role, track,
    mentionedSkills, matchingSkills, unconfirmedSkills, topics: parts.map(({ topic, weight }) => ({ topic, weight })),
    method: 'KEYWORD_PRACTICE_SUGGESTION', reviewRequired: true });
}

/** Stateless, isolated preview only. No raw text persisted or transmitted to AI. */
export class PersonalizationTextCandidate {
  private constructor(private readonly conn: Connection, private readonly consent: RequiredConsent,
    private readonly premium: Phase3EntitlementCandidate | EntitlementService,
    private readonly repositoryTransport?: RepositoryFixtureTransport | RepositoryLiveCandidate,
    private readonly allowRuntime = false) {}
  static async createFixture(conn: Connection, consent: RequiredConsent, repositoryTransport?: RepositoryFixtureTransport | RepositoryLiveCandidate) {
    isolated();
    if (conn.name !== 'roundset_test' || conn.host !== '127.0.0.1' || !consent?.policyId?.trim() || !consent.version?.trim())
      throw unavailable();
    const premium = new Phase3EntitlementCandidate(conn);
    await premium.initialize();
    return new PersonalizationTextCandidate(conn, Object.freeze({ ...consent }), premium, repositoryTransport, false);
  }
  static async createProduction(conn: Connection, consent: RequiredConsent, entitlements: EntitlementService) {
    if (conn.readyState !== 1 || !consent?.policyId?.trim() || !consent.version?.trim()) throw unavailable();
    const repo = RepositoryLiveCandidate.createProduction(mentions);
    return new PersonalizationTextCandidate(conn, Object.freeze({ ...consent }), entitlements, repo, true);
  }
  /** Explicit public-network rehearsal only; never default app composition. */
  static async createPublicRepositoryFixture(conn: Connection, consent: RequiredConsent, allowPublicNetwork: true) {
    return this.createFixture(conn, consent, RepositoryLiveCandidate.createNetworkFixture(mentions, allowPublicNetwork));
  }
  private async authorize<T>(claims: AccessTokenPayload, work: () => T): Promise<T> {
    isolated(this.allowRuntime);
    return runAuthTransaction(this.conn, async tx => {
      await this.premium.requirePremium(claims, tx);
      await fenceAuthorizedMutation(this.conn, claims, tx, this.consent);
      return work();
    });
  }
  resume(claims: AccessTokenPayload, raw: unknown) {
    return this.authorize(claims, () => extractResumeMentions(raw, this.allowRuntime));
  }
  jd(claims: AccessTokenPayload, input: unknown) {
    return this.authorize(claims, () => suggestPracticeTopics(input, this.allowRuntime));
  }
  plan(claims: AccessTokenPayload, input: unknown) {
    return this.authorize(claims, () => allocatePersonalizedPlan(input));
  }
  async repository(claims: AccessTokenPayload, input: unknown) {
    await this.authorize(claims, () => undefined);
    if (!this.repositoryTransport) throw unavailable();
    // No transaction held across remote I/O. Reauthorize before disclosing.
    const summary = this.repositoryTransport instanceof RepositoryLiveCandidate
      ? await this.repositoryTransport.scan(input)
      : await scanRepositoryFixture(input, this.repositoryTransport, mentions);
    return this.authorize(claims, () => summary);
  }
}
