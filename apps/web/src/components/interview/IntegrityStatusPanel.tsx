import { useEffect, useState } from 'react';
import type { IntegrityDecision, IntegrityRecoveryReason } from '@roundset/contracts';

/** Presentation only. Render after a validated owner-scoped server projection
 * exists; never synthesize a server warning from browser observations. */
export interface IntegrityStatusProjection {
  yellow: number;
  red: number;
  status: 'MONITORING' | 'RECOVERY_REQUIRED' | 'TERMINATED' | 'UNAVAILABLE';
  recoveryDeadlineAt: string | null;
  cooldownUntil: string | null;
  serverNow: string;
  recoveryReason?: IntegrityRecoveryReason | null;
  lastDecision?: IntegrityDecision | null;
}

function remaining(until: string | null, nowIso: string, elapsedMs: number) {
  if (!until) return null;
  const delta = Date.parse(until) - (Date.parse(nowIso) + elapsedMs);
  return Number.isFinite(delta) ? Math.max(0, Math.ceil(delta / 1000)) : null;
}

function recoveryGuidance(reason: IntegrityRecoveryReason | null | undefined) {
  switch (reason) {
    case 'FULLSCREEN_EXIT':
      return 'Return to fullscreen and keep this tab active, then await server confirmation.';
    case 'FACE_MISSING':
      return 'Keep your face clearly visible in the camera frame and await server confirmation.';
    case 'DEVICE_MISSING':
    default:
      return 'Restore the required devices and await server confirmation.';
  }
}

export function IntegrityStatusPanel({ snapshot }: { snapshot: IntegrityStatusProjection | null }) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    setElapsedMs(0);
    if (!snapshot || (!snapshot.recoveryDeadlineAt && !snapshot.cooldownUntil)) return;
    const started = performance.now();
    const timer = window.setInterval(() => {
      setElapsedMs(Math.max(0, performance.now() - started));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [snapshot?.serverNow, snapshot?.recoveryDeadlineAt, snapshot?.cooldownUntil]);

  if (!snapshot || snapshot.status === 'UNAVAILABLE') {
    return (
      <section aria-label="Interview integrity" className="rounded-lg border p-3">
        <p role="status">Integrity monitoring unavailable. No integrity verdict is displayed.</p>
      </section>
    );
  }

  const recovery = remaining(snapshot.recoveryDeadlineAt, snapshot.serverNow, elapsedMs);
  const cooldown = remaining(snapshot.cooldownUntil, snapshot.serverNow, elapsedMs);

  return (
    <section aria-label="Interview integrity" className="space-y-2 rounded-lg border p-3">
      <h2 className="font-semibold">Interview integrity</h2>
      <dl className="grid grid-cols-2 gap-2 text-sm">
        <div>
          <dt>Yellow warnings</dt>
          <dd>{snapshot.yellow} / 5</dd>
        </div>
        <div>
          <dt>Red warnings</dt>
          <dd>{snapshot.red} / 2</dd>
        </div>
      </dl>
      {snapshot.status === 'MONITORING' && (
        <p role="status">
          Monitoring active.
          {snapshot.lastDecision === 'YELLOW' && ' Yellow warning recorded.'}
          {snapshot.lastDecision === 'RED' && ' Red warning recorded.'}
        </p>
      )}
      {snapshot.status === 'RECOVERY_REQUIRED' && (
        <div role="alert" className="space-y-1 text-sm text-amber-900">
          <p>{recoveryGuidance(snapshot.recoveryReason)}</p>
          {recovery !== null && <p>Recovery window at last server update: {recovery} seconds.</p>}
        </div>
      )}
      {snapshot.status === 'TERMINATED' && (
        <div role="alert" className="space-y-1 text-sm text-red-900">
          <p>Interview terminated by integrity policy. A normal completion score is not available.</p>
          {cooldown !== null && <p>Cooldown at last server update: {cooldown} seconds.</p>}
        </div>
      )}
    </section>
  );
}
