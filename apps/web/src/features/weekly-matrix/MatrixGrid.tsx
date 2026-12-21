import type { MatrixRow, PublicHoliday } from '@skillforge/shared';
import { cx } from '@/components/ui/cx';
import { formatShortDate, formatWeekday } from '@/lib/formatters';
import { ResourceCard } from './ResourceCard';
import { ResourceRow } from './ResourceRow';

export interface MatrixGridProps {
  days: string[];
  holidays?: PublicHoliday[];
  rows: MatrixRow[];
  today: string;
  canAssign: boolean;
  onAssign: (userId: string) => void;
}

const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

/**
 * ≥1280px: full grid. 768–1279px: same table with a sticky resource column and horizontal scroll.
 * <768px: stacked employee cards.
 */
export function MatrixGrid({ days, holidays = [], rows, today, canAssign, onAssign }: MatrixGridProps) {
  const holidayName = new Map(holidays.map((h) => [h.date, h.name]));
  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full min-w-[1080px] border-collapse">
          <caption className="sr-only">Weekly schedule per employee</caption>
          <thead className="bg-surface-subtle">
            <tr>
              <th scope="col" className={cx(headCell, 'sticky left-0 z-20 min-w-[200px] bg-surface-subtle px-4')}>
                Resource &amp; Stack
              </th>
              <th scope="col" className={cx(headCell, 'min-w-[150px]')}>
                Reporting Manager
              </th>
              <th scope="col" className={headCell}>
                Model
              </th>
              {days.map((d) => (
                <th
                  key={d}
                  scope="col"
                  aria-current={d === today ? 'date' : undefined}
                  className={cx(headCell, 'px-2', d === today && 'text-brand')}
                >
                  {formatWeekday(d)}
                  <span className="block font-medium normal-case tracking-normal text-fg-secondary">{formatShortDate(d)}</span>
                  {holidayName.has(d) && (
                    <span className="block font-medium normal-case tracking-normal text-fg-secondary">Holiday · {holidayName.get(d)}</span>
                  )}
                </th>
              ))}
              <th scope="col" className={cx(headCell, 'min-w-[160px]')}>
                Capacity / Bench
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <ResourceRow key={row.user.id} row={row} today={today} canAssign={canAssign} onAssign={onAssign} />
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-col gap-3 p-3 md:hidden">
        {rows.map((row) => (
          <ResourceCard key={row.user.id} row={row} today={today} canAssign={canAssign} onAssign={onAssign} />
        ))}
      </div>
    </>
  );
}

export function MatrixGridSkeleton() {
  return (
    <div role="status" aria-label="Loading weekly matrix" className="space-y-3 p-4">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="grid grid-cols-[200px_repeat(5,1fr)] gap-3 max-md:grid-cols-1">
          <div className="skeleton h-12" />
          {Array.from({ length: 5 }, (__, j) => (
            <div key={j} className="skeleton h-12 max-md:hidden" />
          ))}
        </div>
      ))}
    </div>
  );
}
