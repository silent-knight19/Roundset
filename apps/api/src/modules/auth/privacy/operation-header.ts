import type { Request } from 'express';
import { AccountOperationIdSchema } from '@roundset/contracts';
import { InvalidInputError } from '../../../core/errors.js';

export function accountOperationId(req: Request): string | undefined {
  const raw = req.headers['x-roundset-operation-id'];
  if (raw === undefined) return undefined;
  const parsed = AccountOperationIdSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidInputError('Invalid account operation identifier');
  return parsed.data;
}
