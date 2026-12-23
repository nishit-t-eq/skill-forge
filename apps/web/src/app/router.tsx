import type { Permission } from '@skillforge/shared';
import { createBrowserRouter, Navigate, Outlet, type RouteObject } from 'react-router-dom';
import { AssignmentsPage } from '@/features/assignments/AssignmentsPage';
import { AuditLogPage } from '@/features/audit-log/AuditLogPage';
import { CertificatesPage } from '@/features/certificates/CertificatesPage';
import { VerifyPage } from '@/features/certificates/VerifyPage';
import { ContentStudioPage } from '@/features/content-studio/ContentStudioPage';
import { AuthCallbackPage } from '@/features/auth/AuthCallbackPage';
import { HomeRedirect, NoAccess, RequireAuth, RequirePermission, SessionBootstrap } from '@/features/auth/guards';
import { LoginPage } from '@/features/auth/LoginPage';
import { HolidaysPage } from '@/features/holidays/HolidaysPage';
import { IntegrationsPage } from '@/features/integrations/IntegrationsPage';
import { MyLearningRoutes } from '@/features/my-learning/MyLearningRoutes';
import { ReportsPage } from '@/features/reports/ReportsPage';
import { IntegrityPolicyPage } from '@/features/reviews/IntegrityPolicyPage';
import { ReviewRoutes } from '@/features/reviews/ReviewRoutes';
import { PeoplePage } from '@/features/users/PeoplePage';
import { ComingSoonPage } from '@/features/placeholder/ComingSoonPage';
import { WeeklyMatrixPage } from '@/features/weekly-matrix/WeeklyMatrixPage';
import { NAV_ITEMS } from './navItems';
import { AppShell } from './shell/AppShell';

const BUILT: Record<string, JSX.Element> = {
  matrix: <WeeklyMatrixPage />,
  'my-learning': <MyLearningRoutes />,
  assignments: <AssignmentsPage />,
  holidays: <HolidaysPage />,
  users: <PeoplePage />,
  audit: <AuditLogPage />,
  certificates: <CertificatesPage />,
  content: <ContentStudioPage />,
  reports: <ReportsPage />,
  integrations: <IntegrationsPage />,
  review: <ReviewRoutes />,
  'integrity-settings': <IntegrityPolicyPage />,
};

function guarded(permission: Permission, element: JSX.Element): JSX.Element {
  return <RequirePermission permission={permission}>{element}</RequirePermission>;
}

export const routes: RouteObject[] = [
  // Public certificate check (ADR-018): no sign-in and no session restore.
  { path: '/verify/:uuid', element: <VerifyPage /> },
  {
    element: (
      <SessionBootstrap>
        <Outlet />
      </SessionBootstrap>
    ),
    children: [
      { path: '/login', element: <LoginPage /> },
      { path: '/auth/callback', element: <AuthCallbackPage /> },
      {
        element: <RequireAuth />,
        children: [
          {
            element: <AppShell />,
            children: [
              { index: true, element: <HomeRedirect /> },
              ...NAV_ITEMS.map((item) => ({
                path: item.nested ? `${item.path}/*` : item.path,
                element: guarded(item.permission, BUILT[item.key] ?? <ComingSoonPage title={item.label} />),
              })),
              // The menu item used to live at /bundles (ADR-030).
              { path: '/bundles', element: <Navigate to="/assignments" replace /> },
              // The People screen was called Users & Roles; old bookmarks still work.
              { path: '/users', element: <Navigate to="/people" replace /> },
              { path: '/no-access', element: <NoAccess /> },
              { path: '*', element: <Navigate to="/" replace /> },
            ],
          },
        ],
      },
    ],
  },
];

export const router = createBrowserRouter(routes);
