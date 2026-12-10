import { constants } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseReplayAuditContinuation, type ReplayAuditContinuation } from '../modules/auth/privacy/replay-audit-operator.js';

/** Only used under the existing exclusive operator lock. Scheduling hint
 * stored in a private local file, never output with report or credentials.
 * File contents do not authorize any mutation or prove audit settlement. */
export function replayCursorPath(uri: string) {
  return join(tmpdir(), 'roundset-replay-sweep-' + createHash('sha256').update(uri).digest('hex') + '.json');
}
export async function loadReplayCursor(path: string): Promise<ReplayAuditContinuation | null> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 512 || (stat.mode & 0o777) !== 0o600 ||
        (process.getuid && stat.uid !== process.getuid())) throw Error('Invalid recovery state file');
    return parseReplayAuditContinuation(JSON.parse(await file.readFile('utf8')));
  } finally { await file.close(); }
}
export async function saveReplayCursor(path: string, cursor: ReplayAuditContinuation | null) {
  const checked = parseReplayAuditContinuation(cursor);
  const temporary = path + '.' + randomUUID();
  const file = await open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(checked), 'utf8');
    await file.sync();
    await file.close();
    await rename(temporary, path);
  } catch (error) {
    await file.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}
