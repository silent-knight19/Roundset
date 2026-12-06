import { Schema, type Connection, type Model, type Types } from 'mongoose';

export interface UsagePeriod {
  userId: Types.ObjectId;
  periodKey: string;
  limit: number;
  adjustment: number;
  reserved: number;
  consumed: number;
  reservations: string[];
}
export type UsageKind = 'RESERVE' | 'COMMIT' | 'RELEASE';
export interface UsageReceipt {
  userId: Types.ObjectId;
  periodKey: string;
  opId: string;
  kind: UsageKind;
  delta: number;
  createdAt: Date;
}

const periodSchema = new Schema<UsagePeriod>({
  userId: { type: Schema.Types.ObjectId, required: true },
  periodKey: { type: String, required: true },
  limit: { type: Number, required: true, enum: [1] },
  adjustment: { type: Number, required: true, enum: [0] },
  reserved: { type: Number, required: true, enum: [0, 1] },
  consumed: { type: Number, required: true, enum: [0, 1] },
  reservations: { type: [String], required: true },
}, { collection: 'usagePeriods', strict: 'throw', autoCreate: false, autoIndex: false });
periodSchema.index({ userId: 1, periodKey: 1 }, { unique: true });

const ledgerSchema = new Schema<UsageReceipt>({
  userId: { type: Schema.Types.ObjectId, required: true },
  periodKey: { type: String, required: true },
  opId: { type: String, required: true },
  kind: { type: String, required: true, enum: ['RESERVE', 'COMMIT', 'RELEASE'] },
  delta: { type: Number, required: true, enum: [-1, 0, 1] },
  createdAt: { type: Date, required: true },
}, { collection: 'usageLedger', strict: 'throw', autoCreate: false, autoIndex: false });
ledgerSchema.index({ opId: 1 }, { unique: true });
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
