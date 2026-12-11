import type { Server } from 'node:http';
import fs from 'node:fs';
import { Router } from 'express';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import { createApp } from './app.js';
import { EntitlementService } from './modules/entitlements/service.js';
import { loadEnv, isIsolatedMockAuthConfig, isRestrictedLocalInterviewConfig, type AppConfig } from './config/env.js';
import { createLogger } from './core/logging.js';
import { MongoManager } from './integrations/mongodb.js';
import { MockReadinessProvider, type ReadinessProvider } from './core/readiness.js';
import { SessionKeyring, SessionService } from './modules/auth/session/index.js';
import { createPasswordAuthRuntime } from './modules/auth/password/runtime.js';
import { MockEmailSender } from './modules/auth/email/mock-email.sender.js';
import { createResendEmailSender } from './modules/auth/email/resend-email.sender.js';
import { createGoogleAuthRuntime } from './modules/auth/google/runtime.js';
import { RestrictedLocalInterviewCapability } from './modules/interview/localCapability.js';
import { PersistentInterviewFixture } from './modules/interview/controller.js';
import { StepUpService } from './modules/auth/step-up/step-up.service.js';
import { createPasswordService } from './modules/auth/password/password.service.js';
import { AuthRateLimitService } from './modules/auth/rate-limit/rate-limit.service.js';
import { OtpChallengeService } from './modules/auth/otp/otp.service.js';
import { ensureIdentityIndexes, getAuthRateLimitModel, getEmailSendBudgetModel, getVerificationChallengeModel } from './modules/identity/models/index.js';
import { ServiceUnavailableError } from './core/errors.js';
import { InProcessFloodShedder } from './modules/auth/rate-limit/flood-shedder.js';
import { DurableEvaluationStore } from './modules/evaluation/store.js';
import { ReportCandidateService } from './modules/evaluation/reportCandidate.js';
import { CodeSnapshotCandidate } from './modules/interview/codeSnapshotCandidate.js';
import { PersonalizationTextCandidate } from './modules/personalization/textCandidate.js';
import { createLiveInterviewProvider } from './modules/interview/liveProvider.js';
import { SandboxBillingService } from './modules/billing/service.js';
import { AdminService } from './modules/admin/service.js';
import { CoachingAndMultiRoundService } from './modules/coaching/service.js';
import { createInterviewRouter } from './routes/interviews.js';
import { createReportCandidateRouter } from './routes/reportCandidate.js';
import { createCodeCandidateRouter } from './routes/codeCandidate.js';
import { createPersonalizationTextCandidateRouter } from './routes/personalizationTextCandidate.js';
import { createBillingRouter } from './routes/billing.js';
import { createAdminRouter } from './routes/admin.js';
import { createCoachingRouter } from './routes/coaching.js';

export const ALLOWLISTED_ERROR_CODES = new Set([
  'EADDRINUSE',
  'EACCES',
  'EADDRNOTAVAIL',
  'EINVAL',
]);

export interface StartServerOptions {
  env?: AppConfig;
  logger?: Logger;
  mongoManager?: {
    connect(uri: string): Promise<boolean>;
    disconnect(): Promise<void>;
    getReadinessProvider(): ReadinessProvider;
    removeConnectionListeners?(): void;
  };
  readinessProvider?: ReadinessProvider;
  port?: number;
}

export interface RunningServer {
  server: Server;
  port: number;
  readinessProvider: ReadinessProvider;
  stop: () => Promise<void>;
}

/**
 * Checks whether the current module was directly executed as the application entrypoint.
 * Does not rely on test environment variables.
 */
export function isDirectEntry(metaUrl: string = import.meta.url): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const scriptPath = fs.realpathSync(process.argv[1]);
    const modulePath = fs.realpathSync(fileURLToPath(metaUrl));
    return scriptPath === modulePath;
  } catch {
    return false;
  }
}

