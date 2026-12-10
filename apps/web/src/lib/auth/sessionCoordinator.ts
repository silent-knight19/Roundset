import { AccountOperationIdSchema, AccountOperationActionSchema, type AccountOperationAction, type AccountOperationStatus } from '@roundset/contracts';
import {
  logoutAllSessions,
  logoutSession,
  refreshSession,
  type AuthRequestOptions,
  type LogoutAllResult,
  type LogoutResult,
  type RefreshSessionResult,
  type IdentityMutationResult,
} from './authClient';

export const AUTH_REFRESH_LOCK_NAME = 'roundset:auth:refresh';
export const AUTH_BROADCAST_CHANNEL_NAME = 'roundset:auth:channel';
export const AUTH_SYNC_MARKER_KEY = 'roundset:auth:sync_marker';
// Noncredential random event boundary; never a user ID, session ID or token.
export const AUTH_SESSION_BOUNDARY_KEY = 'roundset:auth:boundary';
export const AUTH_IDENTITY_PENDING_KEY = 'roundset:auth:identity_pending';
export interface ReceiptProtocol {
  action: AccountOperationAction;
  reserve: () => Promise<IdentityMutationResult<AccountOperationStatus>>;
  cancel: (id: string) => Promise<IdentityMutationResult<AccountOperationStatus>>;
}
type OperationLookup = (id: string) => Promise<IdentityMutationResult<AccountOperationStatus>>;
function parsePendingReceipt(raw: string | null): { operationId: string; action: AccountOperationAction } | null {
  try {
    const data = JSON.parse(raw ?? 'null');
    if (!data || Object.keys(data).length !== 2) return null;
    const id = AccountOperationIdSchema.safeParse(data.operationId);
    const action = AccountOperationActionSchema.safeParse(data.action);
    return id.success && action.success ? { operationId: id.data, action: action.data } : null;
  } catch { return null; }
}
export interface SessionFence { generation: number; boundary: string | null }
export const DEFAULT_LOCK_TIMEOUT_MS = 5000;

export type AuthBroadcastEvent =
  | {
      type: 'LOGOUT';
      senderId: string;
      boundary?: string | null;
    }
  | {
      type: 'LOGOUT_ALL';
      senderId: string;
      boundary?: string | null;
    }
  | { type: 'SESSION_REPLACED'; senderId: string; boundary: string }
  | {
      type: 'SESSION_INVALIDATED';
      senderId: string;
      reason: 'replay_detected' | 'relogin_required' | 'uncertain_refresh';
      boundary?: string | null;
    };

export type CrossTabSyncStatus =
  | 'in_progress'
  | 'uncertain'
  | 'replay_detected'
  | 'relogin_required';

interface CrossTabSyncMarker {
  status: CrossTabSyncStatus;
  at: number;
}

export interface SessionCoordinatorCallbacks {
  onExternalLogout: (reason: 'logout' | 'logout_all') => void;
  onExternalInvalidation: (
    reason: 'replay_detected' | 'relogin_required' | 'uncertain_refresh',
  ) => void;
}

export interface CoordinatorRefreshOptions extends AuthRequestOptions {
  lockTimeoutMs?: number;
}

function createTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

export function isWebLocksSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.locks !== 'undefined' &&
    typeof navigator.locks.request === 'function'
  );
}

export function isBroadcastChannelSupported(): boolean {
  return typeof BroadcastChannel !== 'undefined';
}

function readBoundary(): string | null | undefined {
  try { return localStorage.getItem(AUTH_SESSION_BOUNDARY_KEY); }
  catch { return undefined; }
}

function writeCrossTabSyncMarker(marker: CrossTabSyncMarker): boolean {
  try {
    if (typeof localStorage === 'undefined') {
      return false;
    }
    localStorage.setItem(AUTH_SYNC_MARKER_KEY, JSON.stringify(marker));
    return true;
  } catch {
    return false;
  }
}

function clearCrossTabSyncMarker(): boolean {
  try {
    if (typeof localStorage === 'undefined') {
      return false;
    }
    localStorage.removeItem(AUTH_SYNC_MARKER_KEY);
    return true;
  } catch {
    return false;
  }
}

function readCrossTabSyncMarker(): {
  ok: true;
  marker: CrossTabSyncMarker | null;
} | {
  ok: false;
} {
  try {
    if (typeof localStorage === 'undefined') {
      return { ok: false };
    }
    const raw = localStorage.getItem(AUTH_SYNC_MARKER_KEY);
    if (!raw) {
      return { ok: true, marker: null };
    }
    const parsed = JSON.parse(raw) as Partial<CrossTabSyncMarker> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.at !== 'number' ||
      (parsed.status !== 'in_progress' &&
        parsed.status !== 'uncertain' &&
        parsed.status !== 'replay_detected' &&
        parsed.status !== 'relogin_required')
    ) {
      // Corrupt marker is treated conservatively as unresolved uncertainty.
      return { ok: true, marker: { status: 'uncertain', at: Date.now() } };
    }
    return { ok: true, marker: parsed as CrossTabSyncMarker };
  } catch {
    return { ok: false };
  }
}

