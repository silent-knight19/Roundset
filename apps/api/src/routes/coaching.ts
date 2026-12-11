import { Router, json, type RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { z } from 'zod';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import type { CoachingAndMultiRoundService } from '../modules/coaching/service.js';

export interface CoachingRouteServices {
  service: CoachingAndMultiRoundService;
  assertReady(): Promise<void>;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
}

const MilestoneSchema = z.object({ topic: z.string().min(1).max(64), completed: z.boolean() }).strict();
const RetryAnswerSchema = z
  .object({
    questionText: z.string().min(1).max(2000),
    originalAnswer: z.string().min(1).max(8000),
    revisedAnswer: z.string().min(1).max(8000),
  })
  .strict();
const CreateMultiRoundSchema = z
  .object({
    role: z.string().min(2).max(80),
    level: z.string().min(2).max(40),
    track: z.string().min(2).max(40),
    rounds: z
      .array(
        z.object({
          kind: z.enum(['TECHNICAL', 'CODING', 'BEHAVIORAL']),
          durationMinutes: z.number().int().min(10).max(60),
        }),
      )
      .min(2)
      .max(4),
  })
  .strict();
const LinkRoundSchema = z.object({ roundIndex: z.number().int().min(0).max(3), interviewId: z.string().uuid() }).strict();

export function createCoachingRouter(options: {
  allowedOrigin: string;
  admission: InProcessFloodShedder;
  services?: CoachingRouteServices;
}): Router {
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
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

  function svc() {
    if (!options.services) throw new ServiceUnavailableError('Coaching service unavailable');
    return options.services;
  }

  router.get('/analytics/overview', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = svc();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.getAnalyticsOverview(claims), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/coaching/plan', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = svc();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.getStudyPlan(claims), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/coaching/plan/generate', headers, origin, flood, limiter, async (req, res, next) => {
    try {
      const s = svc();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.generateStudyPlan(claims), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/coaching/plan/milestone', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = svc();
      const body = MilestoneSchema.safeParse(req.body);
      if (!body.success) throw new InvalidInputError('Invalid milestone update');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({
        data: await s.service.toggleMilestone(claims, body.data.topic, body.data.completed),
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/coaching/retry-answer', headers, origin, flood, limiter, json({ limit: 16_384 }), async (req, res, next) => {
    try {
      const s = svc();
      const body = RetryAnswerSchema.safeParse(req.body);
      if (!body.success) throw new InvalidInputError('Invalid retry answer payload');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.retryAnswer(claims, body.data), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/multi-round', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = svc();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: { items: await s.service.listMultiRounds(claims) }, meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/multi-round', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = svc();
      const body = CreateMultiRoundSchema.safeParse(req.body);
      if (!body.success) throw new InvalidInputError('Invalid multi-round configuration');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.status(201).json({ data: await s.service.createMultiRound(claims, body.data), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/multi-round/:id', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = svc();
      const id = z.string().uuid().safeParse(req.params.id);
      if (!id.success) throw new InvalidInputError('Invalid session ID');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.getMultiRound(claims, id.data), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/multi-round/:id/link-round', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = svc();
      const id = z.string().uuid().safeParse(req.params.id);
      const body = LinkRoundSchema.safeParse(req.body);
      if (!id.success || !body.success) throw new InvalidInputError('Invalid round link payload');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({
        data: await s.service.linkRoundInterview(claims, id.data, body.data.roundIndex, body.data.interviewId),
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