/**
 * Boots the HTTP application server following the mandated startup sequence:
 * 1. Load and validate configuration.
 * 2. Create the readiness provider, initially unready in real database mode.
 * 3. Create the Express application.
 * 4. Start the HTTP listener (with controlled error handling for EADDRINUSE).
 * 5. Initiate the bounded MongoDB connection attempt without blocking HTTP startup.
 * 6. Set readiness to true only when Mongoose reports a connected state.
 * 7. Keep liveness available if the connection fails.
 */
export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  // 1. Load and validate configuration
  const config = options.env ?? loadEnv();
  const logger = options.logger ?? createLogger();
  if (config.AUTH_DEV_MOCK_EMAIL && !isIsolatedMockAuthConfig(config)) {
    throw new Error('Unsafe mock authentication configuration');
  }

  const localMode = isRestrictedLocalInterviewConfig(config);
  if (config.ROUNDSET_LOCAL_INTERVIEW_ENABLED && (!localMode || options.mongoManager || options.readinessProvider)) {
    throw new Error('Unsafe restricted local runtime configuration');
  }
  let mongoManager = options.mongoManager ?? null;
  let readinessProvider: ReadinessProvider;

  // 2. Create readiness provider, initially unready in real database mode
  if (config.MOCK_DATABASE) {
    logger.warn({ category: 'CONFIG' }, '[DEVELOPMENT MOCK] MOCK_DATABASE=true is active. Mock readiness enabled.');
    readinessProvider = options.readinessProvider ?? new MockReadinessProvider(true);
  } else if (config.MONGODB_URI) {
    if (!mongoManager) {
      mongoManager = new MongoManager(logger);
    }
    readinessProvider = options.readinessProvider ?? mongoManager.getReadinessProvider();
  } else {
    logger.warn({ category: 'CONFIG' }, 'MONGODB_URI is not set; running in offline development mode (readiness=false)');
    readinessProvider = options.readinessProvider ?? new MockReadinessProvider(false);
  }

  // 3. Initialize and validate cryptographic session keyring before HTTP startup
  const keyring = new SessionKeyring(config);
  await keyring.initialize();
  const sessionService = new SessionService(config, keyring);
  const liveResendEnabled =
    !config.AUTH_DEV_MOCK_EMAIL &&
    config.EMAIL_PROVIDER === 'resend' &&
    config.EMAIL_PROVIDER_LIVE_READY &&
    !config.MOCK_DATABASE &&
    Boolean(config.AUTH_CHALLENGE_HMAC_KEY) &&
    Boolean(config.RESEND_API_KEY) &&
    Boolean(config.RESEND_FROM_EMAIL);
  const passwordAuth = liveResendEnabled
    ? createPasswordAuthRuntime({
        config,
        keyring,
        connection: mongoose.connection,
        emailSender: createResendEmailSender({
          apiKey: config.RESEND_API_KEY!,
          senderEmail: config.RESEND_FROM_EMAIL!,
          budgetModel: getEmailSendBudgetModel(mongoose.connection),
          accountReady: () => config.EMAIL_PROVIDER_LIVE_READY,
        }),
      })
    : config.NODE_ENV !== 'production' && !config.MOCK_DATABASE && config.AUTH_CHALLENGE_HMAC_KEY
    ? createPasswordAuthRuntime({ config, keyring, connection: mongoose.connection,
        emailSender: new MockEmailSender({ nodeEnv: config.NODE_ENV }) })
    : undefined;
  if (passwordAuth) {
    try { await passwordAuth.initialize(); }
    catch (error) { passwordAuth.dispose(); throw error; }
  }

  let localCapability: RestrictedLocalInterviewCapability | undefined;
  let localInterview: PersistentInterviewFixture | undefined;
  let localQuota: EntitlementService | undefined;
  let localStepUp: StepUpService | undefined;
  if (localMode) {
    try {
      if (!mongoManager || !config.MONGODB_URI || !await mongoManager.connect(config.MONGODB_URI)) {
        throw new ServiceUnavailableError('Local database unavailable');
      }
      localCapability = await RestrictedLocalInterviewCapability.create(mongoose.connection, config);
      localInterview = await PersistentInterviewFixture.createRestrictedLocal(localCapability,
        { policyId: config.POLICY_ID, version: config.POLICY_CONSENT_VERSION });
      localQuota = new EntitlementService(mongoose.connection);
      await localQuota.initialize();
      // Profile-only composition. No password, mail, OTP or reauth endpoints.
      const hmacSecret = config.AUTH_CHALLENGE_HMAC_KEY!;
      localStepUp = new StepUpService({ connection: mongoose.connection, keyring,
        passwords: createPasswordService(), hmacSecret,
        rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(mongoose.connection), hmacSecret }),
        otp: new OtpChallengeService({ challengeModel: getVerificationChallengeModel(mongoose.connection), hmacSecret }),
        emailSender: null,
      });
    } catch (error) { sessionService.dispose(); await mongoManager?.disconnect(); throw error; }
  }
  let googleAuth: ReturnType<typeof createGoogleAuthRuntime> | undefined;
  if (config.AUTH_DEV_GOOGLE_ENABLED) {
    try {
      const ready = localCapability ? localCapability.assertReady.bind(localCapability) : passwordAuth?.assertReady;
      if (!ready) throw new Error('Google auth requires isolated database readiness');
      googleAuth = createGoogleAuthRuntime({ config, connection: mongoose.connection, keyring, assertReady: ready });
    } catch (err) { passwordAuth?.dispose(); sessionService.dispose(); if (localMode) await mongoManager?.disconnect(); throw err; }
  }

  const stepUp = passwordAuth?.createStepUp(googleAuth?.verifier);
  const local = localCapability && localInterview && localQuota && localStepUp ? {
    capability: localCapability, service: localInterview,
    assertReady: localCapability.assertReady.bind(localCapability),
    authenticate: localCapability.authenticate.bind(localCapability, keyring),
    lookup: localQuota.lookup.bind(localQuota), profile: localStepUp,
  } : undefined;
  const entitlements = passwordAuth ? new EntitlementService(mongoose.connection) : undefined;
  const runtimeRouter = Router();
  const runtimeFlood = new InProcessFloodShedder();

  // 4. Create Express application
  const app = createApp({
    env: config,
    logger,
    readinessProvider,
    sessionService,
    passwordAuth,
    googleAuth,
    stepUp: local ? { service: local.profile, assertReady: local.assertReady } :
      passwordAuth && stepUp ? { service: stepUp, assertReady: passwordAuth.assertReady } : undefined,
    interviewLocal: local,
    runtimeRouter,
    entitlements: local ? { assertReady: local.assertReady, authenticate: local.authenticate, lookup: local.lookup, lookupV2: localQuota?.lookupV2.bind(localQuota) } :
      passwordAuth && stepUp && entitlements ? {
      assertReady: passwordAuth.assertReady,
      authenticate: stepUp.authenticate.bind(stepUp),
      lookup: entitlements.lookup.bind(entitlements),
      lookupV2: entitlements.lookupV2.bind(entitlements),
    } : undefined,
    phone: passwordAuth ? { service: passwordAuth.createPhone(), assertReady: passwordAuth.assertReady } : undefined,
  });

  const listenPort = options.port ?? config.PORT;

  // 4. Start HTTP listener with controlled error handling
  const server: Server = await new Promise((resolve, reject) => {
    const s = config.INGRESS_MODE === 'LOCAL' ? app.listen(listenPort, '127.0.0.1') : app.listen(listenPort);

    const onError = (err: Error) => {
      s.removeListener('listening', onListening);
      sessionService.dispose();
      passwordAuth?.dispose();
      void googleAuth?.dispose().catch(() => undefined);
      if (localMode) void mongoManager?.disconnect();

      // R3-02: Release manager-owned connection listeners when HTTP startup fails
      if (
        mongoManager &&
        'removeConnectionListeners' in mongoManager &&
        typeof mongoManager.removeConnectionListeners === 'function'
      ) {
        mongoManager.removeConnectionListeners();
      }

      const rawCode = (err as NodeJS.ErrnoException).code;
      const code = rawCode && ALLOWLISTED_ERROR_CODES.has(rawCode) ? rawCode : undefined;

      logger.error(
        {
          category: 'SERVER_STARTUP_ERROR',
          ...(code ? { code } : {}),
        },
        'HTTP server startup failed'
      );
      reject(err);
    };

    const onListening = () => {
      s.removeListener('error', onError);
      logger.info(
        { category: 'SERVER_LIFECYCLE' },
        'API service listening'
      );
      resolve(s);
    };

    s.once('error', onError);
    s.once('listening', onListening);
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : listenPort;

  // 5. Initiate bounded MongoDB connection attempt without blocking HTTP startup
  // (Only executed if HTTP listener succeeded; skipped on listen error)
  if (!localMode && mongoManager && config.MONGODB_URI) {
    mongoManager
      .connect(config.MONGODB_URI)
      .then(async (connected) => {
        if (!connected || !passwordAuth || !stepUp || !entitlements) return;
        try {
          await ensureIdentityIndexes(mongoose.connection);
          await passwordAuth.initialize();
          const consent = { policyId: config.POLICY_ID, version: config.POLICY_CONSENT_VERSION };
          const authenticate = stepUp.authenticate.bind(stepUp);
          const assertReady = passwordAuth.assertReady;

          await entitlements.initialize();
          const evaluations = await DurableEvaluationStore.createProduction(mongoose.connection);
          const interviews = await PersistentInterviewFixture.createProduction(
            mongoose.connection,
            consent,
            entitlements,
            createLiveInterviewProvider(config.GROQ_API_KEY),
            evaluations,
          );
          const reports = await ReportCandidateService.createProduction(
            mongoose.connection,
            entitlements,
            interviews['store'],
            evaluations,
          );
          const code = await CodeSnapshotCandidate.createProduction(mongoose.connection, consent, entitlements);
          const personalization = await PersonalizationTextCandidate.createProduction(
            mongoose.connection,
            consent,
            entitlements,
          );
          const webhookSecret = config.SANDBOX_WEBHOOK_SECRET ?? config.AUTH_CHALLENGE_HMAC_KEY ?? 'sandbox-dev-webhook-secret';
          const billing = new SandboxBillingService(mongoose.connection, entitlements, webhookSecret);
          await billing.initialize();
          const admin = new AdminService(
            mongoose.connection,
            entitlements,
            config.AUTH_CHALLENGE_HMAC_KEY ?? webhookSecret,
            config.ADMIN_BOOTSTRAP_EMAIL,
          );
          await admin.initialize();
          const coaching = new CoachingAndMultiRoundService(
            mongoose.connection,
            entitlements,
            config.GROQ_API_KEY,
          );
          await coaching.initialize();

          runtimeRouter.use(
            createInterviewRouter({
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              assertReady,
              authenticate,
              interviews,
              evaluation: interviews,
            }),
          );
          runtimeRouter.use(
            createReportCandidateRouter({
              service: reports,
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              assertReady,
              authenticate,
              allowRuntime: true,
            }),
          );
          runtimeRouter.use(
            createCodeCandidateRouter({
              service: code,
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              assertReady,
              authenticate,
              allowRuntime: true,
            }),
          );
          runtimeRouter.use(
            createPersonalizationTextCandidateRouter({
              service: personalization,
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              assertReady,
              authenticate,
              allowRuntime: true,
            }),
          );
          runtimeRouter.use(
            createBillingRouter({
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              services: { service: billing, assertReady, authenticate },
            }),
          );
          runtimeRouter.use(
            createAdminRouter({
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              services: { service: admin, assertReady, authenticate },
            }),
          );
          runtimeRouter.use(
            createCoachingRouter({
              allowedOrigin: config.WEB_ORIGIN,
              admission: runtimeFlood,
              services: { service: coaching, assertReady, authenticate },
            }),
          );
          logger.info({ category: 'SERVER_LIFECYCLE' }, 'All Roundset domain routers initialized');
        } catch (err) {
          logger.error({ category: 'SERVER_STARTUP_ERROR', err }, 'Failed to initialize domain routers');
        }
      })
      .catch(() => {
        // Handled internally in mongoManager without throwing
      });
  }

  // Bounded and idempotent stop method
  let isStopped = false;
  let stopPromise: Promise<void> | null = null;

  const stop = async (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }

    stopPromise = (async () => {
      if (isStopped) return;
      isStopped = true;

      // Close HTTP listener if still open
      await new Promise<void>((resolve) => {
        if (server.listening) {
          server.close((err) => {
            if (err) {
              logger.error(
                { category: 'SERVER_SHUTDOWN_ERROR' },
                'Error occurred during HTTP server close'
              );
            } else {
              logger.info(
                { category: 'SERVER_LIFECYCLE' },
                'HTTP server closed; disconnecting dependencies'
              );
            }
            resolve();
          });
        } else {
          resolve();
        }
      });

      sessionService.dispose();
      passwordAuth?.dispose();
      await googleAuth?.dispose().catch(() => undefined);

      // Disconnect database dependencies
      if (mongoManager) {
        try {
          await mongoManager.disconnect();
        } catch {
          logger.error(
            { category: 'DATABASE_DISCONNECT_ERROR' },
            'Error occurred during database disconnect'
          );
        }
      }
    })();

    return stopPromise;
  };

  return {
    server,
    port: actualPort,
    readinessProvider,
    stop,
  };
}

