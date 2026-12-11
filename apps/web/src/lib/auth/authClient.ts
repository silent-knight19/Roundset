import {
  ApiErrorResponseSchema,
  AccountOperationIdSchema, AccountOperationReserveSchema, AccountOperationStatusResponseSchema,
  AccountExportDescriptorResponseSchema, AccountExportPageResponseSchema,
  type AccountOperationReserve, type AccountOperationStatus, type AccountExportDescriptor, type AccountExportPage,
  PatchMeRequestSchema, PostConsentRequestSchema, PostConsentResponseSchema,
  GetSessionsResponseSchema, RevokeSessionRequestSchema, DataExportResponseSchema,
  DeleteAccountRequestSchema, DeleteAccountResponseSchema, PasswordChangeRequestSchema, type PasswordChangeRequest,
  type PatchMeRequest, type PostConsentRequest, type RevokeSessionRequest,
  type DeleteAccountRequest, type GetSessionsResponseData, type DataExportResponseData,
  type PostConsentResponseData, type DeleteAccountResponseData,
  AuthMetaResponseSchema,
  SessionResponseSchema,
  AuthErrorCodeSchema, AuthProviderSchema, GoogleExchangeRequestSchema, LoginRequestSchema, GetMeResponseSchema,
  ReauthRequestSchema, ReauthResponseSchema, LinkGoogleRequestSchema,
  LinkPasswordStartRequestSchema, GenericMessageResponseSchema,
  LinkPasswordRequestSchema, LinkIdentityResponseSchema, UnlinkIdentityRequestSchema,
  PhoneStartRequestSchema, PhoneVerifyRequestSchema, PhoneVerifyResponseSchema,
  type PhoneStartRequest, type PhoneVerifyRequest, type PhoneVerifyResponseData,
  type GoogleExchangeRequest, type LoginRequest, type GetMeResponse, type ReauthRequest, type LinkGoogleRequest,
  type LinkPasswordStartRequest, type LinkPasswordRequest, type UnlinkIdentityRequest,
  type AuthProvider, type AuthErrorCode, type ReauthResponseData, type LinkIdentityResponseData,
  type GenericMessageResponseData,
  type AuthMetaResponseData,
  type ResponseMeta,
  type SessionData,
} from '@roundset/contracts';
import { readCsrfCookie } from './cookies';

export const DEFAULT_AUTH_TIMEOUT_MS = 5000;

export interface AuthRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  operationId?: string;
}

export type AuthMetaClientResult =
  | { kind: 'success'; data: AuthMetaResponseData; meta: ResponseMeta }
  | { kind: 'unavailable'; status: number; error: string }
  | { kind: 'offline'; error: string }
  | { kind: 'timeout'; error: string }
  | { kind: 'invalid'; error: string }
  | { kind: 'aborted' };

export type RefreshSessionResult =
  | { kind: 'authenticated'; data: SessionData; meta: ResponseMeta }
  | { kind: 'unauthenticated'; status: number; code?: string; error: string }
  | { kind: 'replay_detected'; status: number; error: string }
  | { kind: 'relogin_required'; status: number; code?: string; error: string }
  | {
      kind: 'uncertain';
      reason:
        | 'timeout'
        | 'network'
        | 'malformed'
        | 'aborted_after_dispatch'
        | 'lock_timeout'
        | 'interrupted_rotation'
        | 'coordination_storage_unavailable';
      error: string;
    }
  | { kind: 'unavailable'; status: number; error: string }
  | { kind: 'invalid'; error: string }
  | { kind: 'aborted' };

export type LogoutResult =
  | { kind: 'uncertain'; error: string }
  | { kind: 'logged_out' }
  | { kind: 'already_logged_out'; status: number; error: string }
  | { kind: 'mismatch'; status: number; code?: string; error: string }
  | { kind: 'error'; status?: number; error: string }
  | { kind: 'aborted' };

export type LogoutAllResult =
  | { kind: 'uncertain'; error: string }
  | { kind: 'logged_out_all' }
  | { kind: 'unauthenticated'; status: number; code?: string; error: string }
  | { kind: 'error'; status?: number; error: string }
  | { kind: 'aborted' };

interface DeadlineFetchResult {
  kind: 'response' | 'offline' | 'timeout' | 'aborted';
  afterDispatch: boolean;
  status?: number;
  json?: unknown;
  jsonParseError?: boolean;
  retryAfterSeconds?: number;
  error?: string;
}

