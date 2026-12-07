import { createHash } from 'node:crypto';
import type { AuthoritativeGenerationHistory } from '../ai/generation.js';
import { prepareMainQuestion, prepareFollowUp, planInterview } from '../ai/generation.js';
import type { AuthoritativeSourceResolver, AuthoritativeUserInterviewRecord, AuthoritativeServerTemplateRecord } from '../ai/provenance.js';
import type { GenerationIntent, SourceDescriptor } from '../ai/contracts.js';
import { serializeCanonicalCandidateConfig, serializeCanonicalPromptContext } from '../ai/prompts/builders.js';
import { restrictedMainTemplate, restrictedFollowUpTemplate, restrictedQuestion, restrictedFollowUp,
  RESTRICTED_FIXTURE_POLICY_VERSION } from '../ai/rubrics/restricted.js';
import type { QuestionProposalV1, FollowUpProposalV1 } from '../ai/schemas/proposals.js';
import type { InterviewRecord, QuestionRecord, ResponseRecord } from './storageSchemas.js';
import { ServiceUnavailableError } from '../../core/errors.js';
import { operationDigest } from './operations.js';

export type FixtureQuestion = QuestionProposalV1 | FollowUpProposalV1;
export interface FixtureGenerationInput {
  history: AuthoritativeGenerationHistory;
  expected: FixtureQuestion;
  operationId: string;
  intent: GenerationIntent;
}
export interface InterviewFixtureProvider {
  generate(input: FixtureGenerationInput): Promise<unknown>;
  evaluate(input: import('../evaluation/grouped.js').GroupedEvaluationInput): Promise<unknown>;
}
function unavailable(): never { throw new ServiceUnavailableError('Fixture generation unavailable'); }

export function authoritativeHistory(row: InterviewRecord, questions: QuestionRecord[], responses: ResponseRecord[]): AuthoritativeGenerationHistory {
  if (questions.filter(q => q.proposal.schemaVersion === 'QuestionProposal.v1').length !== row.mainQuestions ||
      questions.filter(q => q.proposal.schemaVersion === 'FollowUpProposal.v1').length !== row.followUps ||
      questions.length !== row.mainQuestions + row.followUps || responses.length !== row.finalizedAnswers ||
      new Set(questions.map(q => q.questionId)).size !== questions.length ||
      new Set(questions.map(q => q.turnId)).size !== questions.length ||
      new Set(responses.map(a => a.turnId)).size !== responses.length ||
      questions.some((q, i) => i > 0 && q.version <= questions[i - 1]!.version) ||
      responses.some((a, i) => i > 0 && a.publicSequence <= responses[i - 1]!.publicSequence) ||
      questions.some(q => !q.userId.equals(row.userId) || q.interviewId !== row.interviewId) ||
      responses.some(a => !a.userId.equals(row.userId) || a.interviewId !== row.interviewId ||
        !questions.some(q => q.questionId === a.questionId && q.turnId === a.turnId))) unavailable();
  const last = responses.at(-1);
  return { config: row.config,
    mainQuestions: questions.flatMap(q => q.proposal.schemaVersion === 'QuestionProposal.v1' ?
      [{ questionId: q.questionId, proposal: q.proposal }] : []),
    followUps: questions.flatMap(q => q.proposal.schemaVersion === 'FollowUpProposal.v1' ? [q.proposal] : []),
    finalizedAnswers: row.finalizedAnswers, attemptsUsedTotal: row.attemptsUsedTotal,
    ...(last ? { lastFinalizedAnswer: { questionId: last.questionId, turnId: last.turnId,
      recordId: last.turnId, recordVersion: String(last.revision), answerText: last.answerText } } : {}),
  };
}

type Metadata = Parameters<typeof prepareMainQuestion>[1]['metadata'];
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** Reconstruct only the server-selected source set from immutable, owner-scoped
 * rows. No caller-supplied message text, template text or transcript is trusted.
 * The resolver has no mutable registration API or network access. */