function markerToBlockedResult(status: CrossTabSyncStatus): RefreshSessionResult {
  if (status === 'replay_detected') {
    return {
      kind: 'replay_detected',
      status: 401,
      error: 'Session replay detected; please sign in again.',
    };
  }
  if (status === 'relogin_required') {
    return {
      kind: 'relogin_required',
      status: 403,
      error: 'Session requires reauthentication; please sign in again.',
    };
  }
  if (status === 'in_progress') {
    return {
      kind: 'uncertain',
      reason: 'interrupted_rotation',
      error: 'Previous session rotation was interrupted or unresolved; please sign in again.',
    };
  }
  return {
    kind: 'uncertain',
    reason: 'network',
    error: 'Previous session refresh outcome is unresolved; please sign in again.',
  };
}

/**
 * Coordinates single-flight refresh within the tab, bounded cross-tab Web Locks
 * serialization when supported, credential-free persistent rotation/uncertainty
 * markers + BroadcastChannel invalidation notifications, and operation-bound
 * monotonic generation fencing so stale async responses cannot restore a
 * logged-out session.
 *
 * Integration requirement for future explicit-login tickets (P2-FE-03 / P2-AUTH-02 / P2-AUTH-03b):
 * Call `acknowledgeExplicitAuthentication()` ONLY after a verified `200 SessionResponse`
 * from an explicit fresh login or Google exchange so any unresolved refresh-uncertainty
 * marker from an earlier session is safely cleared.
 */
export class SessionCoordinator {
  private readonly tabId = createTabId();
  private inFlightRefresh: {
    generation: number;
    promise: Promise<RefreshSessionResult>;
  } | null = null;
  private generation = 0;
  private knownBoundary = readBoundary();
  private explicitInFlight = false;
  private inMemoryUnresolvedState: CrossTabSyncStatus | null = null;
  private channel: BroadcastChannel | null = null;
  private callbacks: SessionCoordinatorCallbacks | null = null;

  // Storage events carry no authority or credentials. Read the actual
  // current boundary rather than trusting delayed event payloads.
  private readonly onBoundaryStorage = (event: StorageEvent) => {
    if (event.key !== AUTH_SESSION_BOUNDARY_KEY && event.key !== null) return;
    const boundary = readBoundary();
    if (boundary === this.knownBoundary) return;
    this.knownBoundary = boundary;
    this.observedStorageBoundary = boundary;
    this.inMemoryUnresolvedState = 'relogin_required';
    this.bumpGeneration();
    this.callbacks?.onExternalInvalidation('relogin_required');
  };

  private observedStorageBoundary: string | null | undefined;
  private channelFailed = false;
  public get crossTabSupported(): boolean {
    return isWebLocksSupported() && isBroadcastChannelSupported() && !this.channelFailed;
  }

  constructor(callbacks?: SessionCoordinatorCallbacks) {
    if (callbacks) {
      this.attachCallbacks(callbacks);
    }
  }

