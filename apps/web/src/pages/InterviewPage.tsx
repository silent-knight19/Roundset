import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { INTERVIEW_MVP_POLICY, InterviewRoleTracks, InterviewTrackTopics, InterviewConfigSchema,
  type InterviewConfig, type InterviewRole, type InterviewTrack, type InterviewTopic, type InterviewDifficulty,
  type FreeEntitlementData, type InterviewHistoryItem } from '@roundset/contracts';
import { useAuth } from '../app/AuthContext';
import { useInterviewClient, useInterviewTask } from '../lib/interview/useInterviewClient';
import { InterviewClientError, type InterviewClient } from '../lib/interview/interviewClient';
import { Credit, Notice, field, label, panel, primary, secondary } from '../components/interview/InterviewUi';

const defaultConfig: InterviewConfig = { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'TEXT', durationMinutes: INTERVIEW_MVP_POLICY.durationMinutes };
export function InterviewPage() {
  const auth = useAuth();
  return <Setup key={auth.user?.id + ':' + auth.session?.id} />;
}
function Setup() {
  const client = useInterviewClient();
  const { busy, error, run } = useInterviewTask();
  const navigate = useNavigate();
  const [config, setConfig] = useState(defaultConfig);
  const [credit, setCredit] = useState<FreeEntitlementData | null>(null);
  const [active, setActive] = useState<InterviewHistoryItem | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const command = useRef<ReturnType<InterviewClient['create']> | null>(null);
  const load = () => run(async signal => {
    const [balance, history] = await Promise.all([client.entitlements(signal), client.list({}, signal)]);
    if (signal.aborted) return;
    setCredit(balance);
    setActive(history.items.find(item => ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(item.status)) ?? null);
    setLoaded(true);
  });
  useEffect(() => {
    void run(async signal => {
      const [balance, history] = await Promise.all([client.entitlements(signal), client.list({}, signal)]);
      if (signal.aborted) return;
      setCredit(balance);
      setActive(history.items.find(item => ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(item.status)) ?? null);
      setLoaded(true);
    });
  }, [client, run]);
  function changeRole(role: InterviewRole) {
    const track = InterviewRoleTracks[role][0]!;
    setConfig(c => ({ ...c, role, track, topic: InterviewTrackTopics[track][0]! }));
  }
  function changeTrack(track: InterviewTrack) {
    setConfig(c => ({ ...c, track, topic: InterviewTrackTopics[track][0]! }));
  }
  function start(retry = false) {
    void run(async signal => {
      if (retry) {
        // Discovery is read-only. Never make a fresh create key after an unknown commit.
        const page = await client.list({}, signal);
        const existing = page.items.find(item => ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(item.status));
        if (existing) { if (!signal.aborted) navigate('/interview/' + existing.interviewId); return; }
      }
      if (!command.current) command.current = client.create(config);
      try {
        const result = await command.current.run(signal);
        if (!signal.aborted) navigate('/interview/' + result.interview.interviewId);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof InterviewClientError && err.code === 'ACTIVE_INTERVIEW_EXISTS' && err.details && 'activeInterviewId' in err.details) {
          navigate('/interview/' + err.details.activeInterviewId); return;
        }
        if (err instanceof InterviewClientError && err.kind === 'rejected') {
          command.current = null; setUncertain(false);
          if (err.code === 'QUOTA_EXHAUSTED') setCredit(null);
        } else setUncertain(true);
        throw err;
      }
    });
  }
  const disabled = busy || uncertain;
  return <div className="mx-auto max-w-4xl space-y-5">
    <header><p className="text-sm font-semibold uppercase tracking-wide text-blue-700">Practice with Ellis</p>
      <h1 className="mt-1 text-3xl font-bold text-slate-900">Interview Session</h1>
      <p className="mt-2 text-slate-600">Configure a focused 15-minute technical interview.</p></header>
    <Credit credit={credit} />
    {error && <Notice alert>{error} {uncertain ? <button className={secondary} disabled={busy} onClick={() => start(true)}>Check and retry same request</button> : <button className={secondary} disabled={busy} onClick={() => void load()}>Refresh availability</button>}</Notice>}
    {active && <Notice>There is an existing interview. <Link className="font-semibold underline" to={'/interview/' + active.interviewId}>Recover interview</Link></Notice>}
    <form className={panel + ' space-y-5'} onSubmit={e => { e.preventDefault(); if (loaded && credit?.available && !active && !disabled) start(); }}>
      <h2 className="text-xl font-semibold">Interview configuration</h2>
      <fieldset disabled={disabled} className="grid gap-4 sm:grid-cols-2">
        <legend className="sr-only">Interview configuration</legend>
        <label className="space-y-2 text-sm font-medium">Role<select className={field} value={config.role} onChange={e => changeRole(e.target.value as InterviewRole)}>{Object.keys(InterviewRoleTracks).map(role => <option key={role} value={role}>{label(role)}</option>)}</select></label>
        <label className="space-y-2 text-sm font-medium">Track<select className={field} value={config.track} onChange={e => changeTrack(e.target.value as InterviewTrack)}>{InterviewRoleTracks[config.role].map(track => <option key={track} value={track}>{label(track)}</option>)}</select></label>
        <label className="space-y-2 text-sm font-medium">Topic<select className={field} value={config.topic} onChange={e => setConfig(c => ({ ...c, topic: e.target.value as InterviewTopic }))}>{InterviewTrackTopics[config.track].map(topic => <option key={topic} value={topic}>{label(topic)}</option>)}</select></label>
        <label className="space-y-2 text-sm font-medium">Difficulty<select className={field} value={config.difficulty} onChange={e => setConfig(c => ({ ...c, difficulty: e.target.value as InterviewDifficulty }))}>{(['EASY', 'MEDIUM', 'HARD'] as const).map(d => <option key={d} value={d}>{label(d)}</option>)}</select></label>
      </fieldset>
      <fieldset className="space-y-2" disabled={disabled}><legend className="text-sm font-semibold">Answer mode</legend>
        <label className="flex gap-2 text-sm"><input type="radio" name="mode" checked={config.mode === 'TEXT'} onChange={() => setConfig(c => ({ ...c, mode: 'TEXT' }))}/> Text — available when the service is ready</label>
        <label className="flex gap-2 text-sm text-slate-500"><input type="radio" name="mode" disabled /> Voice — awaiting production voice approval</label>
        <p className="text-sm text-slate-600">Microphone is not requested in text mode. Voice readiness is not verified on this build.</p>
      </fieldset>
      <Notice>Interview questions and answers are processed by the interview service. Actual provider access requires the applicable approved consent and privacy controls; this screen does not grant consent. No microphone audio is required in text mode.</Notice>
      <div className="flex flex-wrap items-center justify-between gap-3"><span className="text-sm font-medium text-slate-600">15 minutes · 1 monthly credit</span>
        <button type="submit" className={primary} disabled={disabled || !loaded || !credit?.available || !!active || !InterviewConfigSchema.safeParse(config).success}>{busy ? 'Checking…' : 'Prepare interview'}</button></div>
    </form>
    {!credit?.available && loaded && !active && <Notice>No credit is currently available.</Notice>}
    <Link className="text-sm font-semibold text-blue-700 underline" to="/dashboard">Back to dashboard</Link>
  </div>;
}
