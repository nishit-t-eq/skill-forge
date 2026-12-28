import type { MatrixDay, MatrixRow } from '@skillforge/shared';
import { AlertTriangle, Plus, UserRound } from 'lucide-react';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { CapacitySummary } from './CapacitySummary';
import { DayCellBlock } from './DayCellBlock';
import { ModelPill } from './ModelPill';
import { PersonName } from './PersonName';
import { WorkMissingNote } from './WorkData';

export interface ResourceRowProps {
  row: MatrixRow;
  today: string;
  canAssign: boolean;
  onAssign: (userId: string) => void;
}

export function isDayOverdue(row: MatrixRow, date: string, today: string): boolean {
  return row.hasOverdue && date < today;
}

/** Assign Bundle is offered for people with a resource model; UNASSIGNED people are only listed (ADR-035). */
export const isAssignable = (user: Pick<MatrixRow['user'], 'resourceModel'>) => user.resourceModel !== 'UNASSIGNED';

export function AssignInlineButton({ row, onAssign }: { row: MatrixRow; onAssign: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onAssign(row.user.id)}
      aria-label={`Assign a bundle to ${row.user.fullName}`}
      className="mt-1 inline-flex items-center gap-1 rounded-pill border border-brand px-2 py-0.5 text-xs font-semibold text-brand hover:bg-brand-soft"
    >
      <Plus size={12} aria-hidden="true" /> Assign
    </button>
  );
}

/** One employee row of the matrix table. The resource column is sticky on horizontal scroll. */
export function ResourceRow({ row, today, canAssign, onAssign }: ResourceRowProps) {
  const showAssign = canAssign && isAssignable(row.user) && row.summary.benchHours > 0;
  return (
    <tr className="group border-t border-border-subtle align-top hover:bg-surface-hover">
      <th
        scope="row"
        className="sticky left-0 z-10 bg-surface px-4 py-3 text-left font-normal group-hover:bg-surface-hover"
      >
        <span className="block text-sm font-bold uppercase tracking-wide text-fg"><PersonName id={row.user.id} name={row.user.fullName} /></span>
        <span className="mt-1 flex flex-wrap gap-1">
          {row.user.techStack && <Pill tone="dept">{row.user.techStack}</Pill>}
          {row.hasOverdue && (
            <Pill tone="review">
              <AlertTriangle size={11} aria-hidden="true" /> Overdue
            </Pill>
          )}
        </span>
      </th>
      <td className="px-3 py-3 text-sm text-fg-secondary">
        {row.manager ? (
          <span className="inline-flex items-center gap-1.5">
            <UserRound size={14} aria-hidden="true" className="text-fg-muted" />
            {row.manager.fullName}
          </span>
        ) : (
          <span className="text-fg-muted">—</span>
        )}
      </td>
      <td className="px-3 py-3">
        <ModelPill model={row.user.resourceModel} />
      </td>
      {row.days.map((day) => (
        <td key={day.date} className={cx('min-w-[132px] px-2 py-2', day.holiday && 'bg-surface-subtle')}>
          <DayCellBlock
            blocks={day.blocks}
            overdue={isDayOverdue(row, day.date, today)}
            holiday={day.holiday}
            freeHours={day.freeHours}
            overbookedHours={day.overbookedHours}
            capacityHours={day.capacityHours}
            workMissing={!!row.workMissing}
          />
          <DayExtras day={day} />
        </td>
      ))}
      <td className="px-3 py-3">
        <CapacitySummary summary={row.summary} />
        <WorkMissingNote reason={row.workMissing} />
        {showAssign && (
          <div>
            <AssignInlineButton row={row} onAssign={onAssign} />
          </div>
        )}
      </td>
    </tr>
  );
}

/**
 * From the resource tracker (ADR-033): leave, and bookings that leave the time free (holds, project statuses
 * that do not count, leave not approved yet). Shown muted, never counted.
 */
export function DayExtras({ day }: { day: MatrixDay }) {
  const markers = day.markers ?? [];
  if (!day.leave && markers.length === 0) return null;
  return (
    <ul className="mt-1 flex flex-col gap-1" aria-label="From the resource tracker">
      {day.leave && (
        <li data-variant="leave" className="rounded-sm border border-border-subtle px-2 py-0.5 text-xs text-fg-secondary">
          {day.leave.portion === 'FULL' ? 'On leave' : 'Half-day leave'}
        </li>
      )}
      {markers.map((m, i) => (
        <li
          key={`${m.kind}-${i}`}
          data-variant="marker"
          title={`${m.title}${m.note ? ` · ${m.note}` : ''} (not counted)`}
          className="rounded-sm border border-dashed border-border-strong px-2 py-0.5 text-xs text-fg-secondary"
        >
          <span className="line-clamp-2 break-words">
            {m.title}
            {m.hours > 0 ? ` · ${m.hours} h` : ''}
            {m.note ? ` · ${m.note}` : ''}
          </span>
        </li>
      ))}
    </ul>
  );
}
