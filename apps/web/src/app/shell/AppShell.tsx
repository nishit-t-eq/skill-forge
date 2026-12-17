import { useQueryClient } from '@tanstack/react-query';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api } from '@/lib/apiClient';
import { resetFileSession } from '@/features/content-studio/viewer/fileSession';
import { useAuthStore } from '@/lib/authStore';
import { NAV_ITEMS } from '../navItems';
import { IconRail } from './IconRail';
import { TopHeader } from './TopHeader';

export function AppShell() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const current = NAV_ITEMS.find((i) => pathname === i.path || pathname.startsWith(`${i.path}/`));

  const logout = async () => {
    try {
      await api.post<void>('/auth/logout', undefined, { noRetry: true });
    } catch {
      /* the local session is cleared regardless */
    }
    useAuthStore.getState().clear();
    resetFileSession();
    queryClient.clear();
    navigate('/login', { replace: true });
  };

  return (
    <div className="flex min-h-screen bg-app">
      <IconRail />
      <div className="flex min-w-0 flex-1 flex-col max-md:pb-16">
        <TopHeader title={current?.label ?? 'SkillForge'} subtitle={current?.subtitle} onLogout={() => void logout()} />
        <main id="main" className="min-w-0 flex-1 p-3 md:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
