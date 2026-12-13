import { Router, json, type Request, type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import {
  GetMeResponseSchema, PatchMeRequestSchema, PostConsentRequestSchema, PostConsentResponseSchema,
  GetSessionsResponseSchema, RevokeSessionRequestSchema, DataExportResponseSchema,
  DeleteAccountRequestSchema, DeleteAccountResponseSchema,
  AccountExportDescriptorResponseSchema, AccountExportPageResponseSchema,
  AccountOperationReserveSchema, AccountOperationStatusResponseSchema,
  GetProcessingGrantResponseSchema, PostProcessingConsentRequestSchema, PostProcessingConsentResponseSchema,
} from '@roundset/contracts';
import { ProcessingGrantService, type ProcessingCapabilities } from '../modules/auth/privacy/processing-grant.service.js';
import { JSON_BODY_LIMIT_BYTES } from '../core/security.js';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { serializeClearCookies } from '../modules/auth/session/cookies.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import { InProcessFloodShedder, createFloodShedderMiddleware } from '../modules/auth/rate-limit/flood-shedder.js';
import type { StepUpRouteServices } from './step-up.js';
import type { StepUpService } from '../modules/auth/step-up/step-up.service.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import { accountOperationId } from '../modules/auth/privacy/operation-header.js';

export function createProfileRouter(options: {
  allowedOrigin: string; isProduction: boolean; admission: InProcessFloodShedder;
  policy: { id: string; version: string }; services?: StepUpRouteServices;
  restrictedGoogleAuthenticate?: (raw: string | undefined) => Promise<AccessTokenPayload>;
  processingGrant?: ProcessingGrantService;
  processingCapabilities?: ProcessingCapabilities;
}): Router {
  const router = Router();
  const origin = createOriginAndFetchMetadataMiddleware(options.allowedOrigin);
  const flood = createFloodShedderMiddleware(options.admission);
  const subnetLimit = rateLimit({
    windowMs: 60_000, limit: 60, legacyHeaders: false, standardHeaders: false, passOnStoreError: false,
    keyGenerator: req => { const ip = extractTrustedClientIp(req); return isIP(ip) ? ipKeyGenerator(ip, 64) : 'unknown'; },
    handler: (_req, res, next) => {
      res.setHeader('Retry-After', '60');
      next(new RateLimitExceededError(60, 'AUTH_RATE_LIMITED'));
    },
  });
  const parse = json({ limit: JSON_BODY_LIMIT_BYTES });
  const noStore: RequestHandler = (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };
  let active = 0;
  function route<S extends z.ZodType>(method: 'get' | 'post' | 'patch' | 'delete', path: string, schema: S,
    handle: (service: StepUpService, claims: AccessTokenPayload, body: z.infer<S>, req: Request, res: Response) => Promise<void>) {
    const middleware = method === 'get' ? [noStore, flood, subnetLimit] : [noStore, origin, flood, subnetLimit, parse];
    router[method](path, ...middleware, async (req, res, next) => {
      try {
        const input = schema.safeParse(method === 'get' || method === 'delete' ? {} : req.body);
        if (!input.success) throw new InvalidInputError('Invalid profile request');
        if ((options.restrictedGoogleAuthenticate && !(method === 'get' && path === '/me') &&
            !(method === 'post' && path === '/me/consent') &&
            !(method === 'get' && path === '/me/processing-grant') &&
            !(method === 'post' && path === '/me/processing-consent')) || options.isProduction || !options.services || active >= 4) throw new ServiceUnavailableError('Profile operations unavailable');
        active++;
        try {
          await options.services.assertReady();
          const service = options.services.service;
          const claims = await (options.restrictedGoogleAuthenticate ?? service.authenticate.bind(service))(req.headers.authorization);
          await handle(service, claims, input.data, req, res);
        } finally { active--; }
      } catch (error) {
        if (error instanceof RateLimitExceededError) res.setHeader('Retry-After', String(error.retryAfterSeconds));
        next(error instanceof HttpError ? error : new ServiceUnavailableError('Profile operations unavailable'));
      }
    });
  }
  const meta = (req: Request, res: Response) => ({ requestId: getRequestId(res, req) });
  const empty = z.object({}).strict();
  function clear(req: Request, res: Response) {
    res.setHeader('Set-Cookie', serializeClearCookies({ isSecure: req.secure, isProduction: options.isProduction }));
  }
  route('get', '/me', empty, async (service, claims, _body, req, res) => {
    res.json(GetMeResponseSchema.parse({ data: await service.getProfile(claims), meta: meta(req, res) }));
  });
  route('patch', '/me', PatchMeRequestSchema, async (service, claims, body, req, res) => {
    res.json(GetMeResponseSchema.parse({ data: await service.patchProfile(claims, body, accountOperationId(req)), meta: meta(req, res) }));
  });
  route('post', '/me/consent', PostConsentRequestSchema, async (service, claims, body, req, res) => {
    const m = meta(req, res);
    res.json(PostConsentResponseSchema.parse({ data: await service.acceptConsent(claims, body.consentVersion, options.policy, m.requestId, accountOperationId(req)), meta: m }));
  });
  const grantCapabilities: ProcessingCapabilities = options.processingCapabilities ?? {
    interview: false, evaluation: false, browserSpeechRecognition: false,
  };
  const grantPolicy = { policyId: options.policy.id, version: options.policy.version };
  route('get', '/me/processing-grant', empty, async (_service, claims, _body, req, res) => {
    if (!options.processingGrant) throw new ServiceUnavailableError('Processing grant service unavailable');
    const projection = await options.processingGrant.getProcessingGrant(claims, grantPolicy, grantCapabilities);
    res.json(GetProcessingGrantResponseSchema.parse({ data: projection, meta: meta(req, res) }));
  });
  route('post', '/me/processing-consent', PostProcessingConsentRequestSchema, async (_service, claims, body, req, res) => {
    if (!options.processingGrant) throw new ServiceUnavailableError('Processing grant service unavailable');
    const m = meta(req, res);
    const projection = await options.processingGrant.updateProcessingConsent(
      claims, grantPolicy, grantCapabilities, body, m.requestId,
    );
    res.json(PostProcessingConsentResponseSchema.parse({ data: projection, meta: m }));
  });
  route('get', '/me/data-export', empty, async (service, claims, _body, req, res) => {
    res.json(DataExportResponseSchema.parse({ data: await service.exportData(claims, extractTrustedClientIp(req)), meta: meta(req, res) }));
  });
  route('post', '/me/data-export/exports', empty, async (service, claims, _body, req, res) => {
    res.status(201).json(AccountExportDescriptorResponseSchema.parse({
      data: await service.startAccountExport(claims, extractTrustedClientIp(req)), meta: meta(req, res),
    }));
  });
  route('get', '/me/data-export/exports/:exportId/pages', empty, async (service, claims, _body, req, res) => {
    const q = z.object({ cursor: z.string().min(1).max(2048).optional() }).strict().safeParse(req.query);
    if (!q.success) throw new InvalidInputError('Invalid export cursor');
    const exportId = typeof req.params.exportId === 'string' ? req.params.exportId : '';
    res.json(AccountExportPageResponseSchema.parse({
      data: await service.readAccountExportPage(claims, exportId, q.data.cursor, extractTrustedClientIp(req)), meta: meta(req, res),
    }));
  });
  route('delete', '/me/data-export/exports/:exportId', empty, async (service, claims, _body, req, res) => {
    const exportId = typeof req.params.exportId === 'string' ? req.params.exportId : '';
    await service.cancelAccountExport(claims, exportId, extractTrustedClientIp(req));
    res.status(204).end();
  });
  route('post', '/auth/operations', AccountOperationReserveSchema, async (service, claims, body, req, res) => {
    res.status(201).json(AccountOperationStatusResponseSchema.parse({
      data: await service.reserveAccountOperation(claims, body, extractTrustedClientIp(req)), meta: meta(req, res),
    }));
  });
  route('get', '/auth/operations/:operationId', empty, async (service, claims, _body, req, res) => {
    const id = typeof req.params.operationId === 'string' ? req.params.operationId : '';
    res.json(AccountOperationStatusResponseSchema.parse({
      data: await service.readAccountOperation(claims, id, extractTrustedClientIp(req)), meta: meta(req, res),
    }));
  });
  route('post', '/auth/operations/:operationId/cancel', empty, async (service, claims, _body, req, res) => {
    const id = typeof req.params.operationId === 'string' ? req.params.operationId : '';
    res.json(AccountOperationStatusResponseSchema.parse({
      data: await service.cancelAccountOperation(claims, id, extractTrustedClientIp(req)), meta: meta(req, res),
    }));
  });
  route('get', '/auth/sessions', empty, async (service, claims, _body, req, res) => {
    res.json(GetSessionsResponseSchema.parse({ data: await service.listSessions(claims), meta: meta(req, res) }));
  });
  route('post', '/auth/sessions/:sessionId/revoke', RevokeSessionRequestSchema, async (service, claims, body, req, res) => {
    const target = typeof req.params.sessionId === 'string' ? req.params.sessionId : '';
    if (await service.revokeDevice(claims, target, body.reauthTicket, meta(req, res).requestId, accountOperationId(req))) clear(req, res);
    res.status(204).end();
  });
  route('post', '/me/account/delete', DeleteAccountRequestSchema, async (service, claims, body, req, res) => {
    const m = meta(req, res);
    const data = await service.requestDeletion(claims, body, m.requestId, accountOperationId(req));
    clear(req, res);
    res.status(202).json(DeleteAccountResponseSchema.parse({ data, meta: m }));
  });
  return router;
}
