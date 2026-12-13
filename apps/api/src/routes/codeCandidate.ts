import { Router, json, type RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { CODE_CANDIDATE_LIMITS as L, InterviewIdParamsSchema, InterviewEmptyQuerySchema,
  ReadCodeCandidateQuerySchema, SaveCodeCandidateSchema, ReadCodeCandidateResponseSchema,
  SaveCodeCandidateResponseSchema } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { CodeSnapshotCandidate } from '../modules/interview/codeSnapshotCandidate.js';

/** Test-only owner-scoped storage API; never enabled by a request flag. */
export function createCodeCandidateRouter(options: {
  service: CodeSnapshotCandidate; allowedOrigin: string; admission: InProcessFloodShedder;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
  assertReady(): Promise<void>;
  allowRuntime?: boolean;
}) {
  if ((!options.allowRuntime && process.env.NODE_ENV !== 'test') || !(options.service instanceof CodeSnapshotCandidate))
    throw new ServiceUnavailableError('Code workspace unavailable');
  const router = Router();
  const path = '/interviews/:id/code';
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const limiter = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: false, legacyHeaders: false,
    passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); } });
  const headers: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin))
      return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
    next();
  };
  const jsonOnly: RequestHandler = (req, _res, next) => {
    if (!req.is('application/json') ||
        (req.headers['content-encoding'] !== undefined && req.headers['content-encoding'] !== 'identity'))
      return next(new InvalidInputError());
    next();
  };
  let active = 0;
  function execute(save: boolean): RequestHandler {
    return async (req, res, next) => {
      try {
        if ((!options.allowRuntime && process.env.NODE_ENV !== 'test') || active >= 2) throw new ServiceUnavailableError('Code workspace unavailable');
        const params = InterviewIdParamsSchema.safeParse(req.params);
        if (!params.success) throw new InvalidInputError();
        active++;
        try {
          await options.assertReady();
          const claims = await options.authenticate(req.headers.authorization);
          const meta = { requestId: getRequestId(res, req) };
          let result: unknown;
          if (save) {
            const input = SaveCodeCandidateSchema.safeParse(req.body);
            if (!input.success || !InterviewEmptyQuerySchema.safeParse(req.query).success) throw new InvalidInputError();
            result = SaveCodeCandidateResponseSchema.parse({ data: await options.service.save(claims, params.data.id, input.data), meta });
          } else {
            const input = ReadCodeCandidateQuerySchema.safeParse(req.query);
            if (!input.success) throw new InvalidInputError();
            result = ReadCodeCandidateResponseSchema.parse({ data: await options.service.read(claims, params.data.id, input.data), meta });
          }
          const body = JSON.stringify(result);
          if (Buffer.byteLength(body) > L.maxResponseBytes) throw new ServiceUnavailableError('Code workspace unavailable');
          res.status(200).type('application/json').end(body);
        } finally { active--; }
      } catch (error) { next(error); }
    };
  }
  router.get(path, headers, flood, limiter, execute(false));
  router.put(path, headers, origin, flood, limiter, jsonOnly,
    json({ limit: L.maxRequestBytes, inflate: false }), execute(true));
  return router;
}
