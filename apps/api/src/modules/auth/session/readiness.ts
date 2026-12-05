import type { Connection } from 'mongoose';
import { performance } from 'node:perf_hooks';
import { ServiceUnavailableError } from '../../../core/errors.js';
import { verifyIdentityIndexes } from '../../identity/models/index.js';

const MAX_CACHE_MS = 30_000;

/** Shared, single-flight identity-index readiness for session operations.
 * This is independent of Firebase, email and the dev-only mock runtime.
 * No index creation, provider activation or credential access occurs here.
 */
export interface SessionIndexReadiness {
  (): Promise<void>;
  dispose(): void;
}

export function createSessionIndexReadiness(connection: Connection): SessionIndexReadiness {
  let cached: { client: ReturnType<Connection['getClient']>; at: number; ok: boolean } | undefined;
  let pending: Promise<boolean> | undefined;
  // Invalidate on reconnection even when the same MongoClient is reused.
  let generation = 0;
  const invalidate = () => { generation += 1; cached = undefined; pending = undefined; };
  let attached = false;
  let disposed = false;

  const assertReady = async () => {
    if (disposed) throw new ServiceUnavailableError('Authentication database is not ready');
    if (!attached) {
      connection.on('disconnected', invalidate);
      connection.on('connected', invalidate);
      attached = true;
    }
    if (connection.readyState !== 1) {
      invalidate();
      throw new ServiceUnavailableError('Authentication database is not ready');
    }
    const client = connection.getClient();
    if (cached?.client === client && performance.now() - cached.at < MAX_CACHE_MS) {
      if (!cached.ok) throw new ServiceUnavailableError('Authentication database is not ready');
      return;
    }
    if (!pending) {
      const epoch = generation;
      const check = verifyIdentityIndexes(connection).then(
        result => result.ok,
        () => false
      ).then(ok => {
        if (epoch !== generation || connection.readyState !== 1 || connection.getClient() !== client) return false;
        cached = { client, ok, at: performance.now() };
        return ok;
      }).finally(() => { if (pending === check) pending = undefined; });
      pending = check;
    }
    if (!(await pending) || disposed || connection.readyState !== 1 || connection.getClient() !== client || !cached?.ok) {
      throw new ServiceUnavailableError('Authentication database is not ready');
    }
  };
  return Object.assign(assertReady, {
    dispose() {
      if (disposed) return;
      disposed = true;
      invalidate();
      if (attached) {
        connection.removeListener('disconnected', invalidate);
        connection.removeListener('connected', invalidate);
        attached = false;
      }
    },
  });
}
