import { Router } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { InterviewIdParamsSchema, InterviewEmptyQuerySchema, GetPremiumReportCandidateResponseSchema, REPORT_CANDIDATE_MAX_JSON_BYTES } from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { ReportCandidateService } from '../modules/evaluation/reportCandidate.js';
import { renderReportPdfCandidate } from '../modules/evaluation/reportPdfCandidate.js';

/** Explicit test-only router; never mounted in the default application. */
export function createReportCandidateRouter(options: {
  service: ReportCandidateService; allowedOrigin: string; admission: InProcessFloodShedder;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
  assertReady(): Promise<void>;
}) {
  if (process.env.NODE_ENV !== 'test' || !(options.service instanceof ReportCandidateService))
    throw new ServiceUnavailableError('Report unavailable');
  const router = Router();
  const flood = createFloodShedderMiddleware(options.admission);
  const limiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: false, legacyHeaders: false,
    passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); } });
  let active = 0;
  const register = (path: string, pdf: boolean) => router.get(path, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin))
      return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
    next();
  }, flood, limiter, async (req, res, next) => {
    try {
      if (process.env.NODE_ENV !== 'test' || active >= 2) throw new ServiceUnavailableError('Report unavailable');
      const params = InterviewIdParamsSchema.safeParse(req.params);
      if (!params.success || !InterviewEmptyQuerySchema.safeParse(req.query).success) throw new InvalidInputError();
      active++;
      try {
        await options.assertReady();
        const claims = await options.authenticate(req.headers.authorization);
        const report = await options.service.read(claims, params.data.id);
        if (pdf) {
          const bytes = renderReportPdfCandidate(report);
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', 'attachment; filename="roundset-report.pdf"');
          res.status(200).end(bytes);
        } else {
          const payload = GetPremiumReportCandidateResponseSchema.parse({ data: report, meta: { requestId: getRequestId(res, req) } });
          const body = JSON.stringify(payload);
          if (Buffer.byteLength(body) > REPORT_CANDIDATE_MAX_JSON_BYTES) throw new ServiceUnavailableError('Report unavailable');
          res.status(200).type('application/json').end(body);
        }
      } finally { active--; }
    } catch (error) { next(error); }
  });
  register('/interviews/:id/report', false);
  register('/interviews/:id/report.pdf', true);
  return router;
}
