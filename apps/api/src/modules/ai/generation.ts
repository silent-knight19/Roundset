import { INTERVIEW_MVP_POLICY as P, InterviewConfigSchema } from '@roundset/contracts';
import { SanitizedAiError, type GenerationIntent } from './contracts.js';
import type { AuthoritativeSourceResolver } from './provenance.js';
import { allocateRestrictedPlan, buildRestrictedMainPrompt, buildRestrictedFollowUpPrompt,
  restrictedQuestion, restrictedFollowUp, validateRestrictedQuestion, validateRestrictedFollowUp,
  RESTRICTED_FIXTURE_POLICY_VERSION } from './rubrics/restricted.js';
import type { QuestionProposalV1, FollowUpProposalV1 } from './schemas/proposals.js';
import type { BuildPromptResult } from './prompts/builders.js';

const invalid = () => new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Question generation state invalid');
const identifier = (v: string) => /^[A-Za-z0-9_-]{1,64}$/.test(v);
type Main = { questionId: string; proposal: QuestionProposalV1 };
export interface AuthoritativeGenerationHistory {
  config: unknown;
  mainQuestions: readonly Main[];
  followUps: readonly FollowUpProposalV1[];
  finalizedAnswers: number;
  attemptsUsedTotal: number;
  /** Chat 2 supplies the immutable finalized turn and its source record identity. */
  lastFinalizedAnswer?: { questionId: string; turnId: string; recordId: string; recordVersion: string; answerText: string };
}
type MainPrompt = Parameters<typeof buildRestrictedMainPrompt>[0];
type FollowPrompt = Parameters<typeof buildRestrictedFollowUpPrompt>[0];
type Metadata = MainPrompt['metadata'];
export interface PreparedGeneration<T> {
  intent: GenerationIntent;
  requestIdentity: string;
  policyVersion: typeof RESTRICTED_FIXTURE_POLICY_VERSION;
  validateProposal(raw: unknown, now: number): T;
}

/** Deterministic server plan. No extra PLAN inference consumes the scarce
 * sixth evaluation slot. Existing canonical policy does not differentiate
 * difficulty text and does not admit unrestricted model-authored rubrics. */
export function planInterview(config: unknown) { return allocateRestrictedPlan(config); }

function assertWindow(metadata: Metadata, now: number) {
  const deadline = Date.parse(metadata.absoluteDeadlineAt);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(deadline) || now >= deadline)
    throw new SanitizedAiError('AI_TIMEOUT', 'Generation deadline exhausted');
  if (!identifier(metadata.interviewId) || !identifier(metadata.operationId) || !identifier(metadata.attemptId) ||
      !metadata.authenticatedUserId || !metadata.promptVersion || !metadata.outputSchemaVersion ||
      !Number.isSafeInteger(metadata.generationEpoch) || metadata.generationEpoch < 0 ||
      !Number.isSafeInteger(metadata.attemptNo) || metadata.attemptNo < 1 || metadata.attemptNo >= P.maxProviderAttempts ||
      !Number.isSafeInteger(metadata.maxOutputTokens) || metadata.maxOutputTokens <= 0 || metadata.maxOutputTokens > 32768 ||
      !Number.isSafeInteger(metadata.estimatedInputTokens) || metadata.estimatedInputTokens <= 0 || metadata.estimatedInputTokens > 256000 ||
      metadata.reasoningProfile !== 'NO_REASONING') throw invalid();
  return deadline;
}

function verifiedHistory(raw: AuthoritativeGenerationHistory, now: number, deadline: number) {
  const history = structuredClone(raw);
  const config = InterviewConfigSchema.safeParse(history.config);
  if (!config.success || !Array.isArray(history.mainQuestions) || !Array.isArray(history.followUps) ||
      history.mainQuestions.length > P.maxMainQuestions || history.followUps.length > P.maxFollowUps ||
      !Number.isSafeInteger(history.finalizedAnswers) || history.finalizedAnswers < 0 ||
      history.finalizedAnswers !== history.mainQuestions.length + history.followUps.length ||
      history.finalizedAnswers >= P.maxFinalizedAnswers ||
      !Number.isSafeInteger(history.attemptsUsedTotal) || history.attemptsUsedTotal < history.finalizedAnswers ||
      history.attemptsUsedTotal >= P.maxProviderAttempts - 1) throw invalid();
  const ids = new Set<string>();
  const prior: QuestionProposalV1[] = [];
  for (const [index, main] of history.mainQuestions.entries()) {
    if (!identifier(main.questionId) || ids.has(main.questionId)) throw invalid();
    ids.add(main.questionId);
    prior.push(validateRestrictedQuestion(config.data, index, main.proposal, prior, deadline, now).proposal);
  }
  const used: FollowUpProposalV1[] = [];
  for (const follow of history.followUps) {
    const index = history.mainQuestions.findIndex(q => q.questionId === follow.parentQuestionId);
    const parent = history.mainQuestions[index];
    if (!parent) throw invalid();
    used.push(validateRestrictedFollowUp(config.data, index, parent.questionId, parent.proposal,
      follow, used, deadline, now));
  }
  return { config: config.data, mainQuestions: history.mainQuestions, prior, used, lastFinalizedAnswer: history.lastFinalizedAnswer };
}