export function preparePersistedGeneration(row: InterviewRecord, questions: QuestionRecord[], responses: ResponseRecord[],
  now: number, metadata: Metadata) {
  if (!row.claim || !row.generationNeeded || !row.planSnapshot || row.currentQuestionId !== null ||
      (row.status !== 'READY' && row.status !== 'ACTIVE') ||
      metadata.authenticatedUserId !== String(row.userId) || metadata.interviewId !== row.interviewId ||
      metadata.operationId !== row.generationNeeded.operationId || metadata.generationEpoch !== row.generationEpoch ||
      (metadata.attemptNo !== row.attemptsUsedTotal + 1 && metadata.attemptNo !== row.attemptsUsedTotal) ||
      Date.parse(metadata.absoluteDeadlineAt) > row.claim.deadlineAt.getTime() ||
      Date.parse(metadata.absoluteDeadlineAt) > row.claim.leaseUntil.getTime()) unavailable();
  const history = authoritativeHistory(row, questions, responses);
  const plan = planInterview(row.config);
  if (operationDigest('PLAN', row.interviewId, plan) !== operationDigest('PLAN', row.interviewId, row.planSnapshot) ||
      (row.status === 'READY' ? row.generationNeeded.closedTurnId !== null || history.finalizedAnswers !== 0 :
        !history.lastFinalizedAnswer || history.lastFinalizedAnswer.turnId !== row.generationNeeded.closedTurnId)) unavailable();
  // For a freshness re-read after admission, reconstruct the exact pre-admission
  // input. The durable count is still checked above; this never increments it.
  const prior = { ...history, attemptsUsedTotal: metadata.attemptNo - 1 };
  const intent = row.generationNeeded;
  const userId = String(row.userId), interviewId = row.interviewId;
  const records: AuthoritativeUserInterviewRecord[] = [];
  const templates: AuthoritativeServerTemplateRecord[] = [];
  const resolver: AuthoritativeSourceResolver = {
    resolveUserInterviewSource(query) {
      const record = records.find(r => r.userId === query.userId && r.interviewId === query.interviewId &&
        r.recordId === query.recordId && r.recordVersion === query.recordVersion);
      return record ? structuredClone(record) : null;
    },
    resolveServerTemplate(query) {
      const record = templates.find(r => r.templateId === query.templateId && r.templateVersion === query.templateVersion);
      return record ? structuredClone(record) : null;
    },
    resolveSyntheticFixture() { return null; },
  };
  const record = (recordId: string, kind: 'CANDIDATE_CONFIGURATION' | 'CANDIDATE_RESPONSE',
    content: string, recordVersion = RESTRICTED_FIXTURE_POLICY_VERSION): SourceDescriptor => {
    records.push({ userId, interviewId, recordId, recordVersion, kind, content, ancestorRefs: [] });
    return { ref: recordId, kind, inheritedClasses: ['USER_TRANSCRIPT'], ancestorRefs: [],
      scope: { type: 'USER_INTERVIEW', userId, interviewId, recordId, recordVersion } };
  };
  const template = (content: string): SourceDescriptor => {
    // Server template identity binds exact canonical content, not a generic
    // version alias shared by different question slots.
    const templateId = 'restricted-' + digest(content).slice(0, 32);
    templates.push({ templateId, templateVersion: RESTRICTED_FIXTURE_POLICY_VERSION, content });
    return { ref: 'template', kind: 'TRUSTED_TEMPLATE', inheritedClasses: [], ancestorRefs: [],
      scope: { type: 'SERVER_TEMPLATE', templateId, templateVersion: RESTRICTED_FIXTURE_POLICY_VERSION } };
  };
  if (intent.purpose === 'QUESTION' || (row.status === 'READY' && intent.purpose === 'START_BUNDLE')) {
    const ordinal = history.mainQuestions.length, slot = plan.slots[ordinal];
    if (!slot) unavailable();
    const used = plan.slots.slice(0, ordinal);
    const input = {
      templateDescriptor: template(restrictedMainTemplate(row.config, ordinal)),
      candidateConfigDescriptor: record('config-' + slot.slotId, 'CANDIDATE_CONFIGURATION', serializeCanonicalCandidateConfig({
        ...row.config, competency: slot.competency })),
      slotContextDescriptor: record('context-' + slot.slotId, 'CANDIDATE_CONFIGURATION', serializeCanonicalPromptContext({
        assignedSlot: slot, usedSlotIds: used.map(s => s.slotId), usedTopicIds: used.map(s => s.topic),
        usedCompetencyIds: used.map(s => s.competency), difficultyHint: 'MAINTAIN' })),
    };
    const prepared = prepareMainQuestion(prior, { ...input, now, metadata }, resolver);
    return { kind: 'QUESTION' as const, input, history: prior, resolver, intent: prepared.intent, expected: restrictedQuestion(row.config, ordinal), validate: prepared.validateProposal };
  }
  if (intent.purpose !== 'FOLLOW_UP') unavailable();
  const parent = history.mainQuestions.at(-1), answer = history.lastFinalizedAnswer;
  if (!parent || !answer || answer.questionId !== parent.questionId) unavailable();
  const ordinal = history.mainQuestions.length - 1;
  const input = { parentQuestionId: parent.questionId,
    templateDescriptor: template(restrictedFollowUpTemplate(row.config, ordinal)),
    parentContextDescriptor: record('parent-' + digest(parent.questionId).slice(0, 32), 'CANDIDATE_CONFIGURATION', 'parentQuestionId=' + parent.questionId),
    answerDescriptor: record(answer.recordId, 'CANDIDATE_RESPONSE', answer.answerText, answer.recordVersion),
    finalizedAnswer: answer.answerText,
  };
  const prepared = prepareFollowUp(prior, { ...input, now, metadata }, resolver);
  return { kind: 'FOLLOW_UP' as const, input, history: prior, resolver, intent: prepared.intent, expected: restrictedFollowUp(row.config, ordinal, parent.questionId), validate: prepared.validateProposal };
}

