import { Router, json, type Request, type Response } from 'express';
import { z } from 'zod';
import * as C from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { JSON_BODY_LIMIT_BYTES } from '../core/security.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import type { InterviewBoundary, EvaluationBoundary, InterviewCommandContext } from '../modules/interview/boundary.js';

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
  let active = 0;
  function route(method: 'get' | 'post', path: string,
    run: (req: Request, res: Response, ctx: InterviewCommandContext) => Promise<void>) {
    router[method](path, (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
          (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) {
        return next(new HttpError(403, 'FORBIDDEN', 'Forbidden origin'));
      }
      next();
    }, ...(method === 'post' ? [origin, flood, body] : [flood]), async (req, res, next) => {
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
      } catch (error) { next(error instanceof HttpError ? error : new ServiceUnavailableError('Interview operations unavailable')); }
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
  return router;
}
