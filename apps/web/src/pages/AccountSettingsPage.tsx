import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { AuthMetaResponseData, UserIdentityProfile, SessionListItem, ReauthRequest, AuthProvider } from '@roundset/contracts';
import { useAuth } from '../app/AuthContext';
import { acceptAccountConsent, changeAccountPassword, exportAccountData, downloadPagedAccountData, pagedExportEnabled, getAuthMeta, getIdentityProfile, listAccountSessions,
  patchAccountProfile, requestAccountDeletion, requestReauthTicket, revokeAccountSession,
  startPhoneVerification, verifyPhoneCode,
  type IdentityMutationResult } from '../lib/auth/authClient';
import { approvedConsentText } from '../lib/auth/consentPolicy';
import { prepareGoogleProofClient, type GoogleProofClient } from '../lib/auth/firebaseProof';
import { identityError } from '../components/auth/GoogleAuthButton';
import { PendingOperationRecovery } from '../components/auth/PendingOperationRecovery';
import { validateNewPassword } from '../lib/validation';

const panel = 'rounded-xl border border-slate-200 bg-white p-5 space-y-3';
const button = 'rounded-md border border-slate-300 px-3 py-2 text-sm font-semibold disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-600';
const field = 'block w-full rounded-md border border-slate-300 p-2 focus-visible:ring-2 focus-visible:ring-blue-600';
type Action = { kind: 'revoke'; sessionId: string } | { kind: 'delete' } | { kind: 'change-password' };
function errorMessage(result: IdentityMutationResult<unknown>): string {
  if (result.kind === 'rejected' && result.status === 503) return 'This account service is unavailable. No completion was confirmed.';
  return identityError(result);
}

export function AccountSettingsPage() {
  const auth = useAuth();
  return auth.user && auth.session ? <AccountSettings key={auth.user.id + ':' + auth.session.id} userId={auth.user.id} sessionId={auth.session.id} /> : null;
}

