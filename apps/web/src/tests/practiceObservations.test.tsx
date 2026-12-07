// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PracticeObservations } from '../components/interview/PracticeObservations';

function device(kind: 'audio' | 'video') {
  const track = Object.assign(new EventTarget(), { kind, readyState: 'live', enabled: true, muted: false, stop: vi.fn() });
  const stream = { getTracks: () => [track], getAudioTracks: () => kind === 'audio' ? [track] : [], getVideoTracks: () => kind === 'video' ? [track] : [] } as unknown as MediaStream;
  return { track, stream };
}
const media = vi.fn<MediaDevices['getUserMedia']>();
const current = () => true;
let originalMedia: PropertyDescriptor | undefined;
let originalPermissions: PropertyDescriptor | undefined;
beforeEach(() => {
  originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  originalPermissions = Object.getOwnPropertyDescriptor(navigator, 'permissions');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: media } });
  Object.defineProperty(navigator, 'permissions', { configurable: true, value: undefined });
  media.mockReset();
});
afterEach(() => {
  cleanup();
  if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
  else Reflect.deleteProperty(navigator, 'mediaDevices');
  if (originalPermissions) Object.defineProperty(navigator, 'permissions', originalPermissions);
  else Reflect.deleteProperty(navigator, 'permissions');
  vi.useRealTimers(); vi.restoreAllMocks();
});
describe('local practice readiness observations', () => {
  it('does not open media automatically and stops only the selected device on request', async () => {
    const mic = device('audio'); const camera = device('video');
    media.mockResolvedValueOnce(mic.stream).mockResolvedValueOnce(camera.stream);
    const { unmount } = render(<PracticeObservations isCurrent={current} />);
    expect(media).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    await screen.findByText(/Track active · Permission: granted/);
    fireEvent.click(screen.getByRole('button', { name: 'Check camera' }));
    await waitFor(() => expect(screen.getAllByText(/Track active · Permission: granted/)).toHaveLength(2));
    expect(media.mock.calls.map(call => call[0])).toEqual([{ audio: true, video: false }, { audio: false, video: true }]);
    fireEvent.click(screen.getByRole('button', { name: 'Stop microphone' }));
    expect(mic.track.stop).toHaveBeenCalledTimes(1);
    expect(camera.track.stop).not.toHaveBeenCalled();
    unmount();
    expect(camera.track.stop).toHaveBeenCalledTimes(1);
  });
  it('releases a late device permission result after stop and restart', async () => {
    const old = device('audio'); const fresh = device('audio');
    let resolve!: (value: MediaStream) => void;
    media.mockReturnValueOnce(new Promise(r => { resolve = r; })).mockResolvedValueOnce(fresh.stream);
    const { unmount } = render(<PracticeObservations isCurrent={current} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop microphone' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    await screen.findByText(/Track active · Permission: granted/);
    await act(async () => resolve(old.stream));
    expect(old.track.stop).toHaveBeenCalledTimes(1);
    expect(fresh.track.stop).not.toHaveBeenCalled();
    unmount();
    expect(fresh.track.stop).toHaveBeenCalledTimes(1);
  });
  it('releases late grants after unmount', async () => {
    const mic = device('audio');
    let resolve!: (value: MediaStream) => void;
    media.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    const { unmount } = render(<PracticeObservations isCurrent={current} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    unmount();
    await act(async () => resolve(mic.stream));
    expect(mic.track.stop).toHaveBeenCalledTimes(1);
  });
  it('shows denial without disclosing raw browser errors or blocking other checks', async () => {
    media.mockRejectedValueOnce(new DOMException('private device info', 'NotAllowedError'));
    render(<PracticeObservations isCurrent={current} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    await screen.findByText(/Permission denied · Permission:/);
    expect(screen.queryByText(/private device info/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Check camera' }).hasAttribute('disabled')).toBe(false);
  });
  it('observes mute, unmute and disconnect without penalties', async () => {
    const mic = device('audio'); media.mockResolvedValueOnce(mic.stream);
    render(<PracticeObservations isCurrent={current} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    await screen.findByText(/Track active · Permission: granted/);
    act(() => { mic.track.muted = true; mic.track.dispatchEvent(new Event('mute')); });
    expect(screen.getByText(/Track interrupted or muted/)).toBeTruthy();
    act(() => { mic.track.muted = false; mic.track.dispatchEvent(new Event('unmute')); });
    expect(screen.getByText(/Track active · Permission: granted/)).toBeTruthy();
    act(() => { mic.track.readyState = 'ended'; mic.track.dispatchEvent(new Event('ended')); });
    expect(screen.getByText(/Track disconnected/)).toBeTruthy();
    expect(mic.track.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/server timer continues/i)).toBeTruthy();
  });
  it('observes visibility and fullscreen and releases owned fullscreen on unmount', async () => {
    let element: Element | null = null;
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const original = Object.getOwnPropertyDescriptor(document, 'fullscreenElement');
    const originalExit = Object.getOwnPropertyDescriptor(document, 'exitFullscreen');
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => element });
    const exit = vi.fn(async () => { element = null; document.dispatchEvent(new Event('fullscreenchange')); });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
    try {
      const { container, unmount } = render(<div data-interview-workspace><PracticeObservations isCurrent={current} /></div>);
      const target = container.firstElementChild!;
      Object.defineProperty(target, 'requestFullscreen', { value: async () => { element = target; document.dispatchEvent(new Event('fullscreenchange')); } });
      fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen' }));
      await screen.findByRole('button', { name: 'Exit fullscreen' });
      act(() => { visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });
      expect(screen.getByText('Hidden')).toBeTruthy();
      expect(screen.getByText(/server timer is not paused/)).toBeTruthy();
      unmount();
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(document, 'fullscreenElement', original); else Reflect.deleteProperty(document, 'fullscreenElement');
      if (originalExit) Object.defineProperty(document, 'exitFullscreen', originalExit); else Reflect.deleteProperty(document, 'exitFullscreen');
    }
  });
  it('observes only workspace paste without reading clipboard data or preventing paste', () => {
    const read = vi.fn(() => { throw new Error('clipboard access is forbidden'); });
    render(<><textarea aria-label="Outside workspace" /><div data-interview-workspace><textarea aria-label="Answer" /><PracticeObservations isCurrent={current} observePaste /></div></>);
    expect(screen.getByText('Not observed')).toBeTruthy();
    fireEvent.paste(screen.getByRole('textbox', { name: 'Outside workspace' }));
    expect(screen.getByText('Not observed')).toBeTruthy();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { get: read });
    fireEvent(screen.getByRole('textbox', { name: 'Answer' }), event);
    expect(screen.getByText('Observed locally; not a penalty')).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });
  it('keeps paste observation off outside active scope and resets on reactivation', () => {
    const workspace = (enabled: boolean) => <div data-interview-workspace><textarea aria-label="Answer" /><PracticeObservations isCurrent={current} observePaste={enabled} /></div>;
    const { rerender } = render(workspace(false));
    fireEvent.paste(screen.getByRole('textbox', { name: 'Answer' }));
    expect(screen.queryByText('Workspace paste')).toBeNull();
    rerender(workspace(true));
    expect(screen.getByText('Not observed')).toBeTruthy();
    fireEvent.paste(screen.getByRole('textbox', { name: 'Answer' }));
    expect(screen.getByText('Observed locally; not a penalty')).toBeTruthy();
    rerender(workspace(false));
    expect(screen.queryByText('Workspace paste')).toBeNull();
    rerender(workspace(true));
    expect(screen.getByText('Not observed')).toBeTruthy();
  });
  it('does not accept paste after authentication becomes stale', () => {
    let valid = true;
    render(<div data-interview-workspace><textarea aria-label="Answer" /><PracticeObservations isCurrent={() => valid} observePaste /></div>);
    expect(screen.getByText('Not observed')).toBeTruthy();
    valid = false;
    fireEvent.paste(screen.getByRole('textbox', { name: 'Answer' }));
    expect(screen.queryByText('Observed locally; not a penalty')).toBeNull();
  });
  it('releases tracks when the authenticated boundary becomes stale', async () => {
    const mic = device('audio');
    let valid = true;
    media.mockResolvedValueOnce(mic.stream);
    render(<PracticeObservations isCurrent={() => valid} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check microphone' }));
    await screen.findByText(/Track active · Permission: granted/);
    valid = false;
    await waitFor(() => expect(mic.track.stop).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(screen.getByRole('button', { name: 'Stop microphone' }).hasAttribute('disabled')).toBe(true);
  });
});
