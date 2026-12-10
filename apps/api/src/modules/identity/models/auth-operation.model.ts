import mongoose, { Schema, type Connection, type Model, type Types } from 'mongoose';
import type { AccountOperationAction } from '@roundset/contracts';

export interface IAuthOperation {
  operationId: string;
  userId: Types.ObjectId;
  initiatingSessionId: string;
  action: AccountOperationAction;
  target?: string;
  expectedSessionEpoch: number;
  expectedIdentityVersion: number;
  state: 'RESERVED' | 'COMMITTED' | 'CANCELLED';
  reservedAt: Date;
  expiresAt: Date;
  resolvedAt?: Date;
  physicalDeleteAt?: Date;
}
export const AuthOperationSchema = new Schema<IAuthOperation>({
  operationId: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  initiatingSessionId: { type: String, required: true },
  action: { type: String, required: true, enum: ['CHANGE_PASSWORD', 'LINK_GOOGLE', 'LINK_PASSWORD_COMPLETE', 'UNLINK_IDENTITY',
    'REVOKE_SESSION', 'DELETE_ACCOUNT', 'PATCH_PROFILE', 'ACCEPT_CONSENT'] },
  target: { type: String, maxlength: 128 },
  expectedSessionEpoch: { type: Number, required: true, min: 1 },
  expectedIdentityVersion: { type: Number, required: true, min: 1 },
  state: { type: String, required: true, enum: ['RESERVED', 'COMMITTED', 'CANCELLED'] },
  reservedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  resolvedAt: { type: Date },
  physicalDeleteAt: { type: Date },
}, { collection: 'authOperations', strict: 'throw', timestamps: false });
AuthOperationSchema.index({ operationId: 1 }, { unique: true });
AuthOperationSchema.index({ userId: 1, state: 1 }, { unique: true, partialFilterExpression: { state: 'RESERVED' } });
AuthOperationSchema.index({ userId: 1, reservedAt: -1 });
AuthOperationSchema.index({ state: 1, expiresAt: 1 });
AuthOperationSchema.index({ physicalDeleteAt: 1 }, { expireAfterSeconds: 0 });
export function getAuthOperationModel(conn: Connection = mongoose.connection): Model<IAuthOperation> {
  return conn.models.AuthOperation as Model<IAuthOperation> || conn.model<IAuthOperation>('AuthOperation', AuthOperationSchema);
}
