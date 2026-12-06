import { INTERVIEW_MVP_POLICY } from '@roundset/contracts';

/** India has a fixed UTC+05:30 offset; no host timezone or client clock input. */
const OFFSET_MS = 330 * 60_000;
export function freePeriod(at: Date): { key: string; wireKey: string; endAt: Date } {
  if (!Number.isFinite(at.getTime())) throw new RangeError('Invalid server time');
  const india = new Date(at.getTime() + OFFSET_MS);
  const year = india.getUTCFullYear(), month = india.getUTCMonth();
  if (year < 1000 || year > 9998) throw new RangeError('Invalid server year');
  const wireKey = String(year) + '-' + String(month + 1).padStart(2, '0');
  return { key: wireKey + '@' + INTERVIEW_MVP_POLICY.periodTimeZone, wireKey,
    endAt: new Date(Date.UTC(year, month + 1, 1) - OFFSET_MS) };
}
