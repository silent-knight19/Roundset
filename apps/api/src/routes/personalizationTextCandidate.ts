import { Router, json, type RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { PERSONALIZATION_CANDIDATE_LIMITS as L, InterviewEmptyQuerySchema, ResumeTextCandidateResponseSchema, JdCandidateResponseSchema, RepositoryCandidateResponseSchema, PersonalizedPlanResponseSchema } from '@roundset/contracts';
import { InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { PersonalizationTextCandidate } from '../modules/personalization/textCandidate.js';

export function createPersonalizationTextCandidateRouter(options: {
  service: PersonalizationTextCandidate; allowedOrigin: string; admission: InProcessFloodShedder;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
  assertReady(): Promise<void>;
  allowRuntime?: boolean;
}) {
  if ((!options.allowRuntime && process.env.NODE_ENV !== 'test') || !(options.service instanceof PersonalizationTextCandidate))
    throw new ServiceUnavailableError('Personalization unavailable');
  const router = Router();
  const headers: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  };
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const limiter = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: false, legacyHeaders: false,
    passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); } });
  let active = 0;
  function handle(kind: 'resume' | 'jd' | 'repository' | 'plan'): RequestHandler {
    return async (req, res, next) => {
      try {
        if ((!options.allowRuntime && process.env.NODE_ENV !== 'test') || active >= 2) throw new ServiceUnavailableError('Personalization unavailable');
        if (!req.is('application/json') || !InterviewEmptyQuerySchema.safeParse(req.query).success)
          throw new InvalidInputError();
        active++;
        try {
          await options.assertReady();
          const claims = await options.authenticate(req.headers.authorization);
          const meta = { requestId: getRequestId(res, req) };
          const data = kind === 'resume'
            ? ResumeTextCandidateResponseSchema.parse({ data: await options.service.resume(claims, req.body), meta })
            : kind === 'jd'
              ? JdCandidateResponseSchema.parse({ data: await options.service.jd(claims, req.body), meta })
              : kind === 'plan'
                ? PersonalizedPlanResponseSchema.parse({ data: await options.service.plan(claims, req.body), meta })
                : RepositoryCandidateResponseSchema.parse({ data: await options.service.repository(claims, req.body), meta });
          res.status(200).json(data);
        } finally { active--; }
      } catch (error) { next(error); }
    };
  }
  const jsonOnly: RequestHandler = (req, _res, next) => {
    if (!req.is('application/json') ||
        (req.headers['content-encoding'] !== undefined && req.headers['content-encoding'] !== 'identity'))
      return next(new InvalidInputError());
    next();
  };
  // Fixture routes precede the app-wide parser. Parse only after admission.
  const parse = json({ limit: L.maxRequestBytes, inflate: false });
  router.post('/personalization/resume', headers, origin, flood, limiter, jsonOnly, parse, handle('resume'));
  router.post('/personalization/jd', headers, origin, flood, limiter, jsonOnly, parse, handle('jd'));
  router.post('/personalization/repository', headers, origin, flood, limiter, jsonOnly, parse, handle('repository'));
  router.post('/personalization/plan', headers, origin, flood, limiter, jsonOnly, parse, handle('plan'));
  return router;
}
