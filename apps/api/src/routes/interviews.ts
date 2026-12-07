import { Router, json, type Request, type Response, type ErrorRequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { z } from 'zod';
import * as C from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { JSON_BODY_LIMIT_BYTES } from '../core/security.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { InterviewBoundaryError, type InterviewBoundary, type EvaluationBoundary, type InterviewCommandContext } from '../modules/interview/boundary.js';

function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new InvalidInputError('Invalid interview request');
  return parsed.data;
}
function id(req: Request) { return parse(C.InterviewIdParamsSchema, req.params).id; }
function turn(req: Request) { return parse(C.InterviewTurnParamsSchema, req.params); }
function unavailable(): never { throw new ServiceUnavailableError('Interview operations unavailable'); }

/** Prepared but deliberately unmounted until P3 and controller acceptance. */
export function createInterviewRouter(options: {
  allowedOrigin: string; admission: InProcessFloodShedder;
  assertReady(): Promise<void>; authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
  interviews?: InterviewBoundary; evaluation?: EvaluationBoundary;
}) {
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const body = json({ limit: JSON_BODY_LIMIT_BYTES });
  const interview = () => options.interviews ?? unavailable();
  const evaluation = () => options.evaluation ?? unavailable();
  const subnetLimit = rateLimit({
    windowMs: 60_000, limit: 60, standardHeaders: false, legacyHeaders: false, passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); },
  });
  const integrityLimit = rateLimit({
    windowMs: 60_000, limit: 120, standardHeaders: false, legacyHeaders: false, passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => { res.setHeader('Retry-After', '60'); next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED')); },
  });
  let active = 0;
  function route(method: 'get' | 'post', path: string,
    run: (req: Request, res: Response, ctx: InterviewCommandContext) => Promise<void>,
    limiter = subnetLimit) {
    router[method](path, (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
          (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) {
        return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
      }
      next();
    }, ...(method === 'post' ? [origin, flood, limiter, body] : [flood, limiter]), async (req, res, next) => {
      try {
        const key = method === 'post' ? parse(C.InterviewIdempotencyKeySchema, req.headers['idempotency-key']) : '';
        if (method === 'post') parse(C.InterviewEmptyQuerySchema, req.query);
        if (active >= 4) unavailable();
        active++;
        try {
          await options.assertReady();
          const claims = await options.authenticate(req.headers.authorization);
          await run(req, res, { claims, key, requestId: getRequestId(res, req) });
        } finally { active--; }
      } catch (error) { next(error); }
    });
  }
  function send(res: Response, schema: z.ZodType, data: unknown, ctx: InterviewCommandContext, status = 200) {
    res.status(status).json(schema.parse({ data, meta: { requestId: ctx.requestId } }));
  }
  route('post', '/interviews', async (req, res, ctx) => {
    const input = parse(C.CreateInterviewRequestSchema, req.body);
    send(res, C.CreateInterviewResponseSchema, await interview().create(ctx, input), ctx, 201);
  });
  route('get', '/interviews', async (req, res, ctx) => {
    send(res, C.ListInterviewsResponseSchema, await interview().history(ctx.claims, parse(C.ListInterviewsQuerySchema, req.query)), ctx);
  });
  route('get', '/interviews/:id', async (req, res, ctx) => {
    parse(C.InterviewEmptyQuerySchema, req.query);
    send(res, C.GetInterviewResponseSchema, await interview().get(ctx.claims, id(req)), ctx);
  });
  route('get', '/interviews/:id/next', async (req, res, ctx) => {
    parse(C.InterviewEmptyQuerySchema, req.query);
    send(res, C.GetInterviewNextResponseSchema, await interview().next(ctx.claims, id(req)), ctx);
  });
  route('get', '/interviews/:id/result', async (req, res, ctx) => {
    parse(C.InterviewEmptyQuerySchema, req.query);
    send(res, C.GetInterviewResultResponseSchema, await evaluation().result(ctx.claims, id(req)), ctx);
  });
  route('get', '/interviews/:id/integrity', async (req, res, ctx) => {
    parse(C.InterviewEmptyQuerySchema, req.query);
    send(res, C.GetIntegrityStatusResponseSchema, await interview().getIntegrity(ctx.claims, id(req)), ctx);
  }, integrityLimit);
  route('post', '/interviews/:id/integrity', async (req, res, ctx) => {
    const input = parse(C.SubmitIntegrityObservationRequestSchema, req.body);
    send(res, C.SubmitIntegrityObservationResponseSchema, await interview().observeIntegrity(ctx, id(req), input), ctx);
  }, integrityLimit);
  route('post', '/interviews/:id/start', async (req, res, ctx) => {
    const result = await interview().start(ctx, id(req), parse(C.StartInterviewRequestSchema, req.body));
    const pending = 'generationStatus' in result;
    send(res, pending ? C.StartInterviewPendingResponseSchema : C.StartInterviewResponseSchema, result, ctx, pending ? 202 : 200);
  });
  route('post', '/interviews/:id/turns/:turnId/finalize', async (req, res, ctx) => {
    const p = turn(req);
    send(res, C.FinalizeInterviewTurnResponseSchema, await interview().finalize(ctx, p.id, p.turnId,
      parse(C.FinalizeInterviewTurnRequestSchema, req.body)), ctx);
  });
  route('post', '/interviews/:id/turns/:turnId/advance', async (req, res, ctx) => {
    const p = turn(req);
    const result = await interview().advance(ctx, p.id, p.turnId, parse(C.AdvanceInterviewTurnRequestSchema, req.body));
    const pending = 'generationStatus' in result;
    send(res, pending ? C.AdvanceInterviewTurnPendingResponseSchema : C.AdvanceInterviewTurnResponseSchema, result, ctx, pending ? 202 : 200);
  });
  const commands = [
    ['preflight', C.PreflightInterviewRequestSchema, C.PreflightInterviewResponseSchema],
    ['resume', C.ResumeInterviewRequestSchema, C.ResumeInterviewResponseSchema],
    ['reconcile', C.ReconcileInterviewRequestSchema, C.ReconcileInterviewResponseSchema],
    ['complete', C.CompleteInterviewRequestSchema, C.CompleteInterviewResponseSchema],
    ['abort', C.AbortInterviewRequestSchema, C.AbortInterviewResponseSchema],
  ] as const;
  for (const [name, input, output] of commands) {
    route('post', '/interviews/:id/' + name, async (req, res, ctx) => {
      send(res, output, await interview()[name](ctx, id(req), parse(input, req.body)), ctx);
    });
  }
  route('post', '/interviews/:id/evaluate', async (req, res, ctx) => {
    const result = await evaluation().evaluate(ctx, id(req), parse(C.EvaluateInterviewRequestSchema, req.body));
    const pending = 'generationStatus' in result;
    send(res, pending ? C.EvaluateInterviewPendingResponseSchema : C.EvaluateInterviewResponseSchema, result, ctx, pending ? 202 : 200);
  });
  // Applied only to this router; never serialize arbitrary service or provider text.
  const errors: ErrorRequestHandler = (error: unknown, req, res, next) => {
    if (res.headersSent) return next(error);
    const requestId = getRequestId(res, req);
    const isHttp = error instanceof HttpError;
    const parsed = C.InterviewErrorCodeSchema.safeParse(isHttp ? error.code : undefined);
    const parser = error as { type?: string; status?: number } | null;
    let code: C.InterviewErrorResponse['error']['code'] = parsed.success ? parsed.data : 'SERVICE_UNAVAILABLE';
    let status = isHttp ? error.statusCode : 503;
    if (parser?.type === 'entity.parse.failed' || parser?.type === 'entity.too.large') {
      code = 'INVALID_INPUT'; status = parser.type === 'entity.too.large' ? 413 : 400;
    } else if (isHttp && error.code === 'CONSENT_REQUIRED') {
      code = 'AI_PRIVACY_INELIGIBLE'; status = 403;
    } else if (isHttp && error.code === 'STATE_CONFLICT') {
      code = 'INTERVIEW_STATE_CONFLICT'; status = 409;
    } else if (!parsed.success) {
      status = 503;
    }
    const details = error instanceof InterviewBoundaryError ? error.details : undefined;
    const payload = C.InterviewErrorResponseSchema.safeParse({ error: { code,
      message: code === 'INVALID_INPUT' ? 'Invalid interview request' : code === 'AUTH_REQUIRED' ? 'Authentication required' :
        code === 'NOT_FOUND' ? 'Not found' : 'Interview request could not be completed', requestId,
      ...(details ? { details } : {}) } });
    if (!payload.success) {
      res.status(503).json(C.InterviewErrorResponseSchema.parse({ error: { code: 'SERVICE_UNAVAILABLE',
        message: 'Interview operations unavailable', requestId } }));
      return;
    }
    res.status(status).json(payload.data);
  };
  router.use(errors);
  return router;
}
