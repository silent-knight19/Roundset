import { randomUUID } from 'node:crypto';
import { applicationDefault, deleteApp, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import type { Connection } from 'mongoose';
import { isIsolatedMockAuthConfig, isRestrictedLocalInterviewConfig, type AppConfig } from '../../../config/env.js';
import { getAuthRateLimitModel } from '../../identity/models/index.js';
import { AuthRateLimitService } from '../rate-limit/rate-limit.service.js';
import type { SessionKeyring } from '../session/keyring.js';
import { FirebaseGoogleVerifier } from './firebase-verifier.js';
import { GoogleExchangeService } from './exchange.service.js';

/** Explicitly opt-in isolated development only; provider credentials stay in ADC.
 * Do not enable in any deployed environment until P2-INT-01 release acceptance. */
export function createGoogleAuthRuntime(options: {
  config: AppConfig; connection: Connection; keyring: SessionKeyring; assertReady: () => Promise<void>;
}) {
  const { config, connection, keyring } = options;
  if (!config.AUTH_DEV_GOOGLE_ENABLED || (!isIsolatedMockAuthConfig(config) && !isRestrictedLocalInterviewConfig(config)) ||
      !config.FIREBASE_PROJECT_ID || !config.AUTH_CHALLENGE_HMAC_KEY || process.env.FIREBASE_AUTH_EMULATOR_HOST) {
    throw new Error('Google authentication requires explicitly enabled isolated development configuration');
  }
  const firebase = initializeApp({ projectId: config.FIREBASE_PROJECT_ID, credential: applicationDefault() }, 'roundset-google-' + randomUUID());
  const verifier = new FirebaseGoogleVerifier(getAuth(firebase), config.FIREBASE_PROJECT_ID);
  const service = new GoogleExchangeService({
    config, connection, keyring, verifier,
    rateLimits: new AuthRateLimitService({ rateLimitModel: getAuthRateLimitModel(connection), hmacSecret: config.AUTH_CHALLENGE_HMAC_KEY }),
  });
  return {
    verifier,
    exchange: service.exchange.bind(service),
    assertReady: options.assertReady,
    async dispose() { await deleteApp(firebase); },
  };
}
