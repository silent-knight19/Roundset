import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { INTERVIEW_MVP_POLICY, isTerminalInterviewStatus, type CandidateInterviewSnapshot, type IntegrityStatusProjection, type StartInterviewResponse, type StartInterviewPendingResponse, type AdvanceInterviewTurnResponse, type AdvanceInterviewTurnPendingResponse, type FinalizeInterviewTurnResponse } from '@roundset/contracts';
import { InterviewClientError, type InterviewClient, type InterviewOperation } from '../../lib/interview/interviewClient';
import { useIntegrityMonitor } from '../../lib/interview/integrityMonitor';
import { newerSnapshot, pollNext, remainingMs, recoveryIdentity } from '../../lib/interview/recovery';
import { Notice, field, panel, primary, secondary, readable, safeMessage } from './CandidateUi';

import { IntegrityStatusPanel } from './IntegrityStatusPanel';
import { PracticeObservations } from './PracticeObservations';
import { VoiceInterviewConsumer, type VoiceRuntime } from './VoiceInterviewConsumer';

const CodeWorkspaceCandidate = lazy(() =>
  import('./CodeWorkspaceCandidate').then((m) => ({ default: m.CodeWorkspaceCandidate })),
);

type Generation = StartInterviewResponse['data'] | StartInterviewPendingResponse['data'] | AdvanceInterviewTurnResponse['data'] | AdvanceInterviewTurnPendingResponse['data'];
type ClosedTurn = { id: string; sequence: number };
type Action = 'read' | 'generation' | 'finalize' | 'preflight' | 'resume' | 'reconcile' | 'complete' | 'abort';
type FinalizeAttempt = { operation: InterviewOperation<FinalizeInterviewTurnResponse['data']>; questionId: string; turnId: string; sequence: number };
function deviceGuidance(label: string, state: string, activeRecovery: boolean): string | null {
  if (state === 'DENIED') return `${label} permission denied. Allow ${label.toLowerCase()} access in your browser site settings, then retry.`;
  if (state === 'ENDED' || state === 'MUTED') return `${label} disconnected or muted. Reconnect or unmute your ${label.toLowerCase()}, then retry.`;
  if (activeRecovery && state === 'UNAVAILABLE') return `${label} unavailable. Connect a ${label.toLowerCase()} and retry.`;
  return null;
}

