import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../app/AuthContext';

interface StudyPlanItem {
  topic: string;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  currentScore: number | null;
  targetScore: number;
  completed: boolean;
  actionItems: string[];
}

interface RetryComparison {
  originalScore: number;
  revisedScore: number;
  improvements: string[];
  nextStep: string;
  source: string;
}

export function CoachingPage() {
  const { getAccessToken } = useAuth();
  const [items, setItems] = useState<StudyPlanItem[]>([]);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);

  const [questionText, setQuestionText] = useState(
    'How do you design an idempotent payment or interview-credit reservation endpoint?',
  );
  const [originalAnswer, setOriginalAnswer] = useState('');
  const [revisedAnswer, setRevisedAnswer] = useState('');
  const [comparison, setComparison] = useState<RetryComparison | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPlan = useCallback(async () => {
    const token = getAccessToken();
    if (!token) return;
    try {
      const resp = await fetch('/api/v1/coaching/plan', {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'include',
      });
      if (resp.ok) {
        const body = (await resp.json()) as { data?: { items?: StudyPlanItem[]; updatedAt?: string | null } };
        if (body.data) {
          setItems(body.data.items ?? []);
          setUpdatedAt(body.data.updatedAt ?? null);
        }
      }
    } catch {
      // Ignore
    }
  }, [getAccessToken]);

  useEffect(() => {
    void loadPlan();
  }, [loadPlan]);

  const generatePlan = async () => {
    const token = getAccessToken();
    if (!token) return;
    setGenerating(true);
    setError(null);
    try {
      const resp = await fetch('/api/v1/coaching/plan/generate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'include',
      });
      if (!resp.ok) throw new Error('Unable to generate study plan');
      const body = (await resp.json()) as { data?: { items?: StudyPlanItem[]; updatedAt?: string | null } };
      if (body.data) {
        setItems(body.data.items ?? []);
        setUpdatedAt(body.data.updatedAt ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Generation error');
    } finally {
      setGenerating(false);
    }
  };

  const toggleMilestone = async (topic: string, completed: boolean) => {
    const token = getAccessToken();
    if (!token) return;
    const resp = await fetch('/api/v1/coaching/plan/milestone', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      credentials: 'include',
      body: JSON.stringify({ topic, completed }),
    });
    if (resp.ok) {
      const body = (await resp.json()) as { data?: { items?: StudyPlanItem[]; updatedAt?: string | null } };
      if (body.data) setItems(body.data.items ?? []);
    }
  };

  const submitRetry = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = getAccessToken();
    if (!token) return;
    setRetrying(true);
    setError(null);
    try {
      const resp = await fetch('/api/v1/coaching/retry-answer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        credentials: 'include',
        body: JSON.stringify({ questionText, originalAnswer, revisedAnswer }),
      });
      if (!resp.ok) throw new Error('Unable to evaluate answer retry');
      const body = (await resp.json()) as { data?: RetryComparison };
      if (body.data) setComparison(body.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry evaluation failed');
    } finally {
      setRetrying(false);
    }
  };

  return (
    <main className="max-w-5xl mx-auto space-y-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">AI Coach &amp; Learning Plan</h1>
        <p className="mt-1 text-sm text-slate-600">
          Individualized study plan built from your interview history, plus answer retry with before/after comparison.
        </p>
      </header>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900">
          {error}
        </div>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Individualized Learning Plan</h2>
            {updatedAt && <p className="text-xs text-slate-500">Updated {new Date(updatedAt).toLocaleString()}</p>}
          </div>
          <button
            type="button"
            disabled={generating}
            onClick={() => void generatePlan()}
            className="px-4 py-2 rounded-lg bg-[#2563EB] text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            {generating ? 'Generating…' : items.length ? 'Refresh Plan from Results' : 'Generate Study Plan'}
          </button>
        </div>

        {items.length > 0 ? (
          <div className="space-y-3">
            {items.map((item) => (
              <div key={item.topic} className="rounded-lg border border-slate-200 p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 font-semibold text-sm text-slate-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={item.completed}
                      onChange={(e) => void toggleMilestone(item.topic, e.target.checked)}
                      className="rounded border-slate-300"
                    />
                    <span className={item.completed ? 'line-through text-slate-400 capitalize' : 'capitalize'}>
                      {item.topic.replace(/_/g, ' ')}
                    </span>
                  </label>
                  <span className="text-xs font-medium px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                    {item.priority} · {item.currentScore !== null ? `${item.currentScore.toFixed(1)} → ` : ''}Target{' '}
                    {item.targetScore}/10
                  </span>
                </div>
                <ul className="list-disc pl-5 text-xs text-slate-600 space-y-1">
                  {item.actionItems.map((act, i) => (
                    <li key={i}>{act}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-slate-500">Click "Generate Study Plan" to build milestones from your interview history.</p>
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
        <h2 className="text-base font-semibold text-slate-900">Answer Retry &amp; Before/After Comparison</h2>
        <form onSubmit={(e) => void submitRetry(e)} className="space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Question</label>
            <input
              type="text"
              value={questionText}
              onChange={(e) => setQuestionText(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Original Answer</label>
              <textarea
                rows={4}
                required
                value={originalAnswer}
                onChange={(e) => setOriginalAnswer(e.target.value)}
                placeholder="Paste your previous answer…"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">Revised Answer</label>
              <textarea
                rows={4}
                required
                value={revisedAnswer}
                onChange={(e) => setRevisedAnswer(e.target.value)}
                placeholder="Write an improved answer with concrete invariants and trade-offs…"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
          </div>
          <button
            type="submit"
            disabled={retrying}
            className="px-4 py-2 rounded-lg bg-slate-900 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer"
          >
            {retrying ? 'Comparing…' : 'Compare Before & After'}
          </button>
        </form>

        {comparison && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 space-y-2 text-sm text-emerald-950">
            <div className="font-semibold">
              Score Delta: {comparison.originalScore.toFixed(1)}/10 → {comparison.revisedScore.toFixed(1)}/10 (
              {comparison.source})
            </div>
            <ul className="list-disc pl-5 text-xs space-y-1">
              {comparison.improvements.map((imp, idx) => (
                <li key={idx}>{imp}</li>
              ))}
            </ul>
            <p className="text-xs font-medium">Next step: {comparison.nextStep}</p>
          </div>
        )}
      </section>
    </main>
  );
}
