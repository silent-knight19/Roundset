import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../app/AuthContext';
import { AuthCard } from '../components/auth/AuthCard';
import { FormField } from '../components/auth/FormField';
import { AuthAlert, type AuthAlertVariant } from '../components/auth/AuthAlert';
import { GoogleAuthButton, identityError } from '../components/auth/GoogleAuthButton';

export function LoginPage() {
  const auth = useAuth();
  const { status: authStatus, reloginReason, error: authError } = auth;
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const [searchParams] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const [submitStatus, setSubmitStatus] = useState<{
    variant: AuthAlertVariant;
    title?: string;
    message: string;
    retryAfterSeconds?: number;
  } | null>(() => {
    // Check if simulate query param was passed for testing UI states
    const queryState = searchParams.get('state');
    if (queryState === '429' || queryState === 'rate_limit') {
      return {
        variant: 'rate_limit',
        title: 'Too Many Requests (429)',
        message: 'Too many login attempts. Please wait before attempting to sign in again.',
        retryAfterSeconds: 60,
      };
    }
    if (queryState === '503' || queryState === 'service_unavailable') {
      return {
        variant: 'unavailable',
        title: 'Service Unavailable (503)',
        message: 'The authentication service is temporarily unavailable. Please try again later.',
      };
    }
    if (queryState === 'offline') {
      return {
        variant: 'offline',
        title: 'Network Offline',
        message: 'Unable to connect to the authentication server. Please check your internet connection.',
      };
    }
    return null;
  });

  const validate = (): boolean => {
    const newErrors: { email?: string; password?: string } = {};

    if (!email.trim()) {
      newErrors.email = 'Email address is required.';
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      newErrors.email = 'Please enter a valid email address.';
    }

    if (!password) {
      newErrors.password = 'Password is required.';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (operation.current || !validate()) return;
    const fence = auth.captureFence();
    if (!auth.crossTabSupported || !fence || authStatus === 'loading' || authStatus === 'authenticated') {
      setPassword('');
      setSubmitStatus({ variant: 'unavailable', title: 'Authentication Service Unavailable',
        message: 'A secure session transition is unavailable. No user account was signed in.' });
      return;
    }
    const controller = new AbortController();
    operation.current = controller; setBusy(true); setSubmitStatus(null);
    const input = { email, password };
    setPassword('');
    try {
      const result = await auth.authenticatePassword(fence, input, controller.signal);
      if (controller.signal.aborted) return;
      if (result.kind === 'success') { navigate('/dashboard', { replace: true }); return; }
      setSubmitStatus({ variant: result.kind === 'rejected' && result.status === 429 ? 'rate_limit' :
        result.kind === 'uncertain' ? 'unavailable' : 'error', message: identityError(result),
        ...(result.kind === 'rejected' && result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}) });
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return (
    <AuthCard
      title="Sign in to Roundset"
      subtitle="Enter your email and password to access your candidate account"
      footer={
        <div>
          <span>Don&apos;t have an account? </span>
          <Link
            to="/register"
            className="font-semibold text-[#2563EB] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] rounded"
          >
            Create an account
          </Link>
        </div>
      }
    >
      {submitStatus ? (
        <AuthAlert
          variant={submitStatus.variant}
          title={submitStatus.title}
          message={submitStatus.message}
          retryAfterSeconds={submitStatus.retryAfterSeconds}
        />
      ) : authStatus === 'relogin_required' ? (
        <AuthAlert
          variant="error"
          title={
            reloginReason === 'replay_detected'
              ? 'Session Revoked (Replay Detected)'
              : 'Reauthentication Required'
          }
          message={
            authError ??
            'Your session could not be safely verified. Please sign in again.'
          }
        />
      ) : null}

      {!auth.crossTabSupported && <p role="status" className="text-sm">This browser cannot coordinate secure sign-in. Use a supported browser.</p>}
      {authStatus === 'loading' && <p role="status" className="text-sm">Checking session before sign-in…</p>}
      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <FormField
          id="login-email"
          name="email"
          label="Email address"
          type="email"
          autoComplete="email"
          required
          disabled={busy}
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            if (errors.email) setErrors((prev) => ({ ...prev, email: undefined }));
          }}
          error={errors.email}
          placeholder="candidate@example.com"
        />

        <FormField
          id="login-password"
          name="password"
          label="Password"
          type="password"
          autoComplete="current-password"
          required
          disabled={busy}
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }));
          }}
          error={errors.password}
          placeholder="••••••••"
          rightAction={
            <Link
              to="/forgot-password"
              className="text-xs text-[#2563EB] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] rounded"
            >
              Forgot password?
            </Link>
          }
        />

        <button
          type="submit"
          disabled={busy || !auth.crossTabSupported || authStatus === 'loading' || authStatus === 'authenticated'}
          className="w-full py-2.5 px-4 bg-[#2563EB] hover:bg-blue-700 text-white text-sm font-semibold rounded-lg shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] focus-visible:ring-offset-2 cursor-pointer"
        >
          Sign In
        </button>
      </form>
      <GoogleAuthButton />
    </AuthCard>
  );
}
