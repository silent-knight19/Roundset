import { randomUUID } from 'node:crypto';
import type { ClientSession, Connection } from 'mongoose';
import { z } from 'zod';
import { SanitizedAiError } from '../contracts.js';
import { runAiTransaction } from '../transaction.js';
import { runAuthTransaction } from '../../auth/transaction.js';
import { fenceAuthorizedMutation } from '../../auth/authorizationFence.js';
import { getUserModel } from '../../identity/models/index.js';
import type { AccessTokenPayload } from '../../auth/session/types.js';
import { OpenRouterModelIdSchema, OpenRouterProviderSlugSchema } from '../providers/openRouterProtocol.js';
import { ForbiddenError } from '../../../core/errors.js';

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const positive = z.number().int().min(1).max(1_000_000_000);
const clock = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 86_400_000);
const limits = z.object({
  rpm: positive, tpm: positive, rpd: positive.max(10_000), tpd: positive,
  concurrency: positive, syntheticRpm: positive, syntheticTpm: positive,
  syntheticRpd: positive, syntheticTpd: positive, syntheticConcurrency: positive,
  maxLeaseMs: positive.max(90_000), maxPermitMs: positive.max(90_000),
}).strict().refine(x => x.syntheticRpm <= x.rpm && x.syntheticTpm <= x.tpm &&
  x.syntheticRpd <= x.rpd && x.syntheticTpd <= x.tpd &&
  x.syntheticConcurrency <= x.concurrency && x.maxPermitMs <= x.maxLeaseMs);
export const ProviderBudgetConfigSchema = z.object({
  provider: z.enum(['GROQ', 'OPENROUTER']), accountId: id, policyVersion: id, limits,
}).strict();
export type ProviderBudgetConfig = z.infer<typeof ProviderBudgetConfigSchema>;

const privateAuthorizationSchema = z.object({
  userId: z.string().regex(/^[a-f0-9]{24}$/), sessionId: z.string().uuid(),
  sessionEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  consentRevision: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
  policyRevision: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
}).strict();
export type PrivateAuthorizationBinding = z.infer<typeof privateAuthorizationSchema>;
export interface PrivateSendFenceReceipt {
  authorization: PrivateAuthorizationBinding; stateVersion: number;
}
const AdmissionSchema = z.object({
  attemptId: id, operationId: id, attemptNo: z.number().int().min(1).max(6),
  interviewId: id, generationEpoch: z.number().int().nonnegative(),
  claimNonce: id, stateVersion: z.number().int().nonnegative(),
  requestIdentity: z.string().regex(/^[a-f0-9]{32}$/),
  dataClasses: z.union([z.tuple([z.literal('SYNTHETIC')]), z.tuple([z.literal('USER_TRANSCRIPT')])]),
  inputTokenUpperBound: positive, maxOutputTokens: positive, deadlineAt: clock,
  privateAuthorization: privateAuthorizationSchema.optional(),
}).strict().refine(x => x.dataClasses[0] !== 'SYNTHETIC' || x.privateAuthorization === undefined);
export type BudgetAdmission = z.infer<typeof AdmissionSchema>;
const BindingSchema = z.object({
  attemptId: id, permitId: z.string().uuid(), requestIdentity: z.string().regex(/^[a-f0-9]{32}$/),
}).strict();
export type PermitBinding = z.infer<typeof BindingSchema>;
export interface BudgetPermit extends PermitBinding {
  accountId: string; permitNotAfter: number; leaseUntil: number;
}
interface WindowEntry {
  sendClaimed?: boolean;
  attemptId: string; admittedAt: number; chargeThrough: number; tokens: number; synthetic: boolean;
  leaseUntil: number; active: boolean;
}
interface Account {
  capacityFrozen?: boolean;
  _id: string; config: ProviderBudgetConfig; lastNow: number; version: number; entries: WindowEntry[];
}
interface Attempt extends BudgetAdmission, BudgetPermit {
  _id: string; admittedAt: number; reservedTokens: number; policyVersion: string;
  state: 'ADMITTED' | 'SEND_CLAIMED' | 'UNKNOWN' | 'SETTLED' | 'CANCELLED_BEFORE_SEND';
}
interface Usage {
  _id: string; accountId: string; admittedAt: number; reservedTokens: number;
  actualTokens: number; settledAt: number;
}
const MINUTE = 60_000;
// Conservative rolling 24h in addition to rolling 60s; no guessed provider reset.
const DAY = 86_400_000;
const denied = () => new SanitizedAiError('AI_CAPACITY_UNAVAILABLE', 'Provider admission unavailable');
const invalid = () => new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Invalid provider budget input');

