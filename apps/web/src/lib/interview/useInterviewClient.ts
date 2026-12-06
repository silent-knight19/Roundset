import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../../app/AuthContext';
import { createInterviewClient, InterviewClientError } from './interviewClient';

export function useInterviewClient() {
  const { captureFence, isFenceCurrent, getAccessToken, user, session } = useAuth();
  return useMemo(() => createInterviewClient({ captureFence, isFenceCurrent, getAccessToken }),
    [captureFence, isFenceCurrent, getAccessToken, user?.id, session?.id]);
}

/** One UI operation at a time, cancelled on route or principal replacement. */
export function useInterviewTask() {
  const operation = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
  }, []);
  const run = useCallback(async (work: (signal: AbortSignal) => Promise<void>) => {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError('');
    try { await work(controller.signal); }
    catch (err) {
      if (!controller.signal.aborted) setError(err instanceof InterviewClientError ? err.message : 'Interview service unavailable. Try again.');
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setBusy(false);
      }
    }
  }, []);
  return { busy, error, run };
}
