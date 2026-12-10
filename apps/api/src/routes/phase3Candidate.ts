import { Router, json, type Request, type Response, type RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { z } from 'zod';
import { AdminEntitlementTargetSchema, EntitlementAdminKeySchema, AdminSandboxGrantSchema,
  AdminQuotaAdjustmentSchema, AdminEntitlementRevokeSchema, AdminEntitlementReceiptResponseSchema,
  GetEntitlementV2ResponseSchema } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import type { Phase3EntitlementCandidate } from '../modules/entitlements/phase3Candidate.js';
import type { UsageReceipt } from '../modules/entitlements/models.js';

export interface Phase3RouteServices {
  service: Phase3EntitlementCandidate;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
}
function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) throw new InvalidInputError('Invalid entitlement request');
  return result.data;
}
/** Test composition only. Admin write endpoints are not production-ready. */
export function createPhase3CandidateRouter(options: { allowedOrigin: string; admission: InProcessFloodShedder; services: Phase3RouteServices }) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Phase 3 candidate router is test-only');
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const limit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: false, legacyHeaders: false, passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); },
  });
  const noStore: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
    next();
  };
  const body = json({ limit: 4096 });
  const empty = z.object({}).strict();
  const service = options.services.service;
  let active = 0;
  function mount(method: 'get' | 'post' | 'put', path: string,
    handle: (req: Request, res: Response, claims: AccessTokenPayload) => Promise<void>) {
    router[method](path, noStore, ...(method === 'get' ? [flood, limit] : [origin, flood, limit, body]), async (req, res, next) => {
      try {
        parse(empty, req.query);
        if (active >= 4) throw new ServiceUnavailableError('Entitlement operations unavailable');
        active++;
        try {
          const claims = await options.services.authenticate(req.headers.authorization);
          await handle(req, res, claims);
        } finally { active--; }
      } catch (err) { next(err instanceof HttpError ? err : new ServiceUnavailableError('Entitlement operations unavailable')); }
    });
  }
  const meta = (req: Request, res: Response) => ({ requestId: getRequestId(res, req) });
  const target = (req: Request) => parse(AdminEntitlementTargetSchema, req.params).id;
  const key = (req: Request) => parse(EntitlementAdminKeySchema, req.headers['idempotency-key']);
  const receipt = (req: Request, res: Response, id: string, effect: UsageReceipt) => {
    res.json(AdminEntitlementReceiptResponseSchema.parse({ data: { operationId: id, effect: effect.kind,
      periodKey: effect.periodKey, delta: effect.delta, recordedAt: effect.createdAt.toISOString(), candidateOnly: true }, meta: meta(req, res) }));
  };
  mount('get', '/entitlements/me/v2', async (req, res, claims) => {
    res.json(GetEntitlementV2ResponseSchema.parse({ data: { ...await service.lookup(claims), candidateOnly: true }, meta: meta(req, res) }));
  });
  mount('put', '/admin/users/:id/entitlement', async (req, res, claims) => {
    const id = key(req), input = parse(AdminSandboxGrantSchema, req.body);
    receipt(req, res, id, await service.grant(claims, target(req), id, input.reason,
      { plan: input.plan, startsAt: new Date(input.startsAt), endsAt: input.endsAt === null ? null : new Date(input.endsAt) }));
  });
  mount('post', '/admin/users/:id/entitlement/revoke', async (req, res, claims) => {
    const id = key(req), input = parse(AdminEntitlementRevokeSchema, req.body);
    receipt(req, res, id, await service.revoke(claims, target(req), id, input.reason));
  });
  mount('post', '/admin/users/:id/quota-adjustments', async (req, res, claims) => {
    const id = key(req), input = parse(AdminQuotaAdjustmentSchema, req.body);
    receipt(req, res, id, await service.adjust(claims, target(req), id, input.reason, input.delta));
  });
  return router;
}
