import { Router, json, type Request, type Response } from 'express';
import type { z } from 'zod';
import { isIP } from 'node:net';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { PhoneStartRequestSchema, PhoneVerifyRequestSchema, GenericMessageResponseSchema, PhoneVerifyResponseSchema } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { JSON_BODY_LIMIT_BYTES } from '../core/security.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import type { PhoneContactService } from '../modules/auth/phone/phone-contact.service.js';

export interface PhoneRouteServices {
  service: PhoneContactService;
  assertReady(): Promise<void>;
}

export function createPhoneRouter(options: {
  allowedOrigin: string; isProduction: boolean; enabled: boolean;
  admission: InProcessFloodShedder; services?: PhoneRouteServices;
}): Router {
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const subnet = rateLimit({
    windowMs: 60_000, limit: 60, legacyHeaders: false, standardHeaders: false, passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => {
      res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED'));
    },
  });
  const parse = json({ limit: JSON_BODY_LIMIT_BYTES });
  let active = 0;
  function route<S extends z.ZodType>(path: string, schema: S,
    handle: (service: PhoneContactService, body: z.infer<S>, req: Request, res: Response) => Promise<void>) {
    router.post(path, (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); },
      origin, flood, subnet, parse, async (req, res, next) => {
        try {
          if (options.isProduction || !options.enabled || !options.services || process.env.NODE_ENV === 'production') {
            throw new HttpError(503, 'AUTH_PROVIDER_UNAVAILABLE', 'Phone verification is unavailable');
          }
          res.setHeader('X-Roundset-Phone-Verification', 'development-mock');
          const input = schema.safeParse(req.body);
          if (!input.success) throw new InvalidInputError('Invalid phone verification request');
          if (active >= 4) throw new ServiceUnavailableError('Phone verification capacity exhausted');
          active++;
          try {
            await options.services.assertReady();
            await handle(options.services.service, input.data, req, res);
          } finally { active--; }
        } catch (error) {
          if (error instanceof RateLimitExceededError) res.setHeader('Retry-After', String(error.retryAfterSeconds));
          next(error instanceof HttpError ? error : new ServiceUnavailableError('Phone verification is unavailable'));
        }
      });
  }
  route('/phone/start', PhoneStartRequestSchema, async (service, body, req, res) => {
    await service.start(req.headers.authorization, body.phoneE164, extractTrustedClientIp(req));
    res.status(202).json(GenericMessageResponseSchema.parse({
      data: { message: 'Development mock only: no SMS was sent.' }, meta: { requestId: getRequestId(res, req) },
    }));
  });
  route('/phone/verify', PhoneVerifyRequestSchema, async (service, body, req, res) => {
    const requestId = getRequestId(res, req);
    const data = await service.verify(req.headers.authorization, body, requestId);
    res.json(PhoneVerifyResponseSchema.parse({ data, meta: { requestId } }));
  });
  return router;
}
