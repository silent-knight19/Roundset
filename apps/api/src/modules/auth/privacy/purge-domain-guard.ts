import type { ClientSession, Connection, Types } from 'mongoose';
import { ServiceUnavailableError } from '../../../core/errors.js';

// This is an isolated purge admission guard, not a retention policy or a
// deletion handler. New domains must explicitly classify their records
// before an account can be declared fully purged.
const CORE = new Set([
  'users', 'authIdentities', 'sessions', 'verificationChallenges', 'reauthTickets',
  'pendingRegistrations', 'registrationAllowlist', 'securityAuditEvents',
  'authRateLimits', 'emailSendBudget', 'billingWebhookEvents', 'vipInvites',
]);
const SCOPED = [
  'authOperations', 'authExportSnapshots', 'interviews', 'questions', 'responses',
  'interviewEvents', 'idempotencyRecords', 'evaluations', 'interviewIntegrity',
  'integrityCooldowns', 'usagePeriods', 'usageLedger', 'entitlementGrants',
  'generationAttempts', 'codeSnapshotsCandidate', 'codeSubmissionsCandidate', 'personalizationSourcesCandidate',
  'billingTransactions', 'coachingStudyPlans', 'multiRoundSessions', 'processingConsents',
] as const;
// Provider budget/usage entries are account-wide aggregates without a
// principal field. The generation attempt holds the private binding. Keep
// all these records unchanged until an approved retention handler exists.
const AGGREGATE = new Set(['providerBudgets', 'providerUsage']);
const unavailable = () => new ServiceUnavailableError('Account data lifecycle requires review');
const known = new Set([...CORE, ...SCOPED, ...AGGREGATE]);

export async function inventoryPurgeDomains(connection: Connection): Promise<ReadonlySet<string>> {
  if (!connection.db) throw unavailable();
  const collections = await connection.db.listCollections({}, { nameOnly: true, maxTimeMS: 5000 }).toArray();
  if (collections.length > 100 || collections.some(c => !known.has(c.name))) throw unavailable();
  return new Set(collections.map(c => c.name));
}

export async function assertNoUnhandledAccountData(
  connection: Connection, target: Types.ObjectId, inventory: ReadonlySet<string>, session?: ClientSession,
  skipDomains?: ReadonlySet<string>,
): Promise<void> {
  const db = connection.db;
  if (!db) throw unavailable();
  const text = String(target);
  // Both BSON ObjectId and string IDs exist in current domain contracts.
  // Budget attempts store private authorization under a nested binding.
  // Admin adjustment receipts can reference the account as an actor.
  for (const name of SCOPED) {
    if (!inventory.has(name) || skipDomains?.has(name)) continue;
    const fields = name === 'generationAttempts' ? ['userId', 'privateAuthorization.userId'] :
      name === 'usageLedger' ? ['userId', 'actorId'] : ['userId'];
    const filter = { $or: fields.map(field => ({ [field]: { $in: [target, text] } })) };
    const options = session ? { session, maxTimeMS: 5000, projection: { _id: 1 } } :
      { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const, maxTimeMS: 5000, projection: { _id: 1 } };
    if (await db.collection(name).findOne(filter, options)) throw unavailable();
  }
}
