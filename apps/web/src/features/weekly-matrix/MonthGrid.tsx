import { addDays, formatHours, type MatrixItem, type MatrixMonthRow, type MatrixWeekCell, type PublicHoliday } from '@skillforge/shared';
import { AlertTriangle, BookOpen, Briefcase, CalendarOff, UserRound } from 'lucide-react';
import { useState } from 'react';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { formatShortDate } from '@/lib/formatters';
import { ModelPill } from './ModelPill';
import { useShow } from './openCourse';
import { PersonName } from './PersonName';
import { WorkMissingNote } from './WorkData';

/** Projects and courses shown per week before "and N more". */
const TOP_ITEMS = 2;

export const weekLabel = (weekStart: string) => `${formatShortDate(weekStart)} – ${formatShortDate(addDays(weekStart, 4))}`;
export const leaveText = (days: number) => `Leave: ${days} day${days === 1 ? '' : 's'}`;

function Items({ items, kind }: { items: MatrixItem[]; kind: 'work' | 'training' }) {
  const Icon = kind === 'work' ? Briefcase : BookOpen;
  return items.map((i) => (
    <li key={`${kind}-${i.title}`} data-kind={kind} className="flex items-start gap-1 text-xs text-fg-secondary">
      <Icon size={11} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">
        <span className="sr-only">{kind === 'work' ? 'Project: ' : 'Training: '}</span>
        {i.title} · {formatHours(i.hours)}
      </span>
    </li>
  ));
}

/** The hours of one person-week; the figures count work and learning whatever "Show" is set to. */
function Figures({ cell }: { cell: MatrixWeekCell }) {
  const s = cell.summary;
  if (s.capacityHours === 0 && s.deployedHours === 0 && s.trainingHours === 0) return <span className="block italic text-fg-secondary">No working hours</span>;
  return (
    <>
      <span className="block">Work {formatHours(s.deployedHours)}</span>
      <span className="block">Training {formatHours(s.trainingHours)}</span>
      <span className={cx('block', s.benchHours > 0 && 'font-semibold text-pill-floating-fg')}>
        {cell.workMissing ? 'Bench up to' : 'Bench'} {formatHours(s.benchHours)}
      </span>
      {s.overbookedHours > 0 && (
        <span className="flex items-center gap-1 font-semibold text-pill-review-fg">
          <AlertTriangle size={11} aria-hidden="true" /> Over by {formatHours(s.overbookedHours)}
        </span>
      )}
    </>
  );
}

export function WeekCell({ cell, person, onOpenWeek }: { cell: MatrixWeekCell; person: string; onOpenWeek: (weekStart: string) => void }) {
  const show = useShow();
  const [all, setAll] = useState(false);
  const work = show === 'learning' ? [] : cell.work;
  const training = show === 'work' ? [] : cell.training;
  const top = (items: MatrixItem[]) => (all ? items : items.slice(0, TOP_ITEMS));
  const more = work.length + training.length - top(work).length - top(training).length;
  const canCollapse = all && (work.length > TOP_ITEMS || training.length > TOP_ITEMS);
  return (
    <div className="flex flex-col gap-1">
      <button type="button" onClick={() => onOpenWeek(cell.weekStart)} className="rounded-sm px-1 py-0.5 text-left text-xs text-fg hover:bg-surface-hover hover:underline">
        <Figures cell={cell} />
        <span className="sr-only">
          , open the week {weekLabel(cell.weekStart)} for {person}
        </span>
      </button>
      {cell.trainingState === 'OVERDUE' && (
        <Pill tone="review" className="self-start">
          <AlertTriangle size={11} aria-hidden="true" /> Overdue
        </Pill>
      )}
      {cell.trainingState === 'COMPLETED' && (
        <Pill tone="dedicated" className="self-start">
          Completed
        </Pill>
      )}
      {cell.leaveDays > 0 && <span className="px-1 text-xs font-medium text-fg-secondary">{leaveText(cell.leaveDays)}</span>}
      <WorkMissingNote reason={cell.workMissing} />
      {work.length + training.length > 0 && (
        <ul className="flex flex-col gap-0.5 px-1" aria-label={`Work and learning, ${person}, ${weekLabel(cell.weekStart)}`}>
          <Items items={top(work)} kind="work" />
          <Items items={top(training)} kind="training" />
        </ul>
      )}
      {(more > 0 || canCollapse) && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="self-start rounded-sm px-1 text-xs font-medium text-brand hover:underline">
          {all ? 'Show fewer' : `and ${more} more`}
          <span className="sr-only">
            , {person}, {weekLabel(cell.weekStart)}
          </span>
        </button>
      )}
    </div>
  );
}

