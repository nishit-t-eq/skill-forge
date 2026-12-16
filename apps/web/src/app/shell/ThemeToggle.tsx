import { Moon, Sun } from 'lucide-react';
import { cx } from '@/components/ui/cx';
import { useThemeStore } from '@/lib/theme';

/** Sun/moon pill switch; toggles `data-theme="dark"` on <html> and persists the choice. */
export function ThemeToggle() {
  const theme = useThemeStore((s) => s.theme);
  const toggle = useThemeStore((s) => s.toggle);
  const dark = theme === 'dark';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label="Dark theme"
      onClick={toggle}
      className="relative flex h-8 w-16 items-center justify-between rounded-pill border border-border-strong bg-surface-subtle px-2 text-fg-secondary"
    >
      <Sun size={14} aria-hidden="true" />
      <Moon size={14} aria-hidden="true" />
      <span
        aria-hidden="true"
        className={cx(
          'absolute top-0.5 flex h-6 w-6 items-center justify-center rounded-pill bg-brand text-brand-on shadow-card transition-transform',
          dark ? 'translate-x-8' : 'translate-x-0',
        )}
        style={{ left: 2 }}
      >
        {dark ? <Moon size={13} /> : <Sun size={13} />}
      </span>
    </button>
  );
}
