import type { AuthoritativeGenerationHistory } from '../ai/generation.js';
import { prepareMainQuestion, prepareFollowUp, planInterview } from '../ai/generation.js';
import { DeterministicFakeSourceResolver } from '../ai/provenance.js';
import type { SourceDescriptor } from '../ai/contracts.js';
import { serializeCanonicalCandidateConfig, serializeCanonicalPromptContext } from '../ai/prompts/builders.js';
import { restrictedMainTemplate, restrictedFollowUpTemplate, restrictedQuestion, restrictedFollowUp,
  RESTRICTED_FIXTURE_POLICY_VERSION } from '../ai/rubrics/restricted.js';
import type { QuestionProposalV1, FollowUpProposalV1 } from '../ai/schemas/proposals.js';
import type { InterviewRecord, QuestionRecord, ResponseRecord } from './storageSchemas.js';
import { ServiceUnavailableError } from '../../core/errors.js';

export type FixtureQuestion = QuestionProposalV1 | FollowUpProposalV1;
export interface FixtureGenerationInput {
  history: AuthoritativeGenerationHistory;
  expected: FixtureQuestion;
  operationId: string;
}
export interface InterviewFixtureProvider {
  generate(input: FixtureGenerationInput): Promise<unknown>;
  evaluate(input: import('../evaluation/grouped.js').GroupedEvaluationInput): Promise<unknown>;
}
function unavailable(): never { throw new ServiceUnavailableError('Fixture generation unavailable'); }

export function authoritativeHistory(row: InterviewRecord, questions: QuestionRecord[], responses: ResponseRecord[]): AuthoritativeGenerationHistory {
  if (questions.length !== row.mainQuestions + row.followUps || responses.length !== row.finalizedAnswers ||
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

/** Reconstruct the canonical prompt sources from committed rows, never request text.
 * This adapter is fixture-only; no real provider credential, permit or transport. */
export function prepareFixtureGeneration(row: InterviewRecord, questions: QuestionRecord[], responses: ResponseRecord[], now: number) {
  if (process.env.NODE_ENV !== 'test' || !row.claim || !row.generationNeeded) unavailable();
  const history = authoritativeHistory(row, questions, responses);
  const intent = row.generationNeeded;
  const resolver = new DeterministicFakeSourceResolver();
  const userId = String(row.userId), interviewId = row.interviewId;
  const record = (recordId: string, kind: 'CANDIDATE_CONFIGURATION' | 'CANDIDATE_RESPONSE', content: string, recordVersion = 'v1'): SourceDescriptor => {
    resolver.registerUserInterviewSource({ userId, interviewId, recordId, recordVersion, kind, content, ancestorRefs: [] });
    return { ref: recordId, kind, inheritedClasses: ['USER_TRANSCRIPT'], ancestorRefs: [],
      scope: { type: 'USER_INTERVIEW', userId, interviewId, recordId, recordVersion } };
  };
  const template = (content: string): SourceDescriptor => {
    const templateId = 'restricted-template';
    resolver.registerServerTemplate({ templateId, templateVersion: RESTRICTED_FIXTURE_POLICY_VERSION, content });
    return { ref: 'template', kind: 'TRUSTED_TEMPLATE', inheritedClasses: [], ancestorRefs: [],
      scope: { type: 'SERVER_TEMPLATE', templateId, templateVersion: RESTRICTED_FIXTURE_POLICY_VERSION } };
  };
  const metadata = { authenticatedUserId: userId, interviewId, operationId: intent.operationId,
    generationEpoch: row.generationEpoch, attemptId: row.claim.nonce, attemptNo: row.attemptsUsedTotal + 1,
    promptVersion: RESTRICTED_FIXTURE_POLICY_VERSION, outputSchemaVersion: intent.purpose === 'FOLLOW_UP' ? 'FollowUpProposal.v1' : 'QuestionProposal.v1',
    maxOutputTokens: 768, estimatedInputTokens: 4096, reasoningProfile: 'NO_REASONING' as const,
    absoluteDeadlineAt: row.claim.deadlineAt.toISOString() };
  if (intent.purpose === 'QUESTION') {
    const plan = planInterview(row.config), ordinal = history.mainQuestions.length;
    const slot = plan.slots[ordinal];
    if (!slot) unavailable();
    const used = plan.slots.slice(0, ordinal);
    const prepared = prepareMainQuestion(history, { now, metadata,
      templateDescriptor: template(restrictedMainTemplate(row.config, ordinal)),
      candidateConfigDescriptor: record('config', 'CANDIDATE_CONFIGURATION', serializeCanonicalCandidateConfig({
        ...row.config, competency: slot.competency })),
      slotContextDescriptor: record('slot', 'CANDIDATE_CONFIGURATION', serializeCanonicalPromptContext({
        assignedSlot: slot, usedSlotIds: used.map(s => s.slotId), usedTopicIds: used.map(s => s.topic),
        usedCompetencyIds: used.map(s => s.competency), difficultyHint: 'MAINTAIN' })),
    }, resolver);
    return { history, expected: restrictedQuestion(row.config, ordinal), validate: prepared.validateProposal };
  }
  if (intent.purpose !== 'FOLLOW_UP') unavailable();
  const parent = history.mainQuestions.at(-1), answer = history.lastFinalizedAnswer;
  if (!parent || !answer || answer.questionId !== parent.questionId) unavailable();
  const ordinal = history.mainQuestions.length - 1;
  const prepared = prepareFollowUp(history, { now, metadata, parentQuestionId: parent.questionId,
    templateDescriptor: template(restrictedFollowUpTemplate(row.config, ordinal)),
    parentContextDescriptor: record('parent', 'CANDIDATE_CONFIGURATION', 'parentQuestionId=' + parent.questionId),
    answerDescriptor: record(answer.recordId, 'CANDIDATE_RESPONSE', answer.answerText, answer.recordVersion),
    finalizedAnswer: answer.answerText,
  }, resolver);
  return { history, expected: restrictedFollowUp(row.config, ordinal, parent.questionId), validate: prepared.validateProposal };
}
