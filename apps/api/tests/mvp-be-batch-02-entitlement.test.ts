import { describe, it, expect } from 'vitest';
import { freePeriod } from '../src/modules/entitlements/period.js';
describe('Free calendar month', () => {
  it('rolls exactly at India midnight, not UTC midnight', () => {
    expect(freePeriod(new Date('2026-12-31T18:29:59.999Z'))).toEqual({
      key: '2026-12@Asia/Kolkata', wireKey: '2026-12', endAt: new Date('2026-12-31T18:30:00.000Z'),
    });
    expect(freePeriod(new Date('2026-12-31T18:30:00Z')).key).toBe('2027-01@Asia/Kolkata');
    expect(freePeriod(new Date('2028-02-28T19:00:00Z')).endAt.toISOString()).toBe('2028-02-29T18:30:00.000Z');
  });
});
