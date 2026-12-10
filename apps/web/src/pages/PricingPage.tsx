import { Link } from 'react-router-dom';
import { PLAN_CATALOG } from '@roundset/contracts';

export function PricingPage() {
  return (
    <main className="max-w-5xl mx-auto space-y-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Plans &amp; Pricing Catalog</h1>
        <p className="mt-2 text-sm text-slate-600">Approved plan specifications. Paid and VIP activation are not available yet. No real payments are enabled.</p>
      </header>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {PLAN_CATALOG.map(plan => (
          <section key={plan.code} className="rounded-xl border border-slate-200 bg-white p-5 space-y-3" aria-labelledby={'plan-' + plan.code}>
            <h2 id={'plan-' + plan.code} className="font-semibold text-slate-900">{plan.name}</h2>
            <p className="text-2xl font-bold">{plan.inviteOnly ? 'Invitation only' : '₹' + plan.monthlyPriceInr}<span className="text-sm font-normal text-slate-500">{!plan.inviteOnly && ' / month'}</span></p>
            <p className="text-sm">{plan.creditsPerPeriod === null ? 'No per-user interview count cap' : plan.creditsPerPeriod + (plan.creditsPerPeriod === 1 ? ' interview per period' : ' interviews per period')}</p>
            <p className="text-sm">{plan.minDurationMinutes === plan.maxDurationMinutes ? plan.minDurationMinutes + ' minutes' : plan.minDurationMinutes + '–' + plan.maxDurationMinutes + ' minutes (validation pending)'}</p>
            <p className="text-sm text-slate-600">{plan.period === 'INDIA_CALENDAR_MONTH' ? 'India calendar month' : plan.period === 'BILLING_PERIOD' ? 'Monthly billing period' : 'Active invitation entitlement'}</p>
            <p className="text-sm text-slate-600">{plan.premium ? 'Same premium feature specification as all paid plans' : 'Basic setup, voice, and overall score only'}</p>
            <p className="text-xs text-slate-500">{plan.code === 'FREE' ? 'Availability subject to processing and capacity gates' : 'Not available for activation'}</p>
          </section>
        ))}
      </div>
      <p className="text-sm text-slate-600">All plans remain subject to global infrastructure limits. Account privacy tools are never paywalled. No checkout or payment processing is enabled.</p>
      <Link to="/" className="text-sm font-medium text-blue-700 focus-visible:outline-2">← Back to Home</Link>
    </main>
  );
}
