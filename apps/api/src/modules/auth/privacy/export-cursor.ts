import { z } from 'zod';
import { computeDomainHmac, compareDigestConstantTime } from '../otp/crypto.js';
import { InvalidInputError } from '../../../core/errors.js';

const CursorSchema = z.object({
  at: z.string().datetime(), eventId: z.string().min(1).max(256), offset: z.number().int().min(1).max(10000),
}).strict();
export type ExportCursor = z.infer<typeof CursorSchema>;
const domain = 'ACCOUNT_EXPORT_CURSOR_V2';
export function encodeExportCursor(secret: string, exportId: string, owner: string, sessionId: string, cursor: ExportCursor): string {
  const payload = Buffer.from(JSON.stringify(CursorSchema.parse(cursor)), 'utf8').toString('base64url');
  return payload + '.' + computeDomainHmac(secret, [domain, exportId, owner, sessionId, payload]);
}
export function decodeExportCursor(secret: string, exportId: string, owner: string, sessionId: string, raw: string): ExportCursor {
  const invalid = () => new InvalidInputError('Invalid export cursor');
  if (raw.length > 2048 || !/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(raw)) throw invalid();
  const [payload, signature] = raw.split('.');
  if (!payload || !signature || !compareDigestConstantTime(signature, computeDomainHmac(secret, [domain, exportId, owner, sessionId, payload]))) throw invalid();
  try { return CursorSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))); }
  catch { throw invalid(); }
}
