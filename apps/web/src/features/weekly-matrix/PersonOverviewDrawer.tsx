import { formatHours, type OverviewItem, type PersonOverview } from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { CalendarOff, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { ApiError } from '@/lib/apiClient';
import { formatLongDate, formatShortDate, formatWeekday, humanize } from '@/lib/formatters';
import { fetchPersonOverview, matrixKeys } from './matrixApi';
import { leaveText, weekLabel } from './MonthGrid';
import { WorkDataBanner, WorkMissingNote } from './WorkData';

const headCell = 'px-2 py-2 text-left text-xs font-semibold text-fg-secondary';
const cell = 'px-2 py-2 text-fg';

function Section({ title, empty, children }: { title: string; empty?: string | false; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h3 className="text-base font-semibold text-fg">{title}</h3>
      {empty ? <p className="text-sm text-fg-secondary">{empty}</p> : children}
    </section>
  );
}

const span = (i: Pick<OverviewItem, 'from' | 'to' | 'days'>) =>
  i.from === i.to ? formatLongDate(i.from) : `${formatShortDate(i.from)} – ${formatLongDate(i.to)}, ${i.days} day${i.days === 1 ? '' : 's'}`;

function Row({ title, detail, children }: { title: ReactNode; detail: ReactNode; children?: ReactNode }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 border-b border-border-subtle py-2 last:border-b-0">
      <span className="min-w-0 text-sm font-medium text-fg">
        {title}
        <span className="block text-xs font-normal text-fg-secondary">{detail}</span>
      </span>
      {children && <span className="flex flex-wrap items-center gap-2 text-sm text-fg">{children}</span>}
    </li>
  );
}

