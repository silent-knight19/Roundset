import { lazy, Suspense } from 'react';
import { createBrowserRouter, type RouteObject } from 'react-router-dom';
import { AppLayout } from '../components/AppLayout';
import { ProtectedRoute } from '../components/auth/ProtectedRoute';
import { HomePage } from '../pages/HomePage';
import { InterviewPage } from '../pages/InterviewPage';
import { InterviewSessionPage } from '../pages/InterviewSessionPage';
import { InterviewResultPage } from '../pages/InterviewResultPage';
import { DashboardPage } from '../pages/DashboardPage';
import { PricingPage } from '../pages/PricingPage';
import { NotFoundPage } from '../pages/NotFoundPage';
import { AccountSettingsPage } from '../pages/AccountSettingsPage';
import { IdentityManagementPage } from '../pages/IdentityManagementPage';
import { LoginPage } from '../pages/LoginPage';
import { RegisterPage } from '../pages/RegisterPage';
import { VerifyEmailPage } from '../pages/VerifyEmailPage';
import { ForgotPasswordPage } from '../pages/ForgotPasswordPage';
import { ResetPasswordPage } from '../pages/ResetPasswordPage';

const AnalyticsPage = lazy(() => import('../pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })));
const CoachingPage = lazy(() => import('../pages/CoachingPage').then((m) => ({ default: m.CoachingPage })));
const AdminPage = lazy(() => import('../pages/AdminPage').then((m) => ({ default: m.AdminPage })));

const PageLoader = () => (
  <div className="max-w-5xl mx-auto p-6 text-sm text-slate-500" role="status">
    Loading workspace…
  </div>
);

/**
 * Isolated dev-only route for the Voice Conversation Laboratory (P5-VOI-01a).
 * In production builds (import.meta.env.DEV is statically false), Rollup dead-code
 * elimination removes this ternary branch and avoids bundling VoiceLabPage or
 * ONNX/Kokoro runtime assets.
 */
const devRoutes: RouteObject[] =
  import.meta.env.DEV && import.meta.env.MODE === 'development'
    ? [
        {
          path: 'dev/voice-lab',
          lazy: async () => {
            const { VoiceLabPage } = await import('../pages/dev/VoiceLabPage');
            return { Component: VoiceLabPage };
          },
        },
      ]
    : [];

export const routes: RouteObject[] = [
  {
    path: '/',
    element: <AppLayout />,
    children: [
      {
        index: true,
        element: <HomePage />,
      },
      {
        path: 'interview',
        element: (
          <ProtectedRoute routeLabel="Interview Session">
            <InterviewPage />
          </ProtectedRoute>
        ),
      },
      {
        path: 'interview/:id',
        element: <ProtectedRoute routeLabel="Interview Session"><InterviewSessionPage /></ProtectedRoute>,
      },
      {
        path: 'interview/:id/result',
        element: <ProtectedRoute routeLabel="Interview Result"><InterviewResultPage /></ProtectedRoute>,
      },
      {
        path: 'dashboard',
        element: (
          <ProtectedRoute routeLabel="Candidate Dashboard">
            <DashboardPage />
          </ProtectedRoute>
        ),
      },
      {
        path: 'account/settings',
        element: <ProtectedRoute routeLabel="Account settings"><AccountSettingsPage /></ProtectedRoute>,
      },
      {
        path: 'account/identities',
        element: <ProtectedRoute routeLabel="Sign-in methods"><IdentityManagementPage /></ProtectedRoute>,
      },
      {
        path: 'pricing',
        element: <PricingPage />,
      },
      {
        path: 'analytics',
        element: (
          <ProtectedRoute routeLabel="Analytics">
            <Suspense fallback={<PageLoader />}>
              <AnalyticsPage />
            </Suspense>
          </ProtectedRoute>
        ),
      },
      {
        path: 'coaching',
        element: (
          <ProtectedRoute routeLabel="AI Coach">
            <Suspense fallback={<PageLoader />}>
              <CoachingPage />
            </Suspense>
          </ProtectedRoute>
        ),
      },
      {
        path: 'admin',
        element: (
          <ProtectedRoute routeLabel="Administrator Console">
            <Suspense fallback={<PageLoader />}>
              <AdminPage />
            </Suspense>
          </ProtectedRoute>
        ),
      },
      {
        path: 'login',
        element: <LoginPage />,
      },
      {
        path: 'register',
        element: <RegisterPage />,
      },
      {
        path: 'verify-email',
        element: <VerifyEmailPage />,
      },
      {
        path: 'forgot-password',
        element: <ForgotPasswordPage />,
      },
      {
        path: 'reset-password',
        element: <ResetPasswordPage />,
      },
      ...devRoutes,
      {
        path: '*',
        element: <NotFoundPage />,
      },
    ],
  },
];

export const router = createBrowserRouter(routes);
