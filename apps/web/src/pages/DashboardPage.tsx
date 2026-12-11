import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useInterviewClient } from '../lib/interview/useInterviewClient';
import type { InterviewClient } from '../lib/interview/interviewClient';
import { PracticeAnalyticsPanel } from '../components/interview/PracticeAnalyticsPanel';
import { Notice, panel, primary, secondary, readable, recoverable, useCandidateLoad } from '../components/interview/CandidateUi';

export function CandidateDashboard({ client, analyticsCandidate = false }: { client: InterviewClient; analyticsCandidate?: boolean }) {
  const [revision, setRevision] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const pageChanged = useRef(false);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]);
  const cursor = cursors[cursors.length - 1];
  const fetchCredits = useCallback((signal: AbortSignal) => client.entitlements(signal), [client]);
  const fetchHistory = useCallback((signal: AbortSignal) => client.list({ cursor, limit: 10 }, signal), [client, cursor]);
  const credits = useCandidateLoad(client, fetchCredits, revision);
  const history = useCandidateLoad(client, fetchHistory, revision);
  const active = history.kind === 'ready' ? history.data.items.find(item => recoverable(item.status)) : undefined;
  // Focus after the actual history commit, not a passive effect that may run
  // after assistive technology or an immediate DOM assertion observes the page.
  useLayoutEffect(() => {
    if (pageChanged.current && history.kind !== 'loading') { pageChanged.current = false; historyHeading.current?.focus(); }
  }, [history]);
  return <div className="mx-auto max-w-5xl space-y-6">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div><p className="text-xs font-semibold uppercase tracking-widest text-blue-700">Your practice</p><h1 ref={heading} tabIndex={-1} className="mt-2 text-3xl font-bold tracking-tight focus:outline-none">Candidate Dashboard</h1><p className="mt-2 text-sm text-slate-600">Prepare for technical interviews with Ellis.</p></div>
      <Link to="/interview" className={primary}>Configure interview</Link>
    </header>
    <div className="grid gap-4 md:grid-cols-2">
      <section className={panel} aria-labelledby="credit-heading">
        <h2 id="credit-heading" className="font-semibold">Monthly Free entitlement</h2>
        {credits.kind === 'loading' ? <p role="status" className="mt-4 text-sm text-slate-500">Checking credit balance…</p> :
          credits.kind === 'error' ? <div className="mt-4"><Notice error>{credits.message}</Notice></div> :
            <><p className="mt-4 text-4xl font-bold tabular-nums">{credits.data.available}<span className="text-xl text-slate-400"> / {credits.data.limit}</span></p><p className="mt-2 text-sm text-slate-600">Available for {credits.data.periodKey} · Asia/Kolkata</p><p className="mt-2 text-xs text-slate-500">{credits.data.reserved} reserved · {credits.data.consumed} used</p>{credits.data.available === 0 && <p className="mt-3 text-sm text-slate-700">{credits.data.reserved ? "Your credit is reserved. Check the existing interview before starting another." : "Your monthly credit is used. You can still review previous results."}</p>}</>}
      </section>
      <section className={panel} aria-labelledby="recovery-heading">
        <h2 id="recovery-heading" className="font-semibold">Continue an interview</h2>
        {active ? <div className="mt-4 space-y-3"><p className="text-sm text-slate-600">{readable(active.config.role)} · {readable(active.status)}</p><Link className={primary} to={'/interview/' + active.interviewId}>Open interview</Link></div> :
          <p className="mt-4 text-sm text-slate-600">{history.kind === 'ready' ? 'No recoverable interview in this history page.' : 'Recovery is available when interview history can be verified.'}</p>}
      </section>
    </div>
    <section className={panel} aria-labelledby="history-heading">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 ref={historyHeading} tabIndex={-1} id="history-heading" className="text-lg font-semibold focus:outline-none">Interview history</h2><button className={secondary} disabled={history.kind === 'loading' && credits.kind === 'loading'} onClick={() => { pageChanged.current = true; setCursors([undefined]); setRevision(value => value + 1); }}>Refresh</button></div>
      {history.kind === 'loading' ? <p role="status" className="mt-5 text-sm text-slate-500">Loading history…</p> : history.kind === 'error' ? <div className="mt-5"><Notice error>{history.message}</Notice></div> :
        history.data.items.length === 0 ? <p className="mt-6 text-sm text-slate-600">No interviews yet. Configure your first practice session when the service is ready.</p> :
          <ul className="mt-4 divide-y divide-slate-200">{history.data.items.map(item => <li key={item.interviewId} className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0"><p className="font-semibold">{readable(item.config.role)} · {readable(item.config.track)}</p><p className="mt-1 text-sm text-slate-600">{readable(item.config.topic)} · {readable(item.config.difficulty)} · {readable(item.config.mode)}</p><p className="mt-1 text-xs text-slate-500"><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleDateString()}</time> · {readable(item.status)}</p></div>
            <div className="flex flex-wrap items-center gap-3">{item.overallScore !== null && <span className="font-semibold tabular-nums">{item.overallScore.toFixed(1)} / 10</span>}<Link className={secondary} to={item.status === 'COMPLETED' ? '/interview/' + item.interviewId + '/result' : '/interview/' + item.interviewId}>{item.status === 'COMPLETED' ? 'View result' : 'View session'}</Link></div>
          </li>)}</ul>}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <button className={secondary} disabled={cursors.length === 1 || history.kind === 'loading'} onClick={() => { pageChanged.current = true; setCursors(values => values.slice(0, -1)); }}>Previous</button><span role="status" className="text-xs text-slate-500">Page {cursors.length}</span>
        <button className={secondary} disabled={history.kind !== 'ready' || !history.data.nextCursor || cursors.length >= 10 || cursors.includes(history.data.nextCursor)} onClick={() => { if (history.kind === 'ready' && history.data.nextCursor && !cursors.includes(history.data.nextCursor) && cursors.length < 10) { pageChanged.current = true; setCursors(values => [...values, history.data.nextCursor!]); } }}>Next</button>
      </div>
    </section>
    {analyticsCandidate && <PracticeAnalyticsPanel client={client} />}
    <Link to="/account/settings" className="text-sm font-medium text-blue-700 underline">Account settings</Link>
    <Link to="/account/identities" className="text-sm font-medium text-blue-700 underline">Manage sign-in methods</Link>
  </div>;
}
export function DashboardPage() {
  const { client, scope } = useInterviewClient();
  return <CandidateDashboard key={scope} client={client} />;
}
