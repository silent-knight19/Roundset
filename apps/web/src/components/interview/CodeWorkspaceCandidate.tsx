import { useCallback, useEffect, useRef, useState } from 'react';
import { CODE_CANDIDATE_LIMITS as L, CodeCandidateLanguageSchema, SaveCodeCandidateSchema,
  type CodeCandidateLanguage, type ReadCodeCandidate, type CodeCandidateSnapshot } from '@roundset/contracts';
import type { InterviewClient } from '../../lib/interview/interviewClient';
import { Notice, field, panel, primary, secondary } from './CandidateUi';

const labels: Record<CodeCandidateLanguage, string> = {
  JAVA: 'Java', JAVASCRIPT: 'JavaScript', TYPESCRIPT: 'TypeScript', PYTHON: 'Python', CPP: 'C++',
};
const AUTOSAVE_MS = 15_000;
type Draft = { source: string; language: CodeCandidateLanguage };
type Props = { client: InterviewClient; interviewId: string; binding: ReadCodeCandidate; active: boolean };
type State = { kind: 'loading' | 'error' | 'closed' } |
  { kind: 'ready' | 'saving' | 'uncertain'; saved: CodeCandidateSnapshot | null; draft: Draft };

function fromSaved(saved: CodeCandidateSnapshot | null): Draft {
  return { source: saved?.source ?? '', language: saved?.language ?? 'JAVA' };
}
function isDirty(state: Extract<State, { draft: Draft }>) {
  const initial = fromSaved(state.saved);
  return initial.source !== state.draft.source || initial.language !== state.draft.language;
}

/** Explicit review-only UI: no production route, Monaco dependency, execution,
 * provider integration or localStorage. Parent must supply an accepted active
 * question scope and unmount this component when authority is withdrawn. */
export function CodeWorkspaceCandidate(props: Props) {
  if (!props.active || !props.client.isCurrent()) return null;
  const { interviewId, binding } = props;
  return <Workspace key={JSON.stringify([interviewId, binding.questionId, binding.turnId, binding.expectedSequence])} {...props} />;
}

