// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { IntegrityStatusPanel, type IntegrityStatusProjection } from '../components/interview/IntegrityStatusPanel';
const now = '2026-12-07T12:00:00.000Z';
const snapshot: IntegrityStatusProjection = { yellow: 5, red: 1, status: 'RECOVERY_REQUIRED',
  serverNow: now, recoveryDeadlineAt: '2026-12-07T12:00:30.000Z', cooldownUntil: null };
afterEach(cleanup);
describe('integrity candidate status presentation', () => {
  it('does not fabricate warnings without a server projection', () => {
    render(<IntegrityStatusPanel snapshot={null} />);
    expect(screen.getByRole('status').textContent).toContain('unavailable');
    expect(screen.queryByText('Yellow warnings')).toBeNull();
  });
  it('shows authoritative recovery deadline and does not offer a local bypass', () => {
    render(<IntegrityStatusPanel snapshot={snapshot} />);
    expect(screen.getByRole('alert').textContent).toContain('30 seconds');
    expect(screen.getByText('5 / 5')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('renders server termination and cooldown without a normal score', () => {
    render(<IntegrityStatusPanel snapshot={{ ...snapshot, status: 'TERMINATED', recoveryDeadlineAt: null,
      cooldownUntil: '2026-12-07T12:15:00.000Z' }} />);
    expect(screen.getByRole('alert').textContent).toContain('900 seconds');
    expect(screen.getByRole('alert').textContent).toContain('normal completion score is not available');
  });
});