async function fetchAuthWithDeadline(
  url: string,
  init: RequestInit,
  options?: AuthRequestOptions,
): Promise<DeadlineFetchResult> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let dispatched = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('AUTH_REQUEST_TIMEOUT'));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(options?.signal?.reason);
  };

  if (options?.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { kind: 'aborted', afterDispatch: false };
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    dispatched = true;
    const response = await fetch(url, {
      ...init,
      credentials: 'same-origin',
      signal: controller.signal,
    });

    // Do not accept unbounded or nonnumeric retry intervals from an upstream.
    const retryHeader = response.headers?.get('Retry-After');
    const seconds = retryHeader && /^\d{1,7}$/.test(retryHeader) ? Number(retryHeader) : undefined;
    const retryAfterSeconds = seconds !== undefined && seconds > 0 ? seconds : undefined;

    // 204 No Content has no JSON body
    if (response.status === 204) {
      return {
        kind: 'response',
        afterDispatch: true,
        status: 204,
      };
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (parseErr: unknown) {
      if (controller.signal.aborted) {
        throw parseErr;
      }
      return {
        kind: 'response',
        afterDispatch: true,
        status: response.status,
        retryAfterSeconds,
        jsonParseError: true,
        error: 'Failed to parse JSON response body',
      };
    }

    return {
      kind: 'response',
      afterDispatch: true,
      status: response.status,
      retryAfterSeconds,
      json: rawJson,
    };
  } catch (err: unknown) {
    if (timedOut) {
      return {
        kind: 'timeout',
        afterDispatch: dispatched,
        error: `Auth request timed out after ${timeoutMs}ms`,
      };
    }
    if (options?.signal?.aborted) {
      return { kind: 'aborted', afterDispatch: dispatched };
    }
    return {
      kind: 'offline',
      afterDispatch: dispatched,
      error: err instanceof Error ? err.message : 'Network error or backend unreachable',
    };
  } finally {
    clearTimeout(timer);
    if (options?.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

const definitiveCodes: Readonly<Record<number, readonly AuthErrorCode[]>> = {
  400: ['CONSENT_REQUIRED', 'INVALID_INPUT', 'OTP_INVALID'],
  401: ['AUTH_REQUIRED', 'INVALID_CREDENTIALS', 'SESSION_REPLAY_DETECTED'],
  403: ['EMAIL_UNVERIFIED', 'ACCOUNT_SUSPENDED', 'REAUTH_REQUIRED', 'FORBIDDEN', 'REGISTRATION_RESTRICTED'],
  409: ['IDENTITY_LINK_REQUIRED', 'IDENTITY_ALREADY_LINKED', 'STATE_CONFLICT'],
  429: ['OTP_RATE_LIMITED', 'AUTH_RATE_LIMITED'],
};

function definitiveRejection(status: number, json: unknown): AuthErrorCode | undefined {
  const parsed = AuthErrorCodeSchema.safeParse(parseApiError(json).code);
  return parsed.success && definitiveCodes[status]?.includes(parsed.data) ? parsed.data : undefined;
}

function parseApiError(json: unknown): { code?: string; message?: string } {
  const parsed = ApiErrorResponseSchema.safeParse(json);
  if (!parsed.success) {
    return {};
  }
  return {
    code: parsed.data.error.code,
    message: parsed.data.error.message,
  };
}

/**
 * Fetches public authentication metadata (`GET /api/v1/auth/meta`).
 */
export async function getAuthMeta(
  options?: AuthRequestOptions,
): Promise<AuthMetaClientResult> {
  const result = await fetchAuthWithDeadline(
    '/api/v1/auth/meta',
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    },
    options,
  );

  if (result.kind === 'aborted') {
    return { kind: 'aborted' };
  }
  if (result.kind === 'timeout') {
    return { kind: 'timeout', error: result.error ?? 'Request timed out' };
  }
  if (result.kind === 'offline') {
    return { kind: 'offline', error: result.error ?? 'Backend offline or unreachable' };
  }

  const status = result.status ?? 0;
  if (status !== 200) {
    const apiErr = parseApiError(result.json);
    return {
      kind: 'unavailable',
      status,
      error: apiErr.message ?? `Auth meta endpoint returned HTTP ${status}`,
    };
  }

  if (result.jsonParseError) {
    return {
      kind: 'invalid',
      error: 'Malformed JSON response from auth meta endpoint',
    };
  }

  const parsed = AuthMetaResponseSchema.safeParse(result.json);
  if (!parsed.success) {
    return {
      kind: 'invalid',
      error: 'Invalid API response schema for auth meta',
    };
  }

  return {
    kind: 'success',
    data: parsed.data.data,
    meta: parsed.data.meta,
  };
}

/**
 * Executes `POST /api/v1/auth/refresh` using the HttpOnly refresh cookie
 * managed by the browser and the current JS-readable CSRF cookie in `X-CSRF-Token`.
 *
 * Must be called inside the refresh lock so the latest CSRF cookie is read.
 */
export async function refreshSession(
  options?: AuthRequestOptions & { expectedSessionId?: string },
): Promise<RefreshSessionResult> {
  const csrfToken = readCsrfCookie();
  // Recovery for an explicitly requested global sign-out must not rotate
  // a different session. The readable c1 cookie carries its session binding.
  // This is only a preflight constraint; the backend verifies its MAC and
  // agreement with the HttpOnly refresh cookie.
  if (options?.expectedSessionId !== undefined) {
    const parts = csrfToken?.split('.');
    if (!parts || parts.length !== 5 || parts[0] !== 'c1' ||
        parts.some(part => !part) || parts[2] !== options.expectedSessionId) {
      return { kind: 'relogin_required', status: 403, error: 'The original session could not be verified for sign-out.' };
    }
  }
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  const result = await fetchAuthWithDeadline(
    '/api/v1/auth/refresh',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({}), redirect: 'error', cache: 'no-store',
    },
    options,
  );

  if (result.kind === 'aborted') {
    if (result.afterDispatch) {
      return {
        kind: 'uncertain',
        reason: 'aborted_after_dispatch',
        error: 'Refresh request was cancelled after dispatch; session state uncertain',
      };
    }
    return { kind: 'aborted' };
  }
  if (result.kind === 'timeout') {
    return {
      kind: 'uncertain',
      reason: 'timeout',
      error: result.error ?? 'Refresh request timed out; session state uncertain',
    };
  }
  if (result.kind === 'offline') {
    return {
      kind: 'uncertain',
      reason: 'network',
      error: result.error ?? 'Network failure during refresh; session state uncertain',
    };
  }

  const status = result.status ?? 0;

  if (status === 200) {
    if (result.jsonParseError) {
      return {
        kind: 'uncertain',
        reason: 'malformed',
        error: 'Malformed JSON in refresh response; session state uncertain',
      };
    }

    const parsed = SessionResponseSchema.safeParse(result.json);
    if (!parsed.success) {
      return {
        kind: 'invalid',
        error: 'Invalid API response schema for session refresh',
      };
    }

    return {
      kind: 'authenticated',
      data: parsed.data.data,
      meta: parsed.data.meta,
    };
  }

  const apiErr = parseApiError(result.json);

  if (status === 401 && (apiErr.code === 'AUTH_REQUIRED' || apiErr.code === 'SESSION_REPLAY_DETECTED')) {
    if (apiErr.code === 'SESSION_REPLAY_DETECTED') {
      return {
        kind: 'replay_detected',
        status,
        error: apiErr.message ?? 'Session replay detected; please sign in again',
      };
    }
    return {
      kind: 'unauthenticated',
      status,
      code: apiErr.code,
      error: apiErr.message ?? 'Authentication required',
    };
  }

  if (status === 403 && apiErr.code === 'FORBIDDEN') {
    return {
      kind: 'relogin_required',
      status,
      code: apiErr.code,
      error: apiErr.message ?? 'Session verification rejected; please sign in again',
    };
  }

  return { kind: 'uncertain', reason: 'malformed', error: 'Refresh outcome could not be established. Sign in again.' };
}

/**
 * Executes `POST /api/v1/auth/logout` for the current session.
 * Sends `X-CSRF-Token` from the current CSRF cookie and optional `Authorization: Bearer`.
 */
export async function logoutSession(
  options: AuthRequestOptions & { accessToken?: string | null } = {},
): Promise<LogoutResult> {
  const csrfToken = readCsrfCookie();
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }
  if (options.accessToken) {
    headers['Authorization'] = `Bearer ${options.accessToken}`;
  }

  const result = await fetchAuthWithDeadline(
    '/api/v1/auth/logout',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({}), redirect: 'error', cache: 'no-store',
    },
    options,
  );

  if (result.kind === 'aborted') {
    return result.afterDispatch ? { kind: 'uncertain', error: 'Sign-out outcome is unknown. Sign in again.' } : { kind: 'aborted' };
  }
  if (result.kind === 'timeout' || result.kind === 'offline') {
    return {
      kind: 'uncertain',
      error: 'Sign-out outcome is unknown. Sign in again.',
    };
  }

  const status = result.status ?? 0;
  if (status === 204) {
    return { kind: 'logged_out' };
  }

  const apiErr = parseApiError(result.json);
  const definitive = definitiveRejection(status, result.json);

  if (status === 403 && definitive === 'FORBIDDEN') {
    return {
      kind: 'mismatch',
      status,
      code: apiErr.code,
      error: apiErr.message ?? 'Logout credential and session mismatch',
    };
  }

  if (status === 401 && definitive === 'AUTH_REQUIRED') {
    return {
      kind: 'already_logged_out',
      status,
      error: apiErr.message ?? 'Session already inactive',
    };
  }

  if (definitive !== 'INVALID_INPUT' && definitive !== 'AUTH_RATE_LIMITED') return { kind: 'uncertain', error: 'Sign-out outcome is unknown. Sign in again.' };
  return {
    kind: 'error',
    status,
    error: apiErr.message ?? `Logout endpoint returned HTTP ${status}`,
  };
}

