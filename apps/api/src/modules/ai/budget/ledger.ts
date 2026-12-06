import { randomUUID } from 'node:crypto';
import type { ClientSession, Connection } from 'mongoose';
import { z } from 'zod';
import { SanitizedAiError } from '../contracts.js';
import { runAuthTransaction } from '../../auth/transaction.js';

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
  provider: z.literal('GROQ'), accountId: id, policyVersion: id, limits,
}).strict();
export type ProviderBudgetConfig = z.infer<typeof ProviderBudgetConfigSchema>;

const AdmissionSchema = z.object({
  attemptId: id, operationId: id, attemptNo: z.number().int().min(1).max(6),
  interviewId: id, generationEpoch: z.number().int().nonnegative(),
  claimNonce: id, stateVersion: z.number().int().nonnegative(),
  requestIdentity: z.string().regex(/^[a-f0-9]{32}$/),
  dataClasses: z.union([z.tuple([z.literal('SYNTHETIC')]), z.tuple([z.literal('USER_TRANSCRIPT')])]),
  inputTokenUpperBound: positive, maxOutputTokens: positive, deadlineAt: clock,
}).strict();
export type BudgetAdmission = z.infer<typeof AdmissionSchema>;
const BindingSchema = z.object({
  attemptId: id, permitId: z.string().uuid(), requestIdentity: z.string().regex(/^[a-f0-9]{32}$/),
}).strict();
export type PermitBinding = z.infer<typeof BindingSchema>;
export interface BudgetPermit extends PermitBinding {
  accountId: string; permitNotAfter: number; leaseUntil: number;
}
interface WindowEntry {
  attemptId: string; admittedAt: number; chargeThrough: number; tokens: number; synthetic: boolean;
  leaseUntil: number; active: boolean;
}
interface Account {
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
export class MockProviderBudgetLedger {
  private constructor(private readonly connection: Connection,
    private readonly config: ProviderBudgetConfig, private readonly now: () => number) {}
  static async create(connection: Connection, raw: unknown, now = Date.now): Promise<MockProviderBudgetLedger> {
    if (process.env.NODE_ENV !== 'test' || connection.readyState !== 1 || !connection.db ||
      connection.name !== 'roundset_test' || connection.host !== '127.0.0.1') throw invalid();
    const hello = await connection.db.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || !hello.isWritablePrimary ||
      !Array.isArray(hello.hosts) || hello.hosts.some((host: unknown) =>
        typeof host !== 'string' || !/^(localhost|127\.0\.0\.1):\d+$/.test(host))) throw invalid();
    const config = checked(ProviderBudgetConfigSchema, raw);
    const ledger = new MockProviderBudgetLedger(connection, config, now);
    await ledger.attempts.createIndex({ operationId: 1, attemptNo: 1 }, { unique: true });
    await ledger.attempts.createIndex({ permitId: 1 }, { unique: true });
    await ledger.accounts.updateOne({ _id: ledger.accountKey }, { $setOnInsert: {
      config, lastNow: 0, version: 0, entries: [],
    } }, { upsert: true, writeConcern: { w: 'majority' } });
    await ledger.loadAccount();
    return ledger;
  }
  private get accountKey() { return 'GROQ:' + this.config.accountId; }
  private get accounts() { return this.connection.getClient().db(this.connection.name).collection<Account>('providerBudgets'); }
  private get attempts() { return this.connection.getClient().db(this.connection.name).collection<Attempt>('generationAttempts'); }
  private get usage() { return this.connection.getClient().db(this.connection.name).collection<Usage>('providerUsage'); }
  private time() { return checked(clock, this.now()); }
  private async loadAccount(session?: ClientSession): Promise<Account> {
    const account = await this.accounts.findOne({ _id: this.accountKey }, { session });
    if (!account || JSON.stringify(account.config) !== JSON.stringify(this.config)) throw denied();
    return account;
  }
  private entries(account: Account, now: number): WindowEntry[] {
    if (now < account.lastNow) throw denied();
    // Retain charges through the latest possible send, not only admission time.
    return account.entries.filter(e => e.chargeThrough > now - DAY);
  }
  private async writeAccount(account: Account, entries: WindowEntry[], now: number, session: ClientSession) {
    const written = await this.accounts.updateOne({ _id: this.accountKey, version: account.version },
      { $set: { entries, lastNow: now }, $inc: { version: 1 } }, { session });
    if (written.modifiedCount !== 1) throw denied();
  }
  private async transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    if (process.env.NODE_ENV !== 'test') throw invalid();
    try { return await runAuthTransaction(this.connection, work); }
    catch { throw denied(); } // Includes unknown commit; no returned permit on ambiguity.
  }

  /** Must be called in the same future P2/interview/consent transaction.
   * Present implementation is test-only. Any rejection MUST abort the transaction. */
  async reserveInTransaction(raw: BudgetAdmission, session: ClientSession): Promise<BudgetPermit> {
    if (process.env.NODE_ENV !== 'test' || !session.inTransaction()) throw invalid();
    const input = checked(AdmissionSchema, raw);
    const account = await this.loadAccount(session);
    const now = this.time();
    const entries = this.entries(account, now);
    const limit = this.config.limits;
    const tokens = input.inputTokenUpperBound + input.maxOutputTokens;
    const synthetic = input.dataClasses[0] === 'SYNTHETIC';
    if (input.deadlineAt <= now || tokens > limit.tpm || tokens > limit.tpd) throw denied();
    const minute = entries.filter(e => e.chargeThrough > now - MINUTE);
    const sum = (items: WindowEntry[]) => items.reduce((n, e) => n + e.tokens, 0);
    const active = (items: WindowEntry[]) => items.filter(e => e.active && e.leaseUntil > now).length;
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
    await this.writeAccount(account, [...entries, { attemptId: input.attemptId, admittedAt: now, chargeThrough: permit.permitNotAfter,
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
  claimMockSend(binding: PermitBinding): Promise<void> {
    return this.transaction(async session => {
      const account = await this.loadAccount(session);
      const now = this.time();
      const attempt = await this.loadAttempt(binding, session);
      if (attempt.state !== 'ADMITTED' || now >= attempt.permitNotAfter || now >= attempt.leaseUntil) throw denied();
      const entries = this.entries(account, now);
      if (!entries.some(e => e.attemptId === attempt.attemptId && e.active)) throw denied();
      await this.writeAccount(account, entries, now, session);
      const result = await this.attempts.updateOne({ _id: attempt._id, state: 'ADMITTED' },
        { $set: { state: 'SEND_CLAIMED' } }, { session });
      if (result.modifiedCount !== 1) throw denied();
    });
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
        ? { ...e, active: false, tokens: Math.max(e.tokens, actual) } : e);
      await this.writeAccount(account, entries, now, session);
      await this.usage.insertOne({ _id: attempt.attemptId, accountId: attempt.accountId,
        admittedAt: attempt.admittedAt, reservedTokens: attempt.reservedTokens,
        actualTokens: actual, settledAt: now }, { session });
      const result = await this.attempts.updateOne({ _id: attempt._id, state: attempt.state },
        { $set: { state: 'SETTLED' } }, { session });
      if (result.modifiedCount !== 1) throw denied();
    });
  }
}
