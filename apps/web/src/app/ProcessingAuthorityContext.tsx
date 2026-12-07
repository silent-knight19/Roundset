import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SessionFence } from '../lib/auth/sessionCoordinator';
import { useAuth } from './AuthContext';
import { validateProcessingLease, type ProcessingAuthority, type ProcessingLease } from '../lib/interview/processingAuthority';

type Capability = 'interview' | 'evaluation' | 'voice';
type Access = { allowed: (kind: Capability) => boolean; revoke: () => void; loadVoiceRuntime?: ProcessingAuthority['loadVoiceRuntime'] };
const unavailable: Access = { allowed: () => false, revoke: () => undefined };
const Context = createContext<Access>(unavailable);

export function ProcessingAuthorityProvider({ source, children }: { source?: ProcessingAuthority; children: ReactNode }) {
  const auth = useAuth();
  const userId = auth.user?.id ?? '', sessionId = auth.session?.id ?? '';
  const lease = useRef<{ grant: ProcessingLease; source: ProcessingAuthority; fence: SessionFence } | null>(null);
  const latest = useRef({ auth, source, userId, sessionId });
  latest.current = { auth, source, userId, sessionId };
  const epoch = useRef(0);
  const [revision, setRevision] = useState(0);
  const revoke = useCallback(() => { ++epoch.current; lease.current = null; setRevision(n => n + 1); }, []);
  const allowed = useCallback((kind: Capability) => {
    const current = latest.current, binding = lease.current;
    const grant = binding?.grant;
    return !!current.source && current.auth.status === 'authenticated' && !!current.auth.getAccessToken() &&
      !!binding && binding.source === current.source && current.auth.isFenceCurrent(binding.fence) && !!grant && grant.userId === current.userId && grant.sessionId === current.sessionId &&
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
      let rejectAbort: (() => void) | undefined;
      const timer = window.setTimeout(() => controller.abort(), 10_000);
      try {
        const aborted = new Promise<never>((_, reject) => {
          rejectAbort = () => reject(new Error('Authority read cancelled'));
          controller.signal.addEventListener('abort', rejectAbort, { once: true });
        });
        const raw = await Promise.race([source.read({ bearer, signal: controller.signal }), aborted]);
        if (disposed || controller.signal.aborted || epoch.current !== generation ||
            !latest.current.auth.isFenceCurrent(fence) || latest.current.source !== source ||
            latest.current.userId !== userId || latest.current.sessionId !== sessionId) return;
        const grant = validateProcessingLease(raw, { userId, sessionId }, observedAt);
        lease.current = grant ? { grant, source, fence } : null;
        setRevision(n => n + 1);
      } catch { if (!disposed && epoch.current === generation) revoke(); }
      finally { window.clearTimeout(timer); if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort); if (inFlight === controller) inFlight = null; }
    }
    function invalidate() { inFlight?.abort(); inFlight = null; revoke(); void refresh(); }
    function visibility() { if (document.visibilityState === 'visible') invalidate(); else { inFlight?.abort(); inFlight = null; revoke(); } }
    const unsubscribe = source.subscribe?.(invalidate);
    window.addEventListener('focus', invalidate);
    document.addEventListener('visibilitychange', visibility);
    const timer = window.setInterval(() => {
      if (lease.current && performance.now() >= lease.current.grant.expiresAt) revoke();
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
