import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AuthMetaResponseData } from '@roundset/contracts';
import { useAuth } from '../../app/AuthContext';
import { getAuthMeta, type IdentityMutationResult } from '../../lib/auth/authClient';
import { googleClientConfigured, prepareGoogleProofClient, type GoogleProofClient } from '../../lib/auth/firebaseProof';
import { approvedConsentText } from '../../lib/auth/consentPolicy';
import type { SessionFence } from '../../lib/auth/sessionCoordinator';

export function identityError(result: IdentityMutationResult<unknown>): string {
  if (result.kind === 'aborted') return 'Session changed or secure browser coordination is unavailable. Try signing in again.';
  if (result.kind === 'uncertain') return 'The outcome could not be confirmed. Do not repeat the same proof. Sign in again or check your account.';
  if (result.kind === 'invalid_input') return 'Check the required information and try again.';
  if (result.kind === 'success') return '';
  if (result.status === 429) return 'Too many attempts. Wait ' + (result.retryAfterSeconds ?? 'a few') + ' seconds before trying again.';
  if (result.code === 'IDENTITY_LINK_REQUIRED') return 'An existing account requires explicit linking. Sign in using its existing method first; accounts are not merged automatically.';
  if (result.code === 'CONSENT_REQUIRED') return 'Review and explicitly accept the current policy to create a new account.';
  if (result.code === 'REGISTRATION_RESTRICTED') return 'Registration is restricted by the active admission policy.';
  if (result.code === 'OTP_INVALID') return 'The code is invalid or expired. Start again with fresh proof if required.';
  if (result.code === 'REAUTH_REQUIRED') return 'Recent authentication is required. Start again.';
  if (result.code === 'STATE_CONFLICT' || result.code === 'IDENTITY_ALREADY_LINKED') return 'The account state has changed or the identity is already linked. Check your account before continuing.';
  return 'Authentication or identity operation was not accepted. Verify your credentials and try again.';
}

