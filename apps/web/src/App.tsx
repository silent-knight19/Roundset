import { RouterProvider } from 'react-router-dom';
import { ProcessingAuthorityProvider } from './app/ProcessingAuthorityContext';
import { createDefaultProcessingAuthority, type ProcessingAuthority } from './lib/interview/processingAuthority';
import { AuthProvider } from './app/AuthContext';
import { router as defaultRouter } from './app/router';
import type { SessionCoordinator } from './lib/auth/sessionCoordinator';

const defaultAuthority = createDefaultProcessingAuthority();

export interface AppProps {
  router?: typeof defaultRouter;
  authCoordinator?: SessionCoordinator;
  skipAuthBootstrap?: boolean;
  processingAuthority?: ProcessingAuthority;
}

export function App({
  router = defaultRouter,
  authCoordinator,
  skipAuthBootstrap = false,
  processingAuthority = defaultAuthority,
}: AppProps) {
  return (
    <AuthProvider
      coordinator={authCoordinator}
      skipInitialBootstrap={skipAuthBootstrap}
    >
      <ProcessingAuthorityProvider source={processingAuthority}><RouterProvider router={router} /></ProcessingAuthorityProvider>
    </AuthProvider>
  );
}

export default App;
