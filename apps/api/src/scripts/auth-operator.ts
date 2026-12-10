import mongoose from 'mongoose';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadEnv, isIsolatedMockAuthConfig } from '../config/env.js';
import { bootstrapAdmin, purgePendingAccount, assertIsolatedOperatorDatabase } from '../modules/auth/privacy/operator.js';
import { SessionKeyring, SessionService } from '../modules/auth/session/index.js';
import { reconcileReplayAuditBatch } from '../modules/auth/privacy/replay-audit-operator.js';
import { migrateSessionRetentionBatch } from '../modules/auth/privacy/session-retention-migration.js';
import { replayCursorPath, loadReplayCursor, saveReplayCursor } from './replay-cursor-file.js';
import { closeExpiredAccountOperations } from '../modules/auth/privacy/operation-maintenance.js';

/** Explicit standalone CLI, never imported/mounted by the application.
 * Only loopback rs0/roundset_test; operator must stop every writer first.
 * Do not print user identifiers, credentials or provider error objects. */
async function main(): Promise<void> {
  const [action, userId, reason, confirmation, ...extra] = process.argv.slice(2);
  const reconcile = action === 'reconcile-replay-audits' && userId === 'all' && reason === 'RECONCILE_REPLAY_AUDIT';
  const closeOperations = action === 'close-expired-operations' && userId === 'all' && reason === 'CLOSE_EXPIRED_OPERATIONS';
  const migrate = action === 'migrate-session-retention' && userId === 'all' && reason === 'MIGRATE_SESSION_RETENTION_V2';
  const accountAction = Boolean(userId && /^[a-f0-9]{24}$/.test(userId) &&
    ((action === 'bootstrap-admin' && reason === 'INITIAL_ADMIN_BOOTSTRAP') ||
      (action === 'purge-account' && reason === 'DELETE_PENDING_ACCOUNT')));
  if (extra.length || !userId || confirmation !== '--exclusive-isolated-maintenance' ||
      !(migrate || reconcile || closeOperations || accountAction)) throw new Error('Invalid operator arguments');
  const config = loadEnv();
  if (!isIsolatedMockAuthConfig(config) || !config.MONGODB_URI) throw new Error('Isolated configuration required');
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('Emulator not supported');
  // Local defense in depth against duplicate concurrent CLI operations.
  // A stale lock is not automatically removed after a crash.
  const lockPath = join(tmpdir(), 'roundset-isolated-auth-operator.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  let connection: mongoose.Connection | undefined;
  try {
    connection = mongoose.createConnection(config.MONGODB_URI, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 });
    await connection.asPromise();
    if (migrate) {
      // Existing v1 indexes intentionally fail v2 readiness. The migration
      // has its own loopback, replica-set, index and persisted-shape guard.
      const report = await migrateSessionRetentionBatch(connection, 'exclusive-isolated-maintenance');
      process.stdout.write(JSON.stringify(report) + '\n');
      if (report.more) throw new Error('Session retention migration batch incomplete');
      return;
    }
    await assertIsolatedOperatorDatabase(connection);
    if (closeOperations) {
      const report = await closeExpiredAccountOperations(connection);
      process.stdout.write(JSON.stringify(report) + '\n');
      if (report.failed || report.more) throw new Error('Operation maintenance batch incomplete');
    } else if (reconcile) {
      // Recovery requires no token issuance, provider operation or keyring initialization.
      const service = new SessionService(config, new SessionKeyring(config), connection);
      try {
        const path = replayCursorPath(config.MONGODB_URI);
        const { continuation, ...report } = await reconcileReplayAuditBatch(connection, service, await loadReplayCursor(path));
        await saveReplayCursor(path, continuation);
        process.stdout.write(JSON.stringify(report) + '\n');
        if (report.failed || report.more || report.pending) throw new Error('Replay audit batch incomplete');
      } finally { service.dispose(); }
    } else if (action === 'bootstrap-admin') await bootstrapAdmin(connection, userId, 'INITIAL_ADMIN_BOOTSTRAP');
    // Real Firebase destructive calls are deliberately disabled by R1.
    // Google-linked pending accounts remain quarantined; password-only purge
    // and bootstrap remain available in the existing isolated runbook.
    else await purgePendingAccount(connection, userId);
    process.stdout.write('Operator operation confirmed.\n');
  } finally {
    try {
      await connection?.close();
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }
}
main().catch(() => {
  process.stderr.write('Operator operation not confirmed. Inspect pending state and audit via authorized tools.\n');
  process.exitCode = 1;
});
