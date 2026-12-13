import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type {
  CandidateInterviewSnapshot,
  IntegrityDeviceState,
  IntegrityFaceState,
  IntegrityMicrophoneState,
  IntegrityNoiseState,
  IntegrityStatusProjection,
} from '@roundset/contracts';
import type { InterviewClient } from './interviewClient';
import {
  LocalFaceMonitor,
  loadMediaPipeFaceRuntime,
  type MediaPipeFaceRuntime,
} from './localFaceMonitor';

type Device = 'microphone' | 'camera';
type OwnedTrack = { stream: MediaStream; track: MediaStreamTrack; release: () => void };

function stopStream(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

function toDeviceState(track: MediaStreamTrack | undefined, denied: boolean, unavailable: boolean): IntegrityDeviceState {
  if (denied) return 'DENIED';
  if (unavailable || !track) return 'UNAVAILABLE';
  if (track.readyState === 'ended') return 'ENDED';
  if (track.muted || !track.enabled) return 'MUTED';
  return 'LIVE';
}

/** RMS measures unattributed acoustic energy, not speaker identity. Until a
 * validated source discriminator exists it must never assert PERSISTENT. */
export function classifyUnattributedAudio(samples: Uint8Array): 'NONE' | 'TRANSIENT' {
  if (samples.length === 0) return 'NONE';
  let sum = 0;
  for (const sample of samples) {
    const v = (sample - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length) > 0.08 ? 'TRANSIENT' : 'NONE';
}

export interface IntegrityMonitorOptions {
  client: InterviewClient;
  interviewId: string;
  active: boolean;
  terminated: boolean;
  microphoneReserved: boolean;
  workspaceRef: RefObject<HTMLElement | null>;
  initialProjection: IntegrityStatusProjection | null;
  onUpdate: (integrity: IntegrityStatusProjection, interview?: CandidateInterviewSnapshot) => void;
  loadFaceRuntime?: () => Promise<MediaPipeFaceRuntime>;
}

export interface IntegrityPreflightStatus {
  camera: IntegrityDeviceState;
  microphone: IntegrityMicrophoneState;
  fullscreen: boolean;
  tabVisible: boolean;
  faceState: IntegrityFaceState;
  ready: boolean;
}

export function useIntegrityMonitor(options: IntegrityMonitorOptions) {
  const {
    client,
    interviewId,
    active,
    terminated,
    microphoneReserved,
    workspaceRef,
    initialProjection,
    onUpdate,
    loadFaceRuntime = loadMediaPipeFaceRuntime,
  } = options;

  const lifecycle = useRef(0);
  const pageSuspended = useRef(false);
  const owned = useRef<Partial<Record<Device, OwnedTrack>>>({});
  const pendingDevices = useRef<Partial<Record<Device, AbortController>>>({});
  const faceMonitor = useRef<LocalFaceMonitor | null>(null);
  const videoEl = useRef<HTMLVideoElement | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const pastePending = useRef(false);
  const inFlight = useRef(false);
  const lastSampleAt = useRef<number>(0);

  const [cameraState, setCameraState] = useState<IntegrityDeviceState>('UNAVAILABLE');
  const [micState, setMicState] = useState<IntegrityMicrophoneState>('UNAVAILABLE');
  const [fullscreen, setFullscreen] = useState<boolean>(() => Boolean(typeof document !== 'undefined' && document.fullscreenElement));
  const [tabVisible, setTabVisible] = useState<boolean>(() => (typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true));
  const [faceState, setFaceState] = useState<IntegrityFaceState>('UNAVAILABLE');
  const [gazeAway, setGazeAway] = useState(false);

  const projectionRef = useRef<IntegrityStatusProjection | null>(initialProjection);
  projectionRef.current = initialProjection;

  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;

  const releaseDevice = useCallback((device: Device) => {
    pendingDevices.current[device]?.abort();
    delete pendingDevices.current[device];
    const current = owned.current[device];
    delete owned.current[device];
    current?.release();
    if (device === 'camera') {
      faceMonitor.current?.close();
      faceMonitor.current = null;
      if (videoEl.current) {
        videoEl.current.srcObject = null;
        videoEl.current = null;
      }
      setFaceState('UNAVAILABLE');
      setGazeAway(false);
    }
    if (device === 'microphone') {
      analyser.current = null;
      if (audioCtx.current) {
        void audioCtx.current.close().catch(() => { /* ignore */ });
        audioCtx.current = null;
      }
    }
  }, []);

  const releaseAll = useCallback(() => {
    releaseDevice('microphone');
    releaseDevice('camera');
    setCameraState('UNAVAILABLE');
    setMicState('UNAVAILABLE');
    if (typeof document !== 'undefined' && document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      void document.exitFullscreen().catch(() => { /* ignore */ });
    }
  }, [releaseDevice]);

  // Release all resources on termination or session invalidation
  useEffect(() => {
    if (terminated || !client.isCurrent()) {
      ++lifecycle.current;
      releaseAll();
    }
  }, [terminated, client, releaseAll]);

  const wasReserved = useRef(microphoneReserved);

  // Release microphone when voice workspace owns it; re-acquire when voice releases it while active.
  useEffect(() => {
    const previouslyReserved = wasReserved.current;
    wasReserved.current = microphoneReserved;
    if (microphoneReserved) {
      releaseDevice('microphone');
      setMicState('VOICE_OWNED');
    } else if (!owned.current.microphone) {
      if (previouslyReserved && active && !terminated && !pageSuspended.current && client.isCurrent()) {
        void requestDevice('microphone');
      } else {
        setMicState('UNAVAILABLE');
      }
    }
  }, [microphoneReserved, active, terminated, client, releaseDevice]);

  // Core browser listeners (fullscreen, visibility, scoped paste, pagehide)
  useEffect(() => {
    ++lifecycle.current;
    const valid = () => !pageSuspended.current && client.isCurrent() && !terminated;

    const onVisibility = () => {
      if (valid()) setTabVisible(document.visibilityState !== 'hidden');
    };
    const onFullscreen = () => {
      if (valid()) setFullscreen(Boolean(document.fullscreenElement));
    };
    const onPageHide = () => {
      pageSuspended.current = true;
      ++lifecycle.current;
      pastePending.current = false;
      lastSampleAt.current = 0;
      releaseAll();
    };
    const onPageShow = () => {
      pageSuspended.current = false;
      onVisibility();
      onFullscreen();
    };

    onVisibility();
    onFullscreen();
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('fullscreenchange', onFullscreen);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);

    const workspace = workspaceRef.current;
    const onPaste = () => {
      if (valid()) pastePending.current = true;
    };
    workspace?.addEventListener('paste', onPaste, true);

    return () => {
      ++lifecycle.current;
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('fullscreenchange', onFullscreen);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      workspace?.removeEventListener('paste', onPaste, true);
      releaseAll();
    };
  }, [client, terminated, workspaceRef, releaseAll]);

  const requestDevice = useCallback(async (device: Device) => {
    if (pageSuspended.current || terminated || !client.isCurrent()) return;
    if (device === 'microphone' && microphoneReserved) return;
    if (owned.current[device] || pendingDevices.current[device]) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      if (device === 'camera') setCameraState('UNAVAILABLE');
      else setMicState('UNAVAILABLE');
      return;
    }
    const gen = lifecycle.current;
    const ac = new AbortController();
    pendingDevices.current[device] = ac;
    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        device === 'camera' ? { video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false } : { audio: true, video: false },
      );
      if (ac.signal.aborted || lifecycle.current !== gen || !client.isCurrent() || terminated) {
        stopStream(stream);
        return;
      }
      const track = (device === 'camera' ? stream.getVideoTracks() : stream.getAudioTracks())[0];
      if (!track || track.readyState === 'ended') {
        stopStream(stream);
        if (device === 'camera') setCameraState('UNAVAILABLE');
        else setMicState('UNAVAILABLE');
        return;
      }
      const syncState = () => {
        if (lifecycle.current !== gen) return;
        const st = toDeviceState(track, false, false);
        if (device === 'camera') setCameraState(st);
        else if (!microphoneReserved) setMicState(st);
      };
      const onEnded = () => {
        if (lifecycle.current !== gen) return;
        releaseDevice(device);
        if (device === 'camera') setCameraState('ENDED');
        else if (!microphoneReserved) setMicState('ENDED');
      };
      track.addEventListener('ended', onEnded);
      track.addEventListener('mute', syncState);
      track.addEventListener('unmute', syncState);

      owned.current[device] = {
        stream,
        track,
        release: () => {
          ac.abort();
          track.removeEventListener('ended', onEnded);
          track.removeEventListener('mute', syncState);
          track.removeEventListener('unmute', syncState);
          stopStream(stream);
        },
      };
      syncState();

      if (device === 'camera') {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        videoEl.current = video;
        void video.play().catch(() => { /* headless or restricted autoplay */ });

        try {
          const runtime = await loadFaceRuntime();
          const monitor = await LocalFaceMonitor.create(runtime, { signal: ac.signal });
          if (lifecycle.current !== gen || owned.current.camera?.track !== track) {
            monitor.close();
          } else {
            faceMonitor.current = monitor;
          }
        } catch {
          if (lifecycle.current === gen && owned.current.camera?.track === track) setFaceState('UNAVAILABLE');
        }
      } else if (typeof AudioContext !== 'undefined') {
        try {
          const ctx = new AudioContext();
          const src = ctx.createMediaStreamSource(stream);
          const node = ctx.createAnalyser();
          node.fftSize = 512;
          src.connect(node);
          audioCtx.current = ctx;
          analyser.current = node;
        } catch {
          /* AudioContext unavailable; background noise remains NONE */
        }
      }
    } catch (error) {
      if (ac.signal.aborted || lifecycle.current !== gen || !client.isCurrent()) return;
      const name = typeof error === 'object' && error !== null && 'name' in error ? (error as { name: unknown }).name : undefined;
      const denied = name === 'NotAllowedError' || name === 'SecurityError';
      if (device === 'camera') setCameraState(denied ? 'DENIED' : 'UNAVAILABLE');
      else if (!microphoneReserved) setMicState(denied ? 'DENIED' : 'UNAVAILABLE');
    } finally {
      if (pendingDevices.current[device] === ac) delete pendingDevices.current[device];
    }
  }, [terminated, client, microphoneReserved, releaseDevice, loadFaceRuntime]);

  const enterFullscreen = useCallback(async () => {
    const target = workspaceRef.current ?? document.documentElement;
    if (!target || typeof target.requestFullscreen !== 'function') return false;
    try {
      await target.requestFullscreen();
      setFullscreen(Boolean(document.fullscreenElement));
      return true;
    } catch {
      return false;
    }
  }, [workspaceRef]);

  // 1Hz sampling and server observation submission while ACTIVE
  useEffect(() => {
    if (!active || terminated) return;
    const timer = window.setInterval(() => {
      if (pageSuspended.current || !client.isCurrent() || terminated || inFlight.current) return;
      const proj = projectionRef.current;
      if (!proj?.epoch || typeof client.observeIntegrity !== 'function') return;

      // Sample face detector
      let nextFace: IntegrityFaceState = 'UNAVAILABLE';
      let nextGaze = false;
      if (faceMonitor.current && videoEl.current) {
        const res = faceMonitor.current.sampleWithContext(videoEl.current, performance.now());
        nextFace = res.observation;
        nextGaze = res.gazeAway;
      }
      setFaceState(nextFace);
      setGazeAway(nextGaze);

      // Sample passive background RMS energy (only when integrity monitor owns mic)
      let backgroundNoise: IntegrityNoiseState = 'NONE';
      if (analyser.current && !microphoneReserved) {
        const buf = new Uint8Array(analyser.current.fftSize);
        analyser.current.getByteTimeDomainData(buf);
        backgroundNoise = classifyUnattributedAudio(buf);
      }

      const nowMs = Date.now();
      const clientDeltaMs = lastSampleAt.current > 0 ? Math.min(60_000, Math.max(0, nowMs - lastSampleAt.current)) : 0;
      lastSampleAt.current = nowMs;

      const camTrack = owned.current.camera?.track;
      const micTrack = owned.current.microphone?.track;
      const currentCam: IntegrityDeviceState = camTrack ? toDeviceState(camTrack, false, false) : cameraState;
      const currentMic: IntegrityMicrophoneState = microphoneReserved
        ? 'VOICE_OWNED'
        : (micTrack ? toDeviceState(micTrack, false, false) : micState);

      const clipboardObserved = pastePending.current;
      pastePending.current = false;

      inFlight.current = true;
      const generation = lifecycle.current;
      const current = () => lifecycle.current === generation && client.isCurrent() && !terminated;
      const op = client.observeIntegrity(interviewId, {
        epoch: proj.epoch,
        sequence: proj.nextSequence,
        clientDeltaMs,
        fullscreen: Boolean(document.fullscreenElement),
        tabVisible: document.visibilityState !== 'hidden',
        cameraState: currentCam,
        microphoneState: currentMic,
        faceState: nextFace,
        gazeAway: nextGaze,
        backgroundNoise,
        clipboardObserved,
      });
      void op.run().then(res => {
        if (current()) onUpdateRef.current(res.integrity, res.interview);
      }).catch(async () => {
        // An observation may have committed despite a lost response. Do not
        // submit changed evidence using an already-consumed sequence.
        if (!current() || typeof client.getIntegrity !== 'function') return;
        try {
          const fresh = await client.getIntegrity(interviewId);
          if (!current()) return;
          if (fresh.integrity.terminated) {
            const interview = await client.snapshot(interviewId);
            if (current()) onUpdateRef.current(fresh.integrity, interview);
          } else onUpdateRef.current(fresh.integrity);
        } catch { /* Network remains unknown; retry status read on next sample failure. */ }
      }).finally(() => {
        inFlight.current = false;
      });
    }, 1000);

    return () => window.clearInterval(timer);
  }, [active, terminated, client, interviewId, microphoneReserved, cameraState, micState]);

  const preflight: IntegrityPreflightStatus = {
    camera: cameraState,
    microphone: micState,
    fullscreen,
    tabVisible,
    faceState,
    ready: cameraState === 'LIVE' && (micState === 'LIVE' || micState === 'VOICE_OWNED') && fullscreen,
  };

  return {
    preflight,
    gazeAway,
    requestCamera: () => requestDevice('camera'),
    requestMicrophone: () => requestDevice('microphone'),
    enterFullscreen,
    releaseAll,
  };
}
