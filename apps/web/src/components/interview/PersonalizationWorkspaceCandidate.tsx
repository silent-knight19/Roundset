import { useEffect, useRef, useState } from 'react';
import { InterviewRoleSchema, InterviewRoleTracks, PersonalizationSkillSchema, JdCandidateSchema,
  ResumeTextCandidateRequestSchema, JdCandidateRequestSchema, RepositoryCandidateRequestSchema,
  PERSONALIZATION_CANDIDATE_LIMITS as L,
  type InterviewRole, type InterviewTrack, type PersonalizationSkill, type JdCandidateData,
  type RepositoryCandidateData, type PersonalizedPlanCandidateData } from '@roundset/contracts';
import { PersonalizationAccessError, type InterviewClient } from '../../lib/interview/interviewClient';
import { Notice, field, panel, primary, secondary, readable } from './CandidateUi';
import { extractResumeCandidate } from '../../lib/interview/resumeExtractionCandidate';

type Props = { client: InterviewClient; active: boolean };
const labels: Record<PersonalizationSkill, string> = {
  REST_API: 'REST API', HTTP: 'HTTP', TYPESCRIPT: 'TypeScript', JAVASCRIPT: 'JavaScript',
  NODE_JS: 'Node.js', REACT: 'React', CONCURRENCY: 'Concurrency', REDIS: 'Redis',
  CACHING: 'Caching', TESTING: 'Testing', SQL: 'SQL', DATA_MODELING: 'Data modeling',
  DISTRIBUTED_SYSTEMS: 'Distributed systems',
};
const labelsFor = (skills: readonly PersonalizationSkill[]) => skills.map(s => labels[s]).join(', ') || 'None';

/** Isolated review UI, deliberately not mounted in the default interview route.
 * No localStorage, raw file upload, automatic configuration or provider egress. */