/**
 * Executes `POST /api/v1/auth/logout-all` using the active Bearer access token.
 */
export async function logoutAllSessions(
  options: AuthRequestOptions & { accessToken: string },
): Promise<LogoutAllResult> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${options.accessToken}`,
  };

  const result = await fetchAuthWithDeadline(
    '/api/v1/auth/logout-all',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({}), redirect: 'error', cache: 'no-store',
    },
    options,
  );

  if (result.kind === 'aborted') {
    return result.afterDispatch ? { kind: 'uncertain', error: 'Sign-out outcome is unknown. Sign in again.' } : { kind: 'aborted' };
  }
  if (result.kind === 'timeout' || result.kind === 'offline') {
    return {
      kind: 'uncertain',
      error: 'Sign-out outcome is unknown. Sign in again.',
    };
  }

  const status = result.status ?? 0;
  if (status === 204) {
    return { kind: 'logged_out_all' };
  }

  const apiErr = parseApiError(result.json);
  const definitive = definitiveRejection(status, result.json);

  if ((status === 401 && definitive === 'AUTH_REQUIRED') || (status === 403 && definitive === 'FORBIDDEN')) {
    return {
      kind: 'unauthenticated',
      status,
      code: apiErr.code,
      error: apiErr.message ?? 'Authentication required for logout-all',
    };
  }

  if (definitive !== 'INVALID_INPUT' && definitive !== 'AUTH_RATE_LIMITED') return { kind: 'uncertain', error: 'Sign-out outcome is unknown. Sign in again.' };
  return {
    kind: 'error',
    status,
    error: apiErr.message ?? `Logout-all endpoint returned HTTP ${status}`,
  };
}

/** FE-03 transport only. A successful HTTP response is not installed into
 * AuthContext by this module. The eventual popup/session owner must serialize
 * cookie-changing requests with SessionCoordinator and discard stale results.
 * Never persist a Firebase ID token, ticket, password or app access token here.
 */
export type IdentityMutationResult<T> =
  | { kind: 'success'; data: T }
  | { kind: 'rejected'; status: number; code?: AuthErrorCode; retryAfterSeconds?: number }
  | { kind: 'invalid_input' }
  | { kind: 'aborted' }
  | { kind: 'uncertain'; reason: 'timeout' | 'network' | 'aborted_after_dispatch' | 'invalid_response' | 'server_error' };

type SafeParser<T> = {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
};

async function identityMutation<I, O>(
  path: string, input: unknown, requestSchema: SafeParser<I>,
  expectedStatus: number, responseSchema: SafeParser<{ data: O }> | null,
  options: AuthRequestOptions | undefined, authorization: { bearer: string } | null,
  method: 'POST' | 'PATCH' | 'DELETE' = 'POST',
): Promise<IdentityMutationResult<O>> {
  const parsedInput = requestSchema.safeParse(input);
  if (!parsedInput.success || (authorization && (
    !authorization.bearer || authorization.bearer.length > 16384 || /\s/.test(authorization.bearer)
  ))) return { kind: 'invalid_input' };
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' };
  if (authorization) headers.Authorization = 'Bearer ' + authorization.bearer;
  if (options?.operationId !== undefined) {
    if (!authorization || !AccountOperationIdSchema.safeParse(options.operationId).success) return { kind: 'invalid_input' };
    headers['X-Roundset-Operation-Id'] = options.operationId;
  }
  const response = await fetchAuthWithDeadline((path === '/me' || path.startsWith('/me/') ? '/api/v1' : '/api/v1/auth') + path, {
    method, headers, body: JSON.stringify(parsedInput.data), redirect: 'error', cache: 'no-store',
  }, options);
  // Sensitive mutations are deliberately not retried. A network or server
  // failure may happen after commit; callers must reconcile, not replay proof.
  if (response.kind === 'aborted') return response.afterDispatch
    ? { kind: 'uncertain', reason: 'aborted_after_dispatch' } : { kind: 'aborted' };
  if (response.kind === 'offline') return { kind: 'uncertain', reason: 'network' };
  if (response.kind === 'timeout') return { kind: 'uncertain', reason: 'timeout' };
  const status = response.status ?? 0;
  if (status >= 500) return { kind: 'uncertain', reason: 'server_error' };
  if (status !== expectedStatus) {
    if (status < 400 || status >= 500) return { kind: 'uncertain', reason: 'invalid_response' };
    const code = definitiveRejection(status, response.json);
    const common: readonly AuthErrorCode[] = ['INVALID_INPUT', 'AUTH_REQUIRED', 'FORBIDDEN', 'AUTH_RATE_LIMITED'];
    const specific: Readonly<Record<string, readonly AuthErrorCode[]>> = {
      '/login': ['INVALID_CREDENTIALS', 'ACCOUNT_SUSPENDED', 'EMAIL_UNVERIFIED'],
      '/google/exchange': ['CONSENT_REQUIRED', 'REGISTRATION_RESTRICTED', 'IDENTITY_LINK_REQUIRED', 'ACCOUNT_SUSPENDED'],
      '/reauth': ['REAUTH_REQUIRED', 'INVALID_CREDENTIALS'],
      '/password/change': ['REAUTH_REQUIRED', 'STATE_CONFLICT'],
      '/me': ['STATE_CONFLICT'],
      '/me/consent': ['CONSENT_REQUIRED', 'STATE_CONFLICT'],
      '/me/account/delete': ['REAUTH_REQUIRED', 'STATE_CONFLICT'],
      '/identities/link-google': ['REAUTH_REQUIRED', 'IDENTITY_ALREADY_LINKED', 'STATE_CONFLICT'],
      '/identities/link-password/start': ['REAUTH_REQUIRED', 'OTP_RATE_LIMITED', 'STATE_CONFLICT'],
      '/identities/link-password': ['REAUTH_REQUIRED', 'OTP_INVALID', 'OTP_RATE_LIMITED', 'IDENTITY_ALREADY_LINKED', 'STATE_CONFLICT'],
    };
    const allowed = path.endsWith('/unlink') || (path.startsWith('/sessions/') && path.endsWith('/revoke')) ? ['REAUTH_REQUIRED', 'STATE_CONFLICT'] : specific[path] ?? [];
    if (!code || (!common.includes(code) && !allowed.includes(code))) return { kind: 'uncertain', reason: 'invalid_response' };
    return { kind: 'rejected', status, code,
      ...(status === 429 && response.retryAfterSeconds !== undefined ? { retryAfterSeconds: response.retryAfterSeconds } : {}) };
  }
  if (!responseSchema) return { kind: 'success', data: undefined as O };
  const parsed = responseSchema.safeParse(response.json);
  if (!parsed.success) return { kind: 'uncertain', reason: 'invalid_response' };
  return { kind: 'success', data: parsed.data.data };
}

/** Returning Google users may omit consentVersion. Do not infer acceptance
 * from clicking a sign-in button, or auto-retry CONSENT_REQUIRED. */
export async function exchangeGoogleProof(
  input: GoogleExchangeRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<SessionData>> {
  const result = await identityMutation('/google/exchange', input, GoogleExchangeRequestSchema, 200,
    SessionResponseSchema, options, null);
  if (result.kind === 'success' && (!result.data.user.emailVerified || result.data.user.accountStatus !== 'ACTIVE')) {
    return { kind: 'uncertain', reason: 'invalid_response' };
  }
  return result;
}

export async function requestReauthTicket(
  bearer: string, input: ReauthRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<ReauthResponseData>> {
  const result = await identityMutation('/reauth', input, ReauthRequestSchema, 200, ReauthResponseSchema, options, { bearer });
  if (result.kind === 'success' && Date.parse(result.data.expiresAt) <= Date.now()) {
    return { kind: 'uncertain', reason: 'invalid_response' };
  }
  return result;
}

export async function linkGoogleIdentity(
  bearer: string, input: LinkGoogleRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<LinkIdentityResponseData>> {
  const result = await identityMutation('/identities/link-google', input, LinkGoogleRequestSchema, 200,
    LinkIdentityResponseSchema, options, { bearer });
  return result.kind === 'success' && result.data.provider !== 'FIREBASE_GOOGLE'
    ? { kind: 'uncertain', reason: 'invalid_response' } : result;
}

export function startPasswordLink(
  bearer: string, input: LinkPasswordStartRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<GenericMessageResponseData>> {
  return identityMutation('/identities/link-password/start', input, LinkPasswordStartRequestSchema, 202,
    GenericMessageResponseSchema, options, { bearer });
}

export async function completePasswordLink(
  bearer: string, input: LinkPasswordRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<LinkIdentityResponseData>> {
  const result = await identityMutation('/identities/link-password', input, LinkPasswordRequestSchema, 200,
    LinkIdentityResponseSchema, options, { bearer });
  return result.kind === 'success' && result.data.provider !== 'PASSWORD'
    ? { kind: 'uncertain', reason: 'invalid_response' } : result;
}

export function unlinkIdentity(
  bearer: string, provider: AuthProvider, input: UnlinkIdentityRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<void>> {
  const parsed = AuthProviderSchema.safeParse(provider);
  if (!parsed.success) return Promise.resolve({ kind: 'invalid_input' });
  // Only closed provider enums become part of the URL. Successful 204 revokes
  // all sessions; the eventual UI must clear in-memory state across tabs.
  return identityMutation('/identities/' + parsed.data + '/unlink', input, UnlinkIdentityRequestSchema, 204,
    null, options, { bearer });
}

export async function loginWithPassword(
  input: LoginRequest, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<SessionData>> {
  const result = await identityMutation('/login', input, LoginRequestSchema, 200,
    SessionResponseSchema, options, null);
  return result.kind === 'success' && (!result.data.user.emailVerified || result.data.user.accountStatus !== 'ACTIVE')
    ? { kind: 'uncertain', reason: 'invalid_response' } : result;
}

/** Read-only existing auth.v1 self projection; no user ID supplied by client. */
export async function getIdentityProfile(
  bearer: string, options?: AuthRequestOptions,
): Promise<IdentityMutationResult<GetMeResponse['data']>> {
  if (!bearer || bearer.length > 16384 || /\s/.test(bearer)) return { kind: 'invalid_input' };
  const result = await fetchAuthWithDeadline('/api/v1/me', {
    method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + bearer },
    redirect: 'error', cache: 'no-store',
  }, options);
  if (result.kind === 'aborted') return { kind: 'aborted' };
  if (result.kind === 'timeout') return { kind: 'uncertain', reason: 'timeout' };
  if (result.kind === 'offline') return { kind: 'uncertain', reason: 'network' };
  const status = result.status ?? 0;
  if (status !== 200) {
    const code = AuthErrorCodeSchema.safeParse(parseApiError(result.json).code);
    return { kind: 'rejected', status, ...(code.success ? { code: code.data } : {}) };
  }
  const parsed = GetMeResponseSchema.safeParse(result.json);
  return parsed.success ? { kind: 'success', data: parsed.data.data } : { kind: 'uncertain', reason: 'invalid_response' };
}

/** P2-FE-04: existing auth.v1 self-only endpoints; no new API contract. */
export function patchAccountProfile(bearer: string, input: PatchMeRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<GetMeResponse['data']>> {
  return identityMutation('/me', input, PatchMeRequestSchema, 200, GetMeResponseSchema, options, { bearer }, 'PATCH');
}

export function acceptAccountConsent(bearer: string, input: PostConsentRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<PostConsentResponseData>> {
  return identityMutation('/me/consent', input, PostConsentRequestSchema, 200, PostConsentResponseSchema, options, { bearer });
}

async function readAccount<T>(path: string, bearer: string, schema: SafeParser<{ data: T }>, options?: AuthRequestOptions): Promise<IdentityMutationResult<T>> {
  if (!bearer || bearer.length > 16384 || /\s/.test(bearer)) return { kind: 'invalid_input' };
  const response = await fetchAuthWithDeadline(path, { method: 'GET', headers: { Accept: 'application/json', Authorization: 'Bearer ' + bearer }, redirect: 'error', cache: 'no-store' }, options);
  if (response.kind === 'aborted') return { kind: 'aborted' };
  if (response.kind === 'timeout') return { kind: 'uncertain', reason: 'timeout' };
  if (response.kind === 'offline') return { kind: 'uncertain', reason: 'network' };
  const status = response.status ?? 0;
  if (status !== 200) {
    const code = definitiveRejection(status, response.json);
    return { kind: 'rejected', status, ...(code ? { code } : {}), ...(status === 429 && response.retryAfterSeconds !== undefined ? { retryAfterSeconds: response.retryAfterSeconds } : {}) };
  }
  const parsed = schema.safeParse(response.json);
  return parsed.success ? { kind: 'success', data: parsed.data.data } : { kind: 'uncertain', reason: 'invalid_response' };
}

export function listAccountSessions(bearer: string, options?: AuthRequestOptions): Promise<IdentityMutationResult<GetSessionsResponseData>> {
  return readAccount('/api/v1/auth/sessions', bearer, GetSessionsResponseSchema, options);
}

export function revokeAccountSession(bearer: string, id: string, input: RevokeSessionRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<void>> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return Promise.resolve({ kind: 'invalid_input' });
  return identityMutation('/sessions/' + encodeURIComponent(id) + '/revoke', input, RevokeSessionRequestSchema, 204, null, options, { bearer });
}

export function exportAccountData(bearer: string, options?: AuthRequestOptions): Promise<IdentityMutationResult<DataExportResponseData>> {
  return readAccount('/api/v1/me/data-export', bearer, DataExportResponseSchema, options);
}

export function requestAccountDeletion(bearer: string, input: DeleteAccountRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<DeleteAccountResponseData>> {
  return identityMutation('/me/account/delete', input, DeleteAccountRequestSchema, 202, DeleteAccountResponseSchema, options, { bearer });
}

/** Existing auth.v1 password-change contract; successful 204 revokes all sessions. */
export function changeAccountPassword(bearer: string, input: PasswordChangeRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<void>> {
  return identityMutation('/password/change', input, PasswordChangeRequestSchema, 204, null, options, { bearer });
}

export function startPhoneVerification(bearer: string, input: PhoneStartRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<GenericMessageResponseData>> {
  return identityMutation('/phone/start', input, PhoneStartRequestSchema, 202, GenericMessageResponseSchema, options, { bearer });
}

export function verifyPhoneCode(bearer: string, input: PhoneVerifyRequest, options?: AuthRequestOptions): Promise<IdentityMutationResult<PhoneVerifyResponseData>> {
  return identityMutation('/phone/verify', input, PhoneVerifyRequestSchema, 200, PhoneVerifyResponseSchema, options, { bearer });
}

const EmptyAccountRequest: SafeParser<Record<string, never>> = {
  safeParse(value) {
    return value !== null && typeof value === 'object' && Object.keys(value).length === 0
      ? { success: true, data: {} } : { success: false };
  },
};

export const operationReceiptsEnabled = () => import.meta.env.DEV && import.meta.env.VITE_AUTH_OPERATION_RECEIPTS === 'true';
export const pagedExportEnabled = () => import.meta.env.DEV && import.meta.env.VITE_AUTH_PAGED_EXPORT === 'true';

export function reserveAccountOperation(bearer: string, input: AccountOperationReserve, options?: AuthRequestOptions): Promise<IdentityMutationResult<AccountOperationStatus>> {
  return identityMutation('/operations', input, AccountOperationReserveSchema, 201, AccountOperationStatusResponseSchema, options, { bearer });
}
export function readAccountOperationStatus(bearer: string, id: string, options?: AuthRequestOptions): Promise<IdentityMutationResult<AccountOperationStatus>> {
  if (!AccountOperationIdSchema.safeParse(id).success) return Promise.resolve({ kind: 'invalid_input' });
  return readAccount('/api/v1/auth/operations/' + id, bearer, AccountOperationStatusResponseSchema, options);
}
export function cancelAccountOperation(bearer: string, id: string, options?: AuthRequestOptions): Promise<IdentityMutationResult<AccountOperationStatus>> {
  if (!AccountOperationIdSchema.safeParse(id).success) return Promise.resolve({ kind: 'invalid_input' });
  return identityMutation('/operations/' + id + '/cancel', {}, EmptyAccountRequest, 200, AccountOperationStatusResponseSchema, options, { bearer });
}

export function startAccountExport(bearer: string, options?: AuthRequestOptions): Promise<IdentityMutationResult<AccountExportDescriptor>> {
  return identityMutation('/me/data-export/exports', {}, EmptyAccountRequest, 201, AccountExportDescriptorResponseSchema, options, { bearer });
}
export function readAccountExportPage(bearer: string, id: string, cursor: string | null, options?: AuthRequestOptions): Promise<IdentityMutationResult<AccountExportPage>> {
  if (!AccountOperationIdSchema.safeParse(id).success) return Promise.resolve({ kind: 'invalid_input' });
  return readAccount('/api/v1/me/data-export/exports/' + id + '/pages' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), bearer, AccountExportPageResponseSchema, options);
}
export function cancelAccountExport(bearer: string, id: string, options?: AuthRequestOptions): Promise<IdentityMutationResult<void>> {
  if (!AccountOperationIdSchema.safeParse(id).success) return Promise.resolve({ kind: 'invalid_input' });
  return identityMutation('/me/data-export/exports/' + id, {}, EmptyAccountRequest, 204, null, options, { bearer }, 'DELETE');
}

/** Assemble an exact, complete, account-bound snapshot in memory only. */
export async function downloadPagedAccountData(bearer: string, owner: string, current: () => boolean, options?: AuthRequestOptions): Promise<IdentityMutationResult<DataExportResponseData>> {
  const live = () => !options?.signal?.aborted && current();
  const invalid = { kind: 'uncertain', reason: 'invalid_response' } as const;
  if (!live()) return { kind: 'aborted' };
  const started = await startAccountExport(bearer, options);
  if (started.kind !== 'success') return started;
  const d = started.data;
  if (!live() || d.identityProfile.id !== owner || d.identityProfile.accountStatus !== 'ACTIVE') return invalid;
  const history: DataExportResponseData['consentHistory'] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let bytes = 0;
  try {
    for (let i = 0; i < 100; i++) {
      if (!live() || Date.parse(d.expiresAt) <= Date.now()) return invalid;
      const result = await readAccountExportPage(bearer, d.exportId, cursor, options);
      if (!live()) return { kind: 'aborted' };
      if (result.kind !== 'success') return result;
      const p = result.data;
      if (p.exportId !== d.exportId || p.offset !== history.length || p.totalRecords !== d.totalRecords) return invalid;
      for (const item of p.consentHistory) {
        const key = JSON.stringify(item);
        if (item.userId !== owner || seen.has(item.eventId)) return invalid;
        seen.add(item.eventId); history.push(item); bytes += new TextEncoder().encode(key).length;
      }
      if (bytes > 16 * 1024 * 1024 || history.length > 10000) return invalid;
      if (p.done) {
        if (history.length !== d.totalRecords || !live() || Date.parse(d.expiresAt) <= Date.now()) return invalid;
        const { identityProfile, linkedProviderTypes, accountStatus, exportedAt } = d;
        return { kind: 'success', data: { identityProfile, linkedProviderTypes, accountStatus, exportedAt, consentHistory: history } };
      }
      if (!p.nextCursor || p.nextCursor === cursor) return invalid;
      cursor = p.nextCursor;
    }
    return invalid;
  } finally {
    if (live()) await cancelAccountExport(bearer, d.exportId, options).catch(() => undefined);
  }
}
