import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../app/AuthContext';

interface AnalyticsOverview {
  totalInterviews: number;
  completedInterviews: number;
  cohorts: Array<{
    cohort: string;
    points: Array<{ interviewId: string; date: string; score: number; topics: string[] }>;
  }>;
  topicBreakdown: Array<{ topic: string; averageScore: number; sessions: number }>;
  weakAreas: Array<{ topic: string; averageScore: number; sessions: number }>;
}

interface MultiRoundSession {
  sessionId: string;
  role: string;
  level: string;
  track: string;
  status: 'IN_PROGRESS' | 'COMPLETED';
  overallScore: number | null;
  rounds: Array<{
    roundIndex: number;
    kind: 'TECHNICAL' | 'CODING' | 'BEHAVIORAL';
    durationMinutes: number;
    interviewId: string | null;
    status: 'PENDING' | 'ACTIVE' | 'COMPLETED';
    score: number | null;
  }>;
  createdAt: string;
}

export function AnalyticsPage() {
  const { getAccessToken } = useAuth();
  const [data, setData] = useState<AnalyticsOverview | null>(null);
  const [multiRounds, setMultiRounds] = useState<MultiRoundSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    const token = getAccessToken();
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [aResp, mResp] = await Promise.all([
        fetch('/api/v1/analytics/overview', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
        fetch('/api/v1/multi-round', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
      ]);
      if (aResp.ok) {
        const j = (await aResp.json()) as { data?: AnalyticsOverview };
        if (j.data) setData(j.data);
      }
      if (mResp.ok) {
        const j = (await mResp.json()) as { data?: { items?: MultiRoundSession[] } };
        if (j.data?.items) setMultiRounds(j.data.items);
      }
    } catch {
      setError('Unable to load analytics.');
    } finally {
      setLoading(false);
    }
  }, [getAccessToken]);

  useEffect(() => {
    void load();
  }, [load]);

  const startOnsite = async () => {
    const token = getAccessToken();
    if (!token) return;
    setCreating(true);
    setError(null);
    try {
      const resp = await fetch('/api/v1/multi-round', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        credentials: 'include',
        body: JSON.stringify({
          role: 'backend_engineer',
          level: 'mid',
          track: 'node_ts',
          rounds: [
            { kind: 'TECHNICAL', durationMinutes: 15 },
            { kind: 'CODING', durationMinutes: 20 },
            { kind: 'BEHAVIORAL', durationMinutes: 15 },
          ],
        }),
      });
      const body = (await resp.json()) as { error?: { message?: string } };
      if (!resp.ok) throw new Error(body.error?.message ?? 'Multi-round requires a Premium or VIP plan.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start multi-round onsite.');
    } finally {
      setCreating(false);
    }
  };

  return (
    <main className="max-w-5xl mx-auto space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Performance Analytics &amp; Multi-Round</h1>
          <p className="mt-1 text-sm text-slate-600">
            Comparable cohort trends from persisted interviews, weak-area detection, and multi-round mock onsite loops.
          </p>
        </div>
        <Link
          to="/coaching"
          className="px-4 py-2 rounded-lg bg-[#2563EB] text-white text-sm font-semibold self-start"
        >
          Open AI Coach &amp; Study Plan
        </Link>
      </header>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
          Loading persisted analytics…
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <p className="text-xs text-slate-500">Total Interviews</p>
              <p className="text-2xl font-bold text-slate-900">{data?.totalInterviews ?? 0}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <p className="text-xs text-slate-500">Completed &amp; Scored</p>
              <p className="text-2xl font-bold text-slate-900">{data?.completedInterviews ?? 0}</p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <p className="text-xs text-slate-500">Focus Areas (&lt; 7.5)</p>
              <p className="text-2xl font-bold text-slate-900">{data?.weakAreas.length ?? 0}</p>
            </div>
          </div>

          <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Topic Performance</h2>
            {data && data.topicBreakdown.length > 0 ? (
              <div className="space-y-2">
                {data.topicBreakdown.map((t) => (
                  <div key={t.topic} className="flex items-center gap-3 text-sm">
                    <span className="w-36 font-medium text-slate-700 capitalize">{t.topic.replace(/_/g, ' ')}</span>
                    <div className="flex-1 h-2.5 rounded-full bg-slate-100 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${t.averageScore >= 7.5 ? 'bg-emerald-600' : 'bg-amber-500'}`}
                        style={{ width: `${Math.min(100, t.averageScore * 10)}%` }}
                      />
                    </div>
                    <span className="w-20 text-right font-mono text-xs text-slate-700">
                      {t.averageScore.toFixed(1)}/10 ({t.sessions})
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-slate-500">Complete an interview to see topic-wise score progression.</p>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Cohort Progression</h2>
            {data && data.cohorts.length > 0 ? (
              <div className="space-y-4">
                {data.cohorts.map((c) => (
                  <div key={c.cohort} className="border-t border-slate-100 pt-3 first:border-t-0 first:pt-0">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{c.cohort}</h3>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {c.points.map((pt) => (
                        <Link
                          key={pt.interviewId}
                          to={`/interview/${pt.interviewId}/result`}
                          className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs hover:bg-slate-50"
                        >
                          <span className="font-semibold">{pt.score.toFixed(1)}/10</span> ·{' '}
                          <span className="text-slate-500">{new Date(pt.date).toLocaleDateString()}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-slate-500">No comparable completed sessions recorded yet.</p>
            )}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Multi-Round Mock Onsite (Premium)</h2>
                <p className="text-xs text-slate-500">
                  Run a structured 3-round loop (Technical + Coding + Behavioral) with consolidated scoring.
                </p>
              </div>
              <button
                type="button"
                disabled={creating}
                onClick={() => void startOnsite()}
                className="px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                {creating ? 'Creating…' : 'Start 3-Round Onsite'}
              </button>
            </div>
            {multiRounds.length > 0 ? (
              <div className="space-y-3">
                {multiRounds.map((mr) => (
                  <div key={mr.sessionId} className="rounded-lg border border-slate-200 p-4 space-y-2">
                    <div className="flex items-center justify-between text-sm">
                      <span className="font-semibold">
                        {mr.role.replace(/_/g, ' ')} ({mr.track})
                      </span>
                      <span className="text-xs font-medium px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                        {mr.status}
                        {mr.overallScore !== null ? ` · ${mr.overallScore.toFixed(1)}/10` : ''}
                      </span>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      {mr.rounds.map((r) => (
                        <div key={r.roundIndex} className="rounded border border-slate-100 bg-slate-50 p-2.5 text-xs">
                          <div className="font-semibold">
                            Round {r.roundIndex + 1}: {r.kind}
                          </div>
                          <div className="text-slate-500">
                            {r.durationMinutes} min · {r.status}
                            {r.score !== null ? ` (${r.score.toFixed(1)}/10)` : ''}
                          </div>
                          {r.status === 'ACTIVE' && !r.interviewId && (
                            <Link to="/interview" className="mt-1 inline-block text-blue-700 font-medium">
                              Launch round →
                            </Link>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-slate-500">No multi-round mock onsite sessions yet.</p>
            )}
          </section>
        </>
      )}
    </main>
  );
}
