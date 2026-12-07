import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAuth } from './AuthContext';
import { validateProcessingLease, type ProcessingAuthority, type ProcessingLease } from '../lib/interview/processingAuthority';

type Capability = 'interview' | 'evaluation' | 'voice';
type Access = { allowed: (kind: Capability) => boolean; revoke: () => void; loadVoiceRuntime?: ProcessingAuthority['loadVoiceRuntime'] };
const unavailable: Access = { allowed: () => false, revoke: () => undefined };
const Context = createContext<Access>(unavailable);

export function ProcessingAuthorityProvider({ source, children }: { source?: ProcessingAuthority; children: ReactNode }) {
  const auth = useAuth();
  const userId = auth.user?.id ?? '', sessionId = auth.session?.id ?? '';
  const lease = useRef<ProcessingLease | null>(null);
  const latest = useRef({ auth, source, userId, sessionId });
  latest.current = { auth, source, userId, sessionId };
  const epoch = useRef(0);
  const [revision, setRevision] = useState(0);
  const revoke = useCallback(() => { ++epoch.current; lease.current = null; setRevision(n => n + 1); }, []);
  const allowed = useCallback((kind: Capability) => {
    const current = latest.current, grant = lease.current;
    return !!current.source && current.auth.status === 'authenticated' && !!current.auth.getAccessToken() &&
      !!grant && grant.userId === current.userId && grant.sessionId === current.sessionId &&
      performance.now() < grant.expiresAt && grant[kind];
  }, []);
  useEffect(() => {
    revoke();
    if (!source || auth.status !== 'authenticated' || !userId || !sessionId) return;
    let disposed = false;
    let inFlight: AbortController | null = null;
    async function refresh() {
      if (disposed || inFlight || !source) return;
      const fence = latest.current.auth.captureFence();
      const bearer = latest.current.auth.getAccessToken();
      if (!fence || !bearer) { revoke(); return; }
      const controller = new AbortController();
      inFlight = controller;
      const generation = epoch.current;
      // Bound freshness from before dispatch; a delayed response cannot extend it.
      const observedAt = performance.now();
      const timer = window.setTimeout(() => { controller.abort(); revoke(); }, 10_000);
      try {
        const raw = await source.read({ bearer, signal: controller.signal });
        if (disposed || controller.signal.aborted || epoch.current !== generation ||
            !latest.current.auth.isFenceCurrent(fence) || latest.current.source !== source ||
            latest.current.userId !== userId || latest.current.sessionId !== sessionId) return;
        lease.current = validateProcessingLease(raw, { userId, sessionId }, observedAt);
        setRevision(n => n + 1);
      } catch { if (!disposed && epoch.current === generation) revoke(); }
      finally { window.clearTimeout(timer); if (inFlight === controller) inFlight = null; }
    }
    function invalidate() { inFlight?.abort(); inFlight = null; revoke(); void refresh(); }
    function visibility() { if (document.visibilityState === 'visible') invalidate(); else { inFlight?.abort(); inFlight = null; revoke(); } }
    const unsubscribe = source.subscribe?.(invalidate);
    window.addEventListener('focus', invalidate);
    document.addEventListener('visibilitychange', visibility);
    const timer = window.setInterval(() => {
      if (lease.current && performance.now() >= lease.current.expiresAt) revoke();
      if (document.visibilityState !== 'hidden') void refresh();
    }, 10_000);
    void refresh();
    return () => { disposed = true; inFlight?.abort(); ++epoch.current; lease.current = null; window.clearInterval(timer);
      window.removeEventListener('focus', invalidate); document.removeEventListener('visibilitychange', visibility); unsubscribe?.(); };
  }, [source, auth.status, userId, sessionId, revoke]);
  const value = useMemo<Access>(() => ({ allowed, revoke, loadVoiceRuntime: source?.loadVoiceRuntime }), [allowed, revoke, source, revision]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export function useProcessingAccess() { return useContext(Context); }
