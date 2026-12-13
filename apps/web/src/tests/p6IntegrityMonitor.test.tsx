// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { IntegrityStatusProjection } from '@roundset/contracts';
import type { InterviewClient } from '../lib/interview/interviewClient';
import { classifyUnattributedAudio, useIntegrityMonitor } from '../lib/interview/integrityMonitor';

const workspaceRef = { current: null };
const initial: IntegrityStatusProjection = {
  status: 'MONITORING', epoch: 'epoch-1', nextSequence: 1, yellow: 0, red: 0,
  recoveryRequired: false, recoveryReason: null, recoveryDeadlineAt: null,
  cooldownUntil: null, terminated: false, lastDecision: null,
  serverNow: '2026-12-07T12:00:00.000Z', version: 0,
};
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('integrity monitor failure-path regressions', () => {
  it('does not promote unattributed acoustic energy to a penalizing background-voice observation', () => {
    expect(classifyUnattributedAudio(new Uint8Array([128, 128, 128]))).toBe('NONE');
    expect(classifyUnattributedAudio(new Uint8Array())).toBe('NONE');
    for (let i = 0; i < 10; i++) {
      expect(classifyUnattributedAudio(new Uint8Array([0, 255, 0, 255]))).toBe('TRANSIENT');
    }
  });

  it('reconciles an unconfirmed observation against the server before using the next sequence', async () => {
    vi.useFakeTimers();
    const fresh = { ...initial, nextSequence: 2, version: 1 };
    const latest = { ...fresh, nextSequence: 3, version: 2 };
    const onUpdate = vi.fn();
    const observeIntegrity = vi.fn()
      .mockReturnValueOnce({ run: vi.fn().mockRejectedValue(new Error('lost acknowledgement')) })
      .mockReturnValueOnce({ run: vi.fn().mockResolvedValue({ integrity: latest }) });
    const getIntegrity = vi.fn().mockResolvedValue({ integrity: fresh });
    const client = { isCurrent: () => true, observeIntegrity, getIntegrity } as unknown as InterviewClient;
    const { rerender } = renderHook(({ projection }: { projection: IntegrityStatusProjection }) => useIntegrityMonitor({
      client, interviewId: 'int-1', active: true, terminated: false, microphoneReserved: false,
      workspaceRef, initialProjection: projection, onUpdate,
    }), { initialProps: { projection: initial } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(observeIntegrity).toHaveBeenCalledWith('int-1', expect.objectContaining({ sequence: 1 }));
    expect(getIntegrity).toHaveBeenCalledWith('int-1');
    expect(onUpdate).toHaveBeenCalledWith(fresh);
    rerender({ projection: fresh });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(observeIntegrity).toHaveBeenLastCalledWith('int-1', expect.objectContaining({ sequence: 2 }));
    expect(onUpdate).toHaveBeenLastCalledWith(latest, undefined);
  });

  it('releases media on pagehide and resumes observing a restored page', async () => {
    vi.useFakeTimers();
    const originalDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const originalFullscreen = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const stop = vi.fn();
    const track = Object.assign(new EventTarget(), { readyState: 'live', muted: false, enabled: true, stop });
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });
    try {
      const observeIntegrity = vi.fn().mockReturnValue({
        run: vi.fn().mockResolvedValue({ integrity: { ...initial, nextSequence: 2 } }),
      });
      const client = { isCurrent: () => true, observeIntegrity } as unknown as InterviewClient;
      const { result } = renderHook(() => useIntegrityMonitor({
        client, interviewId: 'int-1', active: true, terminated: false, microphoneReserved: false,
        workspaceRef, initialProjection: initial, onUpdate: () => {},
      }));
      await act(async () => { await result.current.requestMicrophone(); });
      expect(result.current.preflight.microphone).toBe('LIVE');

      act(() => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); });
      expect(stop).toHaveBeenCalledOnce();
      expect(result.current.preflight.microphone).toBe('UNAVAILABLE');
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(observeIntegrity).not.toHaveBeenCalled();

      act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
      await act(async () => { await result.current.requestMicrophone(); });
      act(() => {
        Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: document.body });
        document.dispatchEvent(new Event('fullscreenchange'));
      });
      expect(result.current.preflight.fullscreen).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(observeIntegrity).toHaveBeenCalledWith('int-1', expect.objectContaining({
        microphoneState: 'LIVE', fullscreen: true,
      }));
    } finally {
      if (originalDevices) Object.defineProperty(navigator, 'mediaDevices', originalDevices);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
      if (originalFullscreen) Object.defineProperty(document, 'fullscreenElement', originalFullscreen);
      else Reflect.deleteProperty(document, 'fullscreenElement');
    }
  });

  it('deduplicates microphone permission requests and releases a grant arriving after voice takes ownership', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
    let grant!: (value: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(resolve => { grant = resolve; }));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    try {
      const client = { isCurrent: () => true } as unknown as InterviewClient;
      const { result, rerender } = renderHook(({ reserved }: { reserved: boolean }) => useIntegrityMonitor({
        client, interviewId: 'int-1', active: false, terminated: false, microphoneReserved: reserved,
        workspaceRef, initialProjection: null, onUpdate: () => {},
      }), { initialProps: { reserved: false } });
      let first!: Promise<void>;
      let second!: Promise<void>;
      act(() => { first = result.current.requestMicrophone(); second = result.current.requestMicrophone(); });
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      rerender({ reserved: true });
      await act(async () => { grant(stream); await Promise.all([first, second]); });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(result.current.preflight.microphone).toBe('VOICE_OWNED');
    } finally {
      if (original) Object.defineProperty(navigator, 'mediaDevices', original);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
    }
  });

  it('re-acquires microphone without emitting UNAVAILABLE when voice releases ownership during an active interview', async () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const stop = vi.fn();
    const track = Object.assign(new EventTarget(), { readyState: 'live', muted: false, enabled: true, stop });
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
    let resolveMic!: (value: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>(resolve => { resolveMic = resolve; }));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    try {
      const observeIntegrity = vi.fn().mockReturnValue({
        run: vi.fn().mockResolvedValue({ integrity: { ...initial, nextSequence: 2 } }),
      });
      const client = { isCurrent: () => true, observeIntegrity } as unknown as InterviewClient;
      const { result, rerender } = renderHook(({ reserved }: { reserved: boolean }) => useIntegrityMonitor({
        client, interviewId: 'int-1', active: true, terminated: false, microphoneReserved: reserved,
        workspaceRef, initialProjection: initial, onUpdate: () => {},
      }), { initialProps: { reserved: true } });
      expect(result.current.preflight.microphone).toBe('VOICE_OWNED');

      rerender({ reserved: false });
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      // Even if a sample fires while getUserMedia is pending, it must not emit UNAVAILABLE.
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(observeIntegrity).toHaveBeenCalledWith('int-1', expect.objectContaining({
        microphoneState: 'VOICE_OWNED',
      }));

      await act(async () => { resolveMic(stream); });
      expect(result.current.preflight.microphone).toBe('LIVE');
    } finally {
      if (original) Object.defineProperty(navigator, 'mediaDevices', original);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
    }
  });
});
