import express, { Express, Router } from 'express';
import type { Logger } from 'pino';
import { loadEnv, isIsolatedMockAuthConfig, isRestrictedLocalInterviewConfig, type AppConfig } from './config/env.js';
import { requestIdMiddleware } from './core/request-id.js';
import {
  createHelmetMiddleware,
  createCorsMiddleware,
  createOriginValidationMiddleware,
  JSON_BODY_LIMIT_BYTES,
} from './core/security.js';
import { createLogger, createHttpLogger } from './core/logging.js';
import { createErrorHandler, notFoundHandler } from './core/errors.js';
import { MockReadinessProvider, type ReadinessProvider } from './core/readiness.js';
import { createIngressMiddleware } from './core/ingress.js';
import { SessionKeyring, SessionService } from './modules/auth/session/index.js';
import { createV1Router } from './routes/index.js';
import { createAuthRouter, type GoogleAuthRouteServices } from './routes/auth.js';
import { InProcessFloodShedder, createFloodShedderMiddleware } from './modules/auth/rate-limit/flood-shedder.js';
import { createPasswordAuthRouter, type PasswordAuthRouteServices } from './routes/password-auth.js';
import { createStepUpRouter, type StepUpRouteServices } from './routes/step-up.js';
import { createProfileRouter } from './routes/profile.js';
import { createPhoneRouter, type PhoneRouteServices } from './routes/phone.js';

import { createEntitlementRouter, type EntitlementRouteServices } from './routes/entitlements.js';
import { createInterviewRouter } from './routes/interviews.js';
import { createReportCandidateRouter } from './routes/reportCandidate.js';
import { ReportCandidateService } from './modules/evaluation/reportCandidate.js';
import { CodeSnapshotCandidate } from './modules/interview/codeSnapshotCandidate.js';
import { createCodeCandidateRouter } from './routes/codeCandidate.js';
import { PersonalizationTextCandidate } from './modules/personalization/textCandidate.js';
import { createPersonalizationTextCandidateRouter } from './routes/personalizationTextCandidate.js';
import { createPhase3CandidateRouter, type Phase3RouteServices } from './routes/phase3Candidate.js';
import { Phase3EntitlementCandidate } from './modules/entitlements/phase3Candidate.js';
import type { PersistentInterviewFixture } from './modules/interview/controller.js';
import { RestrictedLocalInterviewCapability } from './modules/interview/localCapability.js';
import { createAiCapacityFixtureRouter, type AiCapacityFixtureServices } from './routes/aiCapacityFixture.js';
import { RuntimeProviderBudgetLedger } from './modules/ai/budget/ledger.js';
import { createBillingRouter, type BillingRouteServices } from './routes/billing.js';
import { createAdminRouter, type AdminRouteServices } from './routes/admin.js';
import { createCoachingRouter, type CoachingRouteServices } from './routes/coaching.js';
import type { ProcessingCapabilities, ProcessingGrantService } from './modules/auth/privacy/processing-grant.service.js';

export interface CreateAppOptions {
  env?: AppConfig;
  readinessProvider?: ReadinessProvider;
  logger?: Logger;
  extraRouter?: Router;
  sessionService?: SessionService;
  passwordAuth?: PasswordAuthRouteServices;
  googleAuth?: GoogleAuthRouteServices;
  stepUp?: StepUpRouteServices;
  processingGrant?: ProcessingGrantService;
  processingCapabilities?: ProcessingCapabilities;
  phone?: PhoneRouteServices;
  entitlements?: EntitlementRouteServices;
  phase3Candidate?: Phase3RouteServices;
  aiCapacityFixture?: AiCapacityFixtureServices;
  personalizationFixture?: { service: PersonalizationTextCandidate; authenticate: EntitlementRouteServices['authenticate']; assertReady: EntitlementRouteServices['assertReady'] };
  codeFixture?: { service: CodeSnapshotCandidate; authenticate: EntitlementRouteServices['authenticate']; assertReady: EntitlementRouteServices['assertReady'] };
  reportFixture?: { service: ReportCandidateService; authenticate: EntitlementRouteServices['authenticate']; assertReady: EntitlementRouteServices['assertReady'] };
  interviewFixture?: { service: PersistentInterviewFixture; authenticate: EntitlementRouteServices['authenticate']; assertReady: EntitlementRouteServices['assertReady'] };
  interviewLocal?: { capability: RestrictedLocalInterviewCapability; service: PersistentInterviewFixture;
    authenticate: EntitlementRouteServices['authenticate']; assertReady: EntitlementRouteServices['assertReady'] };
  runtimeRouter?: Router;
  runtimeServices?: {
    authenticate: EntitlementRouteServices['authenticate'];
    assertReady: EntitlementRouteServices['assertReady'];
    interviews?: PersistentInterviewFixture;
    reports?: ReportCandidateService;
    code?: CodeSnapshotCandidate;
    personalization?: PersonalizationTextCandidate;
    billing?: BillingRouteServices['service'];
    admin?: AdminRouteServices['service'];
    coaching?: CoachingRouteServices['service'];
  };
}

