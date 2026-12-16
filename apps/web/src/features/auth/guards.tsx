import type { Permission } from '@skillforge/shared';
import { ShieldOff } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { homePathFor } from '@/app/navItems';
import { refreshSession } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';
import { useCan, usePermissions } from '@/lib/permissions';
import { FullPageSpinner } from './AuthCallbackPage';

/** On first load, try to restore the session from the refresh cookie before rendering routes. */
export function SessionBootstrap({ children }: { children: ReactNode }) {
  const status = useAuthStore((s) => s.status);
  const { pathname } = useLocation();
  const onCallback = pathname.startsWith('/auth/callback');

  useEffect(() => {
    if (useAuthStore.getState().status === 'unknown' && !onCallback) void refreshSession();
  }, [onCallback]);

  if (status === 'unknown' && !onCallback) return <FullPageSpinner label="Loading SkillForge…" />;
  return <>{children}</>;
}

export function RequireAuth() {
  const status = useAuthStore((s) => s.status);
  if (status !== 'authenticated') return <Navigate to="/login" replace />;
  return <Outlet />;
}

export function RequirePermission({ permission, children }: { permission: Permission; children: ReactNode }) {
  const allowed = useCan(permission);
  if (!allowed) return <NoAccess />;
  return <>{children}</>;
}

export function NoAccess() {
  return (
    <Card>
      <StateMessage icon={ShieldOff} title="You don't have access to this page" body="Ask an administrator if you think you should." />
    </Card>
  );
}

export function HomeRedirect() {
  const permissions = usePermissions();
  return <Navigate to={homePathFor(permissions)} replace />;
}
