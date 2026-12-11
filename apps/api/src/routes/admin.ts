import { Router, json, type RequestHandler } from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  AdminEntitlementRevokeSchema,
  AdminEntitlementTargetSchema,
  AdminQuotaAdjustmentSchema,
  AdminSandboxGrantSchema,
  EntitlementAdminKeySchema,
} from '@roundset/contracts';
import { HttpError, InvalidInputError, ServiceUnavailableError } from '../core/errors.js';
import { getRequestId } from '../core/request-id.js';
import { createOriginAndFetchMetadataMiddleware } from '../modules/auth/session/middleware.js';
import { createFloodShedderMiddleware, type InProcessFloodShedder } from '../modules/auth/rate-limit/flood-shedder.js';
import { extractTrustedClientIp, RateLimitExceededError } from '../modules/auth/rate-limit/types.js';
import type { AccessTokenPayload } from '../modules/auth/session/types.js';
import type { AdminService } from '../modules/admin/service.js';

export interface AdminRouteServices {
  service: AdminService;
  assertReady(): Promise<void>;
  authenticate(raw: string | undefined): Promise<AccessTokenPayload>;
}

const StatusBodySchema = z.object({ reason: z.string().trim().min(3).max(120) }).strict();
const IssueInviteSchema = z
  .object({
    email: z.string().email().max(254),
    kind: z.enum(['VIP', 'REGISTRATION']).default('VIP'),
    expiresInDays: z.number().int().min(1).max(30).default(7),
    reason: z.string().trim().min(3).max(160),
  })
  .strict();
const RedeemInviteSchema = z.object({ code: z.string().trim().min(6).max(64) }).strict();

export function createAdminRouter(options: {
  allowedOrigin: string;
  admission: InProcessFloodShedder;
  services?: AdminRouteServices;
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

  function authz() {
    if (!options.services) throw new ServiceUnavailableError('Admin service unavailable');
    return options.services;
  }

  router.get('/admin/overview', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = authz();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.getOverview(claims), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/users', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = authz();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      const q = typeof req.query.q === 'string' ? req.query.q : undefined;
      res.json({ data: { items: await s.service.listUsers(claims, q) }, meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:id/suspend', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const target = AdminEntitlementTargetSchema.safeParse(req.params);
      const body = StatusBodySchema.safeParse(req.body);
      if (!target.success || !body.success) throw new InvalidInputError('Invalid suspend request');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({
        data: await s.service.setAccountStatus(claims, target.data.id, 'SUSPENDED', body.data.reason),
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:id/reactivate', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const target = AdminEntitlementTargetSchema.safeParse(req.params);
      const body = StatusBodySchema.safeParse(req.body);
      if (!target.success || !body.success) throw new InvalidInputError('Invalid reactivate request');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({
        data: await s.service.setAccountStatus(claims, target.data.id, 'ACTIVE', body.data.reason),
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.put('/admin/users/:id/entitlement', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const target = AdminEntitlementTargetSchema.safeParse(req.params);
      const key = EntitlementAdminKeySchema.safeParse(req.headers['idempotency-key']);
      const body = AdminSandboxGrantSchema.safeParse(req.body);
      if (!target.success || !key.success || !body.success) throw new InvalidInputError('Invalid entitlement grant');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      const receipt = await s.service.grantEntitlement(claims, target.data.id, key.data, body.data.reason, {
        plan: body.data.plan,
        startsAt: new Date(body.data.startsAt),
        endsAt: body.data.endsAt === null ? null : new Date(body.data.endsAt),
      });
      res.json({
        data: {
          operationId: key.data,
          effect: receipt.kind,
          periodKey: receipt.periodKey,
          delta: receipt.delta,
          recordedAt: receipt.createdAt.toISOString(),
        },
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:id/entitlement/revoke', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const target = AdminEntitlementTargetSchema.safeParse(req.params);
      const key = EntitlementAdminKeySchema.safeParse(req.headers['idempotency-key']);
      const body = AdminEntitlementRevokeSchema.safeParse(req.body);
      if (!target.success || !key.success || !body.success) throw new InvalidInputError('Invalid revoke request');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      const receipt = await s.service.revokeEntitlement(claims, target.data.id, key.data, body.data.reason);
      res.json({
        data: {
          operationId: key.data,
          effect: receipt.kind,
          periodKey: receipt.periodKey,
          delta: receipt.delta,
          recordedAt: receipt.createdAt.toISOString(),
        },
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/users/:id/quota-adjustments', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const target = AdminEntitlementTargetSchema.safeParse(req.params);
      const key = EntitlementAdminKeySchema.safeParse(req.headers['idempotency-key']);
      const body = AdminQuotaAdjustmentSchema.safeParse(req.body);
      if (!target.success || !key.success || !body.success) throw new InvalidInputError('Invalid quota adjustment');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      const receipt = await s.service.adjustQuota(claims, target.data.id, key.data, body.data.reason, body.data.delta);
      res.json({
        data: {
          operationId: key.data,
          effect: receipt.kind,
          periodKey: receipt.periodKey,
          delta: receipt.delta,
          recordedAt: receipt.createdAt.toISOString(),
        },
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/invites', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = authz();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: { items: await s.service.listInvites(claims) }, meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/invites', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const body = IssueInviteSchema.safeParse(req.body);
      if (!body.success) throw new InvalidInputError('Invalid invite request');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.status(201).json({ data: await s.service.issueInvite(claims, body.data), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/admin/invites/:inviteId/revoke', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const inviteId = z.string().uuid().safeParse(req.params.inviteId);
      const body = StatusBodySchema.safeParse(req.body);
      if (!inviteId.success || !body.success) throw new InvalidInputError('Invalid revoke invite request');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({
        data: await s.service.revokeInvite(claims, inviteId.data, body.data.reason),
        meta: { requestId: getRequestId(res, req) },
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/invites/redeem', headers, origin, flood, limiter, json({ limit: 4096 }), async (req, res, next) => {
    try {
      const s = authz();
      const body = RedeemInviteSchema.safeParse(req.body);
      if (!body.success) throw new InvalidInputError('Invalid invite code');
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: await s.service.redeemVipInvite(claims, body.data.code), meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/admin/audit', headers, flood, limiter, async (req, res, next) => {
    try {
      const s = authz();
      await s.assertReady();
      const claims = await s.authenticate(req.headers.authorization);
      res.json({ data: { items: await s.service.listAuditEvents(claims) }, meta: { requestId: getRequestId(res, req) } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