  private ensureChannel(): void {
    if (!this.channel && !this.channelFailed && isBroadcastChannelSupported()) {
      try { this.channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL_NAME); }
      catch { this.channelFailed = true; return; }
      this.channel.onmessage = (event: MessageEvent<unknown>) => {
        const msg = event.data as Partial<AuthBroadcastEvent> | null;
        if (!msg || typeof msg !== 'object' || msg.senderId === this.tabId) {
          return;
        }

        // Ignore delayed notifications for a superseded cookie boundary.
        if (msg.boundary !== undefined && msg.boundary !== readBoundary()) return;
        const alreadyObserved = msg.boundary !== undefined && msg.boundary === this.knownBoundary;
        if (msg.boundary !== undefined) this.knownBoundary = msg.boundary;

        if (alreadyObserved && (msg.type === 'SESSION_REPLACED' || msg.type === 'LOGOUT' || msg.type === 'LOGOUT_ALL')) return;
        if (msg.type === 'SESSION_REPLACED') {
          this.inMemoryUnresolvedState = 'relogin_required';
          this.bumpGeneration();
          this.callbacks?.onExternalInvalidation('relogin_required');
        } else if (msg.type === 'LOGOUT') {
          this.inMemoryUnresolvedState = null;
          this.bumpGeneration();
          this.callbacks?.onExternalLogout('logout');
        } else if (msg.type === 'LOGOUT_ALL') {
          this.inMemoryUnresolvedState = null;
          this.bumpGeneration();
          this.callbacks?.onExternalLogout('logout_all');
        } else if (
          msg.type === 'SESSION_INVALIDATED' &&
          (msg.reason === 'replay_detected' ||
            msg.reason === 'relogin_required' ||
            msg.reason === 'uncertain_refresh')
        ) {
          const status = msg.reason === 'uncertain_refresh' ? 'uncertain' : msg.reason;
          // Boundary invalidation may have arrived via storage first. For
          // same-boundary refresh failures, a newer in-progress operation
          // supersedes a delayed notification about the earlier marker.
          const marker = readCrossTabSyncMarker();
          if (alreadyObserved && (this.observedStorageBoundary === msg.boundary ||
              this.inMemoryUnresolvedState === status ||
              (marker.ok && marker.marker?.status === 'in_progress'))) return;
          this.inMemoryUnresolvedState = status;
          this.bumpGeneration();
          this.callbacks?.onExternalInvalidation(msg.reason);
        }
      };
    }
  }

  public attachCallbacks(callbacks: SessionCoordinatorCallbacks): void {
    this.callbacks = callbacks;
    this.ensureChannel();
    if (typeof window !== 'undefined') window.addEventListener('storage', this.onBoundaryStorage);
  }

  public dispose(): void {
    if (typeof window !== 'undefined') window.removeEventListener('storage', this.onBoundaryStorage);
    if (this.channel) {
      this.channel.onmessage = null;
      this.channel.close();
      this.channel = null;
    }
    this.callbacks = null;
  }

  public hasCurrentBoundary(): boolean {
    const boundary = readBoundary();
    return boundary !== undefined && this.knownBoundary === boundary;
  }

  public captureFence(): SessionFence | null {
    const boundary = readBoundary();
    if (boundary === undefined || boundary !== this.knownBoundary) return null;
    return { generation: this.generation, boundary };
  }

  public isFenceCurrent(fence: SessionFence): boolean {
    return fence.generation === this.generation && fence.boundary === readBoundary();
  }

  private publishBoundary(): string | undefined {
    const next = createTabId();
    try {
      localStorage.setItem(AUTH_SESSION_BOUNDARY_KEY, next);
      this.knownBoundary = next;
      this.observedStorageBoundary = undefined;
      return next;
    } catch {
      return undefined;
    }
  }

  /** Waiters that time out or abort cannot dispatch later. Cookie writers share
   * the existing refresh Web Lock; unlike refresh, explicit sign-in/unlink
   * fails closed when coordination is unavailable. */
  private withCookieLock<T>(work: () => Promise<T>, blocked: T, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted || !isWebLocksSupported()) return Promise.resolve(blocked);
    return new Promise<T>(resolve => {
      let cancelled = false;
      let acquired = false;
      const finishWaiting = () => {
        if (acquired) return;
        cancelled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finishWaiting);
        resolve(blocked);
      };
      const timer = setTimeout(finishWaiting, DEFAULT_LOCK_TIMEOUT_MS);
      signal?.addEventListener('abort', finishWaiting, { once: true });
      const onLockError = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finishWaiting);
        resolve(blocked);
      };
      try {
        Promise.resolve(navigator.locks.request(AUTH_REFRESH_LOCK_NAME, async () => {
          if (cancelled || signal?.aborted) return blocked;
          acquired = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', finishWaiting);
          return work();
        })).then(resolve, onLockError);
      } catch { onLockError(); }
    });
  }

  /** Only a validated, explicitly requested session mutation can clear a
   * prior uncertainty marker. Never retry an ambiguous cookie write. */
  public async explicitMutation<T>(
    fence: SessionFence, kind: 'login' | 'unlink' | 'terminate',
    request: (operationId?: string) => Promise<IdentityMutationResult<T>>, signal?: AbortSignal, protocol?: ReceiptProtocol,
  ): Promise<{ result: IdentityMutationResult<T>; fence: SessionFence | null }> {
    this.ensureChannel();
    const blocked = { result: { kind: 'aborted' } as const, fence: null };
    if (!this.crossTabSupported || this.explicitInFlight || !this.isFenceCurrent(fence)) return blocked;
    this.explicitInFlight = true;
    try {
      return await this.withCookieLock(async () => {
        if (signal?.aborted || !this.isFenceCurrent(fence) || (kind !== 'login' && !this.identityChangesAvailable())) return blocked;
        const prior = readCrossTabSyncMarker();
        if (!prior.ok || !writeCrossTabSyncMarker({ status: 'in_progress', at: Date.now() })) return blocked;
        if (kind !== 'login') {
          try { localStorage.setItem(AUTH_IDENTITY_PENDING_KEY, 'pending'); }
          catch {
            if (prior.marker) writeCrossTabSyncMarker(prior.marker); else clearCrossTabSyncMarker();
            return blocked;
          }
        }
        let result: IdentityMutationResult<T>;
        try { result = protocol ? await this.requestWithReceipt(fence, request, protocol, signal) : await request(); }
        catch { result = { kind: 'uncertain', reason: 'network' }; }

        if (kind !== 'login' && result.kind !== 'uncertain' && this.isFenceCurrent(fence)) {
          try { localStorage.removeItem(AUTH_IDENTITY_PENDING_KEY); }
          catch { result = { kind: 'uncertain', reason: 'invalid_response' }; }
        }
        // A definitive rejection did not change cookies. Restore the previous
        // unresolved marker rather than treating failed proof as fresh login.
        if (result.kind !== 'success' && result.kind !== 'uncertain' && this.isFenceCurrent(fence)) {
          const restored = prior.marker ? writeCrossTabSyncMarker(prior.marker) : clearCrossTabSyncMarker();
          if (restored) return { result, fence: this.captureFence() };
          result = { kind: 'uncertain', reason: 'invalid_response' };
        }
        const current = this.isFenceCurrent(fence);
        this.bumpGeneration();
        const boundary = this.publishBoundary();
        if (result.kind === 'success' && current && boundary !== undefined && !signal?.aborted &&
            clearCrossTabSyncMarker()) {
          this.inMemoryUnresolvedState = null;
          this.broadcast(kind === 'login'
            ? { type: 'SESSION_REPLACED', senderId: this.tabId, boundary }
            : { type: 'LOGOUT_ALL', senderId: this.tabId, boundary });
          return { result, fence: this.captureFence() };
        }
        this.inMemoryUnresolvedState = 'uncertain';
        writeCrossTabSyncMarker({ status: 'uncertain', at: Date.now() });
        this.broadcast({ type: 'SESSION_INVALIDATED', senderId: this.tabId,
          reason: 'uncertain_refresh', ...(boundary !== undefined ? { boundary } : {}) });
        return { result: { kind: 'uncertain', reason: 'invalid_response' } as const, fence: null };
      }, blocked, signal);
    } finally {
      this.explicitInFlight = false;
    }
  }

  private async requestWithReceipt<T>(fence: SessionFence, request: (id?: string) => Promise<IdentityMutationResult<T>>,
    protocol: ReceiptProtocol, signal?: AbortSignal): Promise<IdentityMutationResult<T>> {
    const invalid = { kind: 'uncertain', reason: 'invalid_response' } as const;
    const reservation = await protocol.reserve();
    // No sensitive mutation has been dispatched; an orphan reservation expires server-side.
    if (reservation.kind !== 'success') return { kind: 'aborted' };
    const r = reservation.data;
    if (r.action !== protocol.action || r.state !== 'RESERVED' || Date.parse(r.expiresAt) <= Date.now()) return { kind: 'aborted' };
    if (!this.isFenceCurrent(fence) || signal?.aborted) return { kind: 'aborted' };
    const marker = JSON.stringify({ operationId: r.operationId, action: r.action });
    try { localStorage.setItem(AUTH_IDENTITY_PENDING_KEY, marker); }
    catch { return { kind: 'aborted' }; }
    const current = () => this.isFenceCurrent(fence) && !signal?.aborted && localStorage.getItem(AUTH_IDENTITY_PENDING_KEY) === marker;
    if (!current()) return invalid;
    const result = await request(r.operationId);
    if (!current()) return invalid;
    if (result.kind === 'success' || result.kind === 'uncertain') return result;
    // A rejection alone does not prove that a prior concurrent execution failed.
    const cancelled = await protocol.cancel(r.operationId);
    return current() && cancelled.kind === 'success' && cancelled.data.operationId === r.operationId &&
      cancelled.data.action === r.action && cancelled.data.state === 'CANCELLED' ? result : invalid;
  }

  public async recoverIdentityOperation(fence: SessionFence, read: OperationLookup, cancel?: OperationLookup,
    signal?: AbortSignal): Promise<IdentityMutationResult<AccountOperationStatus>> {
    this.ensureChannel();
    const blocked = { kind: 'aborted' } as const;
    const invalid = { kind: 'uncertain', reason: 'invalid_response' } as const;
    if (!this.crossTabSupported || !this.isFenceCurrent(fence)) return blocked;
    return this.withCookieLock<IdentityMutationResult<AccountOperationStatus>>(async () => {
      try {
        const raw = localStorage.getItem(AUTH_IDENTITY_PENDING_KEY);
        const pending = parsePendingReceipt(raw);
        const current = () => this.isFenceCurrent(fence) && !signal?.aborted && localStorage.getItem(AUTH_IDENTITY_PENDING_KEY) === raw;
        if (!pending || !current()) return blocked;
        let result = await read(pending.operationId);
        const matches = (value: IdentityMutationResult<AccountOperationStatus>) => value.kind === 'success' &&
          value.data.operationId === pending.operationId && value.data.action === pending.action;
        if (!current() || !matches(result) || result.kind !== 'success') return invalid;
        if (result.data.state === 'RESERVED' && cancel) result = await cancel(pending.operationId);
        if (!current() || !matches(result) || result.kind !== 'success') return invalid;
        if (result.data.state === 'COMMITTED' || result.data.state === 'CANCELLED') localStorage.removeItem(AUTH_IDENTITY_PENDING_KEY);
        return result;
      } catch { return invalid; }
    }, blocked, signal);
  }

  public identityChangesAvailable(): boolean {
    try { return this.crossTabSupported && localStorage.getItem(AUTH_IDENTITY_PENDING_KEY) === null; }
    catch { return false; }
  }

  /** No existing API can settle a possibly outstanding identity write.
   * Keep a browser-wide, noncredential gate across navigation/reload/sign-in. */
  public async identityMutation<T>(
    fence: SessionFence, request: (operationId?: string) => Promise<IdentityMutationResult<T>>, signal?: AbortSignal, protocol?: ReceiptProtocol,
  ): Promise<IdentityMutationResult<T>> {
    this.ensureChannel();
    const blocked = { kind: 'aborted' } as const;
    if (!this.identityChangesAvailable() || !this.isFenceCurrent(fence)) return blocked;
    return this.withCookieLock<IdentityMutationResult<T>>(async () => {
      if (signal?.aborted || !this.isFenceCurrent(fence) || !this.identityChangesAvailable()) return blocked;
      try { localStorage.setItem(AUTH_IDENTITY_PENDING_KEY, 'pending'); }
      catch { return blocked; }
      let result: IdentityMutationResult<T>;
      try { result = protocol ? await this.requestWithReceipt(fence, request, protocol, signal) : await request(); }
      catch { result = { kind: 'uncertain', reason: 'network' }; }
      if (result.kind !== 'uncertain' && this.isFenceCurrent(fence)) {
        try { localStorage.removeItem(AUTH_IDENTITY_PENDING_KEY); return result; }
        catch { /* Keep fail-closed disposition if storage cannot be updated. */ }
      }
      return { kind: 'uncertain', reason: 'invalid_response' };
    }, blocked, signal);
  }

  public getGeneration(): number {
    return this.generation;
  }

  public bumpGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  /**
   * Clears unresolved uncertainty only after an explicit fresh authentication
   * succeeds (reserved for future login/Google-exchange tickets).
   */
  public acknowledgeExplicitAuthentication(): void {
    this.inMemoryUnresolvedState = null;
    if (isWebLocksSupported()) {
      clearCrossTabSyncMarker();
    }
  }

  private broadcast(event: AuthBroadcastEvent): void {
    if (!this.channel) {
      return;
    }
    try {
      this.channel.postMessage(event);
    } catch {
      // Ignore closed channel errors during teardown
    }
  }

  private resolveRotationMarker(
    result: RefreshSessionResult,
    usePersistentMarker: boolean,
  ): void {
    if (result.kind === 'authenticated' || result.kind === 'unauthenticated') {
      // Definitive server outcome: active session restored or server confirmed no session.
      this.inMemoryUnresolvedState = null;
      if (usePersistentMarker) {
        clearCrossTabSyncMarker();
      }
      return;
    }

    if (result.kind === 'replay_detected') {
      this.inMemoryUnresolvedState = 'replay_detected';
      if (usePersistentMarker) {
        writeCrossTabSyncMarker({ status: 'replay_detected', at: Date.now() });
      }
      this.broadcast({
        type: 'SESSION_INVALIDATED',
        senderId: this.tabId,
        reason: 'replay_detected',
        ...(this.knownBoundary !== undefined ? { boundary: this.knownBoundary } : {}),
      });
      return;
    }

    if (result.kind === 'relogin_required') {
      this.inMemoryUnresolvedState = 'relogin_required';
      if (usePersistentMarker) {
        writeCrossTabSyncMarker({ status: 'relogin_required', at: Date.now() });
      }
      this.broadcast({
        type: 'SESSION_INVALIDATED',
        senderId: this.tabId,
        reason: 'relogin_required',
        ...(this.knownBoundary !== undefined ? { boundary: this.knownBoundary } : {}),
      });
      return;
    }

    if (result.kind === 'uncertain' || result.kind === 'invalid') {
      this.inMemoryUnresolvedState = 'uncertain';
      if (usePersistentMarker) {
        writeCrossTabSyncMarker({ status: 'uncertain', at: Date.now() });
      }
      this.broadcast({
        type: 'SESSION_INVALIDATED',
        senderId: this.tabId,
        reason: 'uncertain_refresh',
        ...(this.knownBoundary !== undefined ? { boundary: this.knownBoundary } : {}),
      });
    }
  }

  private executeWithBoundedLock(
    opGeneration: number,
    options?: CoordinatorRefreshOptions,
  ): Promise<RefreshSessionResult> {
    if (options?.signal?.aborted) {
      return Promise.resolve({ kind: 'aborted' });
    }

    if (readBoundary() === undefined) return Promise.resolve({ kind: 'uncertain', reason: 'coordination_storage_unavailable', error: 'Session coordination storage is unavailable.' });
    if (!this.hasCurrentBoundary()) {
      return Promise.resolve({ kind: 'relogin_required', status: 403, error: 'Session changed in another tab. Sign in again.' });
    }
    if (this.inMemoryUnresolvedState) {
      return Promise.resolve(markerToBlockedResult(this.inMemoryUnresolvedState));
    }

    if (!isWebLocksSupported()) {
      if (this.generation !== opGeneration) {
        return Promise.resolve({ kind: 'aborted' });
      }
      const readResult = readCrossTabSyncMarker();
      if (!readResult.ok) {
        return Promise.resolve({
          kind: 'uncertain',
          reason: 'coordination_storage_unavailable',
          error:
            'Cross-tab coordination storage is unavailable; please sign in again.',
        });
      }
      if (readResult.marker) {
        this.inMemoryUnresolvedState = readResult.marker.status;
        return Promise.resolve(markerToBlockedResult(readResult.marker.status));
      }
      return refreshSession(options);
    }

    const lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;

    return new Promise<RefreshSessionResult>((resolve) => {
      let settled = false;
      let waiterCancelled = false;

      const finish = (res: RefreshSessionResult) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(lockTimer);
        options?.signal?.removeEventListener('abort', onPreLockAbort);
        resolve(res);
      };

      const onPreLockAbort = () => {
        waiterCancelled = true;
        finish({ kind: 'aborted' });
      };

      const lockTimer = setTimeout(() => {
        waiterCancelled = true;
        finish({
          kind: 'uncertain',
          reason: 'lock_timeout',
          error: `Timed out waiting for refresh lock after ${lockTimeoutMs}ms`,
        });
      }, lockTimeoutMs);

      options?.signal?.addEventListener('abort', onPreLockAbort, { once: true });

      Promise.resolve(
        navigator.locks.request(AUTH_REFRESH_LOCK_NAME, async () => {
          // Timed-out or cancelled waiters must never dispatch after lock acquisition.
          if (waiterCancelled || settled || this.generation !== opGeneration || !this.hasCurrentBoundary()) {
            return { kind: 'aborted' } satisfies RefreshSessionResult;
          }

          clearTimeout(lockTimer);
          options?.signal?.removeEventListener('abort', onPreLockAbort);

          if (this.inMemoryUnresolvedState) {
            return markerToBlockedResult(this.inMemoryUnresolvedState);
          }

          // Synchronously read persistent coordination marker inside the lock.
          // Unresolved markers block originating tab, newly opened tabs, and reloads.
          const readResult = readCrossTabSyncMarker();
          if (!readResult.ok) {
            return {
              kind: 'uncertain',
              reason: 'coordination_storage_unavailable',
              error:
                'Cross-tab coordination storage is unavailable; please sign in again.',
            } satisfies RefreshSessionResult;
          }

          if (readResult.marker) {
            this.inMemoryUnresolvedState = readResult.marker.status;
            return markerToBlockedResult(readResult.marker.status);
          }

          // Persist credential-free in-progress rotation marker before dispatch.
          const wroteInProgress = writeCrossTabSyncMarker({
            status: 'in_progress',
            at: Date.now(),
          });
          if (!wroteInProgress) {
            return {
              kind: 'uncertain',
              reason: 'coordination_storage_unavailable',
              error:
                'Failed to persist rotation coordination marker; please sign in again.',
            } satisfies RefreshSessionResult;
          }

          const res = await refreshSession(options);
          if (this.generation === opGeneration && this.hasCurrentBoundary()) {
            this.resolveRotationMarker(res, true);
          }
          return res;
        }),
      )
        .then((res) => {
          finish(res);
        })
        .catch(() => {
          finish({
            kind: 'uncertain',
            reason: 'network',
            error: 'Failed to acquire refresh lock; session state uncertain',
          });
        });
    });
  }

  /**
   * Executes a single-flight session refresh.
   * Generation ownership is bound to the in-flight operation itself:
   * callers arriving after generation invalidation never accept an older
   * operation's result and do not automatically dispatch a replacement refresh.
   */
  public refresh(options?: CoordinatorRefreshOptions): Promise<{
    result: RefreshSessionResult;
    stale: boolean;
  }> {
    if (this.inFlightRefresh) {
      if (this.inFlightRefresh.generation !== this.generation) {
        return Promise.resolve({
          result: { kind: 'aborted' },
          stale: true,
        });
      }

      const joinedOp = this.inFlightRefresh;
      return joinedOp.promise.then((result) => ({
        result,
        stale: this.generation !== joinedOp.generation || !this.hasCurrentBoundary(),
      }));
    }

    this.ensureChannel();
    const opGeneration = this.generation;
    const promise = this.executeWithBoundedLock(opGeneration, options)
      .then((result) => {
        if (!isWebLocksSupported() && this.generation === opGeneration) {
          this.resolveRotationMarker(result, false);
        }
        return result;
      })
      .finally(() => {
        if (this.inFlightRefresh?.promise === promise) {
          this.inFlightRefresh = null;
        }
      });

    this.inFlightRefresh = { generation: opGeneration, promise };

    return promise.then((result) => ({
      result,
      stale: this.generation !== opGeneration || !this.hasCurrentBoundary(),
    }));
  }

  private markUncertainLogout(): void {
    this.inMemoryUnresolvedState = 'uncertain';
    writeCrossTabSyncMarker({ status: 'uncertain', at: Date.now() });
    this.bumpGeneration();
    const boundary = this.publishBoundary();
    this.broadcast({ type: 'SESSION_INVALIDATED', senderId: this.tabId,
      reason: 'uncertain_refresh', ...(boundary !== undefined ? { boundary } : {}) });
  }

  private beginLogout(): CrossTabSyncMarker | null | undefined {
    const prior = readCrossTabSyncMarker();
    if (!prior.ok || !writeCrossTabSyncMarker({ status: 'in_progress', at: Date.now() })) return undefined;
    return prior.marker;
  }

  private restoreLogoutMarker(prior: CrossTabSyncMarker | null): boolean {
    return prior ? writeCrossTabSyncMarker(prior) : clearCrossTabSyncMarker();
  }

  public async logout(
    options: AuthRequestOptions & { accessToken?: string | null } = {},
  ): Promise<LogoutResult> {
    this.ensureChannel();
    const fence = this.captureFence();
    if (isWebLocksSupported()) {
      if (!fence) return { kind: 'error', error: 'Session changed. Sign in again.' };
      return this.withCookieLock(() => this.isFenceCurrent(fence)
        ? this.performLogout(options)
        : Promise.resolve({ kind: 'error', error: 'Session changed. Sign in again.' } as const),
      { kind: 'error', error: 'Session coordination unavailable.' }, options.signal);
    }
    return this.performLogout(options);
  }

  private async performLogout(options: AuthRequestOptions & { accessToken?: string | null }): Promise<LogoutResult> {
    const prior = this.beginLogout();
    if (prior === undefined) return { kind: 'error', error: 'Secure sign-out coordination is unavailable.' };
    const result = await logoutSession(options);
    if (result.kind === 'uncertain') { this.markUncertainLogout(); return result; }
    if (result.kind !== 'logged_out' && !this.restoreLogoutMarker(prior)) {
      this.markUncertainLogout(); return { kind: 'uncertain', error: 'Sign-out outcome is unresolved.' };
    }

    if (
      result.kind === 'logged_out' ||
      result.kind === 'already_logged_out' ||
      result.kind === 'mismatch'
    ) {
      this.bumpGeneration();
    }

    if (result.kind === 'logged_out') {
      // Only confirmed 204 server-side revocation clears unresolved uncertainty.
      this.inMemoryUnresolvedState = null;
      const boundary = this.publishBoundary();
      if (boundary === undefined || !clearCrossTabSyncMarker()) { this.markUncertainLogout(); return { kind: 'uncertain', error: 'Sign-out coordination is unresolved.' }; }
      this.broadcast({
        type: 'LOGOUT',
        senderId: this.tabId,
        ...(boundary !== undefined ? { boundary } : {}),
      });
    } else if (result.kind === 'already_logged_out') {
      const boundary = this.publishBoundary();
      this.broadcast({
        type: 'LOGOUT',
        senderId: this.tabId,
        ...(boundary !== undefined ? { boundary } : {}),
      });
    } else if (result.kind === 'mismatch') {
      this.inMemoryUnresolvedState = 'relogin_required';
      if (isWebLocksSupported()) {
        writeCrossTabSyncMarker({ status: 'relogin_required', at: Date.now() });
      }
      this.broadcast({
        type: 'SESSION_INVALIDATED',
        senderId: this.tabId,
        reason: 'relogin_required',
        ...(this.knownBoundary !== undefined ? { boundary: this.knownBoundary } : {}),
      });
    }

    return result;
  }

  public async logoutAll(
    options: AuthRequestOptions & { accessToken: string; expected?: { userId: string; sessionId: string } },
  ): Promise<LogoutAllResult> {
    this.ensureChannel();
    const fence = this.captureFence();
    if (isWebLocksSupported()) {
      if (!fence) return { kind: 'error', error: 'Session changed. Sign in again.' };
      return this.withCookieLock(() => this.isFenceCurrent(fence)
        ? this.performLogoutAll(options, fence)
        : Promise.resolve({ kind: 'error', error: 'Session changed. Sign in again.' } as const),
      { kind: 'error', error: 'Session coordination unavailable.' }, options.signal);
    }
    if (options.expected) return { kind: 'error', error: 'Secure global sign-out requires browser session coordination.' };
    return this.performLogoutAll(options, fence);
  }

  private async performLogoutAll(
    options: AuthRequestOptions & { accessToken: string; expected?: { userId: string; sessionId: string } },
    fence: SessionFence | null,
  ): Promise<LogoutAllResult> {
    const prior = this.beginLogout();
    if (prior === undefined) return { kind: 'error', error: 'Secure sign-out coordination is unavailable.' };
    if (options.expected && prior) {
      this.markUncertainLogout();
      return { kind: 'uncertain', error: 'A prior session mutation is unresolved. Global sign-out was not confirmed.' };
    }
    let result = await logoutAllSessions(options);

    // Only a definitive AUTH_REQUIRED rejection permits one recovery attempt.
    // Hold the same cookie lock; never adopt the recovery token into the UI.
    if (result.kind === 'unauthenticated' && result.status === 401 && result.code === 'AUTH_REQUIRED' &&
        options.expected && !prior && !this.inMemoryUnresolvedState && fence && this.isFenceCurrent(fence) &&
        !options.signal?.aborted) {
      const recovered = await refreshSession({ ...options, expectedSessionId: options.expected.sessionId });
      if (recovered.kind === 'authenticated' && this.isFenceCurrent(fence) &&
          recovered.data.user.emailVerified && recovered.data.user.accountStatus === 'ACTIVE' &&
          recovered.data.user.id === options.expected.userId &&
          recovered.data.session.id === options.expected.sessionId && !options.signal?.aborted) {
        result = await logoutAllSessions({ ...options, accessToken: recovered.data.accessToken });
      } else {
        this.markUncertainLogout();
        return { kind: 'uncertain', error: 'Global sign-out was not confirmed. Sign in again before requesting it.' };
      }
      // Even a definitive second rejection must not permit silent restoration.
      if (result.kind !== 'logged_out_all') {
        this.markUncertainLogout();
        return { kind: 'uncertain', error: 'Global sign-out was not confirmed. Sign in again before requesting it.' };
      }
    }

    if (result.kind === 'logged_out_all') {
      this.bumpGeneration();
      this.inMemoryUnresolvedState = null;
      const boundary = this.publishBoundary();
      if (boundary === undefined || !clearCrossTabSyncMarker()) {
        this.markUncertainLogout();
        return { kind: 'uncertain', error: 'Global sign-out coordination is unresolved.' };
      }
      this.broadcast({ type: 'LOGOUT_ALL', senderId: this.tabId,
        ...(boundary !== undefined ? { boundary } : {}) });
    } else if (result.kind === 'uncertain' || (result.kind === 'unauthenticated' && options.expected && result.status === 401)) {
      this.markUncertainLogout();
      return { kind: 'uncertain', error: 'Global sign-out was not confirmed. Sign in again before requesting it.' };
    } else if (!this.restoreLogoutMarker(prior)) {
      this.markUncertainLogout();
      return { kind: 'uncertain', error: 'Global sign-out coordination is unresolved.' };
    }
    if (options.expected && result.kind === 'unauthenticated') return { kind: 'error', status: result.status, error: 'Global sign-out was rejected; no global revocation was confirmed.' };
    return result;
  }
}
