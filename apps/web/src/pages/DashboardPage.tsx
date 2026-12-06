import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { FreeEntitlementData, InterviewHistoryItem } from '@roundset/contracts';
import { useAuth } from '../app/AuthContext';
import { useInterviewClient, useInterviewTask } from '../lib/interview/useInterviewClient';
import { Credit, HistoryRow, Notice, panel, primary, secondary } from '../components/interview/InterviewUi';

export function DashboardPage() {
  const auth = useAuth();
  return <Dashboard key={auth.user?.id + ':' + auth.session?.id} />;
}
function Dashboard() {
  const client = useInterviewClient();
  const { busy, error, run } = useInterviewTask();
  const [credit, setCredit] = useState<FreeEntitlementData | null>(null);
  const [items, setItems] = useState<InterviewHistoryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [pages, setPages] = useState(0);
  const load = () => run(async signal => {
    const [balance, page] = await Promise.all([client.entitlements(signal), client.list({}, signal)]);
    if (signal.aborted) return;
    setCredit(balance); setItems(page.items); setCursor(page.nextCursor); setLoaded(true); setPages(1);
  });
  useEffect(() => {
    void run(async signal => {
      const [balance, page] = await Promise.all([client.entitlements(signal), client.list({}, signal)]);
      if (signal.aborted) return;
      setCredit(balance); setItems(page.items); setCursor(page.nextCursor); setLoaded(true); setPages(1);
    });
  }, [client, run]);
  const more = () => run(async signal => {
    if (!cursor || pages >= 5) return;
    const page = await client.list({ cursor }, signal);
    if (signal.aborted) return;
    setItems(old => [...old, ...page.items.filter(item => !old.some(previous => previous.interviewId === item.interviewId))]);
    setCursor(page.nextCursor === cursor ? null : page.nextCursor); setPages(p => p + 1);
  });
  const active = items.find(item => ['PREFLIGHT', 'READY', 'ACTIVE', 'RECOVERING'].includes(item.status));
  return <div className="mx-auto max-w-5xl space-y-6">
    <header className="flex flex-wrap items-center justify-between gap-4"><div><p className="text-sm font-semibold uppercase tracking-wide text-blue-700">Your practice space</p><h1 className="mt-1 text-3xl font-bold">Candidate Dashboard</h1><p className="mt-2 text-slate-600">Prepare, practice and review your interviews.</p></div><Link className={primary} to="/interview">Start interview</Link></header>
    <Credit credit={credit}/>
    {active && <section className={panel}><h2 className="font-semibold">Recover an existing interview</h2><ul><HistoryRow item={active}/></ul></section>}
    <section className={panel + ' space-y-4'}><div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-xl font-semibold">Recent interviews</h2><button className={secondary} disabled={busy} onClick={() => void load()}>Refresh</button></div>
      {error && <Notice alert>{error}</Notice>}
      {busy && <Notice>Loading interview history…</Notice>}
      {!loaded && !busy && !error && <Notice>History not yet available.</Notice>}
      {loaded && !items.length && <Notice>No interviews yet. Start your first practice session.</Notice>}
      {items.length > 0 && <ul>{items.map(item => <HistoryRow key={item.interviewId} item={item}/>)}</ul>}
      {cursor && pages < 5 && <button className={secondary} disabled={busy} onClick={() => void more()}>Load more interviews</button>}
      {cursor && pages >= 5 && <p className="text-sm text-slate-600">Showing up to five pages. Refresh to view recent interviews again.</p>}
    </section>
    <Link to="/account/identities" className="text-sm font-semibold text-blue-700 underline">Manage sign-in methods</Link>
  </div>;
}
