import type { ReactNode } from 'react';
import { cx } from './cx';

export type PillTone = 'dept' | 'dedicated' | 'floating' | 'neutral' | 'review' | 'brand';

const tones: Record<PillTone, string> = {
  dept: 'bg-pill-dept-bg text-pill-dept-fg border-transparent',
  dedicated: 'bg-pill-dedicated-bg text-pill-dedicated-fg border-pill-dedicated-border',
  floating: 'bg-pill-floating-bg text-pill-floating-fg border-pill-floating-border',
  neutral: 'bg-surface-subtle text-fg-secondary border-border-strong',
  review: 'bg-pill-review-bg text-pill-review-fg border-transparent',
  brand: 'bg-brand-soft text-brand border-transparent',
};

export function Pill({ tone = 'neutral', children, className }: { tone?: PillTone; children: ReactNode; className?: string }) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 rounded-pill border px-2 py-0.5 text-xs font-semibold leading-4 whitespace-nowrap',
        tones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}
