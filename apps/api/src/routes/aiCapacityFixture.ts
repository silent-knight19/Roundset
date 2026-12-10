import { Router } from 'express';
import { z } from 'zod';
import { HttpError, InvalidInputError, ServiceUnavailableError, ForbiddenError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createFloodShedderMiddleware, InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { RuntimeProviderBudgetLedger } from '../modules/ai/budget/ledger.js';

export interface AiCapacityFixtureServices {
  ledger: RuntimeProviderBudgetLedger;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
}
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const windowSchema = z.object({ requests: integer, tokens: integer, requestLimit: integer, tokenLimit: integer }).strict();
const projection = z.object({
  provider: z.literal('GROQ'), candidateOnly: z.literal(true), capacityFrozen: z.boolean(),
  measuredAt: z.iso.datetime(), minute: windowSchema, day: windowSchema,
  concurrency: z.object({ occupied: integer, limit: integer, unresolvedSends: integer }).strict(),
}).strict();

/** Explicit test composition only, no production route or account selector. */
export function createAiCapacityFixtureRouter(origin: string, services: AiCapacityFixtureServices) {
  if (process.env.NODE_ENV !== 'test' || !(services.ledger instanceof RuntimeProviderBudgetLedger) ||
      !services.ledger.fixtureOnly) throw Error('Invalid AI capacity fixture');
  const router = Router();
  const flood = createFloodShedderMiddleware(new InProcessFloodShedder({ perIpLimitPerMinute: 30, globalLimitPerMinute: 60 }));
  let active = 0;
  router.get('/admin/ai/capacity', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) return next(new ForbiddenError());
    next();
  }, flood, async (req, res, next) => {
    try {
      if (process.env.NODE_ENV !== 'test') throw new ServiceUnavailableError();
      if (!z.object({}).strict().safeParse(req.query).success) throw new InvalidInputError();
      if (active >= 4) throw new ServiceUnavailableError();
      active++;
      try {
        const claims = await services.authenticate(req.headers.authorization);
        const data = projection.parse(await services.ledger.readFixtureCapacityForAdmin(claims));
        res.json({ data, meta: { requestId: getRequestId(res, req) } });
      } finally { active--; }
    } catch (error) { next(error instanceof HttpError ? error : new ServiceUnavailableError('AI capacity unavailable')); }
  });
  return router;
}
