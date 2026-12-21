import { useQuery } from '@tanstack/react-query';
import { NavLink } from 'react-router-dom';
import { cx } from '@/components/ui/cx';
import { reviewApi, reviewKeys } from '@/features/reviews/reviewApi';
import { useCan, usePermissions } from '@/lib/permissions';
import { visibleNavItems, type NavItem } from '../navItems';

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
        {items.map((item) => (item.key === 'review' ? <ReviewEntry key={item.key} item={item} /> : <Entry key={item.key} item={item} />))}
      </ul>
    </nav>
  );
}

function Entry({ item, waiting = 0 }: { item: NavItem; waiting?: number }) {
  const { path, label, icon: Icon } = item;
  return (
    <li className="group relative">
      <NavLink
        to={path}
        aria-label={waiting > 0 ? `${label}, ${waiting} waiting` : label}
        className={({ isActive }) =>
          cx(
            'relative flex h-10 w-10 items-center justify-center rounded-md transition-colors',
            isActive ? 'bg-nav-activebg text-nav-activefg' : 'text-nav-icon hover:bg-surface-hover hover:text-fg',
          )
        }
      >
        <Icon size={20} aria-hidden="true" />
        {waiting > 0 && (
          <span aria-hidden="true" className="absolute -right-1 -top-1 min-w-4 rounded-pill bg-brand px-1 text-center text-[10px] font-bold leading-4 text-brand-on">
            {waiting > 99 ? '99+' : waiting}
          </span>
        )}
      </NavLink>
      <span
        role="tooltip"
        className="pointer-events-none absolute left-full top-1/2 z-50 ml-3 -translate-y-1/2 whitespace-nowrap rounded-sm bg-slate-900 px-2 py-1 text-xs font-medium text-white opacity-0 shadow-popover transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 max-md:hidden"
      >
        {waiting > 0 ? `${label} (${waiting} waiting)` : label}
      </span>
    </li>
  );
}

/** Review, with a badge counting the items waiting for the signed-in person (spec 5.1). */
function ReviewEntry({ item }: { item: NavItem }) {
  const canDecide = useCan('review:decide');
  const summary = useQuery({
    queryKey: reviewKeys.summary,
    queryFn: ({ signal }) => reviewApi.summary(signal),
    enabled: canDecide,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  return <Entry item={item} waiting={summary.data?.waiting ?? 0} />;
}
