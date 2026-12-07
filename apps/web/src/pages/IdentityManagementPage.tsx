import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { AuthProvider, GetMeResponse, ReauthResponseData } from '@roundset/contracts';
import { useAuth } from '../app/AuthContext';
import {
  completePasswordLink, getIdentityProfile, linkGoogleIdentity, requestReauthTicket, startPasswordLink,
} from '../lib/auth/authClient';
import { prepareGoogleProofClient, type GoogleProofClient } from '../lib/auth/firebaseProof';
import type { SessionFence } from '../lib/auth/sessionCoordinator';
import { identityError } from '../components/auth/GoogleAuthButton';
import { PendingOperationRecovery } from '../components/auth/PendingOperationRecovery';
import { validateNewPassword } from '../lib/validation';

type Flow = 'link-google' | 'link-password' | 'unlink-google' | 'unlink-password';
type Pending = { flow: 'link-google' | 'link-password'; ticket: ReauthResponseData; fence: SessionFence; expiry: number };
const labels: Record<Flow, string> = {
  'link-google': 'Link Google', 'link-password': 'Link password',
  'unlink-google': 'Remove Google', 'unlink-password': 'Remove password',
};
const button = 'rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-600';
const field = 'block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm mt-1';
const providerLabel = (provider: AuthProvider) => provider === 'PASSWORD' ? 'Email and password' : 'Google';

