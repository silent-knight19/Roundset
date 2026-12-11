import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { PLAN_CATALOG, type SandboxBillingTransaction, type SandboxPaidPlan } from '@roundset/contracts';
import { useAuth } from '../app/AuthContext';

interface EntitlementV2 {
  plan: string;
  periodKey: string;
  endAt: string | null;
  limit: number | null;
  reserved: number;
  consumed: number;
  available: number | null;
  premium: boolean;
}

export function PricingPage() {
  const { status, getAccessToken } = useAuth();
  const [entitlement, setEntitlement] = useState<EntitlementV2 | null>(null);
  const [history, setHistory] = useState<SandboxBillingTransaction[]>([]);
  const [busyPlan, setBusyPlan] = useState<string | null>(null);
  const [vipCode, setVipCode] = useState('');
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadAccountBilling = useCallback(async () => {
    const token = getAccessToken();
    if (status !== 'authenticated' || !token) return;
    try {
      const [entResp, histResp] = await Promise.all([
        fetch('/api/v1/entitlements/me/v2', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
        fetch('/api/v1/billing/history', { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
      ]);
      if (entResp.ok) {
        const j = (await entResp.json()) as { data?: EntitlementV2 };
        if (j.data) setEntitlement(j.data);
      }
      if (histResp.ok) {
        const j = (await histResp.json()) as { data?: { items?: SandboxBillingTransaction[] } };
        if (j.data?.items) setHistory(j.data.items);
      }
    } catch {
      // Ignore transient read errors
    }
  }, [status, getAccessToken]);

  useEffect(() => {
    void loadAccountBilling();
  }, [loadAccountBilling]);

  const handleCheckout = async (plan: SandboxPaidPlan, outcome: 'SUCCEEDED' | 'FAILED') => {
    const token = getAccessToken();
    if (!token) return;
    setBusyPlan(plan);
    setNotice(null);
    try {
      const resp = await fetch('/api/v1/billing/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': crypto.randomUUID(),
        },
        credentials: 'include',
        body: JSON.stringify({ plan, outcome }),
      });
      const body = (await resp.json()) as { data?: { activated?: boolean }; error?: { message?: string } };
      if (!resp.ok) throw new Error(body.error?.message ?? 'Sandbox checkout failed');
      setNotice({
        kind: outcome === 'SUCCEEDED' ? 'ok' : 'err',
        text:
          outcome === 'SUCCEEDED'
            ? `Sandbox ${plan} plan activated. Premium features and extended durations (10–60 min) are now unlocked.`
            : `Simulated payment failure recorded for ${plan}. No entitlement was activated.`,
      });
      await loadAccountBilling();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Checkout error' });
    } finally {
      setBusyPlan(null);
    }
  };

  const handleCancel = async () => {
    const token = getAccessToken();
    if (!token) return;
    setBusyPlan('CANCEL');
    setNotice(null);
    try {
      const resp = await fetch('/api/v1/billing/cancel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Idempotency-Key': crypto.randomUUID(),
        },
        credentials: 'include',
        body: JSON.stringify({ reason: 'User cancelled sandbox plan' }),
      });
      if (!resp.ok) throw new Error('Unable to cancel active plan');
      setNotice({ kind: 'ok', text: 'Sandbox subscription cancelled. Reverted to Free tier.' });
      await loadAccountBilling();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'Cancellation failed' });
    } finally {
      setBusyPlan(null);
    }
  };

  const handleRedeemVip = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = getAccessToken();
    if (!token || !vipCode.trim()) return;
    setBusyPlan('VIP');
    setNotice(null);
    try {
      const resp = await fetch('/api/v1/invites/redeem', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        credentials: 'include',
        body: JSON.stringify({ code: vipCode.trim() }),
      });
      const body = (await resp.json()) as { error?: { message?: string } };
      if (!resp.ok) throw new Error(body.error?.message ?? 'Invalid or expired VIP code');
      setVipCode('');
      setNotice({ kind: 'ok', text: 'VIP invitation redeemed! Unlimited interview count unlocked.' });
      await loadAccountBilling();
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : 'VIP redemption failed' });
    } finally {
      setBusyPlan(null);
    }
  };

  return (
    <main className="max-w-5xl mx-auto space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Plans &amp; Sandbox Billing</h1>
          <p className="mt-1 text-sm text-slate-600">
            Sandbox / Demo billing only — ₹0 charged. No real payment processor or card details are used.
          </p>
        </div>
        {entitlement && (
          <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-xs text-blue-900">
            <span className="font-semibold">Current Plan:</span> {entitlement.plan} ·{' '}
            {entitlement.available === null ? 'Unlimited credits' : `${entitlement.available} / ${entitlement.limit} remaining`}
          </div>
        )}
      </header>

      {notice && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${
            notice.kind === 'ok'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-rose-200 bg-rose-50 text-rose-900'
          }`}
        >
          {notice.text}
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {PLAN_CATALOG.map((plan) => {
          const isCurrent = entitlement?.plan === plan.code;
          const isPaid = plan.code === 'PAID_250' || plan.code === 'PAID_500' || plan.code === 'PAID_1000';
          return (
            <section
              key={plan.code}
              className={`rounded-xl border p-5 space-y-3 bg-white ${
                isCurrent ? 'border-blue-600 ring-1 ring-blue-600' : 'border-slate-200'
              }`}
              aria-labelledby={'plan-' + plan.code}
            >
              <div className="flex items-center justify-between">
                <h2 id={'plan-' + plan.code} className="font-semibold text-slate-900">
                  {plan.name}
                </h2>
                {isCurrent && (
                  <span className="text-xs font-semibold px-2 py-0.5 rounded bg-blue-100 text-blue-800">Active</span>
                )}
              </div>
              <p className="text-2xl font-bold">
                {plan.inviteOnly ? 'Invitation only' : '₹' + plan.monthlyPriceInr}
                <span className="text-sm font-normal text-slate-500">{!plan.inviteOnly && ' / month (sandbox)'}</span>
              </p>
              <p className="text-sm">
                {plan.creditsPerPeriod === null
                  ? 'No per-user interview count cap'
                  : plan.creditsPerPeriod + (plan.creditsPerPeriod === 1 ? ' interview per period' : ' interviews per period')}
              </p>
              <p className="text-sm">
                {plan.minDurationMinutes === plan.maxDurationMinutes
                  ? `${plan.minDurationMinutes} minutes`
                  : `${plan.minDurationMinutes}–${plan.maxDurationMinutes} minutes`}
              </p>
              <p className="text-sm text-slate-600">
                {plan.premium
                  ? 'Full reports, PDF export, coding workspace, personalization & AI coaching'
                  : 'Basic setup, voice, and overall score only'}
              </p>

              {status === 'authenticated' && isPaid && !isCurrent && (
                <div className="pt-2 flex flex-col gap-2">
                  <button
                    type="button"
                    disabled={busyPlan !== null}
                    onClick={() => void handleCheckout(plan.code as SandboxPaidPlan, 'SUCCEEDED')}
                    className="w-full py-2 px-3 rounded-lg bg-[#2563EB] hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    {busyPlan === plan.code ? 'Activating…' : 'Activate Sandbox Plan'}
                  </button>
                  <button
                    type="button"
                    disabled={busyPlan !== null}
                    onClick={() => void handleCheckout(plan.code as SandboxPaidPlan, 'FAILED')}
                    className="w-full py-1.5 px-3 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-medium disabled:opacity-50 cursor-pointer"
                  >
                    Simulate Payment Failure
                  </button>
                </div>
              )}
              {status === 'authenticated' && isPaid && isCurrent && (
                <button
                  type="button"
                  disabled={busyPlan !== null}
                  onClick={() => void handleCancel()}
                  className="w-full py-2 px-3 rounded-lg border border-rose-300 text-rose-700 hover:bg-rose-50 text-xs font-semibold disabled:opacity-50 cursor-pointer"
                >
                  Cancel Sandbox Plan
                </button>
              )}
            </section>
          );
        })}
      </div>

      {status === 'authenticated' && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
          <h2 className="text-base font-semibold text-slate-900">Redeem VIP Invitation</h2>
          <form onSubmit={(e) => void handleRedeemVip(e)} className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={vipCode}
              onChange={(e) => setVipCode(e.target.value)}
              placeholder="Enter email-bound VIP code (e.g. RS-...)"
              className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <button
              type="submit"
              disabled={busyPlan !== null || !vipCode.trim()}
              className="px-4 py-2 rounded-lg bg-slate-900 text-white text-sm font-semibold disabled:opacity-50 cursor-pointer"
            >
              Redeem VIP
            </button>
          </form>
        </section>
      )}

      {status === 'authenticated' && history.length > 0 && (
        <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3">
          <h2 className="text-base font-semibold text-slate-900">Sandbox Billing History</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Plan</th>
                  <th className="py-2 pr-3">Amount (Sandbox)</th>
                  <th className="py-2 pr-3">Status</th>
                </tr>
              </thead>
              <tbody>
                {history.map((tx) => (
                  <tr key={tx.transactionId} className="border-b border-slate-100">
                    <td className="py-2 pr-3">{new Date(tx.createdAt).toLocaleString()}</td>
                    <td className="py-2 pr-3 font-medium">{tx.plan}</td>
                    <td className="py-2 pr-3">₹{tx.amountInr}</td>
                    <td className="py-2 pr-3">{tx.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <Link to="/" className="inline-block text-sm font-medium text-blue-700">
        ← Back to Home
      </Link>
    </main>
  );
}
