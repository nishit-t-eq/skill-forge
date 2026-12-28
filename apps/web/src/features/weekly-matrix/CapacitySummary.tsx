import type { MatrixSummary } from '@skillforge/shared';
import { formatHours } from '@skillforge/shared';
import { AlertTriangle, CircleCheck } from 'lucide-react';
import { cx } from '@/components/ui/cx';

/** Re-plan warning when more hours are booked than the working days hold (ADR-008). */
function Overbooked({ hours }: { hours: number }) {
  if (hours <= 0) return null;
  return (
    <span data-variant="overbooked" className="mt-1 flex items-center gap-1 text-xs font-semibold text-pill-review-fg">
      <AlertTriangle size={12} aria-hidden="true" /> Over by {formatHours(hours)}: re-plan
    </span>
  );
}

/** Renders the server-computed `summary.label`; a green pill when no bench time is left (Fully Deployed or Fully Scheduled). */
export function CapacitySummary({ summary }: { summary: MatrixSummary }) {
  return (
    <>
      <SummaryLabel summary={summary} />
      <Overbooked hours={summary.overbookedHours} />
    </>
  );
}

function SummaryLabel({ summary }: { summary: MatrixSummary }) {
  if (summary.label === 'Public holidays' || summary.label === 'On leave' || summary.label === 'Leave and public holidays') return <span className="text-xs italic text-fg-muted">{summary.label}</span>;
  if (summary.label.startsWith('Fully ')) {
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
