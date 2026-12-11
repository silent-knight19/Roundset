import { useEffect, useRef, useState } from 'react';
import { INTERVIEW_MVP_POLICY, isTerminalInterviewStatus, type CandidateInterviewSnapshot } from '@roundset/contracts';
import type { ConversationController, VoiceControllerState } from '../../lib/voice/conversationController';
import type { TurnSource } from '../../lib/voice/turnSource';
import { createInterviewVoiceTurnSource } from '../../lib/interview/voiceTurnSource';
import { newerSnapshot, remainingMs } from '../../lib/interview/recovery';
import type { InterviewClient } from '../../lib/interview/interviewClient';
import { Notice, field, panel, primary, secondary, readable } from './CandidateUi';

type Controller = Pick<ConversationController, 'startSession' | 'submitAnswer' | 'updateDraft' | 'manualInterrupt' | 'useTypedFallback' | 'cleanup'>;
export interface VoiceRuntime {
  warmup(options?: { signal: AbortSignal; onProgress: (message: string) => void }): Promise<void>;
  dispose?(): void;
  create(options: { turnSource: TurnSource; canContinue: () => boolean; onStateChange: (state: VoiceControllerState) => void }): Controller;
}
const stageText: Record<VoiceControllerState['stage'], string> = {
  idle: 'Ready', setup: 'Checking microphone', requesting: 'Ellis is thinking',
  generating: 'Preparing interviewer audio', speaking: 'Ellis is speaking', listening: 'Your turn',
  processing: 'Processing speech', stopped: 'Voice stopped', completed: 'Interview ended', error: 'Voice requires recovery',
};

/** Candidate voice workspace; only injected/test callers until the activation gate passes.
 * The parent must mount one consumer per owner/interview and never run a parallel text writer.
 */