/** Actual owner/interview/version source reconstruction for the transaction
 * port. Exact canonical intent comparison prevents arbitrary source selection
 * or omission. This is not provider consent or an egress permit. */
export function resolvePersistedGenerationSources(row: InterviewRecord, questions: QuestionRecord[],
  responses: ResponseRecord[], intent: GenerationIntent, now: number): AuthoritativeSourceResolver {
  if (!row.generationNeeded || (intent.purpose !== row.generationNeeded.purpose &&
      !(row.status === 'READY' && row.generationNeeded.purpose === 'START_BUNDLE' && intent.purpose === 'QUESTION'))) unavailable();
  const prepared = preparePersistedGeneration(row, questions, responses, now, {
    authenticatedUserId: String(row.userId), interviewId: intent.interviewId, operationId: intent.operationId,
    generationEpoch: intent.generationEpoch, attemptId: intent.attemptId, attemptNo: intent.attemptNo,
    promptVersion: intent.promptVersion, outputSchemaVersion: intent.outputSchemaVersion,
    maxOutputTokens: intent.maxOutputTokens, estimatedInputTokens: intent.estimatedInputTokens,
    reasoningProfile: intent.reasoningProfile, absoluteDeadlineAt: intent.absoluteDeadlineAt,
  });
  if (operationDigest('GENERATION', row.interviewId, prepared.intent) !== operationDigest('GENERATION', row.interviewId, intent)) unavailable();
  return prepared.resolver;
}

/** Only the isolated controller may invoke its injected deterministic fixture.
 * Actual provider admission remains separately gated. */
export function prepareFixtureGeneration(row: InterviewRecord, questions: QuestionRecord[], responses: ResponseRecord[], now: number) {
  if (process.env.NODE_ENV !== 'test' || !row.claim || !row.generationNeeded) unavailable();
  return preparePersistedGeneration(row, questions, responses, now, {
    authenticatedUserId: String(row.userId), interviewId: row.interviewId, operationId: row.generationNeeded.operationId,
    generationEpoch: row.generationEpoch, attemptId: row.claim.nonce, attemptNo: row.attemptsUsedTotal + 1,
    promptVersion: RESTRICTED_FIXTURE_POLICY_VERSION, outputSchemaVersion: row.generationNeeded.purpose === 'FOLLOW_UP' ? 'FollowUpProposal.v1' : 'QuestionProposal.v1',
    maxOutputTokens: 768, estimatedInputTokens: 4096, reasoningProfile: 'NO_REASONING',
    absoluteDeadlineAt: row.claim.deadlineAt.toISOString(),
  });
}
