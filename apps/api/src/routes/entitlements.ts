import { Router } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { GetEntitlementsMeResponseSchema, GetEntitlementV2ResponseSchema, InterviewEmptyQuerySchema, GetPlansResponseSchema, publicPlanCatalog } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import type { EntitlementService } from '../modules/entitlements/service.js';

export interface EntitlementRouteServices {
  assertReady(): Promise<void>;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
  lookup: EntitlementService['lookup'];
  lookupV2?: EntitlementService['lookupV2'];
}
export function createEntitlementRouter(options: { allowedOrigin: string; admission: InProcessFloodShedder;
  services?: EntitlementRouteServices }): Router {
  const router = Router();
  const subnetLimit = rateLimit({
    windowMs: 60_000, limit: 60, legacyHeaders: false, standardHeaders: false, passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); },
  });
  // Static public specifications: no account lookup, provider call or checkout.
  router.get('/plans', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) {
      return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
    }
    next();
  }, createFloodShedderMiddleware(options.admission), subnetLimit, (req, res, next) => {
    try {
      if (!InterviewEmptyQuerySchema.safeParse(req.query).success) throw new InvalidInputError('Invalid plan request');
      res.json(GetPlansResponseSchema.parse({ data: publicPlanCatalog(), meta: { requestId: getRequestId(res, req) } }));
    } catch (error) { next(error); }
  });
  let active = 0;
  router.get('/entitlements/me', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) {
      return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
    }
    next();
  }, createFloodShedderMiddleware(options.admission), subnetLimit, async (req, res, next) => {
    try {
      if (!InterviewEmptyQuerySchema.safeParse(req.query).success) throw new InvalidInputError('Invalid entitlement request');
      if (!options.services || active >= 4) throw new ServiceUnavailableError('Entitlement unavailable');
      active++;
      try {
        await options.services.assertReady();
        const claims = await options.services.authenticate(req.headers.authorization);
        const data = await options.services.lookup(claims);
        res.json(GetEntitlementsMeResponseSchema.parse({ data, meta: { requestId: getRequestId(res, req) } }));
      } finally { active--; }
    } catch (error) { next(error instanceof HttpError ? error : new ServiceUnavailableError('Entitlement unavailable')); }
  });
  if (options.services?.lookupV2) {
    router.get('/entitlements/me/v2', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
          (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) {
        return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
      }
      next();
    }, createFloodShedderMiddleware(options.admission), subnetLimit, async (req, res, next) => {
      try {
        if (!InterviewEmptyQuerySchema.safeParse(req.query).success) throw new InvalidInputError('Invalid entitlement request');
        if (!options.services?.lookupV2 || active >= 4) throw new ServiceUnavailableError('Entitlement unavailable');
        active++;
        try {
          await options.services.assertReady();
          const claims = await options.services.authenticate(req.headers.authorization);
          const data = await options.services.lookupV2(claims);
          res.json(GetEntitlementV2ResponseSchema.parse({ data: { ...data, candidateOnly: true }, meta: { requestId: getRequestId(res, req) } }));
        } finally { active--; }
      } catch (error) { next(error instanceof HttpError ? error : new ServiceUnavailableError('Entitlement unavailable')); }
    });
  }
  return router;
}