function Totals({ data }: { data: PersonOverview }) {
  const t = data.totals;
  const items: [string, number][] = [
    ['Working hours', t.capacityHours],
    ['Work', t.deployedHours],
    ['Training', t.trainingHours],
    [data.weeks.some((w) => w.workMissing) ? 'Bench left, at most' : 'Bench left', t.benchHours],
    ...(t.overbookedHours > 0 ? ([['Over by', t.overbookedHours]] as [string, number][]) : []),
  ];
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      {items.map(([label, hours]) => (
        <div key={label} className="rounded-md border border-border-subtle p-3">
          <dt className="text-xs text-fg-secondary">{label}</dt>
          <dd className="text-lg font-semibold text-fg">{formatHours(hours)}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface PersonOverviewDrawerProps {
  userId: string | null;
  onClose: () => void;
  /** Opens course details for a training row; absent for viewers who cannot read assignments. */
  onOpenCourse?: (enrollmentId: string) => void;
}

/** One person's work and learning together, from this week on (ADR-035). Read only. */
export function PersonOverviewDrawer({ userId, onClose, onOpenCourse }: PersonOverviewDrawerProps) {
  const query = useQuery({
    queryKey: matrixKeys.person(userId ?? ''),
    queryFn: ({ signal }) => fetchPersonOverview(userId!, signal),
    enabled: !!userId,
  });
  const d = query.data;
  return (
    <Drawer
      open={!!userId}
      onClose={onClose}
      size="wide"
      title={d ? d.user.fullName : 'Overview'}
      description={d ? `Work and learning, ${formatShortDate(d.from)} – ${formatLongDate(d.to)}${d.manager ? ` · Manager: ${d.manager.fullName}` : ''}` : undefined}
    >
      {query.isPending ? (
        <div role="status" aria-label="Loading overview" className="space-y-2">
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="skeleton h-10" />
          ))}
        </div>
      ) : query.error instanceof ApiError && query.error.status === 404 ? (
        <StateMessage
          icon={CalendarOff}
          title="Nothing to show from this week on"
          body="This person has no resource model, and no project booking or training in this week and the next eight."
        />
      ) : query.isError ? (
        <StateMessage
          role="alert"
          icon={TriangleAlert}
          title="Couldn’t load this overview"
          body={query.error.message}
          action={<Button onClick={() => void query.refetch()}>Try again</Button>}
        />
      ) : d ? (
        <div className="space-y-6">
          <WorkDataBanner trackerSyncOn={d.trackerSyncOn} trackerData={d.trackerData} />
          <Totals data={d} />
          <Section title="By week">
            {/* Scrolls sideways on small screens, so it can take keyboard focus. */}
            <div role="region" aria-label="Hours by week" tabIndex={0} className="overflow-x-auto rounded-md border border-border-subtle">
              <table className="w-full min-w-[520px] text-sm">
                <thead className="bg-surface-subtle">
                  <tr>
                    {['Week', 'Work', 'Training', 'Leave', 'Bench left'].map((h) => (
                      <th key={h} scope="col" className={headCell}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {d.weeks.map((w) => (
                    <tr key={w.weekStart} className="align-top">
                      <th scope="row" className="whitespace-nowrap px-2 py-2 text-left font-medium text-fg">
                        {weekLabel(w.weekStart)}
                      </th>
                      <td className={cell}>
                        {formatHours(w.summary.deployedHours)}
                        <WorkMissingNote reason={w.workMissing} />
                      </td>
                      <td className={cell}>{formatHours(w.summary.trainingHours)}</td>
                      <td className={cell}>{w.leaveDays > 0 ? leaveText(w.leaveDays).replace('Leave: ', '') : '–'}</td>
                      <td className={cell}>
                        {w.workMissing && 'Up to '}
                        {formatHours(w.summary.benchHours)}
                        {w.summary.overbookedHours > 0 && <span className="block text-xs font-semibold text-pill-review-fg">Over by {formatHours(w.summary.overbookedHours)}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>
          <Section title="Projects">
            <p className="text-xs text-fg-secondary">Work is read only here. {d.trackerSyncOn ? 'Change it in the resource tracker.' : 'It is changed in the resource tracker, which is not connected yet.'}</p>
            {d.projects.length === 0 ? (
              <p className="text-sm text-fg-secondary">No project hours are saved for these weeks.</p>
            ) : (
              <ul>
                {d.projects.map((p) => (
                  <Row key={p.title} title={p.title} detail={span(p)}>
                    {formatHours(p.hours)}
                  </Row>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Training" empty={d.training.length === 0 && 'No training is assigned.'}>
            <ul>
              {d.training.map((t) => (
                <Row
                  key={t.enrollmentId}
                  title={
                    onOpenCourse ? (
                      <button type="button" onClick={() => onOpenCourse(t.enrollmentId)} className="rounded-sm text-left text-brand underline underline-offset-2 hover:no-underline">
                        {t.course}
                      </button>
                    ) : (
                      t.course
                    )
                  }
                  detail={`${t.bundle} · ${t.dueDate ? `Due ${formatLongDate(t.dueDate)}` : 'No due date'}`}
                >
                  {t.overdue && <Pill tone="review">Overdue</Pill>}
                  <Pill tone={t.status === 'PASSED' ? 'dedicated' : 'neutral'}>{humanize(t.status)}</Pill>
                  <span>{t.progressPct}%</span>
                  <span>{formatHours(t.plannedHours)} planned</span>
                </Row>
              ))}
            </ul>
          </Section>
          <Section title="Leave and holidays" empty={d.leave.length + d.holidays.length === 0 && 'None in these weeks.'}>
            <ul>
              {d.leave.map((l) => (
                <Row key={l.date} title={l.portion === 'FULL' ? 'On leave' : 'Half-day leave'} detail={`${formatWeekday(l.date)}, ${formatLongDate(l.date)}`} />
              ))}
              {d.holidays.map((h) => (
                <Row key={h.id} title={`Public holiday: ${h.name}`} detail={`${formatWeekday(h.date)}, ${formatLongDate(h.date)}`} />
              ))}
            </ul>
          </Section>
          {d.markers.length > 0 && (
            <Section title="Tentative, not counted">
              <ul>
                {d.markers.map((m) => (
                  <Row key={`${m.kind}-${m.title}-${m.note}`} title={m.title} detail={[span(m), m.note].filter(Boolean).join(' · ')}>
                    {m.hours > 0 && formatHours(m.hours)}
                  </Row>
                ))}
              </ul>
            </Section>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}
