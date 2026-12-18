import { Bell, KeyRound, LogOut } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import { useAuthStore } from '@/lib/authStore';
import { ChangePasswordDrawer } from '@/features/auth/ChangePasswordDrawer';
import { NotificationSettingsDrawer } from '@/features/notifications/NotificationSettingsDrawer';
import { primaryRole, roleLabel } from '@/lib/permissions';
import { ThemeToggle } from './ThemeToggle';

export function TopHeader({ title, subtitle, onLogout }: { title: string; subtitle?: string; onLogout: () => void }) {
  const user = useAuthStore((s) => s.user);
  const initial = user?.fullName.trim().charAt(0).toUpperCase() || '?';
  const [changingPassword, setChangingPassword] = useState(false);
  const [notifications, setNotifications] = useState(false);

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle bg-surface px-4 py-3 md:px-6">
      <div className="min-w-0">
        <h1 className="truncate text-xl font-bold text-fg">{title}</h1>
        {subtitle && <p className="truncate text-sm text-fg-secondary">{subtitle}</p>}
      </div>
      <div className="flex items-center gap-2 md:gap-3">
        {user && (
          <div className="flex items-center gap-2 rounded-pill border border-border-subtle bg-surface-subtle py-1 pl-1 pr-3">
            <span
              aria-hidden="true"
              className="flex h-7 w-7 items-center justify-center rounded-pill bg-brand text-sm font-semibold text-brand-on"
            >
              {initial}
            </span>
            <span className="hidden text-sm font-medium text-fg sm:inline">{user.fullName}</span>
            <Pill tone="brand">{roleLabel(primaryRole(user.roles))}</Pill>
          </div>
        )}
        <ThemeToggle />
        {user && (
          <Button size="sm" variant="secondary" onClick={() => setNotifications(true)}>
            <Bell size={14} aria-hidden="true" />
            <span className="max-sm:sr-only">Notifications</span>
          </Button>
        )}
        {user && (
          <Button size="sm" variant="secondary" onClick={() => setChangingPassword(true)}>
            <KeyRound size={14} aria-hidden="true" />
            <span className="max-sm:sr-only">Change password</span>
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={onLogout}>
          <LogOut size={14} aria-hidden="true" />
          <span className="max-sm:sr-only">Logout</span>
        </Button>
      </div>
      <ChangePasswordDrawer open={changingPassword} onClose={() => setChangingPassword(false)} />
      <NotificationSettingsDrawer open={notifications} onClose={() => setNotifications(false)} />
    </header>
  );
}
