import { z } from 'zod';
import { ResponseMetaSchema } from '../common.js';
import { AuthProviderSchema } from './enums.js';

export const AccountOperationActionSchema = z.enum([
  'CHANGE_PASSWORD', 'LINK_GOOGLE', 'LINK_PASSWORD_COMPLETE', 'UNLINK_IDENTITY',
  'REVOKE_SESSION', 'DELETE_ACCOUNT', 'PATCH_PROFILE', 'ACCEPT_CONSENT',
]);
export type AccountOperationAction = z.infer<typeof AccountOperationActionSchema>;
export const AccountOperationReserveSchema = z.object({
  action: AccountOperationActionSchema, target: z.string().max(128).optional(),
}).strict().superRefine((v, ctx) => {
  const valid = v.action === 'UNLINK_IDENTITY' ? AuthProviderSchema.safeParse(v.target).success :
    v.action === 'REVOKE_SESSION' ? z.string().uuid().safeParse(v.target).success : v.target === undefined;
  if (!valid) ctx.addIssue({ code: 'custom', message: 'Invalid operation target', path: ['target'] });
});
export type AccountOperationReserve = z.infer<typeof AccountOperationReserveSchema>;
export const AccountOperationIdSchema = z.string().uuid();
export const AccountOperationStateSchema = z.enum(['RESERVED', 'COMMITTED', 'CANCELLED']);
export const AccountOperationStatusSchema = z.object({
  operationId: AccountOperationIdSchema, action: AccountOperationActionSchema,
  state: AccountOperationStateSchema, expiresAt: z.string().datetime(), resolvedAt: z.string().datetime().optional(),
}).strict().superRefine((v, ctx) => {
  if ((v.state === 'RESERVED') === (v.resolvedAt !== undefined)) ctx.addIssue({ code: 'custom', message: 'Invalid receipt state' });
});
export type AccountOperationStatus = z.infer<typeof AccountOperationStatusSchema>;
export const AccountOperationStatusResponseSchema = z.object({ data: AccountOperationStatusSchema, meta: ResponseMetaSchema });
