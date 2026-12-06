import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { INTERVIEW_MVP_POLICY, isTerminalInterviewStatus, type CandidateInterviewSnapshot, type StartInterviewResponse, type StartInterviewPendingResponse, type AdvanceInterviewTurnResponse, type AdvanceInterviewTurnPendingResponse } from '@roundset/contracts';
import { InterviewClientError, type InterviewClient, type InterviewOperation } from '../../lib/interview/interviewClient';
import { newerSnapshot, pollNext, remainingMs } from '../../lib/interview/recovery';
import { Notice, field, panel, primary, secondary, readable, safeMessage } from './CandidateUi';

type Generation = StartInterviewResponse['data'] | StartInterviewPendingResponse['data'] | AdvanceInterviewTurnResponse['data'] | AdvanceInterviewTurnPendingResponse['data'];
type ClosedTurn = { id: string; sequence: number };
export function InterviewSession({ client, id, processingApproved }: { client: InterviewClient; id: string; processingApproved: boolean }) {
  const [snapshot, setSnapshot] = useState<CandidateInterviewSnapshot | null>(null);
  const authoritative = useRef<CandidateInterviewSnapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [observedAt, setObservedAt] = useState(0);
  const [now, setNow] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [retryEligible, setRetryEligible] = useState(false);
  const [closedTurn, setClosedTurn] = useState<ClosedTurn | null>(null);
  const pendingGeneration = useRef<InterviewOperation<Generation> | null>(null);
  const activeOperation = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const clock = snapshot ? remainingMs(snapshot, observedAt, now) : null;
  const expired = clock !== null && clock <= 0;
  const question = snapshot?.currentQuestion;
  const terminal = snapshot ? isTerminalInterviewStatus(snapshot.status) : false;

  function publish(incoming: CandidateInterviewSnapshot) {
    if (!client.isCurrent() || incoming.interviewId !== id || !newerSnapshot(authoritative.current, incoming)) throw new InterviewClientError('stale');
    if (authoritative.current?.currentQuestion?.questionId !== incoming.currentQuestion?.questionId) setDraft('');
    authoritative.current = incoming;
    const sample = performance.now();
    setObservedAt(sample); setNow(sample); setSnapshot(incoming);
    if (isTerminalInterviewStatus(incoming.status)) {
      setUncertain(false); setClosedTurn(null); setRetryEligible(false); pendingGeneration.current = null;
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    activeOperation.current = controller;
    void client.snapshot(id, controller.signal).then(data => {
      if (!controller.signal.aborted && client.isCurrent()) publish(data);
    }).catch(failure => {
      if (!controller.signal.aborted && client.isCurrent()) setError(safeMessage(failure));
    }).finally(() => {
      if (activeOperation.current === controller) { activeOperation.current = null; if (!controller.signal.aborted) setBusy(false); }
    });
    return () => { controller.abort(); activeOperation.current?.abort(); activeOperation.current = null; pendingGeneration.current = null; };
    // Each owner and interview ID mounts a new component; publish uses refs scoped to that mount.
  }, [client, id]);

  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { heading.current?.focus(); }, [question?.questionId]);

  async function execute(action: (signal: AbortSignal) => Promise<void>) {
    if (activeOperation.current || !client.isCurrent()) return;
    const controller = new AbortController();
    activeOperation.current = controller;
    setBusy(true); setError(null);
    try { await action(controller.signal); }
    catch (failure) {
      if (!controller.signal.aborted && client.isCurrent()) {
        setError(safeMessage(failure));
        if (failure instanceof InterviewClientError && (failure.kind === 'uncertain' || failure.kind === 'stale')) setUncertain(true);
      }
    } finally {
      if (activeOperation.current === controller) { activeOperation.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  }
  function observe(incoming: CandidateInterviewSnapshot, signal: AbortSignal) {
    if (signal.aborted) throw new InterviewClientError('cancelled');
    publish(incoming);
  }
  async function runGeneration(operation: InterviewOperation<Generation>, signal: AbortSignal) {
    pendingGeneration.current = operation;
    setRetryEligible(false);
    // Until a committed response is observed, no new answer or generation can be submitted.
    setUncertain(true);
    const response = await operation.run(signal);
    observe(response.interview, signal);
    if ('generationStatus' in response) {
      const next = await pollNext(client, id, response.pollAfter, signal, value => observe(value, signal));
      if (next?.generationStatus === 'COMMITTED' || next?.generationStatus === 'TERMINAL') {
        setUncertain(false); setClosedTurn(null); pendingGeneration.current = null;
      }
    } else {
      setUncertain(false); setClosedTurn(null); pendingGeneration.current = null;
    }
  }
  function finalize() {
    const current = authoritative.current;
    if (!current || !current.currentQuestion || !processingApproved || uncertain || expired || current.status !== 'ACTIVE' ||
      !draft.trim() || draft.length > INTERVIEW_MVP_POLICY.maxAnswerCharacters) return;
    const { questionId, turnId } = current.currentQuestion;
    const text = draft;
    void execute(async signal => {
      // This immutable operation captures exactly the answer visible at explicit finalization.
      const op = client.finalize(id, turnId, { questionId, answerText: text, revision: 0, expectedSequence: current.publicSequence });
      setUncertain(true);
      const reply = await op.run(signal);
      observe(reply.interview, signal);
      if (reply.interview.status === 'ACTIVE' && reply.interview.currentQuestion === null &&
        reply.interview.publicSequence === current.publicSequence + 1) {
        setClosedTurn({ id: turnId, sequence: reply.interview.publicSequence });
      }
      setDraft(''); setUncertain(false);
    });
  }
  function advance() {
    const current = authoritative.current;
    if (!current || current.status !== 'ACTIVE' || current.currentQuestion || !closedTurn || uncertain || expired ||
      !processingApproved || closedTurn.sequence !== current.publicSequence) return;
    void execute(signal => runGeneration(client.advance(id, closedTurn.id, { expectedSequence: closedTurn.sequence }), signal));
  }
  function transition(kind: 'preflight' | 'start' | 'resume' | 'reconcile' | 'complete' | 'abort') {
    const current = authoritative.current;
    if (!current) return;
    const input = { expectedVersion: current.version };
    void execute(async signal => {
      if (kind === 'start') {
        if (!processingApproved || uncertain || current.status !== 'READY') return;
        await runGeneration(client.start(id, input), signal); return;
      }
      if (kind === 'reconcile') {
        const reply = await client.reconcile(id, input).run(signal);
        observe(reply.interview, signal);
        // Reconciliation can authorize a retry of the existing generation handle,
        // but cannot identify a lost finalized turn absent an authoritative receipt.
        setRetryEligible(reply.reconciliationAction === 'RETRY_ELIGIBLE' && pendingGeneration.current !== null);
        return;
      }
      if (kind === 'preflight' && (!processingApproved || uncertain || current.status !== 'PREFLIGHT')) return;
      if (kind === 'resume' && (uncertain || current.status !== 'RECOVERING')) return;
      if (kind === 'abort' && !['PREFLIGHT', 'READY'].includes(current.status)) return;
      if (kind === 'complete' && !['ACTIVE', 'RECOVERING'].includes(current.status)) return;
      const reply = await client[kind](id, input).run(signal);
      observe(reply.interview, signal);
    });
  }
  const refresh = () => void execute(async signal => { observe(await client.snapshot(id, signal), signal); });
  const minutes = clock === null ? null : Math.floor(Math.ceil(clock / 1000) / 60);
  const seconds = clock === null ? null : Math.ceil(clock / 1000) % 60;
  const canAnswer = !!question && snapshot?.status === 'ACTIVE' && !expired && !busy && !uncertain && processingApproved;
  if (!client.isCurrent()) return <Notice error>Session changed. Sign in again.</Notice>;
  return <div className="mx-auto max-w-5xl space-y-5">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div><Link to="/dashboard" className="text-sm font-medium text-blue-700">← Dashboard</Link><h1 className="mt-2 text-3xl font-bold tracking-tight">Interview Session</h1><p className="mt-1 text-sm text-slate-600">Technical practice with Ellis</p></div>
      <div className="flex items-center gap-3"><span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold">{snapshot ? readable(snapshot.status) : 'Checking session'}</span>
        {minutes !== null && seconds !== null && <span aria-label="Estimated time remaining from server deadline" className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xl font-bold tabular-nums">{String(minutes).padStart(2, '0')}:{String(seconds).padStart(2, '0')}</span>}</div>
    </header>
    {error && <Notice error>{error}</Notice>}
    {uncertain && <Notice error>An operation or question is unconfirmed. Reconcile server state before attempting generation again. Your browser cannot decide whether a mutation committed.</Notice>}
    {expired && !terminal && <Notice error>The displayed deadline has elapsed. Answering is disabled; reconcile with the server to determine the final outcome.</Notice>}
    {!processingApproved && !terminal && <Notice error>Approved interview processing policy is unavailable. New private-data processing is disabled. Existing interview state can be recovered or closed.</Notice>}
    {busy && <Notice>Checking server state or waiting for a committed response…</Notice>}
    {!snapshot && !busy && <button className={secondary} onClick={refresh}>Retry server check</button>}
    {snapshot && <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
      <section className={panel + ' space-y-5'} aria-labelledby="session-heading">
        <h2 ref={heading} tabIndex={-1} id="session-heading" className="text-xl font-semibold focus:outline-none">{terminal ? 'Interview finished' : question ? 'Current question' : 'Session readiness'}</h2>
        {terminal ? <div className="space-y-4"><p className="text-sm text-slate-600">Server-confirmed outcome: {readable(snapshot.status)}.</p>{snapshot.status === 'COMPLETED' && <Link to={'/interview/' + id + '/result'} className={primary}>Open evaluation</Link>}<Link to="/dashboard" className={secondary}>Return to dashboard</Link></div> :
          question ? <>
            <div className="rounded-xl border border-blue-100 bg-blue-50/50 p-4 sm:p-5"><p className="text-xs font-semibold uppercase tracking-widest text-blue-700">Ellis · {readable(question.type)}</p><p className="mt-3 whitespace-pre-wrap break-words text-lg leading-relaxed">{question.text}</p></div>
            <label className="block space-y-2 text-sm font-semibold">Your answer<textarea className={field + ' min-h-44 resize-y font-normal leading-relaxed'} value={draft} maxLength={INTERVIEW_MVP_POLICY.maxAnswerCharacters} onChange={event => setDraft(event.target.value)} disabled={!canAnswer} placeholder="Explain your reasoning clearly." /></label>
            <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-xs text-slate-500">{draft.length} / {INTERVIEW_MVP_POLICY.maxAnswerCharacters} characters</span><button className={primary} disabled={!canAnswer || !draft.trim()} onClick={finalize}>Done answering</button></div>
            <p className="text-xs text-slate-500">A finalized answer cannot be edited. The next question requires a separate server operation.</p>
          </> : <div className="space-y-4"><p className="text-sm text-slate-600">{snapshot.status === 'PREFLIGHT' ? 'Verify readiness before starting. No question or timer is committed yet.' : snapshot.status === 'READY' ? 'Ready for the first committed question. The server starts the timer and consumes the credit.' : snapshot.status === 'RECOVERING' ? 'The server requires recovery before continuing.' : closedTurn ? 'Your answer is finalized. Request the next question when ready.' : 'No playable question is currently committed. Check server state.'}</p>
            {snapshot.status === 'PREFLIGHT' && <button className={primary} disabled={busy || uncertain || !processingApproved} onClick={() => transition('preflight')}>Verify preflight</button>}
            {snapshot.status === 'READY' && <button className={primary} disabled={busy || uncertain || !processingApproved} onClick={() => transition('start')}>Start interview</button>}
            {snapshot.status === 'RECOVERING' && <button className={primary} disabled={busy || uncertain || expired} onClick={() => transition('resume')}>Resume interview</button>}
            {snapshot.status === 'ACTIVE' && closedTurn && <button className={primary} disabled={busy || uncertain || expired || !processingApproved || closedTurn.sequence !== snapshot.publicSequence} onClick={advance}>Next question</button>}
            {retryEligible && <button className={primary} disabled={busy || expired || !processingApproved} onClick={() => { const op = pendingGeneration.current; if (op) void execute(signal => runGeneration(op, signal)); }}>Retry reconciled generation</button>}
          </div>}
      </section>
      <aside className={panel + ' h-fit space-y-3'}><h2 className="font-semibold">Session controls</h2><p className="text-xs text-slate-600">The timer is an estimate based on the server clock. Only the server decides expiry, credits and completion.</p><button className={secondary + ' w-full'} disabled={busy} onClick={refresh}>Refresh server state</button>
        {!terminal && <button className={secondary + ' w-full'} disabled={busy} onClick={() => transition('reconcile')}>Reconcile session</button>}
        {['PREFLIGHT', 'READY'].includes(snapshot.status) && <button className={secondary + ' w-full'} disabled={busy} onClick={() => transition('abort')}>Cancel reservation</button>}
        {['ACTIVE', 'RECOVERING'].includes(snapshot.status) && <button className={secondary + ' w-full'} disabled={busy} onClick={() => transition('complete')}>End interview</button>}
        <p className="text-xs text-slate-500">Microphone and audio are not enabled in this build. Typed answers are the supported frontend boundary.</p>
      </aside>
    </div>}
  </div>;
}
