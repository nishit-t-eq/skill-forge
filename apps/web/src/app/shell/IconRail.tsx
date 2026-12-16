import { NavLink } from 'react-router-dom';
import { cx } from '@/components/ui/cx';
import { usePermissions } from '@/lib/permissions';
import { visibleNavItems } from '../navItems';

export function BrandMark({ size = 36 }: { size?: number }) {
  return (
    <span
      className="flex items-center justify-center rounded-md bg-brand font-bold text-brand-on"
      style={{ width: size, height: size, fontSize: size * 0.42 }}
      aria-hidden="true"
    >
      SF
    </span>
  );
}

/** 64px left navigation rail. Only items the user is permitted to see are rendered. */
export function IconRail() {
  const permissions = usePermissions();
  const items = visibleNavItems(permissions);

  return (
    <nav
      aria-label="Primary"
      className="flex w-16 shrink-0 flex-col items-center gap-2 border-r border-border-subtle bg-nav-bg py-4 max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:h-16 max-md:w-full max-md:flex-row max-md:justify-around max-md:border-r-0 max-md:border-t max-md:py-0"
    >
      <div className="mb-4 max-md:hidden">
        <BrandMark />
        <span className="sr-only">SkillForge</span>
      </div>
      <ul className="flex flex-col items-center gap-2 max-md:flex-row max-md:gap-1">
        {items.map(({ key, path, label, icon: Icon }) => (
          <li key={key} className="group relative">
            <NavLink
              to={path}
              aria-label={label}
              className={({ isActive }) =>
                cx(
                  'flex h-10 w-10 items-center justify-center rounded-md transition-colors',
                  isActive ? 'bg-nav-activebg text-nav-activefg' : 'text-nav-icon hover:bg-surface-hover hover:text-fg',
                )
              }
            >
              <Icon size={20} aria-hidden="true" />
            </NavLink>
            <span
              role="tooltip"
              className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-sm bg-slate-900 px-2 py-1 text-xs font-medium text-white opacity-0 shadow-popover transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 max-md:hidden"
            >
              {label}
            </span>
          </li>
        ))}
      </ul>
    </nav>
  );
}
