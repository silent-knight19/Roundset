import { planDefinition, type PlanCode } from '@roundset/contracts';
import { HttpError, ServiceUnavailableError } from '../../core/errors.js';
import type { UsagePeriod } from './models.js';

export const MAX_ADJUSTED_CREDITS = 100;
const fail = (): never => { throw new ServiceUnavailableError('Invalid quota state'); };
export function assertQuotaState(row: UsagePeriod): void {
  const plan = row.plan ?? 'FREE';
  const base = planDefinition(plan).creditsPerPeriod;
  if (row.limit !== (base ?? 0) || !Number.isSafeInteger(row.adjustment) ||
      !Number.isSafeInteger(row.consumed) || row.consumed < 0 || ![0, 1].includes(row.reserved) ||
      !Array.isArray(row.reservations) || row.reservations.length !== row.reserved || new Set(row.reservations).size !== row.reservations.length ||
      row.reservations.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) fail();
  if (base === null) { if (row.adjustment !== 0) fail(); }
  else if (base + row.adjustment < row.reserved + row.consumed || base + row.adjustment > MAX_ADJUSTED_CREDITS) fail();
}
export function quotaAvailable(row: UsagePeriod): number | null {
  assertQuotaState(row);
  return row.plan === 'VIP' ? null : row.limit + row.adjustment - row.reserved - row.consumed;
}
export function assertPlanDuration(plan: PlanCode, duration: number): void {
  const def = planDefinition(plan);
  if (!Number.isSafeInteger(duration) || duration < def.minDurationMinutes || duration > def.maxDurationMinutes) {
    throw new HttpError(403, 'PREMIUM_REQUIRED', 'Duration is not available for this plan');
  }
}
export function assertPremiumPlan(plan: PlanCode): void {
  if (!planDefinition(plan).premium) throw new HttpError(403, 'PREMIUM_REQUIRED', 'Upgrade required');
}