function AccountSettings({ userId, sessionId }: { userId: string; sessionId: string }) {
  const auth = useAuth();
  const navigate = useNavigate();
  const { captureFence, isFenceCurrent, getAccessToken } = auth;
  const [profile, setProfile] = useState<UserIdentityProfile | null>(null);
  const [sessions, setSessions] = useState<SessionListItem[] | null>(null);
  const [policy, setPolicy] = useState<AuthMetaResponseData | null>(null);
  const [google, setGoogle] = useState<GoogleProofClient | null>(null);
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState('');
  const [reducedMotion, setReducedMotion] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [consentTime, setConsentTime] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [method, setMethod] = useState<AuthProvider>('PASSWORD');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [phoneCode, setPhoneCode] = useState('');
  const [phoneStarted, setPhoneStarted] = useState(false);
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const operation = useRef<AbortController | null>(null);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    const controller = new AbortController();
    const fence = captureFence();
    const token = getAccessToken();
    setLoading(true); setProfile(null); setSessions(null); setPolicy(null); setAccepted(false); setConsentTime(''); setAction(null); setPassword(''); setNewPassword(''); setConfirmPassword(''); setConfirmation(''); setPhoneNumber(''); setPhoneCode(''); setPhoneStarted(false);
    void prepareGoogleProofClient().then(client => { if (!controller.signal.aborted) setGoogle(client); });
    if (fence && token) {
      void Promise.all([getIdentityProfile(token, { signal: controller.signal }), listAccountSessions(token, { signal: controller.signal }), getAuthMeta({ signal: controller.signal })]).then(([p, s, m]) => {
        if (controller.signal.aborted) return;
        if (!isFenceCurrent(fence)) { setLoading(false); setNotice('Session changed. Refresh account information.'); return; }
        if (p.kind === 'success' && p.data.id === userId && p.data.accountStatus === 'ACTIVE' && p.data.emailVerified && p.data.linkedProviders.length > 0 && new Set(p.data.linkedProviders).size === p.data.linkedProviders.length) {
          setProfile(p.data); setName(p.data.displayName); setTimezone(p.data.preferences.timezone ?? ''); setReducedMotion(p.data.preferences.reducedMotion ?? false);
        } else setNotice('Account ownership or availability could not be verified.');
        if (s.kind === 'success' && s.data.sessions.filter(item => item.isCurrent && item.id === sessionId).length === 1 &&
            s.data.sessions.every(item => item.isCurrent === (item.id === sessionId)) && new Set(s.data.sessions.map(item => item.id)).size === s.data.sessions.length) setSessions(s.data.sessions);
        if (m.kind === 'success') setPolicy(m.data);
        setLoading(false);
      }).catch(() => { if (!controller.signal.aborted && isFenceCurrent(fence)) { setNotice('Account services unavailable.'); setLoading(false); } });
    } else setLoading(false);
    return () => { active.current = false; controller.abort(); operation.current?.abort(); };
  }, [captureFence, getAccessToken, isFenceCurrent, userId, sessionId, revision]);

  const policyText = policy ? approvedConsentText(policy.activePolicyId, policy.activeConsentVersion) : null;
  const writable = !loading && !busy && !!profile && auth.identityChangesAvailable();
  function run(task: (token: string, signal: AbortSignal, fence: NonNullable<ReturnType<typeof captureFence>>) => Promise<void>, requiresWrite = true) {
    if (operation.current || !profile || loading || (requiresWrite && !auth.identityChangesAvailable())) return;
    const fence = captureFence(); const token = getAccessToken();
    if (!fence || !token) return;
    const controller = new AbortController();
    operation.current = controller; setBusy(true); setNotice('');
    void task(token, controller.signal, fence).catch(() => {
      if (active.current && !controller.signal.aborted && isFenceCurrent(fence)) setNotice('Account operation unavailable. No completion was confirmed.');
    }).finally(() => {
      if (operation.current === controller) operation.current = null;
      if (active.current && !controller.signal.aborted) setBusy(false);
    });
  }
  function show(result: IdentityMutationResult<unknown>, success: string, signal: AbortSignal, fence: NonNullable<ReturnType<typeof captureFence>>) {
    if (signal.aborted || !active.current || !isFenceCurrent(fence)) return false;
    setNotice(result.kind === 'success' ? success : errorMessage(result));
    return result.kind === 'success';
  }
  function selectAction(next: Action) {
    setAction(next); setPassword(''); setNewPassword(''); setConfirmPassword(''); setConfirmation('');
    setMethod(profile?.linkedProviders.includes('PASSWORD') ? 'PASSWORD' : 'FIREBASE_GOOGLE');
  }
  function performAction() {
    if (!action || (action.kind === 'delete' && confirmation !== 'DELETE MY ACCOUNT')) return;
    const selected = action;
    if (selected.kind === 'change-password') {
      if (!profile?.linkedProviders.includes('PASSWORD') || method !== 'PASSWORD' || !password) return;
      const invalid = validateNewPassword(newPassword);
      if (invalid || newPassword !== confirmPassword) { setNotice(invalid ?? 'Passwords do not match.'); return; }
    }
    const secret = password; const replacement = selected.kind === 'change-password' ? newPassword : '';
    setPassword(''); setNewPassword(''); setConfirmPassword('');
    run(async (token, signal, fence) => {
      const self = selected.kind === 'revoke' && selected.sessionId === sessionId;
      let ticket: string | undefined;
      if (!self) {
        let proof: ReauthRequest;
        const fields = selected.kind === 'delete' ? { action: 'DELETE_ACCOUNT' as const } :
          selected.kind === 'change-password' ? { action: 'CHANGE_PASSWORD' as const } : { action: 'REVOKE_OTHER_SESSION' as const, target: selected.sessionId };
        if (method === 'PASSWORD') proof = { ...fields, method: 'PASSWORD', password: secret };
        else {
          const fresh = await google?.proof(true);
          if (signal.aborted || !isFenceCurrent(fence)) return;
          if (fresh?.kind !== 'success') { setNotice('Google reauthentication was not completed.'); return; }
          proof = { ...fields, method: 'FIREBASE_GOOGLE', firebaseIdToken: fresh.token };
        }
        const result = await requestReauthTicket(token, proof, { signal });
        if (!show(result, 'Recent authentication verified.', signal, fence) || result.kind !== 'success') return;
        if (Date.parse(result.data.expiresAt) <= Date.now()) { setNotice('Recent authentication expired.'); return; }
        ticket = result.data.reauthTicket;
      }
      if (signal.aborted || !isFenceCurrent(fence)) return;
      if (selected.kind === 'change-password' && ticket) {
        const result = await auth.terminateAccountMutation(fence, 'change-password', (bearer, operationId) => changeAccountPassword(bearer, { reauthTicket: ticket!, newPassword: replacement }, { signal, operationId }), signal, { action: 'CHANGE_PASSWORD' });
        if (result.kind === 'success' && active.current && !signal.aborted) navigate('/login', { replace: true });
        else show(result, '', signal, fence);
      } else if (selected.kind === 'delete' && ticket) {
        const result = await auth.terminateAccountMutation(fence, 'delete', (bearer, operationId) => requestAccountDeletion(bearer, { reauthTicket: ticket!, confirmation: 'DELETE MY ACCOUNT' }, { signal, operationId }), signal, { action: 'DELETE_ACCOUNT' });
        if (result.kind === 'success' && active.current && !signal.aborted) navigate('/login', { replace: true });
        else show(result, '', signal, fence);
      } else if (self) {
        const result = await auth.terminateAccountMutation(fence, 'revoke', (bearer, operationId) => revokeAccountSession(bearer, sessionId, {}, { signal, operationId }), signal, { action: 'REVOKE_SESSION', target: sessionId });
        if (result.kind === 'success' && active.current && !signal.aborted) navigate('/login', { replace: true });
        else show(result, '', signal, fence);
      } else if (selected.kind === 'revoke' && ticket) {
        const result = await auth.mutateIdentity(fence, operationId => revokeAccountSession(token, selected.sessionId, { reauthTicket: ticket }, { signal, operationId }), signal, { action: 'REVOKE_SESSION', target: selected.sessionId });
        if (show(result, 'Device session revoked.', signal, fence)) {
          setSessions(previous => previous?.filter(item => item.id !== selected.sessionId) ?? null);
        }
      }
      if (active.current && !signal.aborted && isFenceCurrent(fence)) { setAction(null); setConfirmation(''); }
    });
  }

  return <main className="max-w-3xl mx-auto p-4 sm:p-6 space-y-5">
    <h1 className="text-2xl font-bold text-slate-900">Account settings</h1>
    <Link to="/account/identities" className="text-blue-700 underline">Manage sign-in methods</Link>
    {notice && <p role="status" className="rounded-lg bg-slate-100 p-3 text-sm">{notice}</p>}
    <PendingOperationRecovery onResolved={() => setRevision(n => n + 1)} />
    {loading && <p role="status">Loading account settings…</p>}
    <button type="button" className={button} disabled={busy || loading} onClick={() => setRevision(n => n + 1)}>Refresh account information</button>
    {!loading && !profile && <p>Account settings unavailable. Sign in again or check service availability.</p>}
    {profile && <>
      {!auth.identityChangesAvailable() && <p role="alert">Account changes are blocked because secure coordination or a previous operation is unresolved. Refreshing the profile does not resolve it.</p>}
      <section className={panel} aria-labelledby="profile-title">
        <h2 id="profile-title" className="font-semibold">Profile</h2>
        <p className="break-all">Email: {profile.email} · Verified</p>
        <p>Account status: {profile.accountStatus}</p>
        <p>Sign-in methods: {profile.linkedProviders.join(', ')}</p>
        <form className="space-y-3" onSubmit={event => {
          event.preventDefault();
          if (!name.trim()) { setNotice('Display name is required.'); return; }
          run(async (token, signal, fence) => {
            const result = await auth.mutateIdentity(fence, async operationId => {
              const saved = await patchAccountProfile(token, { displayName: name.trim(), preferences: { ...profile.preferences, reducedMotion, ...(timezone.trim() ? { timezone: timezone.trim() } : {}) } }, { signal, operationId });
              return saved.kind === 'success' && (saved.data.id !== userId || saved.data.accountStatus !== 'ACTIVE' || !saved.data.emailVerified) ? { kind: 'uncertain', reason: 'invalid_response' } : saved;
            }, signal, { action: 'PATCH_PROFILE' });
            if (show(result, 'Profile saved.', signal, fence) && result.kind === 'success') setProfile(result.data);
          });
        }}>
          <label className="block">Display name<input className={field} required maxLength={100} value={name} disabled={!writable} onChange={e => setName(e.target.value)} /></label>
          <label className="block">Time zone (IANA identifier)<input className={field} maxLength={64} value={timezone} disabled={!writable} onChange={e => setTimezone(e.target.value)} /></label>
          <label className="flex gap-2"><input type="checkbox" checked={reducedMotion} disabled={!writable} onChange={e => setReducedMotion(e.target.checked)} />Reduced motion</label>
          <button className={button} disabled={!writable} type="submit">Save profile</button>
        </form>
      </section>
      {profile.linkedProviders.includes('PASSWORD') && <section className={panel} aria-labelledby="password-title">
        <h2 id="password-title" className="font-semibold">Password security</h2>
        <p>Changing your password requires your current password and signs out every Roundset session.</p>
        <button className={button} disabled={!writable} onClick={() => selectAction({ kind: 'change-password' })}>Change password</button>
      </section>}
      <section className={panel} aria-labelledby="phone-title">
        <h2 id="phone-title" className="font-semibold">Phone verification</h2>
        <p className="text-sm">{profile.phoneVerifiedAt ? `Verified on ${new Date(profile.phoneVerifiedAt).toLocaleString()}.` : 'No verified phone number recorded.'}</p>
        <p className="text-sm text-slate-600">Mock verification only in local development; real SMS delivery is disabled without separate authorization.</p>
        <form className="space-y-3" onSubmit={e => {
          e.preventDefault();
          const trimmedPhone = phoneNumber.trim();
          if (!trimmedPhone) return;
          run(async (token, signal, fence) => {
            const result = await startPhoneVerification(token, { phoneE164: trimmedPhone }, { signal });
            if (show(result, result.kind === 'success' ? result.data.message : 'Phone verification started.', signal, fence) && result.kind === 'success') {
              setPhoneStarted(true);
            }
          }, false);
        }}>
          <label className="block">Phone number (E.164)<input className={field} placeholder="+15551234567" value={phoneNumber} disabled={busy || loading} onChange={e => setPhoneNumber(e.target.value)} /></label>
          <button className={button} disabled={busy || loading || !phoneNumber.trim()} type="submit">Send phone verification code</button>
        </form>
        {phoneStarted && <form className="space-y-3" onSubmit={e => {
          e.preventDefault();
          const trimmedPhone = phoneNumber.trim();
          const trimmedCode = phoneCode.trim();
          if (!trimmedPhone || !trimmedCode) return;
          run(async (token, signal, fence) => {
            const result = await verifyPhoneCode(token, { phoneE164: trimmedPhone, code: trimmedCode }, { signal });
            if (show(result, 'Phone number verified.', signal, fence) && result.kind === 'success') {
              setProfile(p => p ? { ...p, phoneVerifiedAt: result.data.phoneVerifiedAt } : null);
              setPhoneCode('');
              setPhoneStarted(false);
            }
          }, false);
        }}>
          <label className="block">Verification code<input className={field} inputMode="numeric" maxLength={6} value={phoneCode} disabled={busy || loading} onChange={e => setPhoneCode(e.target.value)} /></label>
          <button className={button} disabled={busy || loading || !phoneCode.trim()} type="submit">Verify phone code</button>
        </form>}
      </section>
      <section className={panel} aria-labelledby="consent-title">
        <h2 id="consent-title" className="font-semibold">Policy and consent</h2>
        <p>Accepted version: {profile.consentVersion}</p>
        <p>Current version: {policy?.activeConsentVersion ?? 'Unavailable'}</p>
        {policy && <p>{profile.consentVersion === policy.activeConsentVersion ? 'Current version accepted.' : 'Policy renewal required.'}</p>}
        {consentTime && <p>Acceptance recorded: {consentTime}</p>}
        {policyText ? <><p className="whitespace-pre-wrap text-sm">{policyText}</p><label className="flex gap-2"><input type="checkbox" checked={accepted} disabled={!writable} onChange={e => setAccepted(e.target.checked)} />I accept this policy version.</label></> : <p>Approved policy content is unavailable. Acceptance is disabled.</p>}
        <button className={button} disabled={!writable || !policyText || !accepted || !policy || profile.consentVersion === policy.activeConsentVersion} onClick={() => {
          if (!policy || !policyText || !accepted) return;
          run(async (token, signal, fence) => {
            const result = await auth.mutateIdentity(fence, async operationId => {
              const saved = await acceptAccountConsent(token, { consentVersion: policy.activeConsentVersion }, { signal, operationId });
              return saved.kind === 'success' && saved.data.consentVersion !== policy.activeConsentVersion ? { kind: 'uncertain', reason: 'invalid_response' } : saved;
            }, signal, { action: 'ACCEPT_CONSENT' });
            if (show(result, 'Policy acceptance recorded.', signal, fence) && result.kind === 'success') { setProfile(p => p ? { ...p, consentVersion: result.data.consentVersion } : null); setConsentTime(result.data.consentAt); setAccepted(false); }
          });
        }}>Accept current policy</button>
      </section>
      <section className={panel} aria-labelledby="devices-title">
        <h2 id="devices-title" className="font-semibold">Devices and sessions</h2>
        {sessions === null ? <p>Session listing unavailable.</p> : <ul className="space-y-3">{sessions.map(item => <li key={item.id} className="border-b border-slate-200 pb-3 space-y-1">
          <p>{item.approxDeviceLabel ?? 'Unknown device'}{item.isCurrent ? ' (current session)' : ''}</p>
          <p className="text-sm">Created: {new Date(item.createdAt).toLocaleString()} · Last active: {new Date(item.lastUsedAt).toLocaleString()}</p>
          {item.isCurrent && auth.session && <p className="text-sm">Session expiry: {new Date(auth.session.expiresAt).toLocaleString()}</p>}
          <button className={button} disabled={!writable} onClick={() => selectAction({ kind: 'revoke', sessionId: item.id })}>{item.isCurrent ? 'Revoke current session' : 'Revoke device'}</button>
        </li>)}</ul>}
        <button className={button} disabled={busy || loading} onClick={() => {
          if (!window.confirm('Sign out every Roundset session?')) return;
          run(async (_token, signal, fence) => { const result = await auth.logoutAll({ signal }); if (result.kind === 'logged_out_all' && active.current && !signal.aborted) navigate('/login', { replace: true }); else if (active.current && !signal.aborted && isFenceCurrent(fence)) setNotice('Logout from all devices was not confirmed.'); }, false);
        }}>Logout from all devices</button>
      </section>
      <section className={panel} aria-labelledby="export-title">
        <h2 id="export-title" className="font-semibold">Data export</h2>
        <p className="text-sm">Download the account profile and consent history supported by the current export contract. Other interview data is not included.</p>
        <button className={button} disabled={busy || loading} onClick={() => run(async (token, signal, fence) => {
          const result = pagedExportEnabled() ? await downloadPagedAccountData(token, userId, () => isFenceCurrent(fence), { signal }) : await exportAccountData(token, { signal });
          if (signal.aborted || !active.current || !isFenceCurrent(fence)) return;
          if (result.kind !== 'success') { setNotice(errorMessage(result)); return; }
          const data = result.data;
          if (data.identityProfile.id !== userId || data.accountStatus !== 'ACTIVE' || data.identityProfile.accountStatus !== 'ACTIVE' || data.consentHistory.length > (pagedExportEnabled() ? 10000 : 1000) || data.consentHistory.some(item => item.userId !== userId)) { setNotice('Export ownership or completeness could not be verified. Nothing downloaded.'); return; }
          const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
          try { const link = document.createElement('a'); link.href = url; link.download = 'roundset-account-export.json'; link.click(); setNotice('Account export download requested.'); }
          finally { URL.revokeObjectURL(url); }
        }, false)}>Download account data</button>
      </section>
      <section className={panel} aria-labelledby="delete-title">
        <h2 id="delete-title" className="font-semibold text-red-700">Account deletion</h2>
        <p>Requesting deletion disables account access and revokes sessions. Provider and data cleanup can remain pending. A request is not proof of permanent deletion.</p>
        <button className={button} disabled={!writable} onClick={() => selectAction({ kind: 'delete' })}>Request account deletion</button>
      </section>
      {action && <section className={panel} aria-labelledby="action-title">
        <h2 id="action-title" className="font-semibold">{action.kind === 'delete' ? 'Confirm deletion request' : action.kind === 'change-password' ? 'Confirm password change' : 'Confirm session revocation'}</h2>
        {action.kind === 'delete' && <label className="block">Type DELETE MY ACCOUNT<input className={field} value={confirmation} disabled={busy} onChange={e => setConfirmation(e.target.value)} /></label>}
        {!(action.kind === 'revoke' && action.sessionId === sessionId) && <>
          {action.kind !== 'change-password' && <label className="block">Reauthenticate using<select className={field} value={method} disabled={busy} onChange={e => { setMethod(e.target.value as AuthProvider); setPassword(''); }}>{profile.linkedProviders.map(p => <option key={p} value={p}>{p === 'PASSWORD' ? 'Password' : 'Google'}</option>)}</select></label>}
          {method === 'PASSWORD' ? <label className="block">Current password<input type="password" autoComplete="current-password" className={field} value={password} disabled={busy} onChange={e => setPassword(e.target.value)} /></label> : !google && <p>Google reauthentication unavailable.</p>}
        </>}
        {action.kind === 'change-password' && <>
          <label className="block">New password<input type="password" autoComplete="new-password" className={field} value={newPassword} disabled={busy} onChange={e => setNewPassword(e.target.value)} /></label>
          <label className="block">Confirm new password<input type="password" autoComplete="new-password" className={field} value={confirmPassword} disabled={busy} onChange={e => setConfirmPassword(e.target.value)} /></label>
        </>}
        <div className="flex flex-wrap gap-2"><button className={button} disabled={!writable || (action.kind === 'delete' && confirmation !== 'DELETE MY ACCOUNT') || (action.kind === 'change-password' && (!newPassword || !confirmPassword)) || (!(action.kind === 'revoke' && action.sessionId === sessionId) && (method === 'PASSWORD' ? !password : !google))} onClick={performAction}>Confirm request</button><button className={button} disabled={busy} onClick={() => { setAction(null); setPassword(''); setNewPassword(''); setConfirmPassword(''); setConfirmation(''); }}>Cancel</button></div>
      </section>}
    </>}
  </main>;
}
