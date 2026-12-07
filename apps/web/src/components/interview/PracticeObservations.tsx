import { useEffect, useRef, useState } from 'react';
import { panel, secondary } from './CandidateUi';

type Device = 'microphone' | 'camera';
type TrackState = 'not_checked' | 'requesting' | 'live' | 'muted' | 'ended' | 'denied' | 'unavailable';
type Permission = PermissionState | 'unknown';
type DeviceState = { permission: Permission; track: TrackState };
type OwnedTrack = { stream: MediaStream; release: () => void; track: MediaStreamTrack };
const initial = (): Record<Device, DeviceState> => ({
  microphone: { permission: 'unknown', track: 'not_checked' },
  camera: { permission: 'unknown', track: 'not_checked' },
});
const labels: Record<TrackState, string> = {
  not_checked: 'Not checked', requesting: 'Awaiting device permission', live: 'Track active',
  muted: 'Track interrupted or muted', ended: 'Track disconnected', denied: 'Permission denied',
  unavailable: 'Device unavailable',
};
function stopStream(stream: MediaStream) { for (const track of stream.getTracks()) track.stop(); }

/** D-09: local readiness observations only. Never a cheating verdict or a server mutation. */
export function PracticeObservations({ isCurrent, microphoneReserved = false, onMicrophoneBusyChange, observePaste = false }: { isCurrent: () => boolean; microphoneReserved?: boolean; onMicrophoneBusyChange?: (busy: boolean) => void; observePaste?: boolean }) {
  const root = useRef<HTMLElement>(null);
  const lifecycle = useRef(0);
  const owned = useRef<Partial<Record<Device, OwnedTrack>>>({});
  const requests = useRef<Partial<Record<Device, number>>>({});
  const pendingMicrophone = useRef(0);
  const reportBusy = useRef(onMicrophoneBusyChange);
  reportBusy.current = onMicrophoneBusyChange;
  function reportMicrophone() { reportBusy.current?.(pendingMicrophone.current > 0 || !!owned.current.microphone); }
  const fullscreenOwner = useRef<Element | null>(null);
  const fullscreenPending = useRef(false);
  const [devices, setDevices] = useState(initial);
  const [visible, setVisible] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [notice, setNotice] = useState('');
  const [fullscreenBusy, setFullscreenBusy] = useState(false);
  const [scopeValid, setScopeValid] = useState(true);
  const [pasteObserved, setPasteObserved] = useState(false);

  function release(device: Device) {
    delete requests.current[device];
    const current = owned.current[device];
    delete owned.current[device];
    current?.release();
    if (device === 'microphone') reportMicrophone();
  }
  function releaseAll() {
    release('microphone'); release('camera');
    const element = fullscreenOwner.current;
    fullscreenOwner.current = null;
    if (element && document.fullscreenElement === element && typeof document.exitFullscreen === 'function') {
      void document.exitFullscreen().catch(() => { /* Browser may have already exited. */ });
    }
  }

  useEffect(() => {
    const generation = ++lifecycle.current;
    const removers: Array<() => void> = [];
    const valid = () => lifecycle.current === generation && isCurrent();
    const patch = (device: Device, value: Partial<DeviceState>) => {
      if (valid()) setDevices(previous => ({ ...previous, [device]: { ...previous[device], ...value } }));
    };
    const visibility = () => {
      if (!valid()) return;
      setVisible(document.visibilityState !== 'hidden');
      if (document.visibilityState === 'hidden') setNotice('This tab is hidden. The server timer is not paused.');
    };
    const fullscreenChange = () => {
      if (!valid()) return;
      setFullscreen(Boolean(document.fullscreenElement));
      if (!document.fullscreenElement && fullscreenOwner.current) {
        fullscreenOwner.current = null;
        setNotice('Fullscreen exited. This is a local practice observation, not a penalty.');
      }
    };
    visibility(); fullscreenChange();
    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('fullscreenchange', fullscreenChange);
    const pagehide = () => {
      ++lifecycle.current;
      releaseAll();
      setScopeValid(false);
    };
    window.addEventListener('pagehide', pagehide);
    for (const device of ['microphone', 'camera'] as const) {
      if (!navigator.permissions?.query) continue;
      // Some browsers do not implement these permission names; unknown is not denied.
      void navigator.permissions.query({ name: device as PermissionName }).then(status => {
        if (!valid()) return;
        const changed = () => {
          patch(device, { permission: status.state });
          if (valid() && status.state === 'denied' && (owned.current[device] || requests.current[device] !== undefined)) {
            release(device);
            patch(device, { track: 'denied' });
            setNotice('Device permission was revoked. You may continue with the available input mode.');
          }
        };
        changed();
        status.addEventListener('change', changed);
        removers.push(() => status.removeEventListener('change', changed));
      }).catch(() => { /* Unsupported permission query; explicit check remains available. */ });
    }
    const timer = window.setInterval(() => {
      if (!valid()) {
        releaseAll();
        setScopeValid(false);
        return;
      }
      for (const device of ['microphone', 'camera'] as const) {
        const track = owned.current[device]?.track;
        if (track) {
          if (track.readyState === 'ended') {
            release(device); patch(device, { track: 'ended' });
            setNotice('A media device disconnected. Check readiness; the server timer continues.');
          } else {
            patch(device, { track: track.muted || !track.enabled ? 'muted' : 'live' });
          }
        }
      }
    }, 1000);
    return () => {
      ++lifecycle.current;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('fullscreenchange', fullscreenChange);
      window.removeEventListener('pagehide', pagehide);
      for (const remove of removers) remove();
      releaseAll();
    };
  }, [isCurrent]);

  // Observe only the occurrence of a paste inside the active interview workspace.
  // Never read clipboardData, suppress the paste, transmit, or infer misconduct.
  useEffect(() => {
    setPasteObserved(false);
    const workspace = root.current?.closest('[data-interview-workspace]');
    if (!observePaste || !scopeValid || !workspace || !isCurrent()) return;
    let active = true;
    const paste = () => {
      if (active && isCurrent()) setPasteObserved(true);
    };
    const pagehide = () => { active = false; };
    workspace.addEventListener('paste', paste, true);
    window.addEventListener('pagehide', pagehide);
    return () => {
      active = false;
      workspace.removeEventListener('paste', paste, true);
      window.removeEventListener('pagehide', pagehide);
    };
  }, [observePaste, scopeValid, isCurrent]);

  useEffect(() => {
    if (microphoneReserved) {
      release('microphone');
      setDevices(previous => ({ ...previous, microphone: { ...previous.microphone, track: 'not_checked' } }));
    }
  }, [microphoneReserved]);

  async function checkDevice(device: Device) {
    if (device === 'microphone' && microphoneReserved) return;
    if (!scopeValid || !isCurrent() || requests.current[device] !== undefined || owned.current[device]) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setDevices(previous => ({ ...previous, [device]: { ...previous[device], track: 'unavailable' } }));
      return;
    }
    const generation = lifecycle.current;
    // A distinct request identity fences cancellation followed by a new request.
    const identity = ++requestSequence.current;
    requests.current[device] = identity;
    if (device === 'microphone') { ++pendingMicrophone.current; reportMicrophone(); }
    const valid = () => lifecycle.current === generation && requests.current[device] === identity && isCurrent();
    const patch = (value: Partial<DeviceState>) => setDevices(previous => ({ ...previous, [device]: { ...previous[device], ...value } }));
    patch({ track: 'requesting' });
    try {
      const stream = await navigator.mediaDevices.getUserMedia(device === 'microphone' ? { audio: true, video: false } : { audio: false, video: true });
      if (!valid()) { stopStream(stream); return; }
      const track = (device === 'microphone' ? stream.getAudioTracks() : stream.getVideoTracks())[0];
      if (!track || track.readyState === 'ended') {
        stopStream(stream); patch({ track: 'unavailable' }); return;
      }
      const current = () => lifecycle.current === generation && isCurrent() && owned.current[device]?.track === track;
      const ended = () => {
        if (!current()) return;
        release(device); patch({ track: 'ended' });
        setNotice('A media device disconnected. Check readiness; the server timer continues.');
      };
      const changed = () => {
        if (!current()) return;
        patch({ track: track.muted || !track.enabled ? 'muted' : 'live' });
        if (track.muted || !track.enabled) setNotice('A media track was interrupted. This does not pause or terminate the interview.');
      };
      track.addEventListener('ended', ended);
      track.addEventListener('mute', changed);
      track.addEventListener('unmute', changed);
      owned.current[device] = { stream, track, release: () => {
        track.removeEventListener('ended', ended);
        track.removeEventListener('mute', changed);
        track.removeEventListener('unmute', changed);
        stopStream(stream);
      } };
      patch({ permission: 'granted', track: track.muted || !track.enabled ? 'muted' : 'live' });
    } catch (error) {
      if (valid()) {
        // DOMException can originate in a different browser realm.
        const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined;
        const denied = name === 'NotAllowedError' || name === 'SecurityError';
        patch({ track: denied ? 'denied' : 'unavailable', ...(denied ? { permission: 'denied' } : {}) });
        setNotice(denied ? 'Device access was denied or blocked. Check browser permissions.' : 'Device access is unavailable. Check your device and browser.');
      }
    } finally {
      if (requests.current[device] === identity) delete requests.current[device];
      if (device === 'microphone') { --pendingMicrophone.current; reportMicrophone(); }
    }
  }
  const requestSequence = useRef(0);
  function stopDevice(device: Device) {
    release(device);
    setDevices(previous => ({ ...previous, [device]: { ...previous[device], track: 'not_checked' } }));
  }

  async function toggleFullscreen() {
    if (!isCurrent() || !scopeValid || fullscreenPending.current) return;
    const element = root.current?.closest('[data-interview-workspace]') ?? root.current;
    if (!element) return;
    fullscreenPending.current = true;
    setFullscreenBusy(true);
    const generation = lifecycle.current;
    try {
      if (document.fullscreenElement) {
        if (typeof document.exitFullscreen !== 'function') throw new Error('unsupported');
        await document.exitFullscreen();
      } else {
        if (typeof element.requestFullscreen !== 'function') throw new Error('unsupported');
        fullscreenOwner.current = element;
        await element.requestFullscreen();
        if (generation !== lifecycle.current || !isCurrent()) {
          if (document.fullscreenElement === element && typeof document.exitFullscreen === 'function') await document.exitFullscreen();
          return;
        }
      }
    } catch {
      if (generation === lifecycle.current && isCurrent()) {
        fullscreenOwner.current = null;
        setNotice('Fullscreen is unavailable in this browser or context.');
      }
    } finally {
      fullscreenPending.current = false;
      if (generation === lifecycle.current && isCurrent()) setFullscreenBusy(false);
    }
  }

  const usable = scopeValid && isCurrent();
  return <section ref={root} className={panel + ' space-y-3'} aria-label="Practice readiness observations">
    <h2 className="font-semibold">Practice readiness</h2>
    <p className="text-xs leading-relaxed text-slate-600">Optional local checks. No recording, upload, or integrity penalty. Device checks keep tracks open until stopped or this screen closes.</p>
    <dl className="space-y-2 text-sm">
      <div className="flex justify-between gap-2"><dt>Tab visibility</dt><dd>{visible ? 'Visible' : 'Hidden'}</dd></div>
      <div className="flex justify-between gap-2"><dt>Fullscreen</dt><dd>{fullscreen ? 'Entered' : 'Not entered'}</dd></div>
      {observePaste && usable && <div className="flex justify-between gap-2"><dt>Workspace paste</dt><dd>{pasteObserved ? 'Observed locally; not a penalty' : 'Not observed'}</dd></div>}
      {(['microphone', 'camera'] as const).map(device => <div key={device} className="rounded-lg border border-slate-200 p-3">
        <dt className="font-medium capitalize">{device}</dt>
        <dd className="mt-1 space-y-2"><span role="status" className="block text-xs">{device === 'microphone' && microphoneReserved ? 'Owned by voice workspace' : labels[devices[device].track]} · Permission: {devices[device].permission}</span>
          <button type="button" className={secondary + ' w-full'} disabled={!usable || (device === 'microphone' && microphoneReserved)} onClick={() => {
            const track = devices[device].track;
            if (track === 'requesting' || track === 'live' || track === 'muted') stopDevice(device);
            else void checkDevice(device);
          }}>{['requesting', 'live', 'muted'].includes(devices[device].track) ? 'Stop' : 'Check'} {device}</button></dd>
      </div>)}
    </dl>
    <button type="button" className={secondary + ' w-full'} disabled={!usable || fullscreenBusy} onClick={() => void toggleFullscreen()}>{fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}</button>
    {notice && <p role="status" className="text-xs leading-relaxed text-amber-900">{notice}</p>}
    {!usable && <p role="status" className="text-xs text-slate-600">Readiness checks stopped. Reopen this screen to check again.</p>}
  </section>;
}
