import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { InterviewResourceIdSchema, type FreeInterviewResultData, type CandidateInterviewSnapshot } from '@roundset/contracts';
import { useInterviewClient } from '../lib/interview/useInterviewClient';
import { InterviewClientError, type InterviewClient } from '../lib/interview/interviewClient';
import { newerSnapshot, pollResult } from '../lib/interview/recovery';
import { PremiumReportPanel } from '../components/interview/PremiumReportPanel';
import { Notice, panel, primary, secondary, safeMessage, useCandidateLoad } from '../components/interview/CandidateUi';

export function InterviewResult({ client, id, processingApproved }: { client: InterviewClient; id: string; processingApproved: boolean }) {
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updated, setUpdated] = useState<FreeInterviewResultData | null>(null);
  const operation = useRef<AbortController | null>(null);
  const operationKind = useRef<'read' | 'mutation' | 'reconcile'>('read');
  const [reconciledSnapshot, setReconciledSnapshot] = useState<CandidateInterviewSnapshot | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const outcome = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => () => { operation.current?.abort(); operation.current = null; }, []);
  const fetchResult = useCallback(async (signal: AbortSignal) => {
    const snapshot = await client.snapshot(id, signal);
    if (snapshot.status !== 'COMPLETED') return { snapshot, result: null };
    return { snapshot, result: await client.result(id, signal) };
  }, [client, id]);
  const data = useCandidateLoad(client, fetchResult, revision);
  const result = updated ?? (data.kind === 'ready' ? data.data.result : null);
  const outcomeUnknown = uncertain && (!result || result.status === 'PENDING');
  useEffect(() => {
    if (result && result.status !== 'PENDING') outcome.current?.focus();
  }, [result?.status]);
  const evaluate = async () => {
    if (!processingApproved || busy || uncertain || operation.current || !client.isCurrent() || data.kind !== 'ready' || data.data.snapshot.status !== 'COMPLETED' || result?.status !== 'PENDING') return;
    const controller = new AbortController();
    operation.current = controller; operationKind.current = 'mutation'; setBusy(true); setError(null);
    try {
      const op = client.evaluate(id, { expectedVersion: (reconciledSnapshot ?? data.data.snapshot).version });
      const response = await op.run(controller.signal);
      // A 202 acknowledges pending work, not a completed receipt. A failed
      // subsequent GET must not unlock a fresh evaluation command.
      if ('generationStatus' in response && !controller.signal.aborted && client.isCurrent()) setUncertain(true);
      const next = 'generationStatus' in response ? await pollResult(client, id, response.pollAfter, controller.signal) : response.result;
      if (!controller.signal.aborted && client.isCurrent()) {
        setUpdated(next); setUncertain(next.status === 'PENDING');
      }
    } catch (failure) {
      if (!controller.signal.aborted && client.isCurrent()) {
        setError(safeMessage(failure));
        if (failure instanceof InterviewClientError && failure.kind === 'uncertain') setUncertain(true);
      }
    } finally {
      if (operation.current === controller) { operation.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  };
  async function checkProgress() {
    if (operation.current || !client.isCurrent() || data.kind !== 'ready' ||
        data.data.snapshot.status !== 'COMPLETED' || result?.status !== 'PENDING') return;
    const controller = new AbortController();
    operation.current = controller; operationKind.current = 'read'; setBusy(true); setError(null);
    try {
      const next = await pollResult(client, id, 1, controller.signal);
      if (!controller.signal.aborted && client.isCurrent()) {
        setUpdated(next);
        if (next.status !== 'PENDING') setUncertain(false);
      }
    } catch (failure) {
      if (!controller.signal.aborted && client.isCurrent()) setError(safeMessage(failure));
    } finally {
      if (operation.current === controller) { operation.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  }
  async function reconcileEvaluation() {
    if (operation.current || !client.isCurrent() || data.kind !== 'ready' ||
        data.data.snapshot.status !== 'COMPLETED' || result?.status !== 'PENDING') return;
    const controller = new AbortController();
    operation.current = controller; operationKind.current = 'reconcile'; setBusy(true); setError(null);
    const before = reconciledSnapshot ?? data.data.snapshot;
    try {
      // Explicit zero-provider reconciliation, never a replacement evaluation.
      const fresh = await client.snapshot(id, controller.signal);
      if (!newerSnapshot(before, fresh) || fresh.status !== 'COMPLETED') throw new InterviewClientError('stale');
      const reply = await client.reconcile(id, { expectedVersion: fresh.version }).run(controller.signal);
      if (!newerSnapshot(fresh, reply.interview) || reply.interview.status !== 'COMPLETED') throw new InterviewClientError('stale');
      const next = await client.result(id, controller.signal);
      if (!controller.signal.aborted && client.isCurrent()) {
        setReconciledSnapshot(reply.interview); setUpdated(next);
        if (next.status !== 'PENDING') setUncertain(false);
      }
    } catch (failure) {
      if (!controller.signal.aborted && client.isCurrent()) {
        setError(safeMessage(failure)); setUncertain(true);
      }
    } finally {
      if (operation.current === controller) { operation.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  }
  function stopWaiting() {
    const controller = operation.current;
    if (!controller) return;
    operation.current = null;
    controller.abort();
    setBusy(false);
    if (operationKind.current !== 'read') {
      setUncertain(true);
      setError('Stopped waiting locally. Refresh the server result before any further evaluation request.');
    }
  }
  if (!client.isCurrent()) return <Notice error>Session changed. Sign in again.</Notice>;
  return <div className="mx-auto max-w-3xl space-y-5">
    <header><Link to="/dashboard" className="text-sm font-medium text-blue-700">← Dashboard</Link><h1 ref={heading} tabIndex={-1} className="mt-3 text-3xl font-bold tracking-tight focus:outline-none">Interview result</h1><p className="mt-2 text-sm text-slate-600">Aggregate evaluation only · Detailed report access checked separately</p></header>
    <section className={panel + ' space-y-5'} aria-labelledby="evaluation-heading">
      <h2 ref={outcome} tabIndex={-1} id="evaluation-heading" className="text-lg font-semibold focus:outline-none">Overall assessment</h2>
      {data.kind === 'loading' && <Notice>Checking authorized result…</Notice>}
      {data.kind === 'error' && <Notice error>{data.message}</Notice>}
      {data.kind === 'ready' && !data.data.result && <Notice error>An evaluation is available only for a server-confirmed completed interview.</Notice>}
      {data.kind === 'ready' && result && <>
        {result.status === 'AVAILABLE' && result.overallScore !== null && <div className="rounded-xl border border-blue-100 bg-blue-50/50 p-6"><p className="text-xs font-semibold uppercase tracking-widest text-blue-700">Overall score</p><p className="mt-3 text-5xl font-bold tabular-nums">{result.overallScore.toFixed(1)} <span className="text-xl text-slate-500">/ 10</span></p></div>}
        {result.status === 'PENDING' && <Notice>Evaluation is pending or has not been requested. No score is available yet.</Notice>}
        {result.status === 'INSUFFICIENT_EVIDENCE' && <Notice>There was insufficient evidence for an overall score.</Notice>}
        {result.status === 'UNAVAILABLE' && <Notice error>Evaluation is unavailable. No score has been assigned.</Notice>}
        {result.status === 'PENDING' && <button type="button" className={secondary} disabled={busy} onClick={() => void checkProgress()}>Check evaluation progress</button>}
        {result.status === 'PENDING' && <button type="button" className={secondary} disabled={busy} onClick={() => void reconcileEvaluation()}>Reconcile evaluation</button>}
        {result.status === 'PENDING' && <button className={primary} disabled={!processingApproved || busy || uncertain} onClick={() => void evaluate()}>Request evaluation</button>}
        {result.status === 'PENDING' && !processingApproved && <Notice>Evaluation processing is not enabled until the approved privacy and provider gates are satisfied.</Notice>}
      </>}
      {error && <Notice error>{error}</Notice>}
      {outcomeUnknown && <Notice>Evaluation outcome is unconfirmed. Refresh the existing result rather than submitting another evaluation.</Notice>}
      {busy && <Notice>Waiting for evaluation… <button type="button" className="font-semibold underline" onClick={stopWaiting}>Stop waiting</button></Notice>}
      <div className="flex flex-wrap gap-3"><button className={secondary} disabled={busy} onClick={() => { setUpdated(null); setReconciledSnapshot(null); setRevision(value => value + 1); }}>Refresh result</button><Link className={secondary} to="/dashboard">Return to dashboard</Link></div>
    </section>
    {data.kind === 'ready' && data.data.snapshot.status === 'COMPLETED' && result?.status === 'AVAILABLE' && result.overallScore !== null &&
      <PremiumReportPanel key={id + ':' + revision} client={client} id={id} overallScore={result.overallScore} />}
  </div>;
}
export function InterviewResultPage() {
  const { id } = useParams();
  const { client, scope, access } = useInterviewClient();
  const parsed = InterviewResourceIdSchema.safeParse(id);
  if (!parsed.success) return <Notice error>Invalid interview reference.</Notice>;
  return <InterviewResult key={scope + ':' + parsed.data} client={client} id={parsed.data} processingApproved={access.allowed('evaluation')} />;
}
