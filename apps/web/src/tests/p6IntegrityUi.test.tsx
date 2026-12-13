// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CandidateInterviewSnapshot, IntegrityStatusProjection } from '@roundset/contracts';
import { InterviewSession } from '../components/interview/InterviewSession';
import { InterviewSetup } from '../components/interview/InterviewSetup';
import { InterviewClientError, type InterviewClient } from '../lib/interview/interviewClient';

function makeSnapshot(overrides: Partial<CandidateInterviewSnapshot> = {}): CandidateInterviewSnapshot {
  const now = new Date().toISOString();
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  const effectiveDeadlineAt = new Date(Date.parse(startedAt) + 900_000).toISOString();
  return {
    interviewId: 'int-1',
    status: 'ACTIVE',
    version: 3,
    publicSequence: 2,
    serverNow: now,
    startedAt,
    effectiveDeadlineAt,
    currentQuestion: {
      questionId: 'q-1',
      turnId: 't-1',
      text: 'Explain idempotency keys in distributed APIs.',
      type: 'CONCEPTUAL',
    },
    ...overrides,
  };
}

function makeIntegrity(overrides: Partial<IntegrityStatusProjection> = {}): IntegrityStatusProjection {
  return {
    status: 'MONITORING',
    epoch: 'epoch-1',
    nextSequence: 1,
    yellow: 0,
    red: 0,
    recoveryRequired: false,
    recoveryReason: null,
    recoveryDeadlineAt: null,
    cooldownUntil: null,
    terminated: false,
    lastDecision: null,
    serverNow: new Date().toISOString(),
    version: 0,
    ...overrides,
  };
}

afterEach(cleanup);