export interface MonthGridProps {
  weeks: string[];
  holidays: PublicHoliday[];
  rows: MatrixMonthRow[];
  currentWeek: string;
  onOpenWeek: (weekStart: string) => void;
}

const headCell = 'px-3 py-3 text-left text-xs font-semibold uppercase tracking-wide text-fg-secondary';

function WeekHead({ week, holidays, isCurrent, onOpenWeek }: { week: string; holidays: PublicHoliday[]; isCurrent: boolean; onOpenWeek: (w: string) => void }) {
  return (
    <>
      <button type="button" onClick={() => onOpenWeek(week)} className={cx('rounded-sm text-left font-semibold normal-case tracking-normal hover:underline', isCurrent && 'text-brand')}>
        <span className="sr-only">Open week </span>
        {weekLabel(week)}
      </button>
      {holidays
        .filter((h) => h.date >= week && h.date <= addDays(week, 4))
        .map((h) => (
          <span key={h.id} className="flex items-start gap-1 font-medium normal-case tracking-normal text-fg-secondary">
            <CalendarOff size={11} aria-hidden="true" className="mt-0.5 shrink-0" />
            <span>
              Holiday {formatShortDate(h.date)} · {h.name}
            </span>
          </span>
        ))}
    </>
  );
}

function Person({ row }: { row: MatrixMonthRow }) {
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {row.user.techStack && <Pill tone="dept">{row.user.techStack}</Pill>}
      <ModelPill model={row.user.resourceModel} />
      {row.hasOverdue && (
        <Pill tone="review">
          <AlertTriangle size={11} aria-hidden="true" /> Overdue
        </Pill>
      )}
    </span>
  );
}

/** Month view (ADR-035): the same people by week. Table from 768px, cards below. */
export function MonthGrid({ weeks, holidays, rows, currentWeek, onOpenWeek }: MonthGridProps) {
  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full min-w-[960px] border-collapse">
          <caption className="sr-only">Work and learning per employee and week</caption>
          <thead className="bg-surface-subtle">
            <tr className="align-top">
              <th scope="col" className={cx(headCell, 'sticky left-0 z-20 min-w-[200px] bg-surface-subtle px-4')}>
                Resource &amp; Stack
              </th>
              {weeks.map((w) => (
                <th key={w} scope="col" className={cx(headCell, 'min-w-[150px] px-2')}>
                  <WeekHead week={w} holidays={holidays} isCurrent={w === currentWeek} onOpenWeek={onOpenWeek} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.user.id} className="group border-t border-border-subtle align-top hover:bg-surface-hover">
                <th scope="row" className="sticky left-0 z-10 bg-surface px-4 py-3 text-left text-sm font-normal group-hover:bg-surface-hover">
                  <PersonName id={row.user.id} name={row.user.fullName} />
                  <Person row={row} />
                  {row.manager && (
                    <span className="mt-1 flex items-center gap-1 text-xs text-fg-secondary">
                      <UserRound size={12} aria-hidden="true" />
                      <span className="sr-only">Manager: </span>
                      {row.manager.fullName}
                    </span>
                  )}
                </th>
                {row.weeks.map((cell) => (
                  <td key={cell.weekStart} className="px-2 py-2">
                    <WeekCell cell={cell} person={row.user.fullName} onOpenWeek={onOpenWeek} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-col gap-3 p-3 md:hidden">
        {rows.map((row) => (
          <article key={row.user.id} aria-label={row.user.fullName} className="rounded-lg border border-border-subtle bg-surface p-4 shadow-card">
            <h3 className="text-sm">
              <PersonName id={row.user.id} name={row.user.fullName} />
            </h3>
            <Person row={row} />
            {row.manager && <p className="mt-1 text-xs text-fg-secondary">Manager: {row.manager.fullName}</p>}
            <dl className="mt-3 divide-y divide-border-subtle">
              {row.weeks.map((cell) => (
                <div key={cell.weekStart} className="grid grid-cols-[88px_1fr] gap-2 py-2">
                  <dt className="text-xs font-medium text-fg-secondary">
                    {weekLabel(cell.weekStart)}
                    {holidays
                      .filter((h) => h.date >= cell.weekStart && h.date <= addDays(cell.weekStart, 4))
                      .map((h) => (
                        <span key={h.id} className="block">
                          Holiday: {h.name}
                        </span>
                      ))}
                  </dt>
                  <dd>
                    <WeekCell cell={cell} person={row.user.fullName} onOpenWeek={onOpenWeek} />
                  </dd>
                </div>
              ))}
            </dl>
          </article>
        ))}
      </div>
    </>
  );
}
