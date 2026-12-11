import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PracticeAnalyticsCandidateData } from '@roundset/contracts';
import { ReportAccessError, type InterviewClient } from '../../lib/interview/interviewClient';
import { Notice, panel, primary, secondary, readable } from './CandidateUi';

type State = { kind: 'idle' | 'loading' | 'premium' | 'error' } |
  { kind: 'ready'; client: InterviewClient; data: PracticeAnalyticsCandidateData };

/** Explicit candidate composition. No background fetch, local storage,
 * cached premium unlock or client-derived mastery score. */
export function PracticeAnalyticsPanel({ client }: { client: InterviewClient }) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const pending = useRef<AbortController | null>(null);
  const expiry = useRef<ReturnType<typeof setTimeout> | null>(null);
  function clear() {
    pending.current?.abort(); pending.current = null;
    if (expiry.current !== null) clearTimeout(expiry.current);
    expiry.current = null;
  }
  function hide() { clear(); setState({ kind: 'idle' }); }
  useEffect(() => {
    const pageHide = () => { clear(); setState({ kind: 'idle' }); };
    const visibility = () => { if (document.visibilityState === 'hidden') pageHide(); };
    window.addEventListener('pagehide', pageHide);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clear();
      window.removeEventListener('pagehide', pageHide);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [client]);
  async function open() {
    if (pending.current || !client.isCurrent()) return;
    clear();
    const controller = new AbortController();
    pending.current = controller; setState({ kind: 'loading' });
    const live = () => pending.current === controller && !controller.signal.aborted && client.isCurrent();
    try {
      const data = await client.practiceAnalytics(controller.signal);
      if (!live()) return;
      setState({ kind: 'ready', client, data });
      expiry.current = setTimeout(hide, 30_000);
    } catch (error) {
      if (live()) setState({ kind: error instanceof ReportAccessError && error.kind === 'premium' ? 'premium' : 'error' });
    } finally { if (pending.current === controller) pending.current = null; }
  }
  if (!client.isCurrent()) return null;
  const data = state.kind === 'ready' && state.client === client ? state.data : null;
  return <section className={panel + ' space-y-4'} aria-label="Practice analytics">
    <header><h2 className="text-lg font-semibold">Practice analytics and coaching</h2>
      <p className="mt-1 text-sm text-slate-600">Compare scored attempts with matching role, track, topic, difficulty, input mode, duration and main-question count. This is not a mastery estimate.</p></header>
    {state.kind === 'premium' && <Notice>Premium access is required. <Link className="underline" to="/pricing">View plan specifications</Link>.</Notice>}
    {state.kind === 'error' && <Notice error>Practice analytics unavailable. Check your session or try again.</Notice>}
    {state.kind === 'loading' && <Notice>Checking analytics access…</Notice>}
    {!data && <button className={primary} onClick={() => void open()} disabled={state.kind === 'loading'}>Check practice analytics access</button>}
    {data && <>
      <div className="flex flex-wrap gap-2"><button className={secondary} onClick={hide}>Hide analytics</button>
        <button className={secondary} onClick={() => void open()}>Refresh analytics</button></div>
      <p className="text-sm text-slate-600">Recent {data.scanned} sessions{data.hasOlderHistory ? ' (older history excluded)' : ''}: {data.completed} completed, {data.integrityTerminated} integrity-terminated, {data.other} other. {data.withoutDetailedEvaluation} completed without detailed evaluation.</p>
      {data.cohorts.length === 0 && <Notice>No detailed scored attempts in this sample. Missing evaluations are not zero scores.</Notice>}
      {data.cohorts.map(c => <article key={JSON.stringify([c.config, c.mainQuestionCount])} className="space-y-3 rounded-lg border border-slate-200 p-4">
        <h3 className="font-semibold">{readable(c.config.topic)} · {readable(c.config.track)}</h3>
        <p className="text-xs text-slate-500">{readable(c.config.role)} · {readable(c.config.difficulty)} · {readable(c.config.mode)} · {c.config.durationMinutes} min · {c.mainQuestionCount} main questions</p>
        <p className="text-2xl font-semibold tabular-nums">{c.averageScore.toFixed(1)} / 10 <span className="text-sm font-normal text-slate-600">mean · {c.attempts.length} {c.attempts.length === 1 ? 'attempt' : 'attempts'}</span></p>
        <p className="text-sm">{c.changeTenths === null ? 'At least two comparable attempts are needed to show change.' :
          'Latest vs previous: ' + (c.changeTenths > 0 ? '+' : '') + (c.changeTenths / 10).toFixed(1) + ' points'}</p>
        <ul className="space-y-2">{c.attempts.map(a => <li key={a.interviewId} className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <Link className="underline" to={'/interview/' + a.interviewId + '/result'}><time dateTime={a.completedAt}>{new Date(a.completedAt).toLocaleString()}</time></Link>
          <span className="tabular-nums">{a.score.toFixed(1)} / 10</span></li>)}</ul>
        {c.latestPracticeFocus ? <div className="rounded-md bg-slate-50 p-3 text-sm">
          <p className="font-semibold">Next practice focus · latest attempt</p>
          <p>Question {c.latestPracticeFocus.questionOrdinal} · {readable(c.latestPracticeFocus.criterion)} · {c.latestPracticeFocus.score.toFixed(1)}/{c.latestPracticeFocus.maxScore}</p>
          <p className="mt-2 break-words">{c.latestPracticeFocus.guidance}</p>
          <Link to="/interview" className="mt-2 inline-block font-medium underline">Configure another practice interview</Link>
        </div> : <p className="text-sm text-slate-600">No unmet scored rubric criterion in the latest detailed report.</p>}
      </article>)}
      <p className="text-xs text-slate-500">Curated rubric guidance, not a new AI evaluation. Access is rechecked when reopened.</p>
    </>}
  </section>;
}
