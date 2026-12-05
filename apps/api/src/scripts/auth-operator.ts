import mongoose from 'mongoose';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applicationDefault, initializeApp, deleteApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { loadEnv, isIsolatedMockAuthConfig } from '../config/env.js';
import { bootstrapAdmin, purgePendingAccount, assertIsolatedOperatorDatabase } from '../modules/auth/privacy/operator.js';

/** Explicit standalone CLI, never imported/mounted by the application.
 * Only loopback rs0/roundset_test; operator must stop every writer first.
 * Do not print user identifiers, credentials or provider error objects. */
async function main(): Promise<void> {
  const [action, userId, reason, confirmation, ...extra] = process.argv.slice(2);
  if (extra.length || !userId || !/^[a-f0-9]{24}$/.test(userId) ||
      confirmation !== '--exclusive-isolated-maintenance' ||
      !((action === 'bootstrap-admin' && reason === 'INITIAL_ADMIN_BOOTSTRAP') ||
        (action === 'purge-account' && reason === 'DELETE_PENDING_ACCOUNT'))) throw new Error('Invalid operator arguments');
  const config = loadEnv();
  if (!isIsolatedMockAuthConfig(config) || !config.MONGODB_URI) throw new Error('Isolated configuration required');
  if (process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('Emulator not supported');
  // Local defense in depth against duplicate concurrent CLI operations.
  // A stale lock is not automatically removed after a crash.
  const lockPath = join(tmpdir(), 'roundset-isolated-auth-operator.lock');
  const lock = await open(lockPath, 'wx', 0o600);
  let connection: mongoose.Connection | undefined;
  let firebase: App | undefined;
  try {
    connection = mongoose.createConnection(config.MONGODB_URI, { serverSelectionTimeoutMS: 5000, timeoutMS: 5000 });
    await connection.asPromise();
    await assertIsolatedOperatorDatabase(connection);
    if (action === 'bootstrap-admin') await bootstrapAdmin(connection, userId, 'INITIAL_ADMIN_BOOTSTRAP');
    else {
      if (config.AUTH_DEV_GOOGLE_ENABLED && config.FIREBASE_PROJECT_ID) {
        firebase = initializeApp({ projectId: config.FIREBASE_PROJECT_ID, credential: applicationDefault() }, 'roundset-operator');
      }
      await purgePendingAccount(connection, userId, firebase ? getAuth(firebase) : undefined);
    }
    process.stdout.write('Operator operation confirmed.\n');
  } finally {
    try {
      if (firebase) await deleteApp(firebase);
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
