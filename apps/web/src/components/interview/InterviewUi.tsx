import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { FreeEntitlementData, InterviewHistoryItem } from '@roundset/contracts';

export const panel = 'rounded-xl border border-slate-200 bg-white p-5 sm:p-7 shadow-xs';
export const primary = 'inline-flex items-center justify-center rounded-lg bg-blue-600 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50';
export const secondary = 'inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white px-4 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-not-allowed disabled:opacity-50';
export const field = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-3 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-60';
export function label(value: string) {
  return value.toLowerCase().split('_').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}
export function Notice({ children, alert = false }: { children: ReactNode; alert?: boolean }) {
  return <div role={alert ? 'alert' : 'status'} className={'rounded-lg border p-3 text-sm ' + (alert ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-slate-200 bg-slate-50 text-slate-700')}>{children}</div>;
}
export function Credit({ credit }: { credit: FreeEntitlementData | null }) {
  return <section className={panel} aria-label="Monthly entitlement">
    <p className="text-sm font-medium text-slate-600">Monthly interview credits</p>
    {credit ? <><p className="mt-2 text-3xl font-bold text-slate-900">{credit.available}<span className="text-base font-normal text-slate-500"> / {credit.limit} available</span></p>
      <p className="mt-2 text-sm text-slate-600">{credit.periodKey} · India Standard Time · {credit.reserved} reserved · {credit.consumed} used</p></> :
      <p className="mt-2 text-sm text-slate-600">Balance not yet available.</p>}
  </section>;
}
export function HistoryRow({ item }: { item: InterviewHistoryItem }) {
  return <li className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 py-4 last:border-0">
    <div><p className="font-semibold text-slate-900">{label(item.config.topic)}</p>
      <p className="text-sm text-slate-600">{label(item.config.role)} · {label(item.config.track)} · {label(item.config.difficulty)}</p>
      <p className="text-xs text-slate-500">{new Date(item.createdAt).toLocaleDateString()} · {label(item.status)}</p></div>
    <div className="flex items-center gap-3">{item.overallScore !== null && <span className="font-semibold text-slate-900">{item.overallScore.toFixed(1)}/10</span>}
      <Link className={secondary} to={'/interview/' + item.interviewId + (item.status === 'COMPLETED' ? '/result' : '')}>{item.status === 'COMPLETED' ? 'View result' : 'View interview'}</Link></div>
  </li>;
}
