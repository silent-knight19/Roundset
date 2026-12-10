import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { AuthSessionDto, AuthUserDto, SessionData, GoogleExchangeRequest, LoginRequest, AuthProvider as IdentityProvider, UnlinkIdentityRequest, AccountOperationReserve, AccountOperationStatus } from '@roundset/contracts';
import {
  exchangeGoogleProof, loginWithPassword, unlinkIdentity, operationReceiptsEnabled, reserveAccountOperation, cancelAccountOperation, readAccountOperationStatus,
  type IdentityMutationResult, type AuthRequestOptions, type LogoutAllResult, type LogoutResult,
} from '../lib/auth/authClient';
import {
  SessionCoordinator,
  type CoordinatorRefreshOptions,
  type SessionFence, type ReceiptProtocol,
} from '../lib/auth/sessionCoordinator';

export type AuthStatus =
  | 'loading'
  | 'unauthenticated'
  | 'authenticated'
  | 'relogin_required'
  | 'unavailable';

export type ReloginReason =
  | 'replay_detected'
  | 'uncertain_refresh'
  | 'session_mismatch'
  | 'forbidden'
  | 'malformed_response';

export interface AuthState {
  status: AuthStatus;
  user: AuthUserDto | null;
  session: AuthSessionDto | null;
  reloginReason: ReloginReason | null;
  error: string | null;
  crossTabSupported: boolean;
}

export interface AuthContextValue extends AuthState {
  getAccessToken: () => string | null;
  identityChangesAvailable: () => boolean;
  mutateIdentity: <T>(fence: SessionFence, request: (id?: string) => Promise<IdentityMutationResult<T>>, signal?: AbortSignal, spec?: AccountOperationReserve) => Promise<IdentityMutationResult<T>>;
  recoverIdentityOperation: (fence: SessionFence, cancel: boolean, signal?: AbortSignal) => Promise<IdentityMutationResult<AccountOperationStatus>>;
  terminateAccountMutation: <T>(fence: SessionFence, action: 'revoke' | 'delete' | 'change-password', request: (bearer: string, id?: string) => Promise<IdentityMutationResult<T>>, signal?: AbortSignal, spec?: AccountOperationReserve) => Promise<IdentityMutationResult<T>>;
  captureFence: () => SessionFence | null;
  isFenceCurrent: (fence: SessionFence) => boolean;
  authenticateGoogle: (fence: SessionFence, input: GoogleExchangeRequest, signal?: AbortSignal) => Promise<IdentityMutationResult<void>>;
  authenticatePassword: (fence: SessionFence, input: LoginRequest, signal?: AbortSignal) => Promise<IdentityMutationResult<void>>;
  unlink: (fence: SessionFence, provider: IdentityProvider, input: UnlinkIdentityRequest, signal?: AbortSignal) => Promise<IdentityMutationResult<void>>;
  refresh: (options?: CoordinatorRefreshOptions) => Promise<void>;
  logout: (options?: AuthRequestOptions) => Promise<LogoutResult>;
  logoutAll: (options?: AuthRequestOptions) => Promise<LogoutAllResult>;
}

function receiptProtocol(bearer: string | null, spec?: AccountOperationReserve, signal?: AbortSignal): ReceiptProtocol | undefined {
  if (!operationReceiptsEnabled() || !bearer || !spec) return undefined;
  return { action: spec.action, reserve: () => reserveAccountOperation(bearer, spec, { signal }),
    cancel: id => cancelAccountOperation(bearer, id, { signal }) };
}
const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  children: React.ReactNode;
  coordinator?: SessionCoordinator;
  skipInitialBootstrap?: boolean;
}

