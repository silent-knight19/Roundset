import mongoose, { Schema, type Connection, type Model, type Types } from 'mongoose';

export interface IAuthExportSnapshot {
  exportId: string;
  userId: Types.ObjectId;
  sessionId: string;
  epoch: number;
  identityVersion: number;
  consentRevision: number;
  profileDigest: string;
  totalRecords: number;
  createdAt: Date;
  expiresAt: Date;
}
export const AuthExportSnapshotSchema = new Schema<IAuthExportSnapshot>({
  exportId: { type: String, required: true },
  userId: { type: Schema.Types.ObjectId, required: true },
  sessionId: { type: String, required: true },
  epoch: { type: Number, required: true, min: 1 },
  identityVersion: { type: Number, required: true, min: 1 },
  consentRevision: { type: Number, required: true, min: 0 },
  profileDigest: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  totalRecords: { type: Number, required: true, min: 0, max: 10000 },
  createdAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { collection: 'authExportSnapshots', strict: 'throw', timestamps: false });
AuthExportSnapshotSchema.index({ exportId: 1 }, { unique: true });
AuthExportSnapshotSchema.index({ userId: 1 }, { unique: true });
AuthExportSnapshotSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export function getAuthExportSnapshotModel(conn: Connection = mongoose.connection): Model<IAuthExportSnapshot> {
  return conn.models.AuthExportSnapshot as Model<IAuthExportSnapshot> || conn.model<IAuthExportSnapshot>('AuthExportSnapshot', AuthExportSnapshotSchema);
}
