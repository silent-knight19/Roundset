import type { ClientSession, Connection } from 'mongoose';
import { HttpError } from '../../core/errors.js';
import { runAuthTransaction } from '../auth/transaction.js';
import { SanitizedAiError, type SanitizedAiErrorCode } from './contracts.js';

/** Preserve only the already-sanitized AI code across the existing transaction
 * engine. A callback denial is rolled back; an unconfirmed commit is never
 * converted into that denial or a permit. No raw provider error escapes. */
class AiTransactionDenial extends HttpError {
  constructor(readonly aiCode: SanitizedAiErrorCode) {
    super(503, 'SERVICE_UNAVAILABLE', 'AI transaction denied');
  }
}
export async function runAiTransaction<T>(connection: Connection, work: (tx: ClientSession) => Promise<T>): Promise<T> {
  try {
    return await runAuthTransaction(connection, async tx => {
      try { return await work(tx); }
      catch (error) {
        if (error instanceof SanitizedAiError) throw new AiTransactionDenial(error.code);
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof AiTransactionDenial) throw new SanitizedAiError(error.aiCode, 'AI transaction denied');
    throw error;
  }
}
