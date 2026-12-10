import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PremiumReportCandidateData } from '@roundset/contracts';
import { ReportAccessError, type InterviewClient } from '../../lib/interview/interviewClient';
import { Notice, panel, primary, secondary, readable } from './CandidateUi';

type State = { kind: 'idle' | 'loading' | 'premium' | 'missing' | 'error' } |
  { kind: 'ready'; report: PremiumReportCandidateData };

export function PremiumReportPanel({ client, id, overallScore }: { client: InterviewClient; id: string; overallScore: number }) {
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [downloading, setDownloading] = useState(false);
  const pending = useRef<AbortController | null>(null);
  // A report is ephemeral, tied to the exact client/session and result page.
  const loadedFor = useRef<{ client: InterviewClient; id: string } | null>(null);
  const downloadUrl = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expiry = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const clear = () => {
      pending.current?.abort(); pending.current = null; loadedFor.current = null;
      if (expiry.current !== null) clearTimeout(expiry.current);
      if (timer.current !== null) clearTimeout(timer.current);
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
      downloadUrl.current = null; expiry.current = null; timer.current = null;
    };
    const hide = () => { clear(); setState({ kind: 'idle' }); setDownloading(false); };
    const visibility = () => { if (document.visibilityState === 'hidden') hide(); };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', hide);
    return () => {
      clear();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', hide);
    };
  }, [client, id, overallScore]);
  const live = (controller: AbortController) => !controller.signal.aborted && client.isCurrent() && pending.current === controller;
  function forget() {
    pending.current?.abort(); pending.current = null; loadedFor.current = null;
    if (expiry.current !== null) clearTimeout(expiry.current);
    expiry.current = null;
    setState({ kind: 'idle' }); setDownloading(false);
  }
  function denied(error: unknown) {
    loadedFor.current = null;
    if (expiry.current !== null) clearTimeout(expiry.current);
    expiry.current = null;
    setState({ kind: error instanceof ReportAccessError ? error.kind : 'error' });
  }
  async function open() {
    if (pending.current || !client.isCurrent()) return;
    const controller = new AbortController();
    pending.current = controller; loadedFor.current = null; setState({ kind: 'loading' });
    try {
      const report = await client.report(id, controller.signal);
      if (!live(controller)) return;
      if (report.interviewId !== id || report.overallScore !== overallScore) { denied(null); return; }
      loadedFor.current = { client, id };
      setState({ kind: 'ready', report });
      // Reopening is an explicit new authorization, never a cached unlock.
      expiry.current = setTimeout(forget, 30_000);
    } catch (error) { if (live(controller)) denied(error); }
    finally { if (pending.current === controller) pending.current = null; }
  }
  async function download() {
    if (pending.current || !client.isCurrent() || loadedFor.current?.client !== client || loadedFor.current.id !== id) return;
    const controller = new AbortController();
    pending.current = controller; setDownloading(true);
    try {
      const blob = await client.reportPdf(id, controller.signal);
      if (!live(controller)) return;
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
      if (timer.current !== null) clearTimeout(timer.current);
      const url = URL.createObjectURL(blob);
      downloadUrl.current = url;
      const link = document.createElement('a');
      link.href = url; link.download = 'roundset-report.pdf';
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
      timer.current = setTimeout(() => { URL.revokeObjectURL(url); if (downloadUrl.current === url) downloadUrl.current = null; }, 1000);
    } catch (error) { if (live(controller)) denied(error); }
    finally { if (pending.current === controller) { pending.current = null; setDownloading(false); } }
  }
  if (!client.isCurrent()) return null;
  const ready = state.kind === 'ready' && loadedFor.current?.client === client && loadedFor.current.id === id &&
    state.report.overallScore === overallScore ? state.report : null;
  return <section className={panel + ' space-y-5'} aria-label="Detailed interview report">
    <header><h2 className="text-lg font-semibold">Detailed interview report</h2>
      <p className="mt-1 text-sm text-slate-600">Available with an active premium entitlement where reporting is enabled. Access is checked by the server.</p></header>
    {state.kind === 'loading' && <Notice>Checking report access…</Notice>}
    {state.kind === 'premium' && <Notice>Premium access is required. <Link className="font-semibold underline" to="/pricing">View plan specifications</Link>. Paid activation may not be available yet.</Notice>}
    {state.kind === 'missing' && <Notice>No detailed evaluation was stored for this interview. The overall score is unchanged.</Notice>}
    {state.kind === 'error' && <Notice error>Detailed report unavailable. Check your session or try again later.</Notice>}
    {!ready && <button className={primary} disabled={state.kind === 'loading'} onClick={() => void open()}>Check detailed report access</button>}
    {ready && <>
      <div className="flex flex-wrap gap-3"><button className={primary} disabled={downloading} onClick={() => void download()}>Download PDF</button><button className={secondary} onClick={forget}>Hide report</button></div>
      <p className="text-sm text-slate-600">Reference answers are curated examples. Follow-up evidence contributes to its main question score. Reopen after the viewing window to check access again.</p>
      <p className="text-xs text-slate-500">Downloaded reports remain on your device. Account privacy tools are independent of premium access.</p>
      <h3 className="font-semibold">Transcript and annotations</h3>
      <ol className="space-y-4">{ready.transcript.map((t, i) => <li key={t.turnId} className="rounded-lg border border-slate-200 p-4 space-y-2">
        <h4 className="font-semibold">{i + 1}. {t.parentQuestionId ? 'Follow-up' : 'Main question'}</h4>
        <p className="whitespace-pre-wrap break-words">{t.question}</p>
        <p className="text-xs text-slate-500"><time dateTime={t.askedAt}>{new Date(t.askedAt).toLocaleString()}</time></p>
        <p className="text-xs font-semibold uppercase text-slate-500">Your answer</p>
        <p className="whitespace-pre-wrap break-words text-sm">{t.answer ?? 'Unanswered'}</p>
        {t.annotations.map((a, j) => <p key={j} className="border-l-2 border-blue-400 pl-3 text-sm break-words"><strong>{readable(a.criterion)}:</strong> {a.quote}</p>)}
      </li>)}</ol>
      <h3 className="font-semibold">Question scores and improvement</h3>
      {ready.scores.map((s, i) => <article key={s.questionId} className="rounded-lg border border-slate-200 p-4 space-y-3">
        <h4 className="font-semibold">Main question {i + 1} · {s.score.toFixed(1)} / 10</h4>
        {s.criteria.map(c => <div key={c.criterion} className="space-y-1 text-sm">
          <p><strong>{readable(c.criterion)}</strong> · {c.score.toFixed(1)} / {c.maxScore}</p>
          <p className="break-words">{c.requirement}</p>
          {c.improvement && <p className="break-words"><strong>How to improve:</strong> {c.improvement}</p>}
        </div>)}
        <p className="font-semibold text-sm">Reference answer</p><p className="whitespace-pre-wrap break-words text-sm">{s.modelAnswer}</p>
      </article>)}
    </>}
  </section>;
}