function prepared<T>(metadata: Metadata, purpose: 'QUESTION' | 'FOLLOW_UP', prompt: BuildPromptResult,
  validate: (raw: unknown, now: number) => T): PreparedGeneration<T> {
  if (prompt.canonicalDataClasses.join(',') !== 'USER_TRANSCRIPT' ||
      Buffer.byteLength(JSON.stringify(prompt.flattenedMessages)) > 32000) throw invalid();
  const { authenticatedUserId: _userId, ...wireMetadata } = metadata;
  return {
    intent: { ...wireMetadata, purpose, messages: prompt.messages,
      sourceManifest: prompt.sourceManifest, dataClasses: prompt.dataClasses },
    requestIdentity: prompt.requestIdentity, policyVersion: RESTRICTED_FIXTURE_POLICY_VERSION,
    validateProposal: validate,
  };
}

/** Creates the actual GROQ-bound generation intent from server-owned state and
 * registered source records. No transport or claim is acquired here. The
 * accepted runtime gateway must independently re-resolve provenance, reserve
 * the authoritative interview attempt and acquire a durable one-use permit. */
export function prepareMainQuestion(history: AuthoritativeGenerationHistory,
  input: Omit<MainPrompt, 'config' | 'ordinal' | 'prior'>,
  resolver: AuthoritativeSourceResolver): PreparedGeneration<QuestionProposalV1> {
  const metadata = structuredClone(input.metadata);
  const deadline = assertWindow(metadata, input.now);
  const state = verifiedHistory(history, input.now, deadline);
  const ordinal = state.prior.length;
  const expected = restrictedQuestion(state.config, ordinal);
  validateRestrictedQuestion(state.config, ordinal, expected, state.prior, deadline, input.now);
  const prompt = buildRestrictedMainPrompt({ ...input, metadata, config: state.config,
    ordinal, prior: state.prior }, resolver, 'GROQ');
  return prepared(metadata, 'QUESTION', prompt, (raw, now) =>
    validateRestrictedQuestion(state.config, ordinal, raw, state.prior, deadline, now).proposal);
}

/** Follow-up is bounded to the latest completed parent, and its finalized
 * answer appears only in lower-trust user content. Semantic admission remains
 * exact-canonical; no claim of adaptive paraphrase or difficulty support. */
export function prepareFollowUp(history: AuthoritativeGenerationHistory,
  input: Omit<FollowPrompt, 'config' | 'ordinal' | 'parent' | 'usedFollowUps'>,
  resolver: AuthoritativeSourceResolver): PreparedGeneration<FollowUpProposalV1> {
  const metadata = structuredClone(input.metadata);
  const deadline = assertWindow(metadata, input.now);
  const state = verifiedHistory(history, input.now, deadline);
  const ordinal = state.mainQuestions.length - 1;
  const parent = state.mainQuestions[ordinal];
  const answer = state.lastFinalizedAnswer;
  const scope = input.answerDescriptor.scope;
  if (!parent || parent.questionId !== input.parentQuestionId || state.used.length >= P.maxFollowUps ||
      !answer || answer.questionId !== parent.questionId || !identifier(answer.turnId) ||
      scope.type !== 'USER_INTERVIEW' || scope.recordId !== answer.recordId || scope.recordVersion !== answer.recordVersion ||
      input.finalizedAnswer !== answer.answerText) throw invalid();
  const expected = restrictedFollowUp(state.config, ordinal, parent.questionId);
  validateRestrictedFollowUp(state.config, ordinal, parent.questionId, parent.proposal, expected, state.used, deadline, input.now);
  const prompt = buildRestrictedFollowUpPrompt({ ...input, metadata, config: state.config, ordinal,
    parent: parent.proposal, usedFollowUps: state.used }, resolver, 'GROQ');
  return prepared(metadata, 'FOLLOW_UP', prompt, (raw, now) =>
    validateRestrictedFollowUp(state.config, ordinal, parent.questionId, parent.proposal, raw, state.used, deadline, now));
}
