import type { ClientSession, Connection } from 'mongoose';
import { isRestrictedLocalInterviewConfig, type AppConfig } from '../../config/env.js';
import { ServiceUnavailableError, UnauthorizedError } from '../../core/errors.js';
import { ensureIdentityIndexes, verifyIdentityIndexes, getAuthIdentityModel, getUserModel, getSessionModel } from '../identity/models/index.js';
import { runAuthTransaction } from '../auth/transaction.js';
import type { AccessTokenPayload } from '../auth/session/types.js';
import { verifyAccessToken } from '../auth/session/jwt.js';
import type { SessionKeyring } from '../auth/session/keyring.js';

function unavailable(): never { throw new ServiceUnavailableError('Restricted local interview unavailable'); }

/** Connection-bound owner-local capability. Neither test transport nor real
 * provider dispatch is allowed in this mode until the separate consent gate. */
export class RestrictedLocalInterviewCapability {
  readonly #client: ReturnType<Connection['getClient']>;
  readonly #config: AppConfig;
  private constructor(readonly connection: Connection, config: AppConfig) {
    this.#client = connection.getClient();
    this.#config = structuredClone(config);
  }
  static async create(connection: Connection, config: AppConfig) {
    const cap = new RestrictedLocalInterviewCapability(connection, config);
    cap.assert();
    await cap.checkReplica();
    await ensureIdentityIndexes(connection);
    await cap.assertReady();
    await runAuthTransaction(connection, async tx => {
      await connection.db!.collection('users').findOne({}, { session: tx, projection: { _id: 1 } });
    });
    return cap;
  }
  assert(config = this.#config) {
    if (!isRestrictedLocalInterviewConfig(config) || !isRestrictedLocalInterviewConfig(this.#config) ||
        config.MONGODB_URI !== this.#config.MONGODB_URI || config.WEB_ORIGIN !== this.#config.WEB_ORIGIN ||
        config.POLICY_ID !== this.#config.POLICY_ID || config.POLICY_CONSENT_VERSION !== this.#config.POLICY_CONSENT_VERSION ||
        config.FIREBASE_PROJECT_ID !== this.#config.FIREBASE_PROJECT_ID ||
        process.env.NODE_ENV !== 'development' || process.env.ROUNDSET_LOCAL_INTERVIEW_ENABLED !== 'true' ||
        process.env.ROUNDSET_EVALUATION_RUNTIME_ENABLED !== 'true' ||
        process.env.ROUNDSET_GROQ_PRIVATE_ENABLED === 'true' || process.env.ROUNDSET_GROQ_SYNTHETIC_ENABLED === 'true' ||
        process.env.FIREBASE_AUTH_EMULATOR_HOST || this.connection.readyState !== 1 ||
        this.connection.getClient() !== this.#client || this.connection.name !== 'roundset_local' ||
        this.connection.host !== '127.0.0.1' ||
        this.connection.port !== Number(new URL(this.#config.MONGODB_URI!).port)) unavailable();
  }
  private async checkReplica() {
    this.assert();
    const hello = await this.connection.db!.admin().command({ hello: 1, maxTimeMS: 5000 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary || hello.logicalSessionTimeoutMinutes == null ||
        !Array.isArray(hello.hosts) || hello.hosts.some((h: unknown) => typeof h !== 'string' ||
          !/^(localhost|127\.0\.0\.1):\d{1,5}$/.test(h))) unavailable();
  }
  async assertReady() {
    await this.checkReplica();
    if (!(await verifyIdentityIndexes(this.connection)).ok) unavailable();
    this.assert();
  }
  async assertGoogleIdentity(claims: AccessTokenPayload, tx: ClientSession) {
    this.assert();
    if (!tx.inTransaction() || !/^[a-f0-9]{24}$/.test(claims.sub) ||
        !/^[0-9a-f-]{36}$/i.test(claims.sid) || !Number.isSafeInteger(claims.epoch) || claims.epoch < 1 ||
        !Number.isFinite(claims.exp) || claims.exp <= Math.floor(Date.now() / 1000)) throw new UnauthorizedError();
    const now = new Date();
    const user = await getUserModel(this.connection).findOne({ _id: claims.sub, accountStatus: 'ACTIVE',
      sessionEpoch: claims.epoch, emailVerifiedAt: { $type: 'date' } }, null, { session: tx }).exec();
    const session = await getSessionModel(this.connection).exists({ userId: claims.sub, sessionId: claims.sid,
      status: 'ACTIVE', epochAtIssue: claims.epoch, idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } }).session(tx).exec();
    const factors = await getAuthIdentityModel(this.connection).find({ userId: claims.sub },
      { provider: 1 }, { session: tx }).limit(2).exec();
    if (!user?.emailNormalized || !session || factors.length !== 1 || factors[0]?.provider !== 'FIREBASE_GOOGLE') throw new UnauthorizedError();
  }
  async authenticate(keyring: SessionKeyring, raw: string | undefined) {
    if (!raw || raw.length > 16384 || !raw.startsWith('Bearer ')) throw new UnauthorizedError();
    await this.assertReady();
    const claims = await verifyAccessToken(keyring, raw.slice(7).trim());
    await runAuthTransaction(this.connection, tx => this.assertGoogleIdentity(claims, tx));
    return claims;
  }
}