function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid();
  return result.data;
}

/** Mock-only durable repository. The production private transaction/activation
 * bridge is deliberately absent until accepted interview and privacy fences.
 * All operations use one real account document, not one document per API key. */
class ProviderBudgetRepository {
  private constructor(private readonly connection: Connection,
    private readonly config: ProviderBudgetConfig, private readonly now: () => number,
    private readonly mode: 'FIXTURE' | 'RUNTIME') {}
  static async assertFixtureConnection(connection: Connection): Promise<void> {
    if (process.env.NODE_ENV !== 'test' || connection.readyState !== 1 || !connection.db ||
      connection.name !== 'roundset_test' || connection.host !== '127.0.0.1') throw invalid();
    const hello = await connection.db.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary ||
      !Array.isArray(hello.hosts) || hello.hosts.some((host: unknown) =>
        typeof host !== 'string' || !/^(localhost|127\.0\.0\.1):\d+$/.test(host))) throw invalid();
  }
  static async fixture(connection: Connection, raw: unknown, now = Date.now): Promise<ProviderBudgetRepository> {
    await this.assertFixtureConnection(connection);
    return this.initialize(connection, raw, now, 'FIXTURE');
  }
  static async initialize(connection: Connection, raw: unknown, now: () => number,
    mode: 'FIXTURE' | 'RUNTIME', singleTenant = false): Promise<ProviderBudgetRepository> {
    if (connection.readyState !== 1 || !connection.db) throw invalid();
    const config = checked(ProviderBudgetConfigSchema, raw);
    const ledger = new ProviderBudgetRepository(connection, config, now, mode);
    if (singleTenant) {
      // Allow one account per provider in this database.
      // Alias/rotation cannot silently allocate a second independent budget.
      // Existing duplicates or an incompatible index fail initialization.
      await ledger.accounts.createIndex({ 'config.provider': 1 }, { unique: true });
      const actual = await ledger.accounts.listIndexes().toArray();
      if (!actual.some(x => JSON.stringify(x.key) === JSON.stringify({ 'config.provider': 1 }) &&
          x.unique === true && !x.sparse && !x.partialFilterExpression && !x.collation &&
          x.expireAfterSeconds === undefined)) throw invalid();
    }
    await ledger.attempts.createIndex({ operationId: 1, attemptNo: 1 }, { unique: true });
    await ledger.attempts.createIndex({ permitId: 1 }, { unique: true });
    await ledger.attempts.createIndex({ accountId: 1, state: 1, admittedAt: 1, _id: 1 });
    await ledger.accounts.updateOne({ _id: ledger.accountKey }, { $setOnInsert: {
      config, lastNow: 0, version: 0, entries: [],
    } }, { upsert: true, writeConcern: { w: 'majority' } });
    await ledger.loadAccount();
    return ledger;
  }
  private get accountKey() { return this.config.provider + ':' + this.config.accountId; }
  private get accounts() { return this.connection.getClient().db(this.connection.name).collection<Account>('providerBudgets'); }
  private get attempts() { return this.connection.getClient().db(this.connection.name).collection<Attempt>(this.config.provider === 'GROQ' ? 'generationAttempts' : 'openRouterGenerationAttempts'); }
  private get usage() { return this.connection.getClient().db(this.connection.name).collection<Usage>(this.config.provider === 'GROQ' ? 'providerUsage' : 'openRouterProviderUsage'); }
  private time() { return checked(clock, this.now()); }
  private async loadAccount(session?: ClientSession): Promise<Account> {
    const account = await this.accounts.findOne({ _id: this.accountKey }, { session });
    if (!account || JSON.stringify(account.config) !== JSON.stringify(this.config)) throw denied();
    return account;
  }
  private entries(account: Account, now: number): WindowEntry[] {
    if (now < account.lastNow) throw denied();
    // Retain charges through the latest possible send, not only admission time.
    return account.entries.filter(e => e.chargeThrough > now - DAY ||
      (this.mode === 'RUNTIME' && e.active && e.sendClaimed === true));
  }
  /** Same windows as admission. These are conservative charged amounts,
   * not billed usage or provider-side quota telemetry. No row identifiers. */
  async capacityProjection(session: ClientSession) {
    this.assertContext();
    if (!session.inTransaction()) throw invalid();
    const account = await this.accounts.findOne({ _id: this.accountKey }, { session, maxTimeMS: 5000 });
    if (!account || JSON.stringify(account.config) !== JSON.stringify(this.config) ||
        !Array.isArray(account.entries) || account.entries.length > 10000) throw denied();
    const now = this.time();
    const day = this.entries(account, now);
    const unresolved = (e: WindowEntry) => this.mode === 'RUNTIME' && e.active && e.sendClaimed === true;
    const minute = day.filter(e => e.chargeThrough > now - MINUTE || unresolved(e));
    const sum = (items: WindowEntry[]) => items.reduce((n, e) => n + e.tokens, 0);
    const active = day.filter(e => e.active && (e.leaseUntil > now || unresolved(e))).length;
    const limit = this.config.limits;
    return { provider: this.config.provider, candidateOnly: true as const, capacityFrozen: account.capacityFrozen === true,
      measuredAt: new Date(now).toISOString(), minute: { requests: minute.length, tokens: sum(minute),
        requestLimit: limit.rpm, tokenLimit: limit.tpm },
      day: { requests: day.length, tokens: sum(day), requestLimit: limit.rpd, tokenLimit: limit.tpd },
      concurrency: { occupied: active, limit: limit.concurrency, unresolvedSends: day.filter(unresolved).length } };
  }
  private async writeAccount(account: Account, entries: WindowEntry[], now: number, session: ClientSession) {
    const written = await this.accounts.updateOne({ _id: this.accountKey, version: account.version },
      { $set: { entries, lastNow: now }, $inc: { version: 1 } }, { session });
    if (written.modifiedCount !== 1) throw denied();
  }
  private async transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    this.assertContext();
    try { return await runAiTransaction(this.connection, work); }
    catch (error) {
      if (error instanceof SanitizedAiError && error.code === 'AI_PRIVACY_INELIGIBLE') throw error;
      throw denied(); // Includes unknown commit; no returned permit on ambiguity.
    }
  }

  private assertContext() {
    if (this.mode === 'FIXTURE' && process.env.NODE_ENV !== 'test') throw invalid();
    if (this.connection.readyState !== 1) throw denied();
  }
  /** Must be called in the same future P2/interview/consent transaction.
   * Present implementation is test-only. Any rejection MUST abort the transaction. */
  async reserveInTransaction(raw: BudgetAdmission, session: ClientSession): Promise<BudgetPermit> {
    this.assertContext();
    if (!session.inTransaction()) throw invalid();
    const input = checked(AdmissionSchema, raw);
    const account = await this.loadAccount(session);
    const now = this.time();
    const entries = this.entries(account, now);
    const limit = this.config.limits;
    const tokens = input.inputTokenUpperBound + input.maxOutputTokens;
    const synthetic = input.dataClasses[0] === 'SYNTHETIC';
    if (input.deadlineAt <= now || tokens > limit.tpm || tokens > limit.tpd) throw denied();
    if (account.capacityFrozen) throw denied();
    const unresolved = (e: WindowEntry) => this.mode === 'RUNTIME' && e.active && e.sendClaimed === true;
    const minute = entries.filter(e => e.chargeThrough > now - MINUTE || unresolved(e));
    const sum = (items: WindowEntry[]) => items.reduce((n, e) => n + e.tokens, 0);
    const active = (items: WindowEntry[]) => items.filter(e => e.active && (e.leaseUntil > now || unresolved(e))).length;
    if (minute.length + 1 > limit.rpm || sum(minute) + tokens > limit.tpm ||
      entries.length + 1 > limit.rpd || sum(entries) + tokens > limit.tpd ||
      active(entries) + 1 > limit.concurrency) throw denied();
    if (synthetic) {
      const sd = entries.filter(e => e.synthetic); const sm = minute.filter(e => e.synthetic);
      if (sm.length + 1 > limit.syntheticRpm || sum(sm) + tokens > limit.syntheticTpm ||
        sd.length + 1 > limit.syntheticRpd || sum(sd) + tokens > limit.syntheticTpd ||
        active(sd) + 1 > limit.syntheticConcurrency) throw denied();
    }
    // Unique global attempt ID and operation ordinal. No replay is a fresh admission.
    const permit: BudgetPermit = {
      attemptId: input.attemptId, permitId: randomUUID(), requestIdentity: input.requestIdentity,
      accountId: this.config.accountId, permitNotAfter: Math.min(input.deadlineAt, now + limit.maxPermitMs),
      leaseUntil: Math.min(input.deadlineAt, now + limit.maxLeaseMs),
    };
    await this.writeAccount(account, [...entries, { attemptId: input.attemptId, admittedAt: now, chargeThrough: this.mode === 'RUNTIME' ? permit.leaseUntil : permit.permitNotAfter,
      tokens, synthetic, leaseUntil: permit.leaseUntil, active: true }], now, session);
    await this.attempts.insertOne({ ...input, ...permit, _id: input.attemptId, admittedAt: now,
      reservedTokens: tokens, policyVersion: this.config.policyVersion, state: 'ADMITTED' }, { session });
    return permit;
  }
  reserveMock(input: BudgetAdmission) {
    return this.transaction(session => this.reserveInTransaction(input, session));
  }
  private async loadAttempt(binding: PermitBinding, session: ClientSession) {
    const b = checked(BindingSchema, { attemptId: binding.attemptId, permitId: binding.permitId,
      requestIdentity: binding.requestIdentity });
    const attempt = await this.attempts.findOne({ _id: b.attemptId, permitId: b.permitId,
      requestIdentity: b.requestIdentity, accountId: this.config.accountId,
      policyVersion: this.config.policyVersion }, { session });
    if (!attempt) throw denied();
    return attempt;
  }
  /** Claims once, after committed admission. Unknown claim commit never authorizes send. */
  claimSend(binding: PermitBinding, syntheticOnly = false,
    privateFence?: (session: ClientSession) => Promise<PrivateSendFenceReceipt>): Promise<BudgetPermit & { reservedTokens: number; maxOutputTokens: number; inputTokenUpperBound: number }> {
    return this.transaction(async session => {
      const fresh = privateFence ? await privateFence(session) : undefined;
      const account = await this.loadAccount(session);
      const now = this.time();
      const attempt = await this.loadAttempt(binding, session);
      if (account.capacityFrozen || (syntheticOnly && attempt.dataClasses[0] !== 'SYNTHETIC') ||
          (privateFence && (attempt.dataClasses[0] !== 'USER_TRANSCRIPT' || !attempt.privateAuthorization || !fresh ||
            JSON.stringify(checked(privateAuthorizationSchema, fresh.authorization)) !== JSON.stringify(attempt.privateAuthorization) ||
            fresh.stateVersion !== attempt.stateVersion + 1)) ||
          attempt.state !== 'ADMITTED' || now >= attempt.permitNotAfter || now >= attempt.leaseUntil) throw denied();
      const entries = this.entries(account, now);
      if (!entries.some(e => e.attemptId === attempt.attemptId && e.active)) throw denied();
      await this.writeAccount(account, entries.map(e => e.attemptId === attempt.attemptId ? { ...e, sendClaimed: true } : e), now, session);
      const result = await this.attempts.updateOne({ _id: attempt._id, state: 'ADMITTED' },
        { $set: { state: 'SEND_CLAIMED' } }, { session });
      if (result.modifiedCount !== 1) throw denied();
      return { attemptId: attempt.attemptId, permitId: attempt.permitId, requestIdentity: attempt.requestIdentity,
        accountId: attempt.accountId, permitNotAfter: attempt.permitNotAfter, leaseUntil: attempt.leaseUntil,
        reservedTokens: attempt.reservedTokens, maxOutputTokens: attempt.maxOutputTokens,
        inputTokenUpperBound: attempt.inputTokenUpperBound };
    });
  }
  async listUnresolved(limit: number) {
    this.assertContext();
    const bound = checked(z.number().int().min(1).max(50), limit);
    const rows = await this.attempts.find({ accountId: this.config.accountId,
      state: { $in: ['SEND_CLAIMED', 'UNKNOWN'] } }, { projection: {
        _id: 0, attemptId: 1, accountId: 1, state: 1, admittedAt: 1, leaseUntil: 1, reservedTokens: 1,
      } }).sort({ admittedAt: 1, _id: 1 }).limit(bound).toArray();
    return rows.map(row => ({ attemptId: row.attemptId, accountId: row.accountId, state: row.state,
      admittedAt: row.admittedAt, leaseUntil: row.leaseUntil, reservedTokens: row.reservedTokens }));
  }
  /** Never credit uncertain or cancelled amounts. Late known settlement can
   * increase the original reservation but cannot debit a new provider window. */
  markUnknown(binding: PermitBinding): Promise<void> {
    return this.transaction(async session => {
      const attempt = await this.loadAttempt(binding, session);
      if (attempt.state === 'UNKNOWN') return;
      if (attempt.state !== 'SEND_CLAIMED') throw denied();
      const result = await this.attempts.updateOne({ _id: attempt._id, state: 'SEND_CLAIMED' },
        { $set: { state: 'UNKNOWN' } }, { session });
      if (result.modifiedCount !== 1) throw denied();
    });
  }
  cancelBeforeSend(binding: PermitBinding): Promise<void> {
    return this.transaction(async session => {
      const attempt = await this.loadAttempt(binding, session);
      if (attempt.state === 'CANCELLED_BEFORE_SEND') return;
      if (attempt.state !== 'ADMITTED') throw denied();
      const account = await this.loadAccount(session); const now = this.time();
      await this.writeAccount(account, this.entries(account, now).map(e =>
        e.attemptId === attempt.attemptId ? { ...e, active: false } : e), now, session);
      const result = await this.attempts.updateOne({ _id: attempt._id, state: 'ADMITTED' },
        { $set: { state: 'CANCELLED_BEFORE_SEND' } }, { session });
      if (result.modifiedCount !== 1) throw denied();
    });
  }
  settleKnown(binding: PermitBinding, actualTokens: number): Promise<void> {
    const actual = checked(z.number().int().min(0).max(2_000_000_000), actualTokens);
    return this.transaction(async session => {
      const attempt = await this.loadAttempt(binding, session);
      if (attempt.state === 'SETTLED') {
        const receipt = await this.usage.findOne({ _id: attempt.attemptId }, { session });
        if (receipt?.actualTokens !== actual) throw denied();
        return;
      }
      if (attempt.state !== 'SEND_CLAIMED' && attempt.state !== 'UNKNOWN') throw denied();
      const account = await this.loadAccount(session); const now = this.time();
      const entries = this.entries(account, now).map(e => e.attemptId === attempt.attemptId
        ? { ...e, active: false, tokens: Math.max(e.tokens, actual),
          chargeThrough: this.mode === 'RUNTIME' ? Math.max(e.chargeThrough, now) : e.chargeThrough } : e);
      await this.writeAccount(account, entries, now, session);
      if (this.mode === 'RUNTIME' && actual > attempt.reservedTokens) {
        // A measured upper-bound violation is a capacity-policy fault, not free tokens.
        await this.accounts.updateOne({ _id: this.accountKey }, { $set: { capacityFrozen: true } }, { session });
      }
      await this.usage.insertOne({ _id: attempt.attemptId, accountId: attempt.accountId,
        admittedAt: attempt.admittedAt, reservedTokens: attempt.reservedTokens,
        actualTokens: actual, settledAt: now }, { session });
      const result = await this.attempts.updateOne({ _id: attempt._id, state: attempt.state },
        { $set: { state: 'SETTLED' } }, { session });
      if (result.modifiedCount !== 1) throw denied();
    });
  }
}

