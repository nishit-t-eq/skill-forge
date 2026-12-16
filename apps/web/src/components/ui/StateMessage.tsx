import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function StateMessage({
  icon: Icon,
  title,
  body,
  action,
  role,
}: {
  icon: LucideIcon;
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  role?: 'alert' | 'status';
}) {
  return (
    <div role={role} className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-pill bg-brand-soft text-brand">
        <Icon size={20} aria-hidden="true" />
      </span>
      <h3 className="text-lg font-semibold text-fg">{title}</h3>
      {body && <p className="max-w-md text-sm text-fg-secondary">{body}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
