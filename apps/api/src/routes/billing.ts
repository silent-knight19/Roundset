import { Router, json, raw, type RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import {
  InterviewEmptyQuerySchema,
  SandboxBillingHistoryResponseSchema,
  SandboxCancelRequestSchema,
  SandboxCancelResponseSchema,
  SandboxCheckoutRequestSchema,
  SandboxCheckoutResponseSchema,
} from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import type { SandboxBillingService } from '../modules/billing/service.js';

export interface BillingRouteServices {
  service: SandboxBillingService;
  assertReady(): Promise<void>;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
}

export function createBillingRouter(options: {
  allowedOrigin: string;
  admission: InProcessFloodShedder;
  services?: BillingRouteServices;
}): Router {
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: false,
    legacyHeaders: false,
    passOnStoreError: false,
    keyGenerator: (req) => {
      const ip = extractTrustedClientIp(req);
      return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown';
    },
    handler: (_req, res, next) => {
      res.setHeader('Retry-After', '60');
      next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED'));
    },
  });

  const headers: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (
      req.headers['sec-fetch-site'] === 'cross-site' ||
      (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)
    ) {
      return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
    }
    next();
  };

  router.get('/billing/history', headers, flood, limiter, async (req, res, next) => {
    try {
      if (!options.services) throw new ServiceUnavailableError('Billing unavailable');
      if (!InterviewEmptyQuerySchema.safeParse(req.query).success) throw new InvalidInputError('Invalid query');
      await options.services.assertReady();
      const claims = await options.services.authenticate(req.headers.authorization);
      const items = await options.services.service.history(claims);
      res.json(
        SandboxBillingHistoryResponseSchema.parse({
          data: { items, sandboxOnly: true },
          meta: { requestId: getRequestId(res, req) },
        }),
      );
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/billing/checkout',
    headers,
    origin,
    flood,
    limiter,
    json({ limit: 4096 }),
    async (req, res, next) => {
      try {
        if (!options.services) throw new ServiceUnavailableError('Billing unavailable');
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string') throw new InvalidInputError('Missing idempotency-key');
        const parsed = SandboxCheckoutRequestSchema.safeParse(req.body);
        if (!parsed.success) throw new InvalidInputError('Invalid checkout payload');
        await options.services.assertReady();
        const claims = await options.services.authenticate(req.headers.authorization);
        const result = await options.services.service.checkout(claims, key, parsed.data);
        res.status(200).json(
          SandboxCheckoutResponseSchema.parse({
            data: result,
            meta: { requestId: getRequestId(res, req) },
          }),
        );
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/billing/cancel',
    headers,
    origin,
    flood,
    limiter,
    json({ limit: 4096 }),
    async (req, res, next) => {
      try {
        if (!options.services) throw new ServiceUnavailableError('Billing unavailable');
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string') throw new InvalidInputError('Missing idempotency-key');
        const parsed = SandboxCancelRequestSchema.safeParse(req.body ?? {});
        if (!parsed.success) throw new InvalidInputError('Invalid cancel payload');
        await options.services.assertReady();
        const claims = await options.services.authenticate(req.headers.authorization);
        const result = await options.services.service.cancelActive(claims, key, parsed.data.reason);
        res.status(200).json(
          SandboxCancelResponseSchema.parse({
            data: result,
            meta: { requestId: getRequestId(res, req) },
          }),
        );
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/billing/webhooks/sandbox',
    flood,
    limiter,
    raw({ type: 'application/json', limit: 16_384 }),
    async (req, res, next) => {
      try {
        if (!options.services) throw new ServiceUnavailableError('Billing unavailable');
        if (!Buffer.isBuffer(req.body)) throw new InvalidInputError('Raw JSON body required');
        await options.services.assertReady();
        const sig = req.headers['x-roundset-sandbox-signature'];
        const result = await options.services.service.processSignedWebhook(
          req.body,
          typeof sig === 'string' ? sig : undefined,
        );
        res.status(200).json({ data: result, meta: { requestId: getRequestId(res, req) } });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
