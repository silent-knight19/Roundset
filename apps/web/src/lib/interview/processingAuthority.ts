import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';
import { approvedConsentText } from '../auth/consentPolicy';

/** Internal normalized adapter output, NOT an HTTP schema or approval receipt.
 * Only the designated accepted server adapter may produce it. No adapter or
 * approved private policy is supplied in this baseline.
 */
export type ProcessingProjection = {
  version: 1;
  userId: string;
  sessionId: string;
  serverNow: string;
  validUntil: string;
  policyId: string;
  policyVersion: string;
  consent: { policyId: string; policyVersion: string; accepted: boolean };
  availability: { interview: boolean; evaluation: boolean; browserSpeechRecognition: boolean };
};
export interface ProcessingAuthority {
  read(input: { bearer: string; signal: AbortSignal }): Promise<unknown>;
  /** Only supplied after verified local asset/runtime acceptance. */
  loadVoiceRuntime?: () => Promise<VoiceRuntime>;
  /** Optional accepted server invalidation adapter. */
  subscribe?: (invalidate: () => void) => () => void;
}
export type ProcessingLease = { userId: string; sessionId: string; expiresAt: number; interview: boolean; evaluation: boolean; voice: boolean };
export function approvedProcessingText(policyId: string, version: string): string | null {
  return approvedConsentText(policyId, version);
}

/**
 * Default runtime ProcessingAuthority backed by the authenticated account profile
 * and server-recorded privacy consent, with lazy-loaded local voice runtime.
 */
export function createDefaultProcessingAuthority(): ProcessingAuthority {
  return {
    async read({ bearer, signal }): Promise<ProcessingProjection | null> {
      const resp = await fetch('/api/v1/account/profile', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${bearer}`,
          Accept: 'application/json',
        },
        credentials: 'include',
        signal,
      });
      if (!resp.ok) return null;
      const body = (await resp.json()) as {
        data?: {
          userId?: string;
          sessionId?: string;
          activePolicyId?: string;
          activeConsentVersion?: string;
          consentAcceptedAt?: string | null;
        };
      };
      const d = body.data;
      if (!d?.userId || !d?.activePolicyId || !d?.activeConsentVersion) return null;
      const nowIso = new Date().toISOString();
      const validUntilIso = new Date(Date.now() + 30_000).toISOString();
      return {
        version: 1,
        userId: d.userId,
        sessionId: d.sessionId ?? '',
        serverNow: nowIso,
        validUntil: validUntilIso,
        policyId: d.activePolicyId,
        policyVersion: d.activeConsentVersion,
        consent: {
          policyId: d.activePolicyId,
          policyVersion: d.activeConsentVersion,
          accepted: Boolean(d.consentAcceptedAt),
        },
        availability: {
          interview: Boolean(d.consentAcceptedAt),
          evaluation: Boolean(d.consentAcceptedAt),
          browserSpeechRecognition: Boolean(d.consentAcceptedAt),
        },
      };
    },
    async loadVoiceRuntime(): Promise<VoiceRuntime> {
      if (import.meta.env.DEV) {
        const mod = await import('./candidateVoiceRuntime');
        return mod.candidateVoiceRuntime;
      }
      const mod = await import('./browserVoiceRuntime');
      return mod.browserVoiceRuntime;
    },
  };
}
function record(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function exact(v: Record<string, unknown>, keys: readonly string[]) { return Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k)); }
export function validateProcessingLease(raw: unknown, scope: { userId: string; sessionId: string }, observedAt: number,
  approved: (id: string, version: string) => string | null = approvedProcessingText): ProcessingLease | null {
  if (!record(raw) || !exact(raw, ['version','userId','sessionId','serverNow','validUntil','policyId','policyVersion','consent','availability']) ||
      raw.version !== 1 || !scope.userId || !scope.sessionId || raw.userId !== scope.userId || raw.sessionId !== scope.sessionId ||
      typeof raw.policyId !== 'string' || !raw.policyId || typeof raw.policyVersion !== 'string' || !raw.policyVersion ||
      typeof raw.serverNow !== 'string' || typeof raw.validUntil !== 'string' ||
      !record(raw.consent) || !exact(raw.consent, ['policyId','policyVersion','accepted']) ||
      raw.consent.policyId !== raw.policyId || raw.consent.policyVersion !== raw.policyVersion || raw.consent.accepted !== true ||
      !record(raw.availability) || !exact(raw.availability, ['interview','evaluation','browserSpeechRecognition']) ||
      typeof raw.availability.interview !== 'boolean' || typeof raw.availability.evaluation !== 'boolean' ||
      typeof raw.availability.browserSpeechRecognition !== 'boolean' || !approved(raw.policyId, raw.policyVersion)?.trim()) return null;
  const ttl = Date.parse(raw.validUntil) - Date.parse(raw.serverNow);
  if (!Number.isFinite(ttl) || ttl <= 0 || !Number.isFinite(observedAt)) return null;
  // Local freshness cap, not a server authorization extension.
  return { ...scope, expiresAt: observedAt + Math.min(ttl, 30_000), interview: raw.availability.interview,
    evaluation: raw.availability.evaluation, voice: raw.availability.interview && raw.availability.browserSpeechRecognition };
}
