import { Schema, type Connection, type Model, type Types } from 'mongoose';
import type { PlanCode } from '@roundset/contracts';

export interface UsagePeriod {
  userId: Types.ObjectId;
  periodKey: string;
  plan?: PlanCode;
  limit: number;
  adjustment: number;
  reserved: number;
  consumed: number;
  reservations: string[];
}
export type UsageKind = 'RESERVE' | 'COMMIT' | 'RELEASE' | 'REFUND' | 'ADJUST' | 'GRANT' | 'REVOKE';
export interface UsageReceipt {
  userId: Types.ObjectId;
  periodKey: string;
  opId: string;
  kind: UsageKind;
  delta: number;
  createdAt: Date;
  reservationId?: string;
  durationMinutes?: number;
  actorId?: Types.ObjectId;
  reason?: string;
  requestDigest?: string;
}

const periodSchema = new Schema<UsagePeriod>({
  userId: { type: Schema.Types.ObjectId, required: true },
  periodKey: { type: String, required: true },
  plan: { type: String, enum: ['FREE', 'PAID_250', 'PAID_500', 'PAID_1000', 'VIP'] },
  limit: { type: Number, required: true, enum: [0, 1, 10, 25, 50] },
  adjustment: { type: Number, required: true, min: -50, max: 100, validate: Number.isSafeInteger },
  reserved: { type: Number, required: true, enum: [0, 1] },
  consumed: { type: Number, required: true, min: 0, max: Number.MAX_SAFE_INTEGER, validate: Number.isSafeInteger },
  reservations: { type: [String], required: true },
}, { collection: 'usagePeriods', strict: 'throw', autoCreate: false, autoIndex: false });
periodSchema.index({ userId: 1, periodKey: 1 }, { unique: true });

const ledgerSchema = new Schema<UsageReceipt>({
  userId: { type: Schema.Types.ObjectId, required: true },
  periodKey: { type: String, required: true },
  opId: { type: String, required: true },
  kind: { type: String, required: true, enum: ['RESERVE', 'COMMIT', 'RELEASE', 'REFUND', 'ADJUST', 'GRANT', 'REVOKE'] },
  delta: { type: Number, required: true, min: -50, max: 50, validate: Number.isSafeInteger },
  createdAt: { type: Date, required: true },
  reservationId: { type: String },
  durationMinutes: { type: Number, min: 10, max: 60, validate: Number.isSafeInteger },
  actorId: { type: Schema.Types.ObjectId },
  reason: { type: String, maxlength: 120 },
  requestDigest: { type: String, match: /^[a-f0-9]{64}$/ },
}, { collection: 'usageLedger', strict: 'throw', autoCreate: false, autoIndex: false });
ledgerSchema.index({ opId: 1 }, { unique: true });
ledgerSchema.index({ userId: 1, periodKey: 1, createdAt: 1, opId: 1 });
ledgerSchema.pre('save', function () {
  if (!this.isNew) throw new Error('Immutable usage receipt');
});
ledgerSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
  'deleteOne', 'deleteMany', 'findOneAndDelete'], function () { throw new Error('Immutable usage receipt'); });

export function usageModels(connection: Connection) {
  return {
    periods: (connection.models.UsagePeriod as Model<UsagePeriod> | undefined) ??
      connection.model<UsagePeriod>('UsagePeriod', periodSchema),
    ledger: (connection.models.UsageLedger as Model<UsageReceipt> | undefined) ??
      connection.model<UsageReceipt>('UsageLedger', ledgerSchema),
  };
}