function Workspace({ client, interviewId, binding }: Props) {
  const { questionId, turnId, expectedSequence } = binding;
  const [state, setState] = useState<State>({ kind: 'loading' });
  const active = useRef<AbortController | null>(null);
  const scope = useRef<InterviewClient | null>(null);
  const [scopeClient, setScopeClient] = useState<InterviewClient | null>(null);
  const live = useCallback((controller: AbortController) =>
    active.current === controller && !controller.signal.aborted && scope.current === client && client.isCurrent(), [client]);
  const load = useCallback(async () => {
    if (active.current || scope.current !== client || !client.isCurrent()) return;
    const controller = new AbortController(); active.current = controller;
    setState({ kind: 'loading' });
    try {
      const saved = await client.readCode(interviewId, { questionId, turnId, expectedSequence }, controller.signal);
      if (live(controller)) setState({ kind: 'ready', saved, draft: fromSaved(saved) });
    } catch { if (live(controller)) setState({ kind: 'error' }); }
    finally { if (active.current === controller) active.current = null; }
  }, [client, interviewId, questionId, turnId, expectedSequence, live]);
  useEffect(() => {
    scope.current = client; setScopeClient(client);
    void load();
    const close = () => {
      active.current?.abort(); active.current = null;
      setState({ kind: 'closed' });
    };
    const hidden = () => { if (document.visibilityState === 'hidden') close(); };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', close);
    return () => {
      scope.current = null; active.current?.abort(); active.current = null;
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', close);
    };
  }, [client, load]);
  const save = useCallback(async () => {
    if (state.kind !== 'ready' || !isDirty(state) || active.current ||
        scope.current !== client || !client.isCurrent()) return;
    const request = { questionId, turnId, expectedSequence, expectedRevision: state.saved?.revision ?? 0, ...state.draft };
    const parsed = SaveCodeCandidateSchema.safeParse(request);
    if (!parsed.success || new TextEncoder().encode(JSON.stringify(request)).byteLength > L.maxRequestBytes) return;
    const controller = new AbortController(); active.current = controller;
    setState({ ...state, kind: 'saving' });
    try {
      const saved = await client.saveCode(interviewId, parsed.data, controller.signal);
      if (live(controller)) setState({ kind: 'ready', saved, draft: fromSaved(saved) });
    } catch {
      // A failed save is not proof of rollback. Retain the unsaved draft
      // in memory, stop autosave and require explicit server reconciliation.
      if (live(controller)) setState({ ...state, kind: 'uncertain' });
    } finally { if (active.current === controller) active.current = null; }
  }, [client, interviewId, questionId, turnId, expectedSequence, state, live]);
  const editable = state.kind === 'ready' && (state.saved?.revision ?? 0) < L.maxRevisionsPerTurn;
  const valid = state.kind === 'ready' && SaveCodeCandidateSchema.safeParse({ questionId, turnId,
    expectedSequence, expectedRevision: state.saved?.revision ?? 0, ...state.draft }).success &&
    new TextEncoder().encode(JSON.stringify({ questionId, turnId, expectedSequence,
      expectedRevision: state.saved?.revision ?? 0, ...state.draft })).byteLength <= L.maxRequestBytes;
  useEffect(() => {
    if (!editable || !valid || state.kind !== 'ready' || !isDirty(state) || scopeClient !== client) return;
    const timer = setTimeout(() => { void save(); }, AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [editable, valid, state, save, scopeClient, client]);
  if (scopeClient !== client || !client.isCurrent()) return null;
  return <section className={panel + ' space-y-3'} aria-label="Coding workspace candidate">
    <header><h2 className="font-semibold">Coding workspace</h2>
      <p className="text-xs text-slate-600">Isolated editor preview. Code is stored as text only; execution and AI analysis are disabled.</p></header>
    {state.kind === 'loading' && <Notice>Loading saved code…</Notice>}
    {state.kind === 'error' && <Notice error>Saved code could not be loaded. No new code was saved.</Notice>}
    {state.kind === 'closed' && <Notice>Workspace cleared from view. Reload saved code to continue.</Notice>}
    {(state.kind === 'error' || state.kind === 'closed') &&
      <button type="button" className={secondary} onClick={() => void load()}>Reload saved code</button>}
    {'draft' in state && <>
      <label className="block text-sm font-semibold">Language
        <select className={field} value={state.draft.language} disabled={!editable} onChange={e => {
          const value = CodeCandidateLanguageSchema.safeParse(e.target.value);
          if (state.kind === 'ready' && value.success) setState({ ...state, draft: { ...state.draft, language: value.data } });
        }}>{CodeCandidateLanguageSchema.options.map(value => <option key={value} value={value}>{labels[value]}</option>)}</select>
      </label>
      <label className="block text-sm font-semibold">Source code
        <textarea className={field + ' min-h-72 resize-y font-mono text-sm whitespace-pre'} spellCheck={false}
          autoCapitalize="off" autoCorrect="off" maxLength={L.maxCharacters} value={state.draft.source}
          disabled={!editable} onChange={e => { if (state.kind === 'ready') setState({ ...state,
            draft: { ...state.draft, source: e.target.value } }); }} />
      </label>
      <p className="text-xs text-slate-500">{state.draft.source.length} / {L.maxCharacters} characters · Saved revision {state.saved?.revision ?? 0}</p>
      {state.kind === 'ready' && isDirty(state) && <Notice>{valid ? 'Unsaved changes. Autosave runs after 15 seconds of inactivity.' : 'Source exceeds the permitted encoding or size limits.'}</Notice>}
      {state.kind === 'ready' && !isDirty(state) && <Notice>{state.saved ? 'Saved on server.' : 'No saved code yet.'}</Notice>}
      {state.kind === 'saving' && <Notice>Saving code…</Notice>}
      {state.kind === 'uncertain' && <Notice error>Save outcome is unconfirmed. Autosave stopped. Reloading will discard the local draft and restore the server version.</Notice>}
      {(state.saved?.revision ?? 0) >= L.maxRevisionsPerTurn && <Notice error>Snapshot revision limit reached.</Notice>}
      <button type="button" className={primary} disabled={!editable || !valid || !isDirty(state)} onClick={() => void save()}>Save code</button>
      {state.kind === 'uncertain' && <button type="button" className={secondary} onClick={() => void load()}>Reload server version (discard local draft)</button>}
    </>}
  </section>;
}