/** Existing fixture API; cannot be used outside the isolated test replica set. */
export class MockProviderBudgetLedger {
  private constructor(private readonly repository: ProviderBudgetRepository) {}
  static async create(connection: Connection, raw: unknown, now = Date.now) {
    return new MockProviderBudgetLedger(await ProviderBudgetRepository.fixture(connection, raw, now));
  }
  reserveInTransaction(input: BudgetAdmission, session: ClientSession) { return this.repository.reserveInTransaction(input, session); }
  reserveMock(input: BudgetAdmission) { return this.repository.reserveMock(input); }
  async claimMockSend(binding: PermitBinding): Promise<void> { await this.repository.claimSend(binding); }
  markUnknown(binding: PermitBinding) { return this.repository.markUnknown(binding); }
  cancelBeforeSend(binding: PermitBinding) { return this.repository.cancelBeforeSend(binding); }
  settleKnown(binding: PermitBinding, tokens: number) { return this.repository.settleKnown(binding, tokens); }
}

const runtimeConfigSchema = z.object({
  budget: ProviderBudgetConfigSchema,
  evidence: z.object({
    accountId: id, policyVersion: id, modelId: z.union([z.literal('qwen/qwen3.8-27b'), OpenRouterModelIdSchema]),
    openRouterProviderSlug: OpenRouterProviderSlugSchema.optional(),
    evidenceReference: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/),
    freeTierVerified: z.literal(true), sharedAccountLimitsVerified: z.literal(true),
    paidInferenceDisabled: z.literal(true), syntheticApproved: z.literal(true),
    verifiedAt: clock, validUntil: clock,
  }).strict(),
}).strict().refine(c => c.budget.accountId === c.evidence.accountId &&
  c.budget.policyVersion === c.evidence.policyVersion && c.evidence.verifiedAt < c.evidence.validUntil &&
  (c.budget.provider === 'GROQ'
    ? c.evidence.modelId === 'qwen/qwen3.8-27b' && c.evidence.openRouterProviderSlug === undefined
    : OpenRouterModelIdSchema.safeParse(c.evidence.modelId).success &&
      Boolean(c.evidence.openRouterProviderSlug) && c.budget.limits.rpm <= 20 && c.budget.limits.rpd <= 50));