export function InterviewSession({ client, id, processingApproved, loadVoiceRuntime, integrityEnabled = false, requireIntegrityPreflight }: {
  client: InterviewClient; id: string; processingApproved: boolean; loadVoiceRuntime?: () => Promise<VoiceRuntime>; integrityEnabled?: boolean; requireIntegrityPreflight?: boolean;
}) {
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [integrity, setIntegrity] = useState<IntegrityStatusProjection | null>(null);
  const [voiceRuntime, setVoiceRuntime] = useState<VoiceRuntime | null>(null);
  const [voiceLoading, setVoiceLoading] = useState(false);
  const [voiceAllowed, setVoiceAllowed] = useState(false);
  const voiceOwnsTurn = useRef(false);
  const voiceLoad = useRef<AbortController | null>(null);
  const liveVoiceAccess = useRef({ processingApproved, loadVoiceRuntime, integrityBlocked: false });
  liveVoiceAccess.current = { processingApproved, loadVoiceRuntime, integrityBlocked: Boolean(integrity?.recoveryRequired || integrity?.terminated) };
  const microphoneBusy = useRef(false);
  const [microphoneCheckBusy, setMicrophoneCheckBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<CandidateInterviewSnapshot | null>(null);
  const [showCodeEditor, setShowCodeEditor] = useState(false);
  const authoritative = useRef<CandidateInterviewSnapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [observedAt, setObservedAt] = useState(0);
  const [now, setNow] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [retryEligible, setRetryEligible] = useState(false);
  const [durableRetry, setDurableRetry] = useState<string | null>(null);
  const [generationStatus, setGenerationStatus] = useState<string | null>(null);
  const [closedTurn, setClosedTurn] = useState<ClosedTurn | null>(null);
  const pendingGeneration = useRef<InterviewOperation<Generation> | null>(null);
  const generationOrigin = useRef<CandidateInterviewSnapshot | null>(null);
  const generationIdentity = useRef<string | null>(null);
  const voiceUncertain = useRef<{ questionId?: string; sequence?: number } | null>(null);
  const pendingFinalize = useRef<FinalizeAttempt | null>(null);
  const uncertainAction = useRef<Action | null>(null);
  const activeAction = useRef<Action>('read');
  const activeOperation = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const clock = snapshot ? remainingMs(snapshot, observedAt, now) : null;
  const expired = clock !== null && clock <= 0;
  const question = snapshot?.currentQuestion;
  const terminal = snapshot ? isTerminalInterviewStatus(snapshot.status) : false;
  const recoveryRequired = Boolean(integrity?.recoveryRequired);
  const preflightEnforced = requireIntegrityPreflight ??
    (integrityEnabled && typeof client.observeIntegrity === 'function' && typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia));

  const monitor = useIntegrityMonitor({
    client,
    interviewId: id,
    active: integrityEnabled && snapshot?.status === 'ACTIVE' && !expired,
    terminated: terminal || Boolean(integrity?.terminated),
    microphoneReserved: voiceOwnsTurn.current,
    workspaceRef,
    initialProjection: integrity,
    onUpdate: (nextIntegrity, nextInterview) => {
      updateIntegrity(nextIntegrity);
      if (nextInterview) {
        try { publish(nextInterview); } catch { /* ignore stale */ }
      }
    },
  });

  useEffect(() => {
    if (recoveryRequired && (voiceOwnsTurn.current || voiceRuntime || voiceLoading)) {
      // Retain a pending voice mutation marker across integrity-forced
      // unmount. A local abort does not prove the server rolled back.
      voiceLoad.current?.abort();
      voiceLoad.current = null;
      if (voiceUncertain.current) markUncertain('generation');
      voiceOwnsTurn.current = false;
      setVoiceRuntime(null);
      setVoiceLoading(false);
    }
  }, [recoveryRequired, voiceRuntime, voiceLoading]);

  function updateIntegrity(incoming: IntegrityStatusProjection) {
    // GET refresh and POST acknowledgements may arrive out of order.
    setIntegrity(previous => previous && ((previous.epoch !== null && incoming.epoch !== previous.epoch) ||
      incoming.version < previous.version) ? previous : incoming);
  }

  function markUncertain(kind: Action) {
    if (kind !== 'read' && (kind !== 'reconcile' || uncertainAction.current === null)) uncertainAction.current = kind;
    setUncertain(true); setRetryEligible(false);
  }
  function clearUncertainty() {
    uncertainAction.current = null; setUncertain(false); setRetryEligible(false);
    pendingGeneration.current = null; pendingFinalize.current = null;
    generationOrigin.current = null; generationIdentity.current = null; voiceUncertain.current = null;
  }
  function voiceResolved(value: CandidateInterviewSnapshot) {
    const pending = voiceUncertain.current;
    return !pending || (!!pending.questionId && pending.sequence !== undefined &&
      !!value.currentQuestion && value.currentQuestion.questionId !== pending.questionId &&
      value.publicSequence > pending.sequence);
  }
  function publish(incoming: CandidateInterviewSnapshot) {
    if (!client.isCurrent() || incoming.interviewId !== id || !newerSnapshot(authoritative.current, incoming)) throw new InterviewClientError('stale');
    if (authoritative.current?.currentQuestion?.questionId !== incoming.currentQuestion?.questionId) setDraft('');
    if (recoveryIdentity(authoritative.current ?? incoming) !== recoveryIdentity(incoming)) setDurableRetry(null);
    authoritative.current = incoming;
    const sample = performance.now();
    setObservedAt(sample); setNow(sample); setSnapshot(incoming);
    if (voiceOwnsTurn.current && voiceUncertain.current && voiceResolved(incoming)) voiceUncertain.current = null;
    if (isTerminalInterviewStatus(incoming.status)) {
      clearUncertainty(); setClosedTurn(null); setDurableRetry(null); setGenerationStatus(null);
      voiceLoad.current?.abort(); voiceLoad.current = null;
      voiceOwnsTurn.current = false; setVoiceRuntime(null); setVoiceLoading(false);
    }
  }

  async function readRecovery(incoming: CandidateInterviewSnapshot, signal: AbortSignal) {
    // A newer committed question resolves a lost ACK without any replay.
    const prior = authoritative.current;
    observe(incoming, signal);
    if (voiceUncertain.current && voiceResolved(incoming)) clearUncertainty();
    if (incoming.currentQuestion && voiceResolved(incoming) && (
      (uncertainAction.current === 'generation' && generationOrigin.current &&
        incoming.publicSequence > generationOrigin.current.publicSequence) ||
      (uncertainAction.current === 'finalize' && pendingFinalize.current &&
        incoming.currentQuestion.questionId !== pendingFinalize.current.questionId &&
        incoming.publicSequence > pendingFinalize.current.sequence))) {
      clearUncertainty(); setClosedTurn(null);
    }
    if (!incoming.recovery) {
      if (prior?.recovery && !incoming.currentQuestion && !isTerminalInterviewStatus(incoming.status)) {
        // Missing optional extension is not proof that pending work disappeared.
        markUncertain('generation');
      }
      return;
    }
    setClosedTurn(null);
    setDurableRetry(null);
    const intent = incoming.recovery;
    const inspect = (value: CandidateInterviewSnapshot) => {
      if (!value.recovery && !value.currentQuestion && !isTerminalInterviewStatus(value.status)) throw new InterviewClientError('uncertain');
      if (value.recovery && (value.recovery.kind !== intent.kind || value.recovery.operationId !== intent.operationId ||
          (value.recovery.kind === 'ADVANCE' && intent.kind === 'ADVANCE' &&
            (value.recovery.closedTurnId !== intent.closedTurnId || value.recovery.revision !== intent.revision)))) throw new InterviewClientError('stale');
      observe(value, signal);
    };
    const next = await client.next(id, signal);
    inspect(next.interview);
    setGenerationStatus(next.generationStatus);
    if (next.generationStatus === 'PENDING') {
      const polled = await pollNext(client, id, next.pollAfter ?? 1, signal, inspect);
      if (polled) setGenerationStatus(polled.generationStatus);
    }
    const latest = authoritative.current;
    if (latest && ((latest.currentQuestion && voiceResolved(latest)) || isTerminalInterviewStatus(latest.status))) {
      clearUncertainty(); setClosedTurn(null);
    }
  }

  async function syncIntegrity(signal: AbortSignal) {
    if (!integrityEnabled || typeof client.getIntegrity !== 'function') return;
    try {
      const res = await client.getIntegrity(id, signal);
      if (!signal.aborted && client.isCurrent()) updateIntegrity(res.integrity);
    } catch { /* Non-fatal if integrity endpoint unavailable in mock */ }
  }

  useEffect(() => {
    const controller = new AbortController();
    activeOperation.current = controller;
    void client.snapshot(id, controller.signal).then(async data => {
      if (!controller.signal.aborted && client.isCurrent()) {
        await readRecovery(data, controller.signal);
        await syncIntegrity(controller.signal);
      }
    }).catch(failure => {
      if (!controller.signal.aborted && client.isCurrent()) setError(safeMessage(failure));
    }).finally(() => {
      if (activeOperation.current === controller) { activeOperation.current = null; if (!controller.signal.aborted) setBusy(false); }
    });
    return () => { controller.abort(); activeOperation.current?.abort(); activeOperation.current = null; pendingGeneration.current = null; pendingFinalize.current = null; voiceLoad.current?.abort(); voiceLoad.current = null; voiceOwnsTurn.current = false; };
    // Each owner and interview ID mounts a new component; publish uses refs scoped to that mount.
  }, [client, id]);

  useEffect(() => {
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { heading.current?.focus(); }, [question?.questionId]);

  async function execute(action: (signal: AbortSignal) => Promise<void>, kind: Action = 'read') {
    if (activeOperation.current || voiceOwnsTurn.current || !client.isCurrent()) return;
    const controller = new AbortController();
    activeAction.current = kind;
    activeOperation.current = controller;
    setBusy(true); setError(null);
    setDurableRetry(null);
    try { await action(controller.signal); }
    catch (failure) {
      if (!controller.signal.aborted && client.isCurrent()) {
        setError(safeMessage(failure));
        if (kind !== 'read' && (!(failure instanceof InterviewClientError) || failure.kind === 'uncertain' || failure.kind === 'stale')) markUncertain(kind);
      }
    } finally {
      if (activeOperation.current === controller) { activeOperation.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  }
  function stopWaiting() {
    const current = activeOperation.current;
    if (!current) return;
    activeOperation.current = null;
    const kind = activeAction.current;
    current.abort();
    if (kind !== 'read' && kind !== 'reconcile') markUncertain(kind);
    setBusy(false);
    setError('Stopped waiting locally. This does not cancel or reverse a server operation. Refresh or reconcile the server state.');
  }
  function observe(incoming: CandidateInterviewSnapshot, signal: AbortSignal) {
    if (signal.aborted) throw new InterviewClientError('cancelled');
    publish(incoming);
  }
  function definitive(failure: unknown) {
    return failure instanceof InterviewClientError && ['invalid_input', 'auth', 'rejected'].includes(failure.kind);
  }
  async function runGeneration(operation: InterviewOperation<Generation>, signal: AbortSignal, retry = false) {
    pendingGeneration.current = operation;
    if (!retry) { generationOrigin.current = authoritative.current; generationIdentity.current = authoritative.current?.recovery?.operationId ?? null; }
    // Until a committed response is observed, no new answer or generation can be submitted.
    markUncertain('generation');
    let response: Generation;
    try { response = await operation.run(signal); }
    catch (failure) { if (!retry && !signal.aborted && definitive(failure)) clearUncertainty(); throw failure; }
    const operationId = 'generationStatus' in response ? response.operationId : response.operationReceipt.operationId;
    if (generationIdentity.current && generationIdentity.current !== operationId) throw new InterviewClientError('uncertain');
    if (response.interview.recovery && response.interview.recovery.operationId !== operationId) throw new InterviewClientError('uncertain');
    generationIdentity.current = operationId;
    observe(response.interview, signal);
    if ('generationStatus' in response) {
      const next = await pollNext(client, id, response.pollAfter, signal, value => {
        if (value.recovery && value.recovery.operationId !== operationId) throw new InterviewClientError('uncertain');
        observe(value, signal);
      });
      if (next?.generationStatus === 'COMMITTED' || next?.generationStatus === 'TERMINAL') {
        clearUncertainty(); setClosedTurn(null);
      }
    } else {
      clearUncertainty(); setClosedTurn(null);
    }
  }
  async function runFinalize(attempt: FinalizeAttempt, signal: AbortSignal, retry = false) {
    pendingFinalize.current = attempt;
    markUncertain('finalize');
    let reply: FinalizeInterviewTurnResponse['data'];
    try { reply = await attempt.operation.run(signal); }
    catch (failure) { if (!retry && !signal.aborted && definitive(failure)) clearUncertainty(); throw failure; }
    observe(reply.interview, signal);
    if (reply.interview.status === 'ACTIVE' && reply.interview.currentQuestion === null &&
        reply.interview.publicSequence === attempt.sequence + 1) {
      const recovery = reply.interview.recovery;
      if (recovery && (recovery.kind !== 'ADVANCE' || recovery.closedTurnId !== attempt.turnId || recovery.revision !== 0)) throw new InterviewClientError('uncertain');
      setClosedTurn(recovery ? null : { id: attempt.turnId, sequence: reply.interview.publicSequence });
    } else if (!isTerminalInterviewStatus(reply.interview.status) &&
      !(reply.interview.currentQuestion && reply.interview.currentQuestion.questionId !== attempt.questionId)) {
      throw new InterviewClientError('uncertain');
    }
    setDraft(''); clearUncertainty();
  }
  function finalize() {
    const current = authoritative.current;
    if (!current || !current.currentQuestion || !processingApproved || uncertain || recoveryRequired || remainingMs(current, observedAt, performance.now()) === 0 || current.status !== 'ACTIVE' ||
      !draft.trim() || draft.length > INTERVIEW_MVP_POLICY.maxAnswerCharacters) return;
    const { questionId, turnId } = current.currentQuestion;
    const text = draft;
    void execute(async signal => {
      // This immutable operation captures exactly the answer visible at explicit finalization.
      const op = client.finalize(id, turnId, { questionId, answerText: text, revision: 0, expectedSequence: current.publicSequence });
      await runFinalize({ operation: op, questionId, turnId, sequence: current.publicSequence }, signal);
    }, 'finalize');
  }
  function advance() {
    const current = authoritative.current;
    if (!current || current.status !== 'ACTIVE' || current.currentQuestion || recoveryRequired || remainingMs(current, observedAt, performance.now()) === 0 || !processingApproved) return;
    const recovery = current.recovery;
    if (recovery) {
      if (recovery.kind !== 'ADVANCE' || durableRetry !== recoveryIdentity(current)) return;
      // Explicit server-classified retry of domain-keyed ADVANCE, never a guessed turn.
      void execute(signal => runGeneration(client.advance(id, recovery.closedTurnId, { expectedSequence: current.publicSequence }), signal), 'generation');
      return;
    }
    if (!closedTurn || uncertain || closedTurn.sequence !== current.publicSequence) return;
    void execute(signal => runGeneration(client.advance(id, closedTurn.id, { expectedSequence: closedTurn.sequence }), signal), 'generation');
  }
  function transition(kind: 'preflight' | 'start' | 'resume' | 'reconcile' | 'complete' | 'abort') {
    const current = authoritative.current;
    if (!current) return;
    const input = { expectedVersion: current.version };
    void execute(async signal => {
      if (kind === 'start') {
        if (!processingApproved || current.status !== 'READY' || (preflightEnforced && !monitor.preflight.ready) || (current.recovery ? current.recovery.kind !== 'START' || durableRetry !== recoveryIdentity(current) : uncertain)) return;
        // The accepted persistent controller aliases a fresh UUID to the canonical START receipt using current CAS.
        await runGeneration(client.start(id, input), signal); return;
      }
      if (kind === 'reconcile') {
        const reply = await client.reconcile(id, input).run(signal);
        observe(reply.interview, signal);
        const question = reply.interview.currentQuestion;
        const intent = reply.interview.recovery;
        if (intent && generationIdentity.current && intent.operationId !== generationIdentity.current) throw new InterviewClientError('stale');
        if (intent?.kind === 'START' && reply.reconciliationAction === 'RETRY_ELIGIBLE' && reply.interview.status === 'READY') {
          clearUncertainty(); setDurableRetry(recoveryIdentity(reply.interview)); setGenerationStatus('LEASE_EXPIRED'); return;
        }
        if (intent && reply.reconciliationAction === 'RETRY_ELIGIBLE' && intent.kind === 'ADVANCE') {
          if (pendingFinalize.current && (intent.closedTurnId !== pendingFinalize.current.turnId || intent.revision !== 0)) throw new InterviewClientError('stale');
          clearUncertainty(); setClosedTurn(null);
          setDurableRetry(recoveryIdentity(reply.interview)); setGenerationStatus('LEASE_EXPIRED');
          return;
        }
        if (reply.reconciliationAction === 'PENDING' && intent) {
          await readRecovery(reply.interview, signal); return;
        }
        if (question && voiceResolved(reply.interview) && (uncertainAction.current === 'generation' ||
          (uncertainAction.current === 'finalize' && pendingFinalize.current && question.questionId !== pendingFinalize.current.questionId))) {
          clearUncertainty(); setClosedTurn(null); return;
        }
        if (uncertainAction.current === 'preflight' && reply.interview.status === 'READY') clearUncertainty();
        if (uncertainAction.current === 'resume' && question && reply.interview.status === 'ACTIVE') clearUncertainty();
        // The server's retry classification permits only an identical in-memory operation.
        // A lost turn identity after reload cannot be reconstructed from this snapshot.
        setRetryEligible(reply.reconciliationAction === 'RETRY_ELIGIBLE' &&
          ((uncertainAction.current === 'generation' && pendingGeneration.current !== null) ||
           (uncertainAction.current === 'finalize' && pendingFinalize.current !== null)));
        return;
      }
      if (kind === 'preflight' && (!processingApproved || uncertain || current.status !== 'PREFLIGHT' || (preflightEnforced && !monitor.preflight.ready))) return;
      if (kind === 'resume' && (current.status !== 'RECOVERING' ||
        (uncertain && uncertainAction.current !== 'generation' && uncertainAction.current !== 'finalize'))) return;
      if (kind === 'abort' && (!['PREFLIGHT', 'READY'].includes(current.status) || uncertainAction.current === 'abort')) return;
      if (kind === 'complete' && (!['ACTIVE', 'RECOVERING'].includes(current.status) || uncertainAction.current === 'complete')) return;
      const reply = await client[kind](id, input).run(signal);
      observe(reply.interview, signal);
      if (kind === 'preflight') await syncIntegrity(signal);
      if (kind === 'resume' && reply.interview.currentQuestion && voiceResolved(reply.interview) &&
        (uncertainAction.current === 'generation' ||
         (uncertainAction.current === 'finalize' && pendingFinalize.current &&
          reply.interview.currentQuestion.questionId !== pendingFinalize.current.questionId))) {
        clearUncertainty(); setClosedTurn(null);
      }
      if ((kind === 'abort' || kind === 'complete') && !isTerminalInterviewStatus(reply.interview.status)) throw new InterviewClientError('uncertain');
    }, kind === 'start' ? 'generation' : kind);
  }
  const refresh = () => { setRetryEligible(false); void execute(async signal => { await readRecovery(await client.snapshot(id, signal), signal); await syncIntegrity(signal); }); };
  // The snapshot has no input-mode field. Resolve only the exact owner-authorized
  // history record; never infer VOICE from a route parameter or local storage.
  useEffect(() => {
    if (!loadVoiceRuntime || !processingApproved || !client.isCurrent()) return;
    const controller = new AbortController();
    void (async () => {
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < 10; page++) {
        const result = await client.list({ limit: 50, cursor }, controller.signal);
        if (controller.signal.aborted || !client.isCurrent()) return;
        const item = result.items.find(value => value.interviewId === id);
        if (item) { setVoiceAllowed(item.config.mode === 'VOICE'); return; }
        if (!result.nextCursor || seen.has(result.nextCursor)) return;
        seen.add(result.nextCursor); cursor = result.nextCursor;
      }
    })().catch(() => { /* No authoritative mode, no activation. */ });
    return () => controller.abort();
  }, [client, id, loadVoiceRuntime, processingApproved]);

  async function enterVoice() {
    if (!loadVoiceRuntime || !voiceAllowed || !processingApproved || voiceOwnsTurn.current ||
        activeOperation.current || microphoneBusy.current || !client.isCurrent() || uncertain || !authoritative.current?.currentQuestion ||
        authoritative.current.status !== 'ACTIVE' || remainingMs(authoritative.current, observedAt, performance.now()) === 0) return;
    voiceOwnsTurn.current = true;
    const controller = new AbortController();
    voiceLoad.current = controller;
    setVoiceLoading(true); setError(null); setDraft('');
    try {
      const runtime = await loadVoiceRuntime();
      if (controller.signal.aborted || !client.isCurrent()) return;
      if (!liveVoiceAccess.current.processingApproved || liveVoiceAccess.current.loadVoiceRuntime !== loadVoiceRuntime || !authoritative.current || remainingMs(authoritative.current, observedAt, performance.now()) === 0) {
        voiceOwnsTurn.current = false; setError('Voice access or deadline changed during setup. Check server state.'); return;
      }
      setVoiceRuntime(runtime);
    } catch {
      // A rejected, cancelled load must not release a subsequent voice workspace.
      if (voiceLoad.current === controller && !controller.signal.aborted && client.isCurrent()) {
        setError('Local voice runtime unavailable. Continue with typed answers.');
        voiceOwnsTurn.current = false;
      }
    } finally {
      if (voiceLoad.current === controller) { voiceLoad.current = null; if (!controller.signal.aborted) setVoiceLoading(false); }
    }
  }
  useEffect(() => {
    if ((voiceLoading || voiceRuntime) && (!processingApproved || !loadVoiceRuntime || expired)) {
      voiceLoad.current?.abort(); voiceLoad.current = null;
      if (voiceUncertain.current) markUncertain('generation');
      voiceOwnsTurn.current = false; setVoiceLoading(false); setVoiceRuntime(null);
      setError('Voice access or deadline changed. Check server state.');
    }
  }, [processingApproved, loadVoiceRuntime, expired, voiceLoading, voiceRuntime]);
  function leaveVoice(unknownOutcome = false, submittedQuestionId?: string, submittedSequence?: number) {
    voiceLoad.current?.abort(); voiceLoad.current = null;
    voiceOwnsTurn.current = false; setVoiceRuntime(null); setVoiceLoading(false);
    if (unknownOutcome && !voiceUncertain.current) voiceUncertain.current = { questionId: submittedQuestionId, sequence: submittedSequence };
    markUncertain('generation');
    // Release media first, then read authoritative state; never launch a
    // replacement FINALIZE/ADVANCE from the fallback transition.
    void execute(async signal => {
      const value = await client.snapshot(id, signal);
      await readRecovery(value, signal);
      const latest = authoritative.current;
      if (latest && !latest.recovery && (isTerminalInterviewStatus(latest.status) || (latest.currentQuestion && voiceResolved(latest)))) clearUncertainty();
    });
  }
  const minutes = clock === null ? null : Math.floor(Math.ceil(clock / 1000) / 60);
  const seconds = clock === null ? null : Math.ceil(clock / 1000) % 60;
  const durableStart = snapshot?.recovery?.kind === 'START' && durableRetry !== null && durableRetry === recoveryIdentity(snapshot);
  const durableAdvance = snapshot?.recovery?.kind === 'ADVANCE' && durableRetry !== null && durableRetry === recoveryIdentity(snapshot);
  const canAnswer = !!question && snapshot?.status === 'ACTIVE' && !expired && !busy && !uncertain && !recoveryRequired && processingApproved && !voiceOwnsTurn.current && !voiceUncertain.current;
  if (!client.isCurrent()) return <Notice error>Session changed. Sign in again.</Notice>;
  return <div ref={workspaceRef} data-interview-workspace className="mx-auto max-w-5xl space-y-5">
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div><Link to="/dashboard" className="text-sm font-medium text-blue-700">← Dashboard</Link><h1 className="mt-2 text-3xl font-bold tracking-tight">Interview Session</h1><p className="mt-1 text-sm text-slate-600">Technical practice with Ellis</p></div>
      <div className="flex items-center gap-3"><span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold">{snapshot ? readable(snapshot.status) : 'Checking session'}</span>
        {minutes !== null && seconds !== null && <span aria-label="Estimated time remaining from server deadline" className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xl font-bold tabular-nums">{String(minutes).padStart(2, '0')}:{String(seconds).padStart(2, '0')}</span>}</div>
    </header>
    {error && <Notice error>{error}</Notice>}
    {uncertain && <Notice error>An operation or question is unconfirmed. Reconcile server state before attempting generation again. Your browser cannot decide whether a mutation committed.</Notice>}
    {expired && !terminal && <Notice error>The displayed deadline has elapsed. Answering is disabled; reconcile with the server to determine the final outcome.</Notice>}
    {!processingApproved && !terminal && <Notice error>Approved interview processing policy is unavailable. New private-data processing is disabled. Existing interview state can be recovered or closed.</Notice>}
    {busy && <Notice>Checking server state or waiting for a committed response… <button type="button" className="font-semibold underline" onClick={stopWaiting}>Stop waiting</button></Notice>}
    {!snapshot && !busy && <button className={secondary} onClick={refresh}>Retry server check</button>}
    {snapshot && <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
      <section className={panel + ' space-y-5'} aria-labelledby="session-heading">
        <h2 ref={heading} tabIndex={-1} id="session-heading" className="text-xl font-semibold focus:outline-none">{terminal ? 'Interview finished' : question ? 'Current question' : 'Session readiness'}</h2>
        {terminal ? <div className="space-y-4"><p className="text-sm text-slate-600">Server-confirmed outcome: {readable(snapshot.status)}.</p>{snapshot.status === 'COMPLETED' && <Link to={'/interview/' + id + '/result'} className={primary}>Open evaluation</Link>}<Link to="/dashboard" className={secondary}>Return to dashboard</Link></div> :
          voiceRuntime ? <VoiceInterviewConsumer client={client} initial={snapshot} runtime={voiceRuntime} activationAllowed={!!loadVoiceRuntime && voiceAllowed} processingAllowed={() => liveVoiceAccess.current.processingApproved && !!liveVoiceAccess.current.loadVoiceRuntime && !liveVoiceAccess.current.integrityBlocked && voiceOwnsTurn.current && client.isCurrent()} onSnapshot={publish} onSubmission={(questionId, sequence) => { voiceUncertain.current = { questionId, sequence }; }} onRecovery={leaveVoice} /> : voiceLoading ? <Notice>Loading local voice runtime… <button type="button" className="underline" onClick={() => leaveVoice()}>Cancel voice setup</button></Notice> : question ? <>
            <div className="rounded-xl border border-blue-100 bg-blue-50/50 p-4 sm:p-5"><p className="text-xs font-semibold uppercase tracking-widest text-blue-700">Ellis · {readable(question.type)}</p><p className="mt-3 whitespace-pre-wrap break-words text-lg leading-relaxed">{question.text}</p></div>
            <label className="block space-y-2 text-sm font-semibold">Your answer<textarea className={field + ' min-h-44 resize-y font-normal leading-relaxed'} value={draft} maxLength={INTERVIEW_MVP_POLICY.maxAnswerCharacters} onChange={event => setDraft(event.target.value)} disabled={!canAnswer} placeholder="Explain your reasoning clearly." /></label>
            <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-xs text-slate-500">{draft.length} / {INTERVIEW_MVP_POLICY.maxAnswerCharacters} characters</span><button className={primary} disabled={!canAnswer || !draft.trim()} onClick={finalize}>Done answering</button></div>
            <p className="text-xs text-slate-500">A finalized answer cannot be edited. The next question requires a separate server operation.</p>
            {voiceAllowed && loadVoiceRuntime && <><button type="button" className={secondary} disabled={!canAnswer || microphoneCheckBusy} onClick={() => void enterVoice()}>Open voice workspace</button>{microphoneCheckBusy && <Notice>Stop the readiness microphone check and resolve any permission prompt before opening voice.</Notice>}</>}
            <button type="button" className={secondary} onClick={() => setShowCodeEditor(v => !v)}>{showCodeEditor ? 'Hide coding workspace' : 'Open coding workspace'}</button>
            {showCodeEditor && (
              <Suspense fallback={<p className="text-xs text-slate-500">Loading coding workspace…</p>}>
                <CodeWorkspaceCandidate client={client} interviewId={id} binding={{ questionId: question.questionId, turnId: question.turnId, expectedSequence: snapshot.publicSequence }} active={canAnswer} />
              </Suspense>
            )}
          </> : <div className="space-y-4"><p className="text-sm text-slate-600">{snapshot.status === 'PREFLIGHT' ? 'Verify readiness before starting. No question or timer is committed yet.' : snapshot.status === 'READY' ? 'Ready for the first committed question. The server starts the timer and consumes the credit.' : snapshot.status === 'RECOVERING' ? 'The server requires recovery before continuing.' : closedTurn ? 'Your answer is finalized. Request the next question when ready.' : 'No playable question is currently committed. Check server state.'}</p>
            {['PREFLIGHT', 'READY'].includes(snapshot.status) && preflightEnforced && !monitor.preflight.ready && (() => {
              const camHint = deviceGuidance('Camera', monitor.preflight.camera, false);
              const micHint = deviceGuidance('Microphone', monitor.preflight.microphone, false);
              return (
              <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                <p className="font-semibold">Required integrity preflight</p>
                <p>Camera: {monitor.preflight.camera} · Microphone: {monitor.preflight.microphone} · Fullscreen: {monitor.preflight.fullscreen ? 'Entered' : 'Required'}</p>
                {camHint && <p role="alert" className="font-medium text-red-900">{camHint}</p>}
                {micHint && <p role="alert" className="font-medium text-red-900">{micHint}</p>}
                <div className="flex flex-wrap gap-2">
                  {monitor.preflight.camera !== 'LIVE' && <button type="button" className={secondary} onClick={() => void monitor.requestCamera()}>Enable camera</button>}
                  {monitor.preflight.microphone !== 'LIVE' && monitor.preflight.microphone !== 'VOICE_OWNED' && <button type="button" className={secondary} onClick={() => void monitor.requestMicrophone()}>Enable microphone</button>}
                  {!monitor.preflight.fullscreen && <button type="button" className={secondary} onClick={() => void monitor.enterFullscreen()}>Enter fullscreen</button>}
                </div>
              </div>
              );
            })()}
            {snapshot.status === 'PREFLIGHT' && <button className={primary} disabled={busy || uncertain || !processingApproved || (preflightEnforced && !monitor.preflight.ready)} onClick={() => transition('preflight')}>Verify preflight</button>}
            {snapshot.status === 'READY' && <button className={primary} disabled={busy || !processingApproved || recoveryRequired || (preflightEnforced && !monitor.preflight.ready) || (snapshot.recovery ? !durableStart : uncertain)} onClick={() => transition('start')}>{durableStart ? 'Reclaim start' : 'Start interview'}</button>}
            {snapshot.status === 'RECOVERING' && <button className={primary} disabled={busy || expired || (uncertain && uncertainAction.current !== 'generation' && uncertainAction.current !== 'finalize')} onClick={() => transition('resume')}>Resume interview</button>}
            {snapshot.status === 'ACTIVE' && (closedTurn || snapshot.recovery?.kind === 'ADVANCE') && <button className={primary} disabled={busy || expired || recoveryRequired || !processingApproved || (snapshot.recovery ? !durableAdvance : uncertain || closedTurn?.sequence !== snapshot.publicSequence)} onClick={advance}>Next question</button>}
            {snapshot.recovery && <Notice>{generationStatus === 'PENDING' ? 'Question generation is pending. Refresh to check its progress.' : snapshot.recovery.kind === 'START' ? durableStart ? 'Server confirmed START is eligible for explicit reclaim using the current version.' : 'A server-owned START operation exists. Reconcile it before continuing.' : durableAdvance ? 'Server confirmed the closed turn is eligible for explicit advancement.' : 'A durable closed turn is available. Reconcile the session before requesting its next question.'}</Notice>}
            {retryEligible && <button className={primary} disabled={busy || expired || !processingApproved} onClick={() => {
              const generation = pendingGeneration.current;
              const answer = pendingFinalize.current;
              if (uncertainAction.current === 'generation' && generation) void execute(signal => runGeneration(generation, signal, true), 'generation');
              else if (uncertainAction.current === 'finalize' && answer) void execute(signal => runFinalize(answer, signal, true), 'finalize');
            }}>Retry identical reconciled operation</button>}
          </div>}
      </section>
      <aside className="space-y-4"><div className={panel + ' space-y-3'}><h2 className="font-semibold">Session controls</h2><p className="text-xs text-slate-600">The timer is an estimate based on the server clock. Only the server decides expiry, credits and completion.</p><button className={secondary + ' w-full'} disabled={busy || voiceOwnsTurn.current} onClick={refresh}>Refresh server state</button>
        {!terminal && <button className={secondary + ' w-full'} disabled={busy || voiceOwnsTurn.current} onClick={() => transition('reconcile')}>Reconcile session</button>}
        {['PREFLIGHT', 'READY'].includes(snapshot.status) && <button className={secondary + ' w-full'} disabled={busy || uncertainAction.current === 'abort'} onClick={() => transition('abort')}>Cancel reservation</button>}
        {['ACTIVE', 'RECOVERING'].includes(snapshot.status) && <button className={secondary + ' w-full'} disabled={busy || voiceOwnsTurn.current || uncertainAction.current === 'complete'} onClick={() => transition('complete')}>End interview</button>}
        <p className="text-xs text-slate-500">{voiceRuntime ? 'Voice owns the answer controls. Return to session recovery before switching writers.' : voiceAllowed ? 'Voice is available for this configured interview when processing is approved.' : 'Voice activation is gated or not configured for this interview. Typed answers remain available when processing is approved.'}</p>
      </div>
      {(integrity || snapshot.status === 'TERMINATED_INTEGRITY') && <IntegrityStatusPanel snapshot={integrity} />}
      {!terminal && recoveryRequired && (() => {
        const camHint = deviceGuidance('Camera', monitor.preflight.camera, true);
        const micHint = deviceGuidance('Microphone', monitor.preflight.microphone, true);
        return (
        <div className={panel + ' space-y-2'}>
          <p className="text-xs font-semibold text-amber-900">Integrity recovery actions</p>
          {camHint && <p role="alert" className="text-xs font-medium text-red-900">{camHint}</p>}
          {micHint && <p role="alert" className="text-xs font-medium text-red-900">{micHint}</p>}
          {monitor.preflight.camera !== 'LIVE' && <button type="button" className={secondary + ' w-full'} onClick={() => void monitor.requestCamera()}>Restore camera</button>}
          {monitor.preflight.microphone !== 'LIVE' && monitor.preflight.microphone !== 'VOICE_OWNED' && <button type="button" className={secondary + ' w-full'} onClick={() => void monitor.requestMicrophone()}>Restore microphone</button>}
          {!monitor.preflight.fullscreen && <button type="button" className={secondary + ' w-full'} onClick={() => void monitor.enterFullscreen()}>Re-enter fullscreen</button>}
        </div>
        );
      })()}
      {!terminal && !expired && !preflightEnforced && <PracticeObservations isCurrent={client.isCurrent} observePaste={snapshot.status === 'ACTIVE'} microphoneReserved={voiceOwnsTurn.current} onMicrophoneBusyChange={value => { microphoneBusy.current = value; setMicrophoneCheckBusy(value); }} />}</aside>
    </div>}
  </div>;
}
