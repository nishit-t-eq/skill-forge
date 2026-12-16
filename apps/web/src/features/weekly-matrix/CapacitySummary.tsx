import type { MatrixSummary } from '@skillforge/shared';
import { CircleCheck } from 'lucide-react';
import { cx } from '@/components/ui/cx';

/** Renders the server-computed `summary.label`; a green pill when the row is fully scheduled. */
export function CapacitySummary({ summary }: { summary: MatrixSummary }) {
  if (summary.label.startsWith('Fully Scheduled')) {
    return (
      <span
        data-variant="scheduled"
        className="inline-flex items-center gap-1 rounded-pill border border-pill-dedicated-border bg-pill-dedicated-bg px-2 py-0.5 text-xs font-semibold text-pill-dedicated-fg"
      >
        <CircleCheck size={12} aria-hidden="true" />
        {summary.label}
      </span>
    );
  }
  const parts = summary.label.split(' · ');
  return (
    <ul data-variant="partial" className="flex flex-col gap-0.5 text-xs" aria-label={summary.label}>
      {parts.map((part) => (
        <li key={part} className={cx(part.startsWith('Bench') ? 'font-semibold text-pill-floating-fg' : 'text-fg-secondary')}>
          {part}
        </li>
      ))}
    </ul>
  );
}