// Standalone execution: Attach process lifecycle signal handlers with 10s shutdown window
if (isDirectEntry(import.meta.url)) {
  const logger = createLogger();

  startServer({ logger })
    .then((runningServer) => {
      let isShuttingDown = false;
      const gracefulShutdown = async (signal: string) => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        logger.info(
          { signal, category: 'SERVER_LIFECYCLE' },
          'Received termination signal, initiating graceful shutdown...'
        );

        // Enforce 10-second maximum graceful-shutdown window for standalone process
        const forceExitTimer = setTimeout(() => {
          logger.error(
            { category: 'SERVER_SHUTDOWN_TIMEOUT' },
            'Graceful shutdown timed out; forcing exit'
          );
          process.exit(1);
        }, 10000);
        forceExitTimer.unref();

        try {
          await runningServer.stop();
          clearTimeout(forceExitTimer);
          logger.info({ category: 'SERVER_LIFECYCLE' }, 'Graceful shutdown completed');
          process.exit(0);
        } catch {
          clearTimeout(forceExitTimer);
          logger.error(
            { category: 'SERVER_SHUTDOWN_ERROR' },
            'Error during graceful shutdown; exiting with failure'
          );
          process.exit(1);
        }
      };

      process.on('SIGINT', () => gracefulShutdown('SIGINT'));
      process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    })
    .catch((err) => {
      // R3-01: Log safe fixed category and allowlisted error code, never raw error messages or secrets
      const rawCode =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code: unknown }).code)
          : undefined;
      const code = rawCode && ALLOWLISTED_ERROR_CODES.has(rawCode) ? rawCode : undefined;

      logger.fatal(
        {
          category: 'FATAL_BOOTSTRAP_ERROR',
          ...(code ? { code } : {}),
        },
        'Fatal bootstrap error occurred'
      );
      process.exit(1);
    });
}
