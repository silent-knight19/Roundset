/** Local controller identity only; not a server interview or idempotency key. */
export type TurnRequest =
  | Readonly<{ kind: 'initial'; sessionId: number }>
  | Readonly<{ kind: 'answer'; sessionId: number; turnNumber: number; answer: string }>;

/** The source supplies unknown text to be validated by the controller.
 * Abort requests local cancellation; it does not prove remote mutation rollback.
 */
export interface TurnSource {
  request(request: TurnRequest, signal: AbortSignal): Promise<unknown>;
}