describe('Phase 6 frontend integrity integration', () => {
  it('renders server-authoritative recovery state, disables answer controls, and restores on server clearance', async () => {
    const recoveryIntegrity = makeIntegrity({
      status: 'RECOVERY_REQUIRED',
      yellow: 1,
      recoveryRequired: true,
      recoveryReason: 'DEVICE_MISSING',
      recoveryDeadlineAt: new Date(Date.now() + 30_000).toISOString(),
    });
    const clearedIntegrity = makeIntegrity({
      status: 'MONITORING',
      yellow: 1,
      recoveryRequired: false,
    });

    const getIntegrity = vi.fn()
      .mockResolvedValueOnce({ integrity: recoveryIntegrity })
      .mockResolvedValueOnce({ integrity: clearedIntegrity });

    const client = {
      isCurrent: () => true,
      snapshot: vi.fn().mockResolvedValue(makeSnapshot()),
      getIntegrity,
      observeIntegrity: vi.fn(),
      list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    } as unknown as InterviewClient;

    render(<MemoryRouter><InterviewSession client={client} id="int-1" processingApproved integrityEnabled /></MemoryRouter>);

    await screen.findByText(/Restore the required devices and await server confirmation/i);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Done answering' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Refresh server state' }));
    await waitFor(() => {
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(false);
    });
  });

  it('renders integrity termination screen with cooldown and no evaluation link', async () => {
    const termSnap = makeSnapshot({
      status: 'TERMINATED_INTEGRITY',
      currentQuestion: null,
    });
    const termIntegrity = makeIntegrity({
      status: 'TERMINATED',
      yellow: 2,
      red: 2,
      terminated: true,
      cooldownUntil: new Date(Date.now() + 900_000).toISOString(),
    });

    const client = {
      isCurrent: () => true,
      snapshot: vi.fn().mockResolvedValue(termSnap),
      getIntegrity: vi.fn().mockResolvedValue({ integrity: termIntegrity }),
      list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    } as unknown as InterviewClient;

    render(<MemoryRouter><InterviewSession client={client} id="int-1" processingApproved integrityEnabled /></MemoryRouter>);

    await screen.findByText(/Interview terminated by integrity policy/i);
    expect(screen.queryByRole('link', { name: 'Open evaluation' })).toBeNull();
  });

  it('enforces mandatory preflight when requireIntegrityPreflight is enabled', async () => {
    const preflightSnap = makeSnapshot({
      status: 'PREFLIGHT',
      startedAt: null,
      effectiveDeadlineAt: null,
      currentQuestion: null,
    });

    const client = {
      isCurrent: () => true,
      snapshot: vi.fn().mockResolvedValue(preflightSnap),
      getIntegrity: vi.fn().mockResolvedValue({ integrity: makeIntegrity({ status: 'UNAVAILABLE', epoch: null }) }),
      list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    } as unknown as InterviewClient;

    render(<MemoryRouter><InterviewSession client={client} id="int-1" processingApproved integrityEnabled requireIntegrityPreflight /></MemoryRouter>);

    await screen.findByText(/Required integrity preflight/i);
    const verifyBtn = screen.getByRole('button', { name: 'Verify preflight' }) as HTMLButtonElement;
    expect(verifyBtn.disabled).toBe(true);
  });

  it('requires fresh local readiness after reload of a READY interview', async () => {
    const ready = makeSnapshot({ status: 'READY', startedAt: null, effectiveDeadlineAt: null, currentQuestion: null });
    const start = vi.fn();
    const client = {
      isCurrent: () => true, snapshot: vi.fn().mockResolvedValue(ready),
      getIntegrity: vi.fn().mockResolvedValue({ integrity: makeIntegrity() }),
      observeIntegrity: vi.fn(), start,
      list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    } as unknown as InterviewClient;
    render(<MemoryRouter><InterviewSession client={client} id="int-1" processingApproved integrityEnabled requireIntegrityPreflight /></MemoryRouter>);
    await screen.findByText(/Required integrity preflight/i);
    const button = screen.getByRole('button', { name: 'Start interview' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Enable camera' })).toBeTruthy();
    fireEvent.click(button);
    expect(start).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Practice readiness observations')).toBeNull();
  });

  it('displays integrity cooldown in InterviewSetup and disables starting a new interview', async () => {
    const cooldownUntil = new Date(Date.now() + 600_000).toISOString();
    const client = {
      isCurrent: () => true,
      entitlements: vi.fn().mockResolvedValue({ plan: 'FREE', periodKey: '2026-12', limit: 1, reserved: 0, consumed: 0, available: 1 }),
      list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      create: vi.fn().mockReturnValue({
        key: 'k-1',
        run: vi.fn().mockRejectedValue(new InterviewClientError('rejected', 'INTEGRITY_COOLDOWN_ACTIVE', { cooldownUntil })),
      }),
    } as unknown as InterviewClient;

    render(<MemoryRouter><InterviewSetup client={client} processingApproved /></MemoryRouter>);

    const submitBtn = await screen.findByRole('button', { name: 'Continue to preflight' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await screen.findByText(/Integrity cooldown is active until/i);
    expect((screen.getByRole('button', { name: 'Continue to preflight' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows actionable permission-denied guidance in preflight when camera access is denied', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })) },
    });
    try {
      const preflightSnap = makeSnapshot({
        status: 'PREFLIGHT', startedAt: null, effectiveDeadlineAt: null, currentQuestion: null,
      });
      const client = {
        isCurrent: () => true,
        snapshot: vi.fn().mockResolvedValue(preflightSnap),
        getIntegrity: vi.fn().mockResolvedValue({ integrity: makeIntegrity({ status: 'UNAVAILABLE', epoch: null }) }),
        list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      } as unknown as InterviewClient;
      render(<MemoryRouter><InterviewSession client={client} id="int-1" processingApproved integrityEnabled requireIntegrityPreflight /></MemoryRouter>);

      const camBtn = await screen.findByRole('button', { name: 'Enable camera' });
      fireEvent.click(camBtn);
      await screen.findByText(/Camera permission denied\. Allow camera access in your browser site settings/i);
    } finally {
      if (original) Object.defineProperty(navigator, 'mediaDevices', original);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
    }
  });
});
