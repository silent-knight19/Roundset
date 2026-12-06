import { useEffect, useState, type ReactNode } from 'react';
import { InterviewClientError, type InterviewClient } from '../../lib/interview/interviewClient';

export const panel = 'rounded-xl border border-slate-200 bg-white p-5 sm:p-7 shadow-xs';
export const primary = 'inline-flex items-center justify-center rounded-lg bg-[#2563EB] px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed';
export const secondary = 'inline-flex items-center justify-center rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:opacity-50 disabled:cursor-not-allowed';
export const field = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:bg-slate-100';
export const readable = (value: string) => value.toLowerCase().replaceAll('_', ' ').replace(/^./, first => first.toUpperCase());
export const safeMessage = (error: unknown) => error instanceof InterviewClientError ? error.message : 'Interview service unavailable. Try again when the service is available.';
export const recoverable = (status: string) => ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(status);

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <div role={error ? 'alert' : 'status'} className={'rounded-lg border px-4 py-3 text-sm leading-relaxed ' + (error ? 'border-amber-200 bg-amber-50 text-amber-950' : 'border-slate-200 bg-slate-50 text-slate-700')}>{children}</div>;
}
export type LoadState<T> = { kind: 'loading' } | { kind: 'ready'; data: T } | { kind: 'error'; message: string };
export function useCandidateLoad<T>(client: InterviewClient, load: (signal: AbortSignal) => Promise<T>, revision: number): LoadState<T> {
  const [loaded, setLoaded] = useState<{ client: InterviewClient; load: typeof load; revision: number; state: LoadState<T> } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new InterviewClientError('cancelled');
      return load(controller.signal);
    }).then(data => {
      if (!controller.signal.aborted && client.isCurrent()) setLoaded({ client, load, revision, state: { kind: 'ready', data } });
    }, error => {
      if (!controller.signal.aborted && client.isCurrent()) setLoaded({ client, load, revision, state: { kind: 'error', message: safeMessage(error) } });
    });
    return () => controller.abort();
  }, [client, load, revision]);
  if (!client.isCurrent()) return { kind: 'error', message: 'Session changed. Sign in again.' };
  return loaded?.client === client && loaded.load === load && loaded.revision === revision ? loaded.state : { kind: 'loading' };
}
