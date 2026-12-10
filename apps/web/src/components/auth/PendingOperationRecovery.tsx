import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../../app/AuthContext';
import { operationReceiptsEnabled } from '../../lib/auth/authClient';

export function PendingOperationRecovery({ onResolved }: { onResolved: () => void }) {
  const auth = useAuth();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  if (!operationReceiptsEnabled()) return null;
  function run(cancel: boolean) {
    if (controller.current) return;
    const fence = auth.captureFence();
    if (!fence) return;
    const c = new AbortController();
    controller.current = c; setBusy(true);
    void auth.recoverIdentityOperation(fence, cancel, c.signal).then(result => {
      if (c.signal.aborted || !auth.isFenceCurrent(fence)) return;
      if (result.kind !== 'success') setMessage('No authoritative receipt confirmed. Changes remain blocked.');
      else if (result.data.state === 'RESERVED') setMessage('Operation is still reserved. Check again or cancel the reservation.');
      else {
        setMessage(result.data.state === 'COMMITTED' ? 'Server confirmed the operation committed. Account deletion may still be pending.' : 'Server confirmed cancellation. No operation committed.');
        onResolved();
      }
    }).catch(() => { if (!c.signal.aborted) setMessage('Recovery unavailable. Changes remain blocked.'); }).finally(() => {
      if (controller.current === c) controller.current = null;
      if (!c.signal.aborted) setBusy(false);
    });
  }
  return <section>
    {!auth.identityChangesAvailable() && <div className="flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={() => run(false)}>Check pending operation</button>
      <button type="button" disabled={busy} onClick={() => run(true)}>Cancel unresolved operation</button>
    </div>}
    {message && <p role="status">{message}</p>}
  </section>;
}
