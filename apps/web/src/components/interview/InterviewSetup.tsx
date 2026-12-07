import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { InterviewConfigSchema, InterviewRoleSchema, InterviewRoleTracks, InterviewTrackTopics, InterviewDifficultySchema, INTERVIEW_MVP_POLICY, type InterviewConfig, type CreateInterviewResponse } from '@roundset/contracts';
import { InterviewClientError, type InterviewClient, type InterviewOperation } from '../../lib/interview/interviewClient';
import { Notice, field, panel, primary, secondary, readable, recoverable, safeMessage, useCandidateLoad } from './CandidateUi';

import { PracticeObservations } from './PracticeObservations';

export const initialConfig: InterviewConfig = {
  role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: INTERVIEW_MVP_POLICY.durationMinutes,
};
export function changeRole(config: InterviewConfig, role: InterviewConfig['role']): InterviewConfig {
  const track = InterviewRoleTracks[role].includes(config.track) ? config.track : InterviewRoleTracks[role][0]!;
  return changeTrack({ ...config, role }, track);
}
export function changeTrack(config: InterviewConfig, track: InterviewConfig['track']): InterviewConfig {
  const topic = InterviewTrackTopics[track].includes(config.topic) ? config.topic : InterviewTrackTopics[track][0]!;
  return { ...config, track, topic };
}
export function InterviewSetup({ client, processingApproved, voiceRuntimeAvailable = false }: { client: InterviewClient; processingApproved: boolean; voiceRuntimeAvailable?: boolean }) {
  const navigate = useNavigate();
  const [config, setConfig] = useState(initialConfig);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [uncertainRevision, setUncertainRevision] = useState(0);
  const pendingCreate = useRef<InterviewOperation<CreateInterviewResponse['data']> | null>(null);
  const [recoveryId, setRecoveryId] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<string | null>(null);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => { operation.current?.abort(); operation.current = null; pendingCreate.current = null; }, []);
  const load = useCallback(async (signal: AbortSignal) => {
    const [entitlement, history] = await Promise.all([client.entitlements(signal), client.list({ limit: 10 }, signal)]);
    return { entitlement, history };
  }, [client]);
  const readiness = useCandidateLoad(client, load, revision);
  const active = readiness.kind === 'ready' ? readiness.data.history.items.find(item => recoverable(item.status)) : undefined;
  const activeId = recoveryId ?? active?.interviewId;
  const cooldownActive = cooldownUntil !== null && Date.parse(cooldownUntil) > Date.now();
  const approved = processingApproved && (config.mode === 'TEXT' || voiceRuntimeAvailable);
  const allowed = approved && !busy && !uncertain && !activeId && !cooldownActive && readiness.kind === 'ready' &&
    readiness.data.entitlement.available > 0 && InterviewConfigSchema.safeParse(config).success;
  const canRetry = approved && uncertain && revision > uncertainRevision && !busy && !activeId &&
    readiness.kind === 'ready' && readiness.data.entitlement.available > 0 && pendingCreate.current !== null;
  const submit = async (retry = false) => {
    if (!(retry ? canRetry : allowed) || operation.current || !client.isCurrent()) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true); setError(null);
    try {
      const op = retry ? pendingCreate.current : client.create(config);
      if (!op) return;
      pendingCreate.current = op;
      const result = await op.run(controller.signal);
      if (!controller.signal.aborted && client.isCurrent()) {
        pendingCreate.current = null;
        navigate('/interview/' + result.interview.interviewId);
      }
    } catch (failure) {
      if (controller.signal.aborted || !client.isCurrent()) return;
      setError(safeMessage(failure));
      if (failure instanceof InterviewClientError) {
        if (failure.kind === 'uncertain' || retry) {
          setUncertain(true); setUncertainRevision(revision);
        } else {
          pendingCreate.current = null;
        }
        if (failure.details && 'activeInterviewId' in failure.details) setRecoveryId(failure.details.activeInterviewId);
        if (failure.details && 'cooldownUntil' in failure.details) setCooldownUntil(failure.details.cooldownUntil);
      }
    } finally {
      if (operation.current === controller) { operation.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  };
  return <div data-interview-workspace className="mx-auto max-w-5xl space-y-6">
    <header><Link to="/dashboard" className="text-sm font-medium text-blue-700">← Dashboard</Link><h1 className="mt-3 text-3xl font-bold tracking-tight">Interview Session</h1><p className="mt-2 text-sm text-slate-600">Choose your technical practice with Ellis.</p></header>
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
      <form className={panel + ' space-y-5'} onSubmit={event => { event.preventDefault(); void submit(); }}>
        <h2 className="text-lg font-semibold">Configure your interview</h2>
        <fieldset disabled={busy || uncertain} className="grid gap-4 sm:grid-cols-2">
          <legend className="sr-only">Interview catalog</legend>
          <label className="space-y-1.5 text-sm font-medium">Role<select className={field} value={config.role} onChange={event => { const parsed = InterviewRoleSchema.safeParse(event.target.value); if (parsed.success) setConfig(previous => changeRole(previous, parsed.data)); }}>{InterviewRoleSchema.options.map(role => <option key={role} value={role}>{readable(role)}</option>)}</select></label>
          <label className="space-y-1.5 text-sm font-medium">Track<select className={field} value={config.track} onChange={event => { const track = InterviewRoleTracks[config.role].find(value => value === event.target.value); if (track) setConfig(previous => changeTrack(previous, track)); }}>{InterviewRoleTracks[config.role].map(track => <option key={track} value={track}>{readable(track)}</option>)}</select></label>
          <label className="space-y-1.5 text-sm font-medium">Topic<select className={field} value={config.topic} onChange={event => { const topic = InterviewTrackTopics[config.track].find(value => value === event.target.value); if (topic) setConfig(previous => ({ ...previous, topic })); }}>{InterviewTrackTopics[config.track].map(topic => <option key={topic} value={topic}>{readable(topic)}</option>)}</select></label>
          <label className="space-y-1.5 text-sm font-medium">Difficulty<select className={field} value={config.difficulty} onChange={event => { const parsed = InterviewDifficultySchema.safeParse(event.target.value); if (parsed.success) setConfig(previous => ({ ...previous, difficulty: parsed.data })); }}>{InterviewDifficultySchema.options.map(difficulty => <option key={difficulty} value={difficulty}>{readable(difficulty)}</option>)}</select></label>
        </fieldset>
        <fieldset disabled={busy || uncertain} className="space-y-2"><legend className="mb-2 text-sm font-semibold">Answer mode</legend>
          <div className="grid gap-3 sm:grid-cols-2">{(['TEXT', 'VOICE'] as const).map(mode => <label key={mode} className="flex items-start gap-3 rounded-lg border border-slate-200 p-4"><input type="radio" name="answer-mode" checked={config.mode === mode} onChange={() => setConfig(previous => ({ ...previous, mode }))} className="mt-1" /><span><span className="block text-sm font-semibold">{readable(mode)}</span><span className="text-xs text-slate-600">{mode === 'TEXT' ? 'Type and explicitly submit answers.' : voiceRuntimeAvailable ? 'Speak or type; submit your corrected answer explicitly.' : 'Voice integration is not enabled.'}</span></span></label>)}</div>
        </fieldset>
        {error && <Notice error>{error}</Notice>}
        {cooldownActive && <Notice error>Integrity cooldown is active until {new Date(cooldownUntil!).toLocaleTimeString()}.</Notice>}
        {uncertain && <Notice error>Creation outcome is unconfirmed. Refresh readiness to locate any server-owned reservation. If no reservation is visible and a credit remains, only the identical reservation request can be retried.</Notice>}
        {activeId && <Notice>Recoverable interview found. <Link className="font-semibold underline" to={'/interview/' + activeId}>Open interview</Link>.</Notice>}
        <button className={primary} disabled={!allowed} type="submit">{busy ? 'Reserving interview…' : 'Continue to preflight'}</button>
        {uncertain && <button className={secondary} disabled={!canRetry} type="button" onClick={() => void submit(true)}>Retry identical reservation</button>}
      </form>
      <aside className="space-y-4">
        <section className={panel + ' space-y-3'}><h2 className="font-semibold">Session readiness</h2><p className="text-3xl font-bold tabular-nums">15 <span className="text-base font-medium text-slate-500">minutes</span></p><p className="text-sm text-slate-600">The clock starts only when the server commits the first question.</p>
          {readiness.kind === 'loading' ? <p role="status" className="text-sm">Checking entitlement and recovery…</p> : readiness.kind === 'error' ? <Notice error>{readiness.message}</Notice> : <p className="text-sm font-medium">{readiness.data.entitlement.available} of {readiness.data.entitlement.limit} monthly credits available</p>}
          <button type="button" className={secondary} disabled={busy} onClick={() => setRevision(value => value + 1)}>Refresh readiness</button>
          {config.mode === 'VOICE' && <Notice>{voiceRuntimeAvailable ? 'Voice checks are optional until the committed session opens. You may use the local readiness controls below; the voice workspace owns its microphone separately.' : 'Microphone permission not requested by the voice runtime. Voice activation and browser readiness validation are pending approval. Choose text mode for typed practice.'}</Notice>}
        </section>
        <PracticeObservations isCurrent={client.isCurrent} />
        <section className={panel + ' space-y-3'}><h2 className="font-semibold">Privacy and processing</h2><p className="text-sm text-slate-600">No practice answers are stored in browser storage by this page. The server controls processing eligibility, credit reservations and interview access.</p>{!processingApproved && <Notice error>Approved interview processing policy is not available. Starting a new interview is disabled.</Notice>}</section>
      </aside>
    </div>
  </div>;
}