export function AuthProvider({
  children,
  coordinator: externalCoordinator,
  skipInitialBootstrap = false,
}: AuthProviderProps) {
  // Access JWT is strictly memory-only inside this ref.
  const accessTokenRef = useRef<string | null>(null);
  const mountedRef = useRef<boolean>(true);
  const coordinatorRef = useRef<SessionCoordinator | null>(null);

  if (!coordinatorRef.current) {
    coordinatorRef.current = externalCoordinator ?? new SessionCoordinator();
  }

  const [state, setState] = useState<AuthState>(() => ({
    status: skipInitialBootstrap ? 'unauthenticated' : 'loading',
    user: null,
    session: null,
    reloginReason: null,
    error: null,
    crossTabSupported: coordinatorRef.current?.crossTabSupported ?? false,
  }));

  const clearInMemorySession = useCallback(
    (
      nextStatus: Exclude<AuthStatus, 'authenticated'>,
      reloginReason: ReloginReason | null = null,
      error: string | null = null,
    ) => {
      accessTokenRef.current = null;
      if (!mountedRef.current) {
        return;
      }
      setState((prev) => ({
        ...prev,
        status: nextStatus,
        user: null,
        session: null,
        reloginReason,
        error,
      }));
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    const coordinator = coordinatorRef.current;
    if (!coordinator) {
      return;
    }

    coordinator.attachCallbacks({
      onExternalLogout: () => {
        clearInMemorySession('unauthenticated', null, null);
      },
      onExternalInvalidation: (reason) => {
        const mappedReason: ReloginReason =
          reason === 'replay_detected'
            ? 'replay_detected'
            : reason === 'uncertain_refresh'
              ? 'uncertain_refresh'
              : 'forbidden';
        const message =
          reason === 'replay_detected'
            ? 'Session invalidated due to replay detection. Please sign in again.'
            : reason === 'uncertain_refresh'
              ? 'Session refresh state is uncertain in another tab. Please sign in again.'
              : 'Session requires reauthentication. Please sign in again.';
        clearInMemorySession('relogin_required', mappedReason, message);
      },
    });

    setState(prev => ({ ...prev, crossTabSupported: coordinator.crossTabSupported }));
    return () => {
      mountedRef.current = false;
      accessTokenRef.current = null;
      coordinator.dispose();
    };
  }, [clearInMemorySession, externalCoordinator]);

  const applyRefreshOutcome = useCallback(
    async (options?: CoordinatorRefreshOptions): Promise<void> => {
      const coordinator = coordinatorRef.current;
      if (!coordinator) {
        return;
      }

      const initialFence = coordinator.captureFence();
      const { result, stale } = await coordinator.refresh(options);

      if (!mountedRef.current) {
        return;
      }

      // A changed cookie boundary must clear the old UI even if the
      // cross-tab notification has not arrived yet.
      if (!coordinator.hasCurrentBoundary()) {
        clearInMemorySession('relogin_required', 'forbidden', 'Session changed in another tab. Sign in again.');
        return;
      }
      // Stale async responses (e.g., completed after logout/logout-all) must never restore a session.
      if (stale || (result.kind === 'authenticated' && (!initialFence || !coordinator.isFenceCurrent(initialFence)))) {
        setState((prev) => {
          if (prev.status !== 'loading') {
            return prev;
          }
          return {
            ...prev,
            status: accessTokenRef.current ? 'authenticated' : 'unauthenticated',
          };
        });
        return;
      }

      switch (result.kind) {
        case 'authenticated': {
          accessTokenRef.current = result.data.accessToken;
          setState((prev) => ({
            ...prev,
            status: 'authenticated',
            user: result.data.user,
            session: result.data.session,
            reloginReason: null,
            error: null,
          }));
          break;
        }
        case 'unauthenticated': {
          clearInMemorySession('unauthenticated', null, null);
          break;
        }
        case 'replay_detected': {
          clearInMemorySession('relogin_required', 'replay_detected', result.error);
          break;
        }
        case 'relogin_required': {
          clearInMemorySession('relogin_required', 'forbidden', result.error);
          break;
        }
        case 'uncertain': {
          clearInMemorySession('relogin_required', 'uncertain_refresh', result.error);
          break;
        }
        case 'invalid': {
          clearInMemorySession('relogin_required', 'malformed_response', result.error);
          break;
        }
        case 'unavailable': {
          clearInMemorySession('unavailable', null, result.error);
          break;
        }
        case 'aborted': {
          // Never leave AuthContext stuck in 'loading' on pre-dispatch cancellation.
          setState((prev) => {
            if (prev.status !== 'loading') {
              return prev;
            }
            return {
              ...prev,
              status: accessTokenRef.current ? 'authenticated' : 'unauthenticated',
            };
          });
          break;
        }
      }
    },
    [clearInMemorySession],
  );

  // Initial session restoration on mount (StrictMode-safe via single-flight coordinator)
  useEffect(() => {
    if (skipInitialBootstrap) {
      return;
    }

    void applyRefreshOutcome();
  }, [applyRefreshOutcome, skipInitialBootstrap]);

  const refresh = useCallback(
    async (options?: CoordinatorRefreshOptions): Promise<void> => {
      if (mountedRef.current) {
        setState((prev) => ({
          ...prev,
          status: 'loading',
          error: null,
        }));
      }
      await applyRefreshOutcome(options);
    },
    [applyRefreshOutcome],
  );

  const logout = useCallback(
    async (options?: AuthRequestOptions): Promise<LogoutResult> => {
      const coordinator = coordinatorRef.current;
      if (!coordinator) {
        return { kind: 'error', error: 'Session coordinator unavailable' };
      }

      const currentToken = accessTokenRef.current;
      const result = await coordinator.logout({
        ...options,
        accessToken: currentToken,
      });

      if (result.kind === 'logged_out' || result.kind === 'already_logged_out') {
        clearInMemorySession('unauthenticated', null, null);
      } else if (result.kind === 'uncertain') {
        clearInMemorySession('relogin_required', 'uncertain_refresh', result.error);
      } else if (result.kind === 'mismatch') {
        // Backend rejected logout due to Bearer/cookie session mismatch (403);
        // server did not revoke session or clear cookies. Report honestly.
        accessTokenRef.current = null;
        if (mountedRef.current) {
          setState((prev) => ({
            ...prev,
            status: 'relogin_required',
            user: null,
            session: null,
            reloginReason: 'session_mismatch',
            error: result.error,
          }));
        }
      }

      return result;
    },
    [clearInMemorySession],
  );

  const logoutAll = useCallback(
    async (options?: AuthRequestOptions): Promise<LogoutAllResult> => {
      const coordinator = coordinatorRef.current;
      const currentToken = accessTokenRef.current;

      if (!coordinator || !currentToken || !state.user || !state.session) {
        clearInMemorySession('relogin_required', 'forbidden', 'Global sign-out was not confirmed. Sign in again.');
        return {
          kind: 'unauthenticated',
          status: 401,
          error: 'No active access token available for logout-all',
        };
      }

      const result = await coordinator.logoutAll({
        ...options,
        accessToken: currentToken,
        expected: { userId: state.user.id, sessionId: state.session.id },
      });

      if (result.kind === 'logged_out_all') {
        clearInMemorySession('unauthenticated', null, null);
      } else if (result.kind === 'uncertain' || result.kind === 'unauthenticated') {
        clearInMemorySession('relogin_required', 'uncertain_refresh', result.error);
      } else if (result.kind === 'error' && mountedRef.current) {
        setState((prev) => ({
          ...prev,
          error: result.error,
        }));
      }

      return result;
    },
    [clearInMemorySession, state.user, state.session],
  );

  const getAccessToken = useCallback(() =>
    coordinatorRef.current?.hasCurrentBoundary() ? accessTokenRef.current : null, []);
  const identityChangesAvailable = useCallback(() => coordinatorRef.current?.identityChangesAvailable() === true, []);
  const mutateIdentity = useCallback(<T,>(fence: SessionFence, request: (id?: string) => Promise<IdentityMutationResult<T>>, signal?: AbortSignal, spec?: AccountOperationReserve) =>
    coordinatorRef.current?.identityMutation(fence, request, signal, receiptProtocol(getAccessToken(), spec, signal)) ?? Promise.resolve({ kind: 'aborted' } as const), [getAccessToken]);
  const recoverIdentityOperation = useCallback(async (fence: SessionFence, cancel: boolean, signal?: AbortSignal): Promise<IdentityMutationResult<AccountOperationStatus>> => {
    const bearer = getAccessToken();
    const coordinator = coordinatorRef.current;
    if (!operationReceiptsEnabled() || !bearer || !coordinator) return { kind: 'aborted' };
    const result = await coordinator.recoverIdentityOperation(fence,
      id => readAccountOperationStatus(bearer, id, { signal }),
      cancel ? id => cancelAccountOperation(bearer, id, { signal }) : undefined, signal);
    if (result.kind === 'success' && mountedRef.current) setState(prev => ({ ...prev }));
    return result;
  }, [getAccessToken]);
  const captureFence = useCallback(() => coordinatorRef.current?.captureFence() ?? null, []);
  const isFenceCurrent = useCallback((fence: SessionFence) =>
    coordinatorRef.current?.isFenceCurrent(fence) === true, []);

  const authenticate = useCallback(async (
    fence: SessionFence, request: () => Promise<IdentityMutationResult<SessionData>>, signal?: AbortSignal,
  ): Promise<IdentityMutationResult<void>> => {
    const coordinator = coordinatorRef.current;
    if (!coordinator || !mountedRef.current || accessTokenRef.current || !coordinator.isFenceCurrent(fence)) {
      return { kind: 'aborted' };
    }
    const outcome = await coordinator.explicitMutation(fence, 'login', request, signal);
    if (outcome.result.kind === 'uncertain') {
      clearInMemorySession('relogin_required', 'uncertain_refresh', 'Sign-in outcome could not be confirmed. Sign in again.');
      return outcome.result;
    }
    if (outcome.result.kind !== 'success') return outcome.result;
    if (!mountedRef.current || !outcome.fence || !coordinator.isFenceCurrent(outcome.fence)) return { kind: 'aborted' };
    const { data } = outcome.result;
    accessTokenRef.current = data.accessToken;
    setState(prev => ({ ...prev, status: 'authenticated', user: data.user,
      session: data.session, reloginReason: null, error: null }));
    return { kind: 'success', data: undefined };
  }, [clearInMemorySession]);

  const authenticateGoogle = useCallback((fence: SessionFence, input: GoogleExchangeRequest, signal?: AbortSignal) =>
    authenticate(fence, () => exchangeGoogleProof(input, { signal }), signal), [authenticate]);
  const authenticatePassword = useCallback((fence: SessionFence, input: LoginRequest, signal?: AbortSignal) =>
    authenticate(fence, () => loginWithPassword(input, { signal }), signal), [authenticate]);

  const unlink = useCallback(async (fence: SessionFence, provider: IdentityProvider,
    input: UnlinkIdentityRequest, signal?: AbortSignal): Promise<IdentityMutationResult<void>> => {
    const coordinator = coordinatorRef.current;
    const bearer = getAccessToken();
    if (!coordinator || !bearer || !coordinator.isFenceCurrent(fence)) return { kind: 'aborted' };
    const outcome = await coordinator.explicitMutation(fence, 'unlink',
      operationId => unlinkIdentity(bearer, provider, input, { signal, operationId }), signal, receiptProtocol(bearer, { action: 'UNLINK_IDENTITY', target: provider }, signal));
    if (outcome.result.kind === 'success') {
      clearInMemorySession('unauthenticated');
    } else if (outcome.result.kind === 'uncertain') {
      clearInMemorySession('relogin_required', 'uncertain_refresh', 'Identity change outcome is uncertain. Sign in again.');
    }
    return outcome.result;
  }, [clearInMemorySession, getAccessToken]);

  const terminateAccountMutation = useCallback(async <T,>(fence: SessionFence, action: 'revoke' | 'delete' | 'change-password',
    request: (bearer: string, id?: string) => Promise<IdentityMutationResult<T>>, signal?: AbortSignal, spec?: AccountOperationReserve): Promise<IdentityMutationResult<T>> => {
    const coordinator = coordinatorRef.current;
    const bearer = getAccessToken();
    if (!coordinator || !bearer || !coordinator.isFenceCurrent(fence)) return { kind: 'aborted' };
    const outcome = await coordinator.explicitMutation(fence, 'terminate', id => request(bearer, id), signal, receiptProtocol(bearer, spec, signal));
    // Never clear a newer sign-in's credentials on a late response.
    if (accessTokenRef.current === bearer) {
      if (outcome.result.kind === 'success') clearInMemorySession('relogin_required', null,
        action === 'delete' ? 'Deletion request accepted. Account deletion is pending; permanent deletion is not confirmed.' :
          action === 'change-password' ? 'Password changed. All sessions were revoked. Sign in again.' : 'This session was revoked. Sign in again.');
      else if (outcome.result.kind === 'uncertain') clearInMemorySession('relogin_required', 'uncertain_refresh', 'Account operation outcome is unconfirmed. Do not retry the same proof.');
    }
    return outcome.result;
  }, [clearInMemorySession, getAccessToken]);

  const value = useMemo<AuthContextValue>(
    () => ({
      ...state,
      getAccessToken, identityChangesAvailable, mutateIdentity, recoverIdentityOperation, terminateAccountMutation, captureFence, isFenceCurrent, authenticateGoogle, authenticatePassword, unlink,
      refresh,
      logout,
      logoutAll,
    }),
    [state, getAccessToken, identityChangesAvailable, mutateIdentity, recoverIdentityOperation, terminateAccountMutation, captureFence, isFenceCurrent, authenticateGoogle, authenticatePassword, unlink, refresh, logout, logoutAll],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