/**
 * Express application factory.
 * Pure factory: Does not bind a TCP port or initiate database connections.
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const config = options.env ?? loadEnv();
  const local = options.interviewLocal;
  if (options.personalizationFixture && (config.NODE_ENV !== 'test' || process.env.NODE_ENV !== 'test' || local ||
      !(options.personalizationFixture.service instanceof PersonalizationTextCandidate))) throw new Error('Invalid personalization test composition');
  if (options.codeFixture && (config.NODE_ENV !== 'test' || process.env.NODE_ENV !== 'test' || local ||
      !(options.codeFixture.service instanceof CodeSnapshotCandidate))) throw new Error('Invalid code test composition');
  if (options.reportFixture && (config.NODE_ENV !== 'test' || process.env.NODE_ENV !== 'test' || local ||
      !(options.reportFixture.service instanceof ReportCandidateService))) throw new Error('Invalid report test composition');
  if (options.aiCapacityFixture && (config.NODE_ENV !== 'test' || process.env.NODE_ENV !== 'test' || local ||
      !(options.aiCapacityFixture.ledger instanceof RuntimeProviderBudgetLedger) || !options.aiCapacityFixture.ledger.fixtureOnly)) throw Error('Invalid AI capacity test composition');
  if (options.phase3Candidate && (config.NODE_ENV !== 'test' || process.env.NODE_ENV !== 'test' ||
      !(options.phase3Candidate.service instanceof Phase3EntitlementCandidate) || options.entitlements || options.interviewFixture || local)) throw new Error('Invalid Phase 3 test composition');
  if (local) {
    if (!(local.capability instanceof RestrictedLocalInterviewCapability) || !isRestrictedLocalInterviewConfig(config)) {
      throw new Error('Invalid restricted local interview composition');
    }
    local.capability.assert(config);
  }
  const logger = options.logger ?? createLogger();
  const readinessProvider = options.readinessProvider ?? new MockReadinessProvider(false);

  const keyring = new SessionKeyring(config);
  const sessionService =
    options.sessionService ?? new SessionService(config, keyring);

  const app = express();

  // 1. Trust proxy configuration:
  // In PAGES_PROXY mode, express trust proxy is set to 0 to prevent trusting raw XFF.
  const trustProxyHops = config.INGRESS_MODE === 'PAGES_PROXY' ? 0 : config.TRUST_PROXY_HOPS;
  app.set('trust proxy', trustProxyHops);
  app.disable('x-powered-by');

  // 2. Request ID generation
  app.use(requestIdMiddleware);

  // 3. Security headers via Helmet
  app.use(createHelmetMiddleware());

  // 4. Ingress and proxy verification (LOCAL, PAGES_PROXY, SINGLE_ORIGIN)
  app.use(createIngressMiddleware(config));

  // 5. Origin validation and CORS for configured browser origin
  app.use(createOriginValidationMiddleware(config.WEB_ORIGIN));
  app.use(createCorsMiddleware(config.WEB_ORIGIN));

  // 6. Structured HTTP logging
  app.use(createHttpLogger(logger));

  // 7. One shared per-process flood budget for authentication mutations.
  // Both routers perform Origin, admission and bounded JSON parsing in
  // that order. Switching auth endpoints cannot reset the budget.
  const authAdmission = new InProcessFloodShedder();
  const authFlood = createFloodShedderMiddleware(authAdmission);
  app.use('/api/v1/auth', createPasswordAuthRouter({
    allowedOrigin: config.WEB_ORIGIN,
    isProduction: config.NODE_ENV === 'production',
    services: options.passwordAuth,
    flood: authFlood,
  }));
  app.use('/api/v1/auth', createAuthRouter({
    sessionService,
    googleAuth: options.googleAuth,
    allowedOrigin: config.WEB_ORIGIN,
    isProduction: config.NODE_ENV === 'production',
    flood: authFlood,
  }));

  app.use('/api/v1/auth', createStepUpRouter({
    allowedOrigin: config.WEB_ORIGIN, isProduction: config.NODE_ENV === 'production', admission: authAdmission,
    services: options.stepUp,
  }));

  app.use('/api/v1', createProfileRouter({
    allowedOrigin: config.WEB_ORIGIN, isProduction: config.NODE_ENV === 'production', admission: authAdmission,
    policy: { id: config.POLICY_ID, version: config.POLICY_CONSENT_VERSION },
    restrictedGoogleAuthenticate: local?.authenticate,
    services: options.stepUp,
    processingGrant: options.processingGrant,
    processingCapabilities: options.processingCapabilities,
  }));

  app.use('/api/v1/auth', createPhoneRouter({
    allowedOrigin: config.WEB_ORIGIN, isProduction: config.NODE_ENV === 'production', admission: authAdmission,
    enabled: isIsolatedMockAuthConfig(config) || Boolean(options.phone), services: options.phone,
  }));

  app.use('/api/v1', createEntitlementRouter({
    allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
    services: options.entitlements ?? (config.NODE_ENV === 'test' || isIsolatedMockAuthConfig(config) || !!local ? options.entitlements : undefined),
  }));

  if (options.phase3Candidate) {
    app.use('/api/v1', createPhase3CandidateRouter({ allowedOrigin: config.WEB_ORIGIN, admission: authAdmission, services: options.phase3Candidate }));
  }

  if (options.aiCapacityFixture) app.use('/api/v1', createAiCapacityFixtureRouter(config.WEB_ORIGIN, options.aiCapacityFixture));

  if (options.personalizationFixture) app.use('/api/v1', createPersonalizationTextCandidateRouter({ ...options.personalizationFixture,
    allowedOrigin: config.WEB_ORIGIN, admission: authAdmission }));
  if (options.codeFixture) app.use('/api/v1', createCodeCandidateRouter({ ...options.codeFixture,
    allowedOrigin: config.WEB_ORIGIN, admission: authAdmission }));
  if (options.reportFixture) app.use('/api/v1', createReportCandidateRouter({ ...options.reportFixture,
    allowedOrigin: config.WEB_ORIGIN, admission: authAdmission }));

  // Interview fixture is never mounted outside test composition.
  if (config.NODE_ENV === 'test' && process.env.NODE_ENV === 'test' && options.interviewFixture) {
    app.use('/api/v1', createInterviewRouter({
      allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
      assertReady: options.interviewFixture.assertReady, authenticate: options.interviewFixture.authenticate,
      interviews: options.interviewFixture.service, evaluation: options.interviewFixture.service,
    }));
  }
  if (local) {
    app.use('/api/v1', createInterviewRouter({
      allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
      assertReady: local.assertReady, authenticate: local.authenticate,
      interviews: local.service, evaluation: local.service,
    }));
  }
  if (options.runtimeRouter) {
    app.use('/api/v1', options.runtimeRouter);
  }
  if (options.runtimeServices) {
    const rt = options.runtimeServices;
    if (rt.interviews) {
      app.use('/api/v1', createInterviewRouter({
        allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        assertReady: rt.assertReady, authenticate: rt.authenticate,
        interviews: rt.interviews, evaluation: rt.interviews,
      }));
    }
    if (rt.reports) {
      app.use('/api/v1', createReportCandidateRouter({
        service: rt.reports, allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        assertReady: rt.assertReady, authenticate: rt.authenticate, allowRuntime: true,
      }));
    }
    if (rt.code) {
      app.use('/api/v1', createCodeCandidateRouter({
        service: rt.code, allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        assertReady: rt.assertReady, authenticate: rt.authenticate, allowRuntime: true,
      }));
    }
    if (rt.personalization) {
      app.use('/api/v1', createPersonalizationTextCandidateRouter({
        service: rt.personalization, allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        assertReady: rt.assertReady, authenticate: rt.authenticate, allowRuntime: true,
      }));
    }
    if (rt.billing) {
      app.use('/api/v1', createBillingRouter({
        allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        services: { service: rt.billing, assertReady: rt.assertReady, authenticate: rt.authenticate },
      }));
    }
    if (rt.admin) {
      app.use('/api/v1', createAdminRouter({
        allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        services: { service: rt.admin, assertReady: rt.assertReady, authenticate: rt.authenticate },
      }));
    }
    if (rt.coaching) {
      app.use('/api/v1', createCoachingRouter({
        allowedOrigin: config.WEB_ORIGIN, admission: authAdmission,
        services: { service: rt.coaching, assertReady: rt.assertReady, authenticate: rt.authenticate },
      }));
    }
  }
  // 8. JSON body parsing bounded at 64 KiB for all remaining routes
  app.use(express.json({ limit: JSON_BODY_LIMIT_BYTES }));

  // 9. Mount extra test router if injected (only during tests)
  if (options.extraRouter) {
    app.use('/api/v1', options.extraRouter);
  }

  // 10. Remaining core API v1 routes (health); auth is mounted above.
  app.use(
    '/api/v1',
    createV1Router({
      readinessProvider,
    })
  );

  // 11. Centralized 404 handler for unknown routes
  app.use(notFoundHandler);

  // 12. Centralized Express 5 error handler
  app.use(createErrorHandler(logger));

  return app;
}
