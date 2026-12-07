import { HttpError } from '../../core/errors.js';
import type { InterviewErrorResponse } from '@roundset/contracts';
import type { AccessTokenPayload } from '../auth/session/types.js';
import type { CreateInterviewRequest, InterviewExpectedVersionRequest, FinalizeInterviewTurnRequest,
  AdvanceInterviewTurnRequest, ListInterviewsQuery, InterviewMutationResponse, InterviewPendingResponse,
  GetInterviewResponse, GetInterviewNextResponse, ListInterviewsResponse, ReconcileInterviewResponse,
  EvaluateInterviewResponse, EvaluateInterviewPendingResponse, GetInterviewResultResponse,
  SubmitIntegrityObservationRequest, GetIntegrityStatusResponse, SubmitIntegrityObservationResponse } from '@roundset/contracts';

/** Unmounted transport boundary. No implementation may be injected before P3/INT acceptance. */
export interface InterviewCommandContext {
  claims: AccessTokenPayload;
  requestId: string;
  key: string;
}
type MutationData = InterviewMutationResponse['data'];
type PendingData = InterviewPendingResponse['data'];
export interface InterviewBoundary {
  create(ctx: InterviewCommandContext, input: CreateInterviewRequest): Promise<MutationData>;
  preflight(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest): Promise<MutationData>;
  start(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest): Promise<MutationData | PendingData>;
  get(claims: AccessTokenPayload, id: string): Promise<GetInterviewResponse['data']>;
  finalize(ctx: InterviewCommandContext, id: string, turnId: string, input: FinalizeInterviewTurnRequest): Promise<MutationData>;
  advance(ctx: InterviewCommandContext, id: string, turnId: string, input: AdvanceInterviewTurnRequest): Promise<MutationData | PendingData>;
  next(claims: AccessTokenPayload, id: string): Promise<GetInterviewNextResponse['data']>;
  resume(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest): Promise<MutationData>;
  reconcile(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest): Promise<ReconcileInterviewResponse['data']>;
  complete(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest): Promise<MutationData>;
  abort(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest): Promise<MutationData>;
  history(claims: AccessTokenPayload, input: ListInterviewsQuery): Promise<ListInterviewsResponse['data']>;
  getIntegrity(claims: AccessTokenPayload, id: string): Promise<GetIntegrityStatusResponse['data']>;
  observeIntegrity(ctx: InterviewCommandContext, id: string, input: SubmitIntegrityObservationRequest): Promise<SubmitIntegrityObservationResponse['data']>;
}
/** Chat 3 owns this implementation, including the shared six-attempt budget. */
export interface EvaluationBoundary {
  evaluate(ctx: InterviewCommandContext, id: string, input: InterviewExpectedVersionRequest):
    Promise<EvaluateInterviewResponse['data'] | EvaluateInterviewPendingResponse['data']>;
  result(claims: AccessTokenPayload, id: string): Promise<GetInterviewResultResponse['data']>;
}

/** Only shared-contract-approved details may reach the route serializer. */
export class InterviewBoundaryError extends HttpError {
  constructor(status: number, code: InterviewErrorResponse['error']['code'],
    readonly details?: InterviewErrorResponse['error']['details']) {
    super(status, code, 'Interview request could not be completed');
  }
}
