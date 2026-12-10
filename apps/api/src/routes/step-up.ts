import { Router, json, type Request, type Response, type RequestHandler } from 'express';
import type { z } from 'zod';
import { isIP } from 'node:net';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import {
  ReauthRequestSchema, ReauthResponseSchema, PasswordChangeRequestSchema,
  LinkGoogleRequestSchema, LinkPasswordStartRequestSchema, LinkPasswordRequestSchema,
  UnlinkIdentityRequestSchema, AuthProviderSchema, LinkIdentityResponseSchema, GenericMessageResponseSchema,
} from '@roundset/contracts';
import { JSON_BODY_LIMIT_BYTES } from '../core/security.js';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { serializeClearCookies } from '../modules/auth/session/cookies.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { InProcessFloodShedder, createFloodShedderMiddleware } from '../modules/auth/rate-limit/flood-shedder.js';
import type { StepUpService } from '../modules/auth/step-up/step-up.service.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { accountOperationId } from '../modules/auth/privacy/operation-header.js';

export interface StepUpRouteServices {
  service: StepUpService;
  assertReady(): Promise<void>;
}
export function createStepUpRouter(options: {
  allowedOrigin: string; admission: InProcessFloodShedder; isProduction: boolean; services?: StepUpRouteServices;
}): Router {
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  // Construct admission from the shared concrete limiter, rather than accept
  // an arbitrary middleware that could accidentally omit rate limiting.
  const flood = createFloodShedderMiddleware(options.admission);
  // A second, independently enforced subnet cap prevents cycling IPv6 host
  // addresses to evade per-address admission. The existing shared bounded
  // 60/IP and 120/process shedder runs first, bounding this store's growth.
  const subnetLimit = rateLimit({
    windowMs: 60_000,
    limit: 60,
    keyGenerator: req => {
      const ip = extractTrustedClientIp(req);
      return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown';
    },
    legacyHeaders: false,
    standardHeaders: false,
    skipFailedRequests: false,
    skipSuccessfulRequests: false,
    passOnStoreError: false,
    handler: (req, res, next) => {
      const info = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit;
      const now = Date.now();
      const seconds = Math.max(1, Math.ceil(((info?.resetTime?.getTime() ?? now + 60_000) - now) / 1000));
      res.setHeader('Retry-After', String(seconds));
      next(new RateLimitExceededError(seconds, 'AUTH_RATE_LIMITED'));
    },
  });
  const parse = json({ limit: JSON_BODY_LIMIT_BYTES });
  const noStore: RequestHandler = (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };
  let active = 0;
  function route<S extends z.ZodType>(path: string, schema: S,
    handler: (service: StepUpService, claims: AccessTokenPayload, body: z.infer<S>, req: Request, res: Response) => Promise<void>) {
    router.post(path, noStore, origin, flood, subnetLimit, parse, async (req, res, next) => {
      try {
        const input = schema.safeParse(req.body);
        if (!input.success) {
          if (path === '/reauth' && input.error.issues.some(issue => issue.code === 'custom' && issue.path[0] === 'action')) {
            throw new HttpError(403, 'REAUTH_REQUIRED', 'Recent authentication is required');
          }
          throw new InvalidInputError('Invalid authentication request');
        }
        if (options.isProduction || !options.services || active >= 4) throw new ServiceUnavailableError('Identity operations unavailable');
        active += 1;
        try {
          await options.services.assertReady();
          const service = options.services.service;
          const claims = await service.authenticate(req.headers.authorization);
          await handler(service, claims, input.data, req, res);
        } finally { active -= 1; }
      } catch (err) {
        if (err instanceof RateLimitExceededError) res.setHeader('Retry-After', String(err.retryAfterSeconds));
        next(err);
      }
    });
  }
  function clear(req: Request, res: Response) {
    res.setHeader('Set-Cookie', serializeClearCookies({ isSecure: req.secure, isProduction: options.isProduction }));
  }
  route('/reauth', ReauthRequestSchema, async (service, claims, body, req, res) => {
    const data = await service.reauth(claims, body, extractTrustedClientIp(req));
    res.status(200).json(ReauthResponseSchema.parse({ data, meta: { requestId: getRequestId(res, req) } }));
  });
  route('/password/change', PasswordChangeRequestSchema, async (service, claims, body, req, res) => {
    await service.changePassword(claims, body, getRequestId(res, req), accountOperationId(req));
    clear(req, res); res.status(204).end();
  });
  route('/identities/link-google', LinkGoogleRequestSchema, async (service, claims, body, req, res) => {
    const requestId = getRequestId(res, req);
    const data = await service.linkGoogle(claims, body, requestId, accountOperationId(req));
    res.status(200).json(LinkIdentityResponseSchema.parse({ data, meta: { requestId } }));
  });
  route('/identities/link-password/start', LinkPasswordStartRequestSchema, async (service, claims, body, req, res) => {
    if (accountOperationId(req) !== undefined) throw new InvalidInputError('Operation receipts do not cover email dispatch');
    await service.startLinkPassword(claims, body, extractTrustedClientIp(req));
    res.status(202).json(GenericMessageResponseSchema.parse({ data: { message: 'If eligible, a verification code may be sent.' },
      meta: { requestId: getRequestId(res, req) } }));
  });
  route('/identities/link-password', LinkPasswordRequestSchema, async (service, claims, body, req, res) => {
    const requestId = getRequestId(res, req);
    const data = await service.linkPassword(claims, body, requestId, accountOperationId(req));
    res.status(200).json(LinkIdentityResponseSchema.parse({ data, meta: { requestId } }));
  });
  route('/identities/:provider/unlink', UnlinkIdentityRequestSchema, async (service, claims, body, req, res) => {
    const provider = AuthProviderSchema.safeParse(req.params.provider);
    if (!provider.success) throw new InvalidInputError('Invalid identity provider');
    await service.unlink(claims, provider.data, body, getRequestId(res, req), accountOperationId(req));
    clear(req, res); res.status(204).end();
  });
  return router;
}