export function VoiceInterviewConsumer({ client, initial, runtime, processingAllowed, activationAllowed, onSnapshot, onRecovery, onSubmission }: {
  client: InterviewClient;
  initial: CandidateInterviewSnapshot;
  runtime: VoiceRuntime;
  processingAllowed: () => boolean;
  activationAllowed: boolean;
  onSnapshot: (snapshot: CandidateInterviewSnapshot) => void;
  onSubmission?: (questionId: string, sequence: number) => void;
  onRecovery: (unknownOutcome?: boolean, submittedQuestionId?: string, submittedSequence?: number) => void;
}) {
  const authoritative = useRef(initial);
  const observedAt = useRef(performance.now());
  const deadline = useRef(remainingMs(initial, observedAt.current, observedAt.current));
  const controller = useRef<Controller | null>(null);
  const lifecycle = useRef(0);
  const started = useRef(false);
  const submitted = useRef(false);
  const unknownOutcome = useRef(false);
  const submittedQuestion = useRef<string | undefined>(undefined);
  const submittedSequence = useRef<number | undefined>(undefined);
  const warmingRef = useRef(false);
  const warmupAbort = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState('');
  const [state, setState] = useState<VoiceControllerState | null>(null);
  const [snapshot, setSnapshot] = useState(initial);
  const [clock, setClock] = useState(deadline.current);
  const [warming, setWarming] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [reason, setReason] = useState('');
  const questionHeading = useRef<HTMLHeadingElement>(null);
  const live = useRef({ client, processingAllowed, activationAllowed, runtime, onSnapshot });
  live.current = { client, processingAllowed, activationAllowed, runtime, onSnapshot };

  const permitted = () => live.current.activationAllowed && live.current.processingAllowed() &&
    live.current.client === client && client.isCurrent();
  const currentTime = () => remainingMs(authoritative.current, observedAt.current, performance.now());
  function dispose() {
    ++lifecycle.current;
    warmupAbort.current?.abort(); warmupAbort.current = null;
    controller.current?.cleanup();
    runtime.dispose?.();
    controller.current = null;
    submitted.current = false;
    warmingRef.current = false;
  }
  function halt(message: string) {
    dispose();
    setState(null); setWarming(false); setStopped(true); setReason(message);
  }

  useEffect(() => {
    const timer = window.setInterval(() => {
      const left = currentTime();
      setClock(left);
      if (started.current && !isTerminalInterviewStatus(authoritative.current.status) &&
          (!permitted() || left === 0) && (controller.current || warmingRef.current)) {
        halt(!permitted() ? 'Voice access changed. Recover the server session.' : 'Server deadline reached. Recover the terminal server state.');
      }
    }, 250);
    const pagehide = () => { dispose(); setState(null); setStopped(true); setWarming(false); };
    const visibility = () => {
      if (document.visibilityState === 'hidden' && started.current &&
          (controller.current || warmingRef.current)) pagehide();
    };
    window.addEventListener('pagehide', pagehide);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', pagehide);
      document.removeEventListener('visibilitychange', visibility);
      dispose();
    };
  }, [client, initial.interviewId]);
  useEffect(() => { questionHeading.current?.focus(); }, [snapshot.currentQuestion?.questionId]);

  async function start() {
    if (started.current || !permitted() || authoritative.current.status !== 'ACTIVE' || !authoritative.current.currentQuestion || currentTime() === 0) return;
    started.current = true;
    const generation = ++lifecycle.current;
    warmingRef.current = true;
    setWarming(true); setReason(''); setProgress('Preparing local voice model…');
    const valid = () => lifecycle.current === generation && permitted() &&
      (isTerminalInterviewStatus(authoritative.current.status) || currentTime() !== 0);
    try {
      const abort = new AbortController(); warmupAbort.current = abort;
      let cancelled!: () => void;
      const cancellation = new Promise<never>((_, reject) => {
        cancelled = () => reject(new Error('Voice initialization cancelled'));
        abort.signal.addEventListener('abort', cancelled, { once: true });
      });
      const timeout = setTimeout(() => abort.abort(), 90_000);
      try {
        await Promise.race([live.current.runtime.warmup({ signal: abort.signal, onProgress: message => { if (valid() && !abort.signal.aborted) setProgress(message); } }), cancellation]);
      } finally {
        clearTimeout(timeout);
        abort.signal.removeEventListener('abort', cancelled);
        if (warmupAbort.current === abort) warmupAbort.current = null;
      }
      if (!valid()) {
        if (lifecycle.current === generation) halt('Voice setup is no longer authorized or the deadline has passed.');
        return;
      }
      const source = createInterviewVoiceTurnSource({
        client, interviewId: initial.interviewId,
        processingAllowed: valid,
        onSnapshot(value) {
          if (!valid() || !newerSnapshot(authoritative.current, value)) throw new Error('Stale interview projection');
          authoritative.current = value; observedAt.current = performance.now();
          setClock(currentTime()); setSnapshot(value);
          live.current.onSnapshot(value);
        },
      });
      const instance = runtime.create({
        turnSource: source, canContinue: valid,
        onStateChange(value) {
          if (!valid()) return;
          if (value.stage === 'listening' && (!unknownOutcome.current || (authoritative.current.currentQuestion && authoritative.current.currentQuestion.questionId !== submittedQuestion.current && authoritative.current.publicSequence > (submittedSequence.current ?? Infinity)))) { submitted.current = false; unknownOutcome.current = false; }
          setState(value);
          if (value.stage === 'error') setReason('Voice stopped before a new question was confirmed. Recover the authoritative server session before retrying.');
        },
      });
      controller.current = instance;
      warmingRef.current = false;
      setWarming(false);
      await instance.startSession();
      if (!valid() && lifecycle.current === generation) halt('Voice access changed. Recover the server session.');
    } catch {
      if (lifecycle.current === generation) halt('Voice initialization failed. Recover the same interview and use typed answers.');
    }
  }
  function recover() {
    const uncertain = unknownOutcome.current;
    halt('Voice resources released. Check server state before continuing.');
    onRecovery(uncertain || undefined, submittedQuestion.current, submittedSequence.current);
  }
  const terminal = isTerminalInterviewStatus(snapshot.status);
  const canAnswer = !unknownOutcome.current && state?.stage === 'listening' && !stopped && !terminal && clock !== 0 && permitted();
  const visibleQuestion = snapshot.currentQuestion;
  const draft = state?.draft ?? '';
  const seconds = clock === null ? null : Math.ceil(clock / 1000);
  if (!client.isCurrent()) return <Notice error>Session changed. Voice access is unavailable.</Notice>;
  return <section className={panel + ' min-w-0 space-y-4'} aria-label="Voice interview workspace">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-lg font-semibold">Voice interview with Ellis</h2><p className="mt-1 text-xs text-slate-600">Explicit answer submission · server-owned deadline</p></div>
      {seconds !== null && <span aria-label="Estimated time remaining from server deadline" className="font-semibold tabular-nums">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>}
    </header>
    {!activationAllowed || !processingAllowed() ? <Notice>Voice activation or approved processing permission is unavailable. No microphone or model is initialized.</Notice> : null}
    <div role="status" className="flex items-center gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
      <span aria-hidden="true" className={'h-3 w-3 rounded-full ' + (state?.stage === 'speaking' ? 'bg-blue-600 motion-safe:animate-pulse' : state?.stage === 'listening' ? 'bg-emerald-600' : 'bg-slate-400')} />
      <div><p className="text-sm font-semibold">{terminal ? 'Interview ended' : warming ? progress : stopped ? 'Voice stopped' : state ? stageText[state.stage] : 'Voice not started'}</p>
        <p className="text-xs text-slate-600">{state?.microphoneActive ? 'Microphone active' : 'Microphone inactive'} · {state?.inputMode === 'typed_only' ? 'Typed input' : 'Voice input'}</p></div>
    </div>
    {visibleQuestion && !terminal && <div className="rounded-lg border border-blue-100 bg-blue-50/50 p-4"><h3 ref={questionHeading} tabIndex={-1} className="text-xs font-semibold uppercase tracking-wider text-blue-700 focus:outline-none">Ellis · {readable(visibleQuestion.type)}</h3><p className="mt-2 whitespace-pre-wrap break-words">{visibleQuestion.text}</p></div>}
    {terminal ? <Notice>Server-confirmed outcome: {readable(snapshot.status)}. Voice processing has ended.</Notice> : <>
      {!started.current && <button className={primary} type="button" disabled={!permitted() || clock === 0 || !visibleQuestion || snapshot.status !== 'ACTIVE'} onClick={() => void start()}>Enable voice</button>}
      {started.current && !stopped && !warming && <><label className="block space-y-2 text-sm font-semibold">Answer transcript<textarea value={draft} maxLength={INTERVIEW_MVP_POLICY.maxAnswerCharacters} disabled={!canAnswer} onChange={event => controller.current?.updateDraft(event.target.value)} className={field + ' min-h-36 resize-y font-normal'} /></label>
        <p className="text-xs text-slate-600">Editing pauses dictation for this answer. Check the transcript before selecting Done answering.</p>
        <div className="flex flex-wrap gap-2"><button className={primary} type="button" disabled={!canAnswer || !draft.trim() || draft.length > INTERVIEW_MVP_POLICY.maxAnswerCharacters} onClick={() => {
          if (!canAnswer || submitted.current || !controller.current || !permitted() || currentTime() === 0) return;
          const current = authoritative.current;
          if (!current.currentQuestion) return;
          // Parent owns the cross-workspace mutation fence, even when this
          // component is removed before the operation acknowledgement.
          onSubmission?.(current.currentQuestion.questionId, current.publicSequence);
          submitted.current = true; unknownOutcome.current = true;
          submittedQuestion.current = current.currentQuestion.questionId; submittedSequence.current = current.publicSequence;
          void controller.current.submitAnswer(draft);
        }}>Done answering</button>
          <button className={secondary} type="button" disabled={state?.stage !== 'speaking' && state?.stage !== 'generating'} onClick={() => controller.current?.manualInterrupt()}>Interrupt Ellis</button>
          <button className={secondary} type="button" disabled={!state || state.stage === 'setup' || state.stage === 'error' || state.stage === 'completed' || state.inputMode === 'typed_only'} onClick={() => controller.current?.useTypedFallback()}>Use typed answers</button></div>
      </>}
    </>}
    {reason && <Notice error>{reason}</Notice>}
    {state?.inputMode === 'typed_only' && !terminal && <Notice>Microphone or dictation is unavailable. You can type in the same interview.</Notice>}
    <p className="text-xs leading-relaxed text-slate-600">Browser speech recognition may use the browser vendor's service. The local voice model may need a download. Use headphones for interruption detection. Stopping voice does not reverse a server mutation or pause the interview.</p>
    <button className={secondary} type="button" onClick={recover}>{terminal ? 'Open server result' : 'Return to session recovery'}</button>
  </section>;
}
