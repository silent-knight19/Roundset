/** Presentation only. Render after a validated owner-scoped server projection
 * exists; never synthesize a server warning from browser observations. */
export interface IntegrityStatusProjection {
  yellow: number;
  red: number;
  status: 'MONITORING' | 'RECOVERY_REQUIRED' | 'TERMINATED' | 'UNAVAILABLE';
  recoveryDeadlineAt: string | null;
  cooldownUntil: string | null;
  serverNow: string;
}
function remaining(until: string | null, now: string) {
  if (!until) return null;
  const delta = Date.parse(until) - Date.parse(now);
  return Number.isFinite(delta) ? Math.max(0, Math.ceil(delta / 1000)) : null;
}
export function IntegrityStatusPanel({ snapshot }: { snapshot: IntegrityStatusProjection | null }) {
  if (!snapshot || snapshot.status === 'UNAVAILABLE') return <section aria-label="Interview integrity" className="rounded-lg border p-3">
    <p role="status">Integrity monitoring unavailable. No integrity verdict is displayed.</p>
  </section>;
  const recovery = remaining(snapshot.recoveryDeadlineAt, snapshot.serverNow);
  const cooldown = remaining(snapshot.cooldownUntil, snapshot.serverNow);
  return <section aria-label="Interview integrity" className="space-y-2 rounded-lg border p-3">
    <h2 className="font-semibold">Interview integrity</h2>
    <dl className="grid grid-cols-2 gap-2 text-sm">
      <div><dt>Yellow warnings</dt><dd>{snapshot.yellow} / 5</dd></div>
      <div><dt>Red warnings</dt><dd>{snapshot.red} / 2</dd></div>
    </dl>
    {snapshot.status === 'MONITORING' && <p role="status">Monitoring active.</p>}
    {snapshot.status === 'RECOVERY_REQUIRED' && <div role="alert">
      <p>Restore the required devices and await server confirmation.</p>
      {recovery !== null && <p>Recovery window at last server update: {recovery} seconds.</p>}
    </div>}
    {snapshot.status === 'TERMINATED' && <div role="alert">
      <p>Interview terminated by integrity policy. A normal completion score is not available.</p>
      {cooldown !== null && <p>Cooldown at last server update: {cooldown} seconds.</p>}
    </div>}
  </section>;
}