export function GoogleAuthButton() {
  const auth = useAuth();
  const navigate = useNavigate();
  const [client, setClient] = useState<GoogleProofClient | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [policy, setPolicy] = useState<AuthMetaResponseData | null>(null);
  const [accepted, setAccepted] = useState(false);
  const active = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const pending = useRef<{ token: string; fence: SessionFence; expires: number } | null>(null);

  useEffect(() => {
    active.current = true;
    void prepareGoogleProofClient().then(value => { if (active.current) setClient(value); });
    return () => { active.current = false; operation.current?.abort(); pending.current = null; };
  }, []);

  useEffect(() => {
    if (!policy || !pending.current) return;
    const proof = pending.current;
    if (!auth.isFenceCurrent(proof.fence)) {
      pending.current = null; setPolicy(null); setAccepted(false);
      setMessage('Session changed. Start Google sign-in again.');
      return;
    }
    const timer = setTimeout(() => {
      if (pending.current === proof) {
        pending.current = null; setPolicy(null); setAccepted(false);
        setMessage('Google proof expired. Start again.');
      }
    }, Math.max(0, proof.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [policy, auth.status, auth.isFenceCurrent]);

  // Provider proof remains only in the component ref while explicit consent
  // is pending. A stale or changed cookie boundary cannot use that proof.
  const submit = async (withConsent: boolean) => {
    if (operation.current || !client || !auth.crossTabSupported || auth.status === 'authenticated' || auth.status === 'loading') return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true); setMessage('');
    try {
      let proof = pending.current;
      if (!withConsent) {
        pending.current = null; setPolicy(null); setAccepted(false);
        const fence = auth.captureFence();
        if (!fence) { setMessage('Session changed. Reload before signing in.'); return; }
        const result = await client.proof();
        if (!active.current || controller.signal.aborted) return;
        if (result.kind !== 'success') {
          setMessage(result.kind === 'cancelled' ? 'Google sign-in cancelled.' :
            result.kind === 'blocked' ? 'The Google popup was blocked. Allow popups and try again.' : 'Google authentication is unavailable.');
          return;
        }
        proof = { token: result.token, fence, expires: Date.now() + 300000 };
      }
      if (!proof || !auth.isFenceCurrent(proof.fence) || Date.now() >= proof.expires ||
        (withConsent && (!policy || !accepted || !approvedConsentText(policy.activePolicyId, policy.activeConsentVersion)))) {
        pending.current = null; setPolicy(null); setAccepted(false);
        setMessage('Your proof or policy selection expired. Start Google sign-in again.'); return;
      }
      const result = await auth.authenticateGoogle(proof.fence, {
        firebaseIdToken: proof.token, ...(withConsent && policy ? { consentVersion: policy.activeConsentVersion } : {}),
      }, controller.signal);
      if (!active.current || controller.signal.aborted) return;
      pending.current = null;
      if (result.kind === 'success') { navigate('/dashboard', { replace: true }); return; }
      if (result.kind === 'rejected' && result.code === 'CONSENT_REQUIRED' && auth.isFenceCurrent(proof.fence)) {
        setPolicy(null); setAccepted(false);
        const metadata = await getAuthMeta({ signal: controller.signal });
        if (!active.current || controller.signal.aborted) return;
        if (metadata.kind === 'success' && auth.isFenceCurrent(proof.fence)) {
          setPolicy(metadata.data);
          if (approvedConsentText(metadata.data.activePolicyId, metadata.data.activeConsentVersion)) {
            pending.current = proof;
            setMessage('Review the current policy before creating your account.');
          } else setMessage('The approved policy text is unavailable. Registration is blocked until it is published.');
        } else setMessage('The current policy is unavailable. No account was created by this attempt.');
      } else {
        setPolicy(null); setAccepted(false); setMessage(identityError(result));
      }
    } finally {
      if (operation.current === controller) operation.current = null;
      if (active.current) setBusy(false);
    }
  };

  const policyText = policy ? approvedConsentText(policy.activePolicyId, policy.activeConsentVersion) : null;
  const enabled = !!client && auth.crossTabSupported && auth.status !== 'authenticated' && auth.status !== 'loading';
  return <section className="space-y-3 border-t border-slate-200 pt-4" aria-label="Google authentication">
    <button type="button" disabled={!enabled || busy}
      className="w-full rounded-lg border border-slate-300 px-4 py-2.5 font-semibold text-sm disabled:opacity-50"
      onClick={() => void submit(false)}>Continue with Google</button>
    {!googleClientConfigured() && <p className="text-xs text-slate-500">Google authentication is not configured.</p>}
    {googleClientConfigured() && !auth.crossTabSupported && <p className="text-xs text-slate-500">Secure cross-tab coordination is required for Google authentication.</p>}
    {googleClientConfigured() && auth.crossTabSupported && !client && <p className="text-xs text-slate-500">Google authentication is not ready.</p>}
    {busy && <p role="status" className="text-sm">Verifying Google authentication…</p>}
    {message && <p role="status" className="text-sm text-slate-700">{message}</p>}
    {policy && <div className="space-y-3 rounded-lg border border-slate-200 p-3">
      {policy.registrationMode === 'INVITE_ONLY' && <p className="text-xs">Registration requires an approved invitation.</p>}
      {policyText && <div className="max-h-64 overflow-y-auto whitespace-pre-wrap text-sm" tabIndex={0} aria-label="Applicable policy text">{policyText}</div>}
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" checked={accepted} disabled={busy || !policyText} onChange={e => setAccepted(e.target.checked)} />
        I accept the current Roundset policy ({policy.activePolicyId}, version {policy.activeConsentVersion}).
      </label>
      <button type="button" disabled={!enabled || busy || !accepted || !policyText} className="w-full rounded-lg bg-blue-600 text-white px-4 py-2 text-sm disabled:opacity-50"
        onClick={() => void submit(true)}>Accept policy and continue</button>
      <button type="button" disabled={busy} className="text-sm underline" onClick={() => {
        pending.current = null; setPolicy(null); setAccepted(false); setMessage('Google registration cancelled.');
      }}>Cancel registration</button>
    </div>}
  </section>;
}