export type RuntimeProviderBudgetConfig = z.infer<typeof runtimeConfigSchema>;

/** Operator evidence is an explicit deployment prerequisite, not proof obtained
 * from the provider. Never accept this object from a candidate or HTTP body. */
export function validateRuntimeBudgetConfig(raw: unknown, now: number): RuntimeProviderBudgetConfig {
  const config = checked(runtimeConfigSchema, raw);
  if (!Number.isSafeInteger(now) || now < config.evidence.verifiedAt || now >= config.evidence.validUntil) throw invalid();
  return config;
}

/** Durable runtime repository. No network capability. Candidate send is absent
 * until the accepted P2/interview/consent composition exists. The only send
 * claim currently exposed is synthetic. A precommit reservation is NOT a
 * dispatch authorization; claim must run in a new confirmed transaction. */
const confirmedAdmissions = new WeakMap<BudgetPermit, { fixture: boolean; policyVersion: string; connection: Connection; client: ReturnType<Connection['getClient']> }>();

function syntheticEnabled(provider: ProviderBudgetConfig['provider']) {
  return (provider === 'GROQ' ? process.env.ROUNDSET_GROQ_SYNTHETIC_ENABLED :
    process.env.ROUNDSET_OPENROUTER_SYNTHETIC_ENABLED) === 'true';
}