export function PersonalizationWorkspaceCandidate({ client, active }: Props) {
  if (!active || !client.isCurrent()) return null;
  return <Workspace client={client} />;
}
function Workspace({ client }: { client: InterviewClient }) {
  const [scope, setScope] = useState<InterviewClient | null>(null);
  const pending = useRef<AbortController | null>(null);
  const liveClient = useRef<InterviewClient | null>(null);
  const [resume, setResume] = useState('');
  const [jd, setJd] = useState('');
  const [owner, setOwner] = useState('');
  const [repository, setRepository] = useState('');
  const [role, setRole] = useState<InterviewRole>('backend_engineer');
  const [track, setTrack] = useState<InterviewTrack>('node_ts');
  const [skills, setSkills] = useState<PersonalizationSkill[]>([]);
  const [reviewed, setReviewed] = useState(false);
  const [proposal, setProposal] = useState<JdCandidateData | null>(null);
  const [repoResult, setRepoResult] = useState<RepositoryCandidateData | null>(null);
  const [approved, setApproved] = useState(false);
  const [plan, setPlan] = useState<PersonalizedPlanCandidateData | null>(null);
  const [busy, setBusy] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    liveClient.current = client;
    setScope(client);
    const clear = () => {
      pending.current?.abort(); pending.current = null;
      setResume(''); setJd(''); setOwner(''); setRepository('');
      setSkills([]); setReviewed(false); setProposal(null); setRepoResult(null);
      setApproved(false); setPlan(null); setBusy(false); setExtracting(false); setError('');
    };
    clear();
    const hidden = () => { if (document.visibilityState === 'hidden') clear(); };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', clear);
    return () => {
      liveClient.current = null; pending.current?.abort(); pending.current = null;
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', clear);
    };
  }, [client]);
  function invalidateProposal() { setProposal(null); setApproved(false); setPlan(null); }
  async function run<T>(work: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void) {
    if (pending.current || liveClient.current !== client || !client.isCurrent()) return;
    const controller = new AbortController(); pending.current = controller;
    setBusy(true); setError(''); setApproved(false); setPlan(null);
    const live = () => pending.current === controller && !controller.signal.aborted &&
      liveClient.current === client && client.isCurrent();
    try {
      const result = await work(controller.signal);
      if (live()) apply(result);
    } catch (e) {
      if (live()) {
        setProposal(null); setRepoResult(null); setSkills([]); setReviewed(false);
        setError(e instanceof PersonalizationAccessError
          ? e.kind === 'premium' ? 'Premium access is required.' : 'Current processing consent is required.'
          : 'Preview unavailable. No configuration was applied.');
      }
    } finally {
      if (pending.current === controller) { pending.current = null; setBusy(false); }
    }
  }
  const resumeValid = ResumeTextCandidateRequestSchema.safeParse({ extractedText: resume }).success;
  const jdInput = { role, track, jobDescription: jd, reviewedSkills: skills };
  const jdValid = JdCandidateRequestSchema.safeParse(jdInput).success;
  const repoValid = RepositoryCandidateRequestSchema.safeParse({ owner, repository }).success;
  const proposalValid = proposal !== null && JdCandidateSchema.safeParse(proposal).success;
  if (scope !== client || !client.isCurrent()) return null;
  return <section className={panel + ' space-y-5'} aria-label="Personalization preview">
    <header><h2 className="text-xl font-semibold">Interview personalization</h2>
      <p className="text-sm text-slate-600">Review-only preview. Select a supported text-based PDF or DOCX, or paste text. Review the extracted text before sending it for skill identification. Interview activation remains disabled.</p></header>
    {error && <Notice error>{error}</Notice>}
    {busy && <Notice>{extracting ? 'Extracting text locally…' : 'Checking authorized preview…'}</Notice>}
    {extracting && <button type="button" className={secondary} onClick={() => {
      pending.current?.abort(); pending.current = null; setExtracting(false); setBusy(false); setResume(''); setError('Extraction cancelled.');
    }}>Cancel extraction</button>}
    <fieldset disabled={busy} className="space-y-3">
      <legend className="font-semibold">Resume skills</legend>
      <label className="block text-sm">Resume document (PDF or DOCX, 2 MiB maximum)
        <input className={field} type="file" accept=".pdf,.docx" onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (!file || pending.current || !client.isCurrent()) return;
          setResume(''); setSkills([]); setReviewed(false); invalidateProposal(); setExtracting(true);
          void run(signal => extractResumeCandidate(file, signal), setResume).finally(() => {
            if (!pending.current && liveClient.current === client) setExtracting(false);
          });
        }} />
      </label>
      <p className="text-xs text-slate-600">Local text extraction only. Scans, password-protected PDFs, images/objects in DOCX and external relationships may be rejected. No raw file is uploaded.</p>
      <label className="block text-sm">Extracted resume text
        <textarea className={field + ' min-h-28'} maxLength={L.maxCharacters} value={resume}
          onChange={e => { setResume(e.target.value); setSkills([]); setReviewed(false); invalidateProposal(); }} />
      </label>
      <button type="button" className={primary} disabled={!resumeValid} onClick={() => {
        setSkills([]); setReviewed(false); invalidateProposal();
        void run(signal => client.resumePreview(resume, signal), value => { setSkills(value.detectedSkills); setResume(''); });
      }}>Detect skill mentions</button>
      <p className="text-xs text-slate-600">Mentions are not proof of expertise. Select only skills you can discuss.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {PersonalizationSkillSchema.options.map(skill => <label key={skill} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={skills.includes(skill)} onChange={e => {
            setSkills(old => e.target.checked ? [...old, skill] : old.filter(s => s !== skill));
            setReviewed(false); invalidateProposal();
          }} />{labels[skill]}
        </label>)}
      </div>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={reviewed} onChange={e => {
        setReviewed(e.target.checked); invalidateProposal();
      }} />I reviewed the selected skills.</label>
    </fieldset>
    <fieldset disabled={busy} className="space-y-3 border-t border-slate-200 pt-4">
      <legend className="font-semibold">Job description and topic weights</legend>
      <label className="block text-sm">Role<select className={field} value={role} onChange={e => {
        const parsed = InterviewRoleSchema.safeParse(e.target.value);
        if (parsed.success) { setRole(parsed.data); setTrack(InterviewRoleTracks[parsed.data][0]!); invalidateProposal(); }
      }}>{InterviewRoleSchema.options.map(r => <option key={r} value={r}>{readable(r)}</option>)}</select></label>
      <label className="block text-sm">Track<select className={field} value={track} onChange={e => {
        const next = InterviewRoleTracks[role].find(t => t === e.target.value);
        if (next) { setTrack(next); invalidateProposal(); }
      }}>{InterviewRoleTracks[role].map(t => <option key={t} value={t}>{readable(t)}</option>)}</select></label>
      <label className="block text-sm">Job description<textarea className={field + ' min-h-28'} maxLength={L.maxCharacters} value={jd}
        onChange={e => { setJd(e.target.value); invalidateProposal(); }} /></label>
      <button type="button" className={primary} disabled={!reviewed || !jdValid} onClick={() => {
        invalidateProposal();
        void run(signal => client.jdPreview(jdInput, signal), value => { setProposal(value); setJd(''); });
      }}>Suggest practice topics</button>
      {proposal && <>
        <p className="text-sm">Confirmed matches: {labelsFor(proposal.matchingSkills)}</p>
        <p className="text-sm">Unconfirmed mentions: {labelsFor(proposal.unconfirmedSkills)}</p>
        {proposal.topics.map(t => <label key={t.topic} className="block text-sm">{readable(t.topic)} weight
          <input className={field} type="number" min={1} max={100} step={1} value={t.weight}
            onChange={e => {
              const weight = Number(e.target.value);
              setApproved(false); setPlan(null);
              setProposal({ ...proposal, topics: proposal.topics.map(item => item.topic === t.topic ? { ...item, weight } : item) });
            }} /></label>)}
        <p role="status">Total weight: {proposal.topics.reduce((sum, t) => sum + t.weight, 0)}%</p>
        <button type="button" className={secondary} disabled={!proposalValid} onClick={() => setApproved(true)}>Confirm preview weights</button>
        {approved && <Notice>Weights reviewed. No interview has been created or changed.</Notice>}
        <button type="button" className={primary} disabled={!approved || !reviewed || !proposalValid} onClick={() => {
          if (!proposal || !approved || !reviewed) return;
          void run(signal => client.personalizedPlan({ role, track, topics: proposal.topics,
            reviewedSkills: skills, confirmed: true }, signal), setPlan);
        }}>Generate interview plan preview</button>
        {plan && <section aria-label="Personalized plan preview" className="space-y-2">
          <p className="font-semibold">15-minute practice plan preview</p>
          <p className="text-xs text-slate-600">Three planned main questions. Rounded allocation may omit low-weight topics. No question text, interview creation or credit use.</p>
          {plan.slots.map(s => <p key={s.ordinal} className="text-sm">Slot {s.ordinal}: {readable(s.topic)}</p>)}
        </section>}
      </>}
    </fieldset>
    <fieldset disabled={busy} className="space-y-3 border-t border-slate-200 pt-4">
      <legend className="font-semibold">Public repository preview</legend>
      <label className="block text-sm">GitHub owner<input className={field} value={owner} maxLength={39}
        onChange={e => { setOwner(e.target.value); setRepoResult(null); }} /></label>
      <label className="block text-sm">Repository name<input className={field} value={repository} maxLength={100}
        onChange={e => { setRepository(e.target.value); setRepoResult(null); }} /></label>
      <button type="button" className={primary} disabled={!repoValid} onClick={() => {
        setRepoResult(null); void run(signal => client.repositoryPreview({ owner, repository }, signal), setRepoResult);
      }}>Preview public repository</button>
      {repoResult && <div className="space-y-2 text-sm">
        <p>Commit: <code>{repoResult.commit}</code></p>
        <p>{repoResult.files.length} allowlisted files inspected. No code executed.</p>
        {repoResult.files.map(f => <p key={f.path}>{f.path}: {labelsFor(f.detectedSkills)}</p>)}
        <p>Skill mentions: {labelsFor(repoResult.detectedSkills)}</p>
        <button type="button" className={secondary} onClick={() => {
          setSkills(old => [...new Set([...old, ...repoResult.detectedSkills])]); setReviewed(false); invalidateProposal();
        }}>Add mentions for review</button>
      </div>}
    </fieldset>
  </section>;
}
