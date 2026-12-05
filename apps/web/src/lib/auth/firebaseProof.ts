import type { Auth, User, UserCredential } from 'firebase/auth';

export type GoogleProof = { kind: 'success'; token: string; authTime: number }
  | { kind: 'cancelled' | 'blocked' | 'unavailable' | 'invalid' };
export interface GoogleProofClient {
  proof: (freshStepUp?: boolean) => Promise<GoogleProof>;
}

/** Public client config only. No service-account key or backend credentials.
 * Explicit flag is off by default; provider project must be owner-configured.
 * Pin the Firebase-owned handler domain instead of accepting arbitrary URLs. */
export function googleClientConfigured(): boolean {
  const env = import.meta.env;
  return env.VITE_FIREBASE_GOOGLE_ENABLED === 'true' &&
    typeof env.VITE_FIREBASE_PROJECT_ID === 'string' &&
    /^[a-z][a-z0-9-]{4,29}$/.test(env.VITE_FIREBASE_PROJECT_ID) &&
    typeof env.VITE_FIREBASE_API_KEY === 'string' &&
    /^[A-Za-z0-9_-]{20,128}$/.test(env.VITE_FIREBASE_API_KEY) &&
    typeof env.VITE_FIREBASE_APP_ID === 'string' &&
    /^1:[0-9]+:web:[a-f0-9]+$/.test(env.VITE_FIREBASE_APP_ID);
}

let prepared: Promise<GoogleProofClient | null> | undefined;

export function prepareGoogleProofClient(): Promise<GoogleProofClient | null> {
  if (!googleClientConfigured()) return Promise.resolve(null);
  prepared ??= (async () => {
    try {
      const appSdk = await import('firebase/app');
      const sdk = await import('firebase/auth');
      const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID as string;
      const app = appSdk.initializeApp({
        apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
        appId: import.meta.env.VITE_FIREBASE_APP_ID,
        projectId, authDomain: projectId + '.firebaseapp.com',
      }, 'roundset-google-proof');
      // Do not use getAuth() (defaults may persist provider credentials).
      const auth: Auth = sdk.initializeAuth(app, {
        persistence: sdk.inMemoryPersistence,
        popupRedirectResolver: sdk.browserPopupRedirectResolver,
      });
      await auth.authStateReady();
      let busy = false;
      let unusable = false;
      const clear = async () => {
        try { await sdk.signOut(auth); return true; }
        catch { unusable = true; return false; }
      };
      return {
        async proof(freshStepUp = false): Promise<GoogleProof> {
          if (busy || unusable) return { kind: 'unavailable' };
          busy = true;
          let result: GoogleProof = { kind: 'unavailable' };
          try {
            const provider = new sdk.GoogleAuthProvider();
            provider.setCustomParameters({ prompt: 'select_account' });
            // A newly authenticated popup is required when no Firebase user
            // exists (normal after proof cleanup/reload); never use token refresh
            // as evidence of recent authentication. Backend validates auth_time
            // and the linked UID independently for step-up.
            const user: User | null = auth.currentUser;
            const credential: UserCredential = freshStepUp && user
              ? await sdk.reauthenticateWithPopup(user, provider)
              : await sdk.signInWithPopup(auth, provider);
            const proof = await sdk.getIdTokenResult(credential.user);
            const authTime = Date.parse(proof.authTime);
            const age = Date.now() - authTime;
            result = proof.signInProvider === 'google.com' && proof.token && Number.isFinite(authTime) &&
              (!freshStepUp || (age <= 300000 && age >= -30000))
              ? { kind: 'success', token: proof.token, authTime }
              : { kind: 'invalid' };
          } catch (error) {
            const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
            result = code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request'
              ? { kind: 'cancelled' } : code === 'auth/popup-blocked' ? { kind: 'blocked' } : { kind: 'unavailable' };
          } finally {
            if (!await clear()) result = { kind: 'unavailable' };
            busy = false;
          }
          return result;
        },
      };
    } catch {
      return null;
    }
  })();
  return prepared;
}