export class RuntimeProviderBudgetLedger {
  #repository: ProviderBudgetRepository;
  #connection: Connection;
  #client: ReturnType<Connection['getClient']>;
  #database: string;
  #config: RuntimeProviderBudgetConfig;
  #now: () => number;
  #fixture: boolean;
  private constructor(connection: Connection, repository: ProviderBudgetRepository, config: RuntimeProviderBudgetConfig, now: () => number, fixture: boolean) {
    this.#connection = connection; this.#client = connection.getClient(); this.#database = connection.name;
    this.#repository = repository; this.#config = config; this.#now = now; this.#fixture = fixture;
  }
  static async create(connection: Connection, raw: unknown) {
    const config = validateRuntimeBudgetConfig(raw, Date.now());
    if (process.env.NODE_ENV === 'test' || !syntheticEnabled(config.budget.provider) ||
        connection.name === 'roundset_test') throw invalid();
    const hello = await connection.db?.admin().command({ hello: 1 });
    if (!hello?.setName || !hello.isWritablePrimary) throw invalid();
    return new RuntimeProviderBudgetLedger(connection, await ProviderBudgetRepository.initialize(connection, config.budget, Date.now, 'RUNTIME', true), config, Date.now, false);
  }
  static async createReplicaFixture(connection: Connection, raw: unknown, now = Date.now, singleTenant = false) {
    // Reuse the existing exact loopback/rs0 isolation guard.
    const config = validateRuntimeBudgetConfig(raw, now());
    await ProviderBudgetRepository.assertFixtureConnection(connection);
    return new RuntimeProviderBudgetLedger(connection, await ProviderBudgetRepository.initialize(connection, config.budget, now, 'RUNTIME', singleTenant), config, now, true);
  }
  get provider() { return this.#config.budget.provider; }
  get modelId() { return this.#config.evidence.modelId; }
  get openRouterProviderSlug() { return this.#config.evidence.openRouterProviderSlug; }
  get accountId() { return this.#config.budget.accountId; }
  get policyVersion() { return this.#config.budget.policyVersion; }
  get fixtureOnly() { return this.#fixture; }
  #assertDatabase() {
    if (this.#connection.readyState !== 1 || this.#connection.getClient() !== this.#client || this.#connection.name !== this.#database) throw invalid();
  }
  #check() {
    this.#assertDatabase();
    if (this.#fixture ? process.env.NODE_ENV !== 'test' :
        process.env.NODE_ENV === 'test' || !syntheticEnabled(this.provider)) throw invalid();
    validateRuntimeBudgetConfig(this.#config, this.#now());
  }
  /** Caller owns commit/abort and all authoritative P2/interview attempt writes.
   * An admission error must abort the entire caller-owned transaction. */
  reserveInTransaction(input: BudgetAdmission, session: ClientSession) {
    this.#check();
    if (input.dataClasses[0] === 'USER_TRANSCRIPT' && (this.provider !== 'GROQ' || (!this.#fixture && !input.privateAuthorization) ||
        (input.privateAuthorization && input.privateAuthorization.policyRevision !== this.policyVersion))) throw invalid();
    return this.#repository.reserveInTransaction(input, session);
  }
  /** Composes the caller's authoritative writes and account reservation in one
   * transaction. Only the successful commit path mints a process-local handle;
   * a lost/ambiguous commit or a raw provisional reservation cannot authorize send. */
  async admit(prepare: (session: ClientSession) => Promise<BudgetAdmission>): Promise<BudgetPermit> {
    const result = await this.admitOrReturn<never>(async session => ({ kind: 'ADMIT', input: await prepare(session) }));
    if (result.kind !== 'ADMITTED') throw invalid();
    return result.permit;
  }
  /** Evaluation may commit a replay, pending or terminal no-inference outcome
   * without consuming a provider attempt. A new admission uses the same
   * transaction engine and confirmed handle as question generation. */
  async admitOrReturn<T>(prepare: (session: ClientSession) => Promise<
    { kind: 'ADMIT'; input: BudgetAdmission } | { kind: 'NO_DISPATCH'; value: T }>,
  ): Promise<{ kind: 'ADMITTED'; permit: BudgetPermit } | { kind: 'NO_DISPATCH'; value: T }> {
    this.#check();
    const committed = await runAiTransaction(this.#connection, async session => {
      const decision = await prepare(session);
      if (decision.kind === 'NO_DISPATCH') return decision;
      return { kind: 'ADMITTED' as const, permit: await this.reserveInTransaction(decision.input, session) };
    });
    if (committed.kind === 'ADMITTED') {
      Object.freeze(committed.permit);
      confirmedAdmissions.set(committed.permit, { fixture: this.#fixture, policyVersion: this.policyVersion, connection: this.#connection, client: this.#client });
    }
    return committed;
  }
  assertSyntheticDispatchEnabled(): void { this.#check(); }
  assertCompositionConnection(connection: Connection): void {
    this.#check();
    if (connection !== this.#connection) throw invalid();
  }
  /** Only the isolated fixture or separately authorized runtime may claim a
   * transcript permit. The fresh authoritative fence runs in the SAME confirmed
   * transaction as the one-use send claim, never around HTTP. */
  async claimPrivateSend(binding: BudgetPermit, freshFence: (session: ClientSession) => Promise<PrivateSendFenceReceipt>) {
    this.#check();
    if (this.provider !== 'GROQ' || (!this.#fixture && process.env.ROUNDSET_GROQ_PRIVATE_ENABLED !== 'true')) throw invalid();
    const confirmed = confirmedAdmissions.get(binding);
    if (!confirmed || confirmed.connection !== this.#connection || confirmed.client !== this.#client || confirmed.fixture !== this.#fixture ||
        confirmed.policyVersion !== this.policyVersion || binding.accountId !== this.accountId ||
        typeof freshFence !== 'function') throw denied();
    return this.#repository.claimSend(binding, false, freshFence);
  }
  async claimSyntheticSend(binding: BudgetPermit) {
    this.#check();
    const confirmed = confirmedAdmissions.get(binding);
    if (!confirmed || confirmed.connection !== this.#connection || confirmed.client !== this.#client ||
        confirmed.fixture !== this.#fixture || confirmed.policyVersion !== this.policyVersion ||
        binding.accountId !== this.accountId) throw denied();
    return this.#repository.claimSend(binding, true);
  }
  // Settlement must remain possible after evidence expiry or activation switch-off.
  #settlementContext() {
    this.#assertDatabase();
    if (this.#fixture !== (process.env.NODE_ENV === 'test')) throw invalid();
  }
  /** Read-only operator triage. No permit identity, user/session or transcript
   * is returned. Do not settle an unresolved attempt without verified terminal
   * provider evidence and a separately approved reconciliation action. */
  listUnresolvedForOperator(limit = 50) {
    this.#settlementContext();
    if (!this.#fixture && process.env.ROUNDSET_GROQ_RECONCILIATION_READ_ENABLED !== 'true') throw invalid();
    return this.#repository.listUnresolved(limit);
  }
  /** Isolated dashboard candidate only. The authenticated caller is
   * reauthorized against the current DB role in the same transaction.
   * Evidence expiry does not make troubleshooting capacity impossible. */
  async readFixtureCapacityForAdmin(claims: AccessTokenPayload) {
    this.#settlementContext();
    if (!this.#fixture || process.env.NODE_ENV !== 'test') throw invalid();
    return runAuthTransaction(this.#connection, async session => {
      await fenceAuthorizedMutation(this.#connection, claims, session, null);
      if (!(await getUserModel(this.#connection).exists({ _id: claims.sub, role: 'ADMIN', accountStatus: 'ACTIVE' }).session(session).exec())) throw new ForbiddenError();
      return this.#repository.capacityProjection(session);
    });
  }
  markUnknown(binding: PermitBinding) { this.#settlementContext(); return this.#repository.markUnknown(binding); }
  cancelBeforeSend(binding: PermitBinding) { this.#settlementContext(); return this.#repository.cancelBeforeSend(binding); }
  settleKnown(binding: PermitBinding, tokens: number) { this.#settlementContext(); return this.#repository.settleKnown(binding, tokens); }
}