export function IdentityManagementPage() {
  const auth = useAuth();
  const navigate = useNavigate();
  const { user, session, captureFence, isFenceCurrent, getAccessToken } = auth;
  const [profile, setProfile] = useState<GetMeResponse['data'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [client, setClient] = useState<GoogleProofClient | null>(null);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [stage, setStage] = useState<'proof' | 'complete'>('proof');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [code, setCode] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [expiry, setExpiry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef<Pending | null>(null);
  const operation = useRef<AbortController | null>(null);
  const mounted = useRef(false);

  const resetFlow = useCallback(() => {
    pending.current = null; setFlow(null); setStage('proof');
    setPassword(''); setNewPassword(''); setConfirmPassword(''); setCode('');
    setConfirmed(false); setExpiry(0);
  }, []);

  const readProfile = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    const fence = captureFence();
    const token = getAccessToken();
    if (!fence || !token || !user) {
      setProfile(null); setLoading(false); setMessage('An active session is required. Sign in again.'); return;
    }
    const result = await getIdentityProfile(token, { signal });
    if (signal.aborted || !mounted.current) return;
    if (!isFenceCurrent(fence)) {
      setProfile(null); setLoading(false); setMessage('Session changed. Sign in again.'); return;
    }
    if (result.kind !== 'success' || result.data.id !== user.id ||
        !result.data.emailVerified || result.data.accountStatus !== 'ACTIVE' ||
        result.data.linkedProviders.length < 1 || result.data.linkedProviders.length > 2 ||
        new Set(result.data.linkedProviders).size !== result.data.linkedProviders.length) {
      setProfile(null); setMessage('Current linked sign-in methods could not be verified. No changes are available.');
    } else setProfile(result.data);
    setLoading(false);
  }, [captureFence, getAccessToken, isFenceCurrent, user]);

  useEffect(() => {
    mounted.current = true;
    resetFlow(); setProfile(null); setBusy(false);
    const controller = new AbortController();
    void prepareGoogleProofClient().then(value => { if (!controller.signal.aborted) setClient(value); });
    void readProfile(controller.signal);
    return () => {
      mounted.current = false; controller.abort(); operation.current?.abort();
      operation.current = null; pending.current = null;
    };
  }, [readProfile, resetFlow, session?.id]);

  useEffect(() => {
    if (!expiry) return;
    const timer = setTimeout(() => {
      resetFlow(); setMessage('Your verification expired. Start again with fresh authentication.');
    }, Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [expiry, resetFlow]);

  const selectFlow = (next: Flow) => {
    resetFlow(); setMessage(''); setFlow(next);
  };
  const startOperation = (fence?: SessionFence) => {
    const selectedFence = fence ?? captureFence();
    const token = getAccessToken();
    if (operation.current || !auth.crossTabSupported || !selectedFence || !token ||
      !isFenceCurrent(selectedFence)) {
      setMessage('An active coordinated session is required. Sign in again.'); return null;
    }
    const controller = new AbortController();
    operation.current = controller; setBusy(true); setMessage('');
    return { controller, fence: selectedFence, token };
  };
  const live = (op: NonNullable<ReturnType<typeof startOperation>>) =>
    mounted.current && !op.controller.signal.aborted && operation.current === op.controller && isFenceCurrent(op.fence);
  const finish = (op: NonNullable<ReturnType<typeof startOperation>>) => {
    if (operation.current === op.controller) {
      operation.current = null;
      if (mounted.current) setBusy(false);
    }
  };
  const fail = async (op: NonNullable<ReturnType<typeof startOperation>>, text: string) => {
    if (!live(op)) return;
    resetFlow(); setProfile(null); setMessage(text);
    // This read is informational; persistent mutation gates are never cleared here.
    await readProfile(op.controller.signal);
  };

  const prove = async () => {
    if (!flow || !profile || loading || busy || (flow.startsWith('unlink') && !confirmed)) return;
    if (!auth.identityChangesAvailable()) { resetFlow(); setMessage('An earlier identity operation is unresolved. Changes are blocked pending authoritative recovery.'); return; }
    const googleMethod = flow === 'link-password' || flow === 'unlink-password';
    if (googleMethod ? !client : !password) return;
    const op = startOperation();
    if (!op) return;
    const action = flow === 'link-google' ? 'LINK_GOOGLE' : flow === 'link-password' ? 'LINK_PASSWORD' : 'UNLINK_IDENTITY';
    const target = flow === 'unlink-google' ? 'FIREBASE_GOOGLE' : flow === 'unlink-password' ? 'PASSWORD' : undefined;
    try {
      let proofInput;
      if (googleMethod) {
        if (!client) return;
        // The first network action on a click is the popup, not an awaited
        // fetch, preserving the user gesture required by browser popup policy.
        const proof = await client.proof(true);
        if (!live(op)) return;
        if (proof.kind !== 'success') { setMessage('Google proof was cancelled, blocked or unavailable.'); return; }
        proofInput = { method: 'FIREBASE_GOOGLE' as const, firebaseIdToken: proof.token };
      } else {
        proofInput = { method: 'PASSWORD' as const, password };
        setPassword('');
      }
      const ticket = await requestReauthTicket(op.token, {
        action, ...(target ? { target } : {}), ...proofInput,
      }, { signal: op.controller.signal });
      if (!live(op)) return;
      if (ticket.kind !== 'success') { await fail(op, identityError(ticket)); return; }
      const deadline = Date.parse(ticket.data.expiresAt);
      if (Date.now() >= deadline) { await fail(op, 'Recent authentication expired.'); return; }
      if (target) {
        // The backend enforces the remaining-factor rule and atomically
        // invalidates every session; the coordinator serializes cookie clearing.
        const result = await auth.unlink(op.fence, target, { reauthTicket: ticket.data.reauthTicket }, op.controller.signal);
        if (result.kind === 'success') {
          if (mounted.current && !op.controller.signal.aborted) navigate('/login', { replace: true });
          return;
        }
        if (live(op)) await fail(op, identityError(result));
        return;
      }
      if (flow !== 'link-google' && flow !== 'link-password') return;
      let earliest = deadline;
      if (flow === 'link-password') {
        const issuedBefore = Date.now();
        const started = await auth.mutateIdentity(op.fence, () => startPasswordLink(op.token, { reauthTicket: ticket.data.reauthTicket }, { signal: op.controller.signal }), op.controller.signal);
        if (!live(op)) return;
        if (started.kind === 'uncertain') { resetFlow(); setProfile(null); setMessage('Verification outcome is unresolved. Identity changes are blocked pending authoritative recovery.'); return; }
        if (started.kind !== 'success') { await fail(op, identityError(started)); return; }
        // Server does not disclose a challenge expiry in the 202 DTO. The
        // pre-request timestamp is a conservative client bound, not authority.
        earliest = Math.min(deadline, issuedBefore + 300000);
      }
      if (Date.now() >= earliest) { await fail(op, 'Verification expired. Start again.'); return; }
      pending.current = { flow, ticket: ticket.data, fence: op.fence, expiry: earliest };
      setExpiry(earliest); setStage('complete');
      setMessage(flow === 'link-password'
        ? 'If eligible, a verification code may be sent to your verified account email. Inbox delivery is not confirmed.'
        : 'Password verified. Continue with a fresh Google popup for the same verified email.');
    } finally { finish(op); }
  };

  const complete = async () => {
    const saved = pending.current;
    if (!auth.identityChangesAvailable()) { resetFlow(); setMessage('An earlier identity operation is unresolved. Changes are blocked pending authoritative recovery.'); return; }
    if (!saved || Date.now() >= saved.expiry || !isFenceCurrent(saved.fence)) {
      resetFlow(); setMessage('Verification expired or your session changed. Start again.'); return;
    }
    if (saved.flow === 'link-password') {
      const invalid = validateNewPassword(newPassword);
      if (invalid || newPassword !== confirmPassword || !/^\d{6}$/.test(code)) {
        setMessage(invalid ?? (newPassword !== confirmPassword ? 'Passwords do not match.' : 'Enter the six-digit verification code.'));
        return;
      }
    } else if (!client) return;
    const op = startOperation(saved.fence);
    if (!op) return;
    try {
      let result;
      if (saved.flow === 'link-google') {
        if (!client) return;
        const proof = await client.proof(true);
        if (!live(op)) return;
        if (proof.kind !== 'success') { setMessage('Google proof was cancelled, blocked or unavailable.'); return; }
        if (Date.now() >= saved.expiry || pending.current !== saved) { await fail(op, 'Verification expired. Start again.'); return; }
        result = await auth.mutateIdentity(op.fence, operationId => linkGoogleIdentity(op.token, {
          firebaseIdToken: proof.token, reauthTicket: saved.ticket.reauthTicket,
        }, { signal: op.controller.signal, operationId }), op.controller.signal, { action: 'LINK_GOOGLE' });
      } else {
        const input = { newPassword, emailCode: code, reauthTicket: saved.ticket.reauthTicket };
        setNewPassword(''); setConfirmPassword(''); setCode('');
        result = await auth.mutateIdentity(op.fence, operationId => completePasswordLink(op.token, input, { signal: op.controller.signal, operationId }), op.controller.signal, { action: 'LINK_PASSWORD_COMPLETE' });
      }
      if (!live(op)) return;
      if (result.kind === 'uncertain') {
        resetFlow(); setProfile(null); setMessage('Identity change outcome is unresolved. Changes are blocked pending authoritative recovery.');
      } else if (result.kind === 'success') {
        resetFlow(); setProfile(null); setMessage('Identity linked successfully.');
        await readProfile(op.controller.signal);
      } else if (result.kind === 'rejected' && result.code === 'OTP_INVALID' && saved.flow === 'link-password' &&
          Date.now() < saved.expiry && pending.current === saved) {
        setMessage(identityError(result));
      } else await fail(op, identityError(result));
    } finally { finish(op); }
  };

  const changesAvailable = auth.identityChangesAvailable();
  const linked = profile?.linkedProviders ?? [];
  const hasGoogle = linked.includes('FIREBASE_GOOGLE');
  const hasPassword = linked.includes('PASSWORD');
  const googleMethod = flow === 'link-password' || flow === 'unlink-password';
  return <div className="max-w-xl mx-auto space-y-4 rounded-xl bg-white border border-slate-200 p-6">
    <h1 className="text-xl font-semibold">Manage sign-in methods</h1>
    <PendingOperationRecovery onResolved={() => { resetFlow(); const op = startOperation(); if (op) void readProfile(op.controller.signal).finally(() => finish(op)); }} />
    <p className="text-sm text-slate-600">Link an additional sign-in method using fresh proof. Accounts with matching email addresses are never merged automatically.</p>
    {loading && <p role="status">Checking linked identities…</p>}
    {profile && <div className="space-y-2">
      <p className="text-sm">Verified account email: {profile.email}</p>
      <ul className="space-y-1 text-sm">{linked.map(provider => <li key={provider}>{providerLabel(provider)} — linked</li>)}</ul>
      {linked.length === 1 && <p className="text-xs text-slate-500">Your only sign-in method cannot be removed.</p>}
      {!changesAvailable && <p role="status">Identity changes are unavailable while secure coordination or a prior operation remains unresolved.</p>}
      {!auth.crossTabSupported && <p className="text-sm">Secure browser session coordination is required to make changes.</p>}
      {!client && <p className="text-sm text-slate-600">Google authentication is not ready or configured.</p>}
      <div className="flex flex-wrap gap-2">
        {!hasGoogle && hasPassword && <button className={button} type="button" disabled={busy || !client || !changesAvailable} onClick={() => selectFlow('link-google')}>Link Google</button>}
        {hasGoogle && !hasPassword && <button className={button} type="button" disabled={busy || !client || !changesAvailable} onClick={() => selectFlow('link-password')}>Link password</button>}
        {hasGoogle && hasPassword && <>
          <button className={button} type="button" disabled={busy || !changesAvailable} onClick={() => selectFlow('unlink-google')}>Remove Google</button>
          <button className={button} type="button" disabled={busy || !client || !changesAvailable} onClick={() => selectFlow('unlink-password')}>Remove password</button>
        </>}
      </div>
    </div>}
    {flow && profile && <section className="border border-slate-200 rounded-lg p-4 space-y-3" aria-label={labels[flow]}>
      <h2 className="font-semibold text-sm">{labels[flow]}</h2>
      {stage === 'proof' && <>
        {flow.startsWith('unlink') && <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} />
          I understand this removes the selected sign-in method and signs out all Roundset sessions.
        </label>}
        {!googleMethod && <label className="text-sm">Current password
          <input className={field} type="password" autoComplete="current-password" value={password} disabled={busy}
            onChange={e => setPassword(e.target.value)} />
        </label>}
        <button type="button" className={button} disabled={busy || (googleMethod ? !client : !password) || (flow.startsWith('unlink') && !confirmed)}
          onClick={() => void prove()}>{flow === 'link-password' ? 'Verify Google and request code' :
            flow.startsWith('unlink') ? 'Verify remaining method and remove' : 'Verify current password'}</button>
      </>}
      {stage === 'complete' && <>
        <p className="text-xs">Complete before {new Date(expiry).toLocaleTimeString()}. Server expiry remains authoritative.</p>
        {flow === 'link-password' && <>
          <label className="text-sm">Email verification code<input className={field} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            value={code} disabled={busy} onChange={e => setCode(e.target.value)} /></label>
          <label className="text-sm">New password<input className={field} type="password" autoComplete="new-password"
            value={newPassword} disabled={busy} onChange={e => setNewPassword(e.target.value)} /></label>
          <label className="text-sm">Confirm new password<input className={field} type="password" autoComplete="new-password"
            value={confirmPassword} disabled={busy} onChange={e => setConfirmPassword(e.target.value)} /></label>
        </>}
        <button type="button" className={button} disabled={busy || (flow === 'link-google' && !client)} onClick={() => void complete()}>
          {flow === 'link-google' ? 'Choose Google account and link' : 'Verify code and link password'}</button>
      </>}
      <button type="button" className="text-sm underline" disabled={busy} onClick={() => { resetFlow(); setMessage('Change cancelled.'); }}>Cancel</button>
    </section>}
    {busy && <p role="status" className="text-sm">Verifying…</p>}
    {message && <p role="status" className="text-sm text-slate-700">{message}</p>}
    {!loading && !profile && <button type="button" className={button} disabled={busy} onClick={() => {
      const op = startOperation();
      if (op) void readProfile(op.controller.signal).finally(() => finish(op));
    }}>Check current linked methods</button>}
    <Link to="/dashboard" className="block text-sm text-blue-700 underline">Back to dashboard</Link>
  </div>;
}
