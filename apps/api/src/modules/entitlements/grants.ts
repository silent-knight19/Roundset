import { Schema, type Connection, type Model, type Types } from 'mongoose';
import type { PlanCode } from '@roundset/contracts';

export interface PlanGrant {
  userId: Types.ObjectId;
  grantId: string;
  plan: Exclude<PlanCode, 'FREE'>;
  startsAt: Date;
  endsAt: Date | null;
  revokedAt: Date | null;
}
const grantSchema = new Schema<PlanGrant>({
  userId: { type: Schema.Types.ObjectId, required: true },
  grantId: { type: String, required: true },
  plan: { type: String, required: true, enum: ['PAID_250', 'PAID_500', 'PAID_1000', 'VIP'] },
  startsAt: { type: Date, required: true },
  endsAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
}, { collection: 'entitlementGrants', strict: 'throw', autoCreate: false, autoIndex: false });
grantSchema.index({ userId: 1 }, { unique: true });
grantSchema.index({ grantId: 1 }, { unique: true });
export function grantModel(connection: Connection): Model<PlanGrant> {
  return (connection.models.EntitlementGrant as Model<PlanGrant> | undefined) ??
    connection.model<PlanGrant>('EntitlementGrant', grantSchema);
}
