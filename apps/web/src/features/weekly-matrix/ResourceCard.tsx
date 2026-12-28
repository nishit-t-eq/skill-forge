import { Pill } from '@/components/ui/Pill';
import { formatShortDate, formatWeekday } from '@/lib/formatters';
import { CapacitySummary } from './CapacitySummary';
import { DayCellBlock } from './DayCellBlock';
import { ModelPill } from './ModelPill';
import { PersonName } from './PersonName';
import { AssignInlineButton, DayExtras, isAssignable, isDayOverdue, type ResourceRowProps } from './ResourceRow';
import { WorkMissingNote } from './WorkData';

/** Stacked employee card used below 768px instead of the table. */
export function ResourceCard({ row, today, canAssign, onAssign }: ResourceRowProps) {
  return (
    <article className="rounded-lg border border-border-subtle bg-surface p-4 shadow-card" aria-label={row.user.fullName}>
      <header className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold uppercase tracking-wide text-fg"><PersonName id={row.user.id} name={row.user.fullName} /></h3>
          <div className="mt-1 flex flex-wrap gap-1">
            {row.user.techStack && <Pill tone="dept">{row.user.techStack}</Pill>}
            <ModelPill model={row.user.resourceModel} />
          </div>
          {row.manager && <p className="mt-1 text-xs text-fg-secondary">Manager: {row.manager.fullName}</p>}
        </div>
        {canAssign && isAssignable(row.user) && row.summary.benchHours > 0 && <AssignInlineButton row={row} onAssign={onAssign} />}
      </header>
      <dl className="mt-3 divide-y divide-border-subtle">
        {row.days.map((day) => (
          <div key={day.date} className="grid grid-cols-[72px_1fr] gap-2 py-2">
            <dt className="text-xs font-medium text-fg-secondary">
              {formatWeekday(day.date)}
              <span className="block text-fg-secondary">{formatShortDate(day.date)}</span>
            </dt>
            <dd>
              <DayCellBlock
            blocks={day.blocks}
            overdue={isDayOverdue(row, day.date, today)}
            holiday={day.holiday}
            freeHours={day.freeHours}
            overbookedHours={day.overbookedHours}
            capacityHours={day.capacityHours}
            workMissing={!!row.workMissing}
            compact
          />
              <DayExtras day={day} />
            </dd>
          </div>
        ))}
      </dl>
      <div className="mt-3 border-t border-border-subtle pt-3">
        <CapacitySummary summary={row.summary} />
        <WorkMissingNote reason={row.workMissing} />
      </div>
    </article>
  );
}
