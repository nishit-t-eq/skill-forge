import {
  addDays,
  ASSIGNMENT_REASONS,
  createAssignmentSchema,
  formatHours,
  MAX_DAY_HOURS,
  mondayOf,
  planBenchBookings,
  workingDaysBetween,
  type CreateAssignmentInput,
  type AssignmentResult,
  type MatrixRow,
  type PublicHoliday,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';
import { cx } from '@/components/ui/cx';
import { Drawer } from '@/components/ui/Drawer';
import { toast } from '@/components/ui/Toast';
import { ModuleTypeIcon } from '@/components/ModuleTypeIcon';
import { ApiError } from '@/lib/apiClient';
import { formatShortDate, formatWeekday, humanize, isIsoDate } from '@/lib/formatters';
import { createAssignments, fetchBundles, matrixKeys } from './matrixApi';

type Priority = CreateAssignmentInput['priority'];
type Reason = CreateAssignmentInput['reason'];
const PRIORITIES: Priority[] = ['LOW', 'NORMAL', 'HIGH'];

export interface AssignBundleDrawerProps {
  open: boolean;
  onClose: () => void;
  rows: MatrixRow[];
  /** Mon–Fri of the visible week; preview covers only these days. */
  days: string[];
  /** Public holidays in the visible week; training is never booked on them. */
  holidays: PublicHoliday[];
  today: string;
  preselectedIds: string[];
}

function defaultDates(days: string[], today: string): { start: string; due: string } {
  const first = days[0] ?? today;
  const start = first > today ? first : (days.find((d) => d >= today) ?? today);
  return { start, due: addDays(mondayOf(start), 11) };
}

/** Toast text after assigning: what was booked per employee, and how many days were skipped. */
export function assignmentSummary(bundleTitle: string, results: readonly AssignmentResult[]): string {
  if (results.length === 1) {
    const r = results[0]!;
    const skipped = r.skipped.length > 0 ? ` ${r.skipped.length} day${r.skipped.length === 1 ? '' : 's'} without bench time skipped.` : '';
    return `Assigned “${bundleTitle}” to ${r.fullName}: ${formatHours(r.bookedHours)} over ${r.bookedDays} day${r.bookedDays === 1 ? '' : 's'}.${skipped}`;
  }
  const hours = results.reduce((n, r) => n + r.bookedHours, 0);
  const skipped = results.reduce((n, r) => n + r.skipped.length, 0);
  return `Assigned “${bundleTitle}” to ${results.length} employees: ${formatHours(hours)} in total.${skipped > 0 ? ` ${skipped} days without bench time skipped.` : ''}`;
}

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

function Field({ label, htmlFor, error, children }: { label: string; htmlFor: string; error?: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-fg">
        {label}
      </label>
      {children}
      {error && <p className="text-xs text-pill-review-fg">{error}</p>}
    </div>
  );
}

export function AssignBundleDrawer({ open, onClose, rows, days, holidays, today, preselectedIds }: AssignBundleDrawerProps) {
  const queryClient = useQueryClient();
  const initial = useMemo(() => defaultDates(days, today), [days, today]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(preselectedIds));
  const [peopleFilter, setPeopleFilter] = useState('');
  const [bundleId, setBundleId] = useState('');
  const [reason, setReason] = useState<Reason>('BENCH');
  const [priority, setPriority] = useState<Priority>('NORMAL');
  const [startDate, setStartDate] = useState(initial.start);
  const [dueDate, setDueDate] = useState(initial.due);
  const [hoursText, setHoursText] = useState('2');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const ids = { bundle: useId(), reason: useId(), start: useId(), due: useId(), hours: useId(), people: useId() };

  const bundles = useQuery({ queryKey: ['bundles'], queryFn: ({ signal }) => fetchBundles(signal), enabled: open });
  const bundle = bundles.data?.find((b) => b.id === bundleId);
  const hoursPerDay = Number(hoursText);

  const mutation = useMutation({
    mutationFn: createAssignments,
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: matrixKeys.all });
      void queryClient.invalidateQueries({ queryKey: ['my-assignments'] });
      toast.success(assignmentSummary(bundle?.title ?? 'bundle', res.results));
      onClose();
    },
  });

  const selectedRows = rows.filter((r) => selected.has(r.user.id));
  const visibleRows = rows.filter((r) => r.user.fullName.toLowerCase().includes(peopleFilter.trim().toLowerCase()));

  const previewDays = useMemo(() => {
    if (!isIsoDate(startDate) || !isIsoDate(dueDate) || dueDate < startDate) return [];
    const inWeek = new Set(days);
    const holidayDates = new Set(holidays.map((h) => h.date));
    return workingDaysBetween(startDate, dueDate, holidayDates).filter((d) => inWeek.has(d));
  }, [startDate, dueDate, days, holidays]);

  // Same rule as the server (ADR-009): training goes only into bench hours; full days are skipped.
  const previewPlans = new Map(
    selectedRows.map((r) => [
      r.user.id,
      planBenchBookings(
        previewDays.map((d) => ({ date: d, freeHours: r.days.find((x) => x.date === d)?.freeHours ?? 0 })),
        Number.isFinite(hoursPerDay) ? hoursPerDay : 0,
      ),
    ]),
  );
  const skippedCount = [...previewPlans.values()].reduce((n, p) => n + p.skipped.length, 0);
  const noBench = selectedRows.filter((r) => (previewPlans.get(r.user.id)?.booked.length ?? 0) === 0);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = createAssignmentSchema.safeParse({
      assigneeIds: [...selected],
      bundleId,
      reason,
      priority,
      startDate,
      dueDate,
      hoursPerDay,
    });
    if (!parsed.success) {
      const errs: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? 'form');
        if (!errs[key]) errs[key] = issue.message;
      }
      if (errs.assigneeIds) errs.assigneeIds = 'Pick at least one employee.';
      if (errs.bundleId) errs.bundleId = 'Choose a bundle.';
      if (errs.hoursPerDay) errs.hoursPerDay = `Enter hours between 0.5 and ${MAX_DAY_HOURS}.`;
      setFieldErrors(errs);
      return;
    }
    setFieldErrors({});
    mutation.mutate(parsed.data);
  };

  const serverError = (() => {
    const err = mutation.error;
    if (!err) return null;
    if (!(err instanceof ApiError)) return 'Something went wrong. Please try again.';
    return err.message;
  })();

  const formId = 'assign-bundle-form';

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Assign Bundle"
      description="Schedule a learning bundle into employees' bench hours."
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={mutation.isPending}>
            {mutation.isPending
              ? 'Assigning…'
              : selected.size > 0
                ? `Assign to ${selected.size} employee${selected.size === 1 ? '' : 's'}`
                : 'Assign'}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-5">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-fg">Employees</legend>
          <label htmlFor={ids.people} className="sr-only">
            Filter employees
          </label>
          <input
            id={ids.people}
            type="search"
            placeholder="Filter employees…"
            value={peopleFilter}
            onChange={(e) => setPeopleFilter(e.target.value)}
            className={inputClass}
          />
          <ul className="max-h-48 overflow-y-auto rounded-md border border-border-subtle">
            {visibleRows.map((r) => (
              <li key={r.user.id} className="border-b border-border-subtle last:border-b-0">
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-surface-hover">
                  <input
                    type="checkbox"
                    checked={selected.has(r.user.id)}
                    onChange={() => toggle(r.user.id)}
                    className="h-4 w-4 accent-[var(--brand-primary)]"
                  />
                  <span className="flex-1 text-sm text-fg">{r.user.fullName}</span>
                  <span className="text-xs text-fg-secondary">Bench {formatHours(r.summary.benchHours)}</span>
                </label>
              </li>
            ))}
            {visibleRows.length === 0 && <li className="px-3 py-2 text-sm text-fg-muted">No employees match.</li>}
          </ul>
          {fieldErrors.assigneeIds && <p className="text-xs text-pill-review-fg">{fieldErrors.assigneeIds}</p>}
        </fieldset>

        <Field label="Bundle" htmlFor={ids.bundle} error={fieldErrors.bundleId}>
          <select id={ids.bundle} className={inputClass} value={bundleId} onChange={(e) => setBundleId(e.target.value)}>
            <option value="">{bundles.isPending ? 'Loading bundles…' : 'Choose a bundle'}</option>
            {bundles.data?.map((b) => (
              <option key={b.id} value={b.id}>
                {b.title}
                {b.targetStack ? ` · ${b.targetStack}` : ''}
              </option>
            ))}
          </select>
          {bundles.isError && <p className="text-xs text-pill-review-fg">Couldn’t load bundles.</p>}
        </Field>
        {bundle && (
          <div className="rounded-md bg-surface-subtle p-3">
            {bundle.description && <p className="mb-2 text-sm text-fg-secondary">{bundle.description}</p>}
            <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-fg-secondary">
              {bundle.courses.length} course{bundle.courses.length === 1 ? '' : 's'}
            </p>
            <ul className="space-y-1">
              {bundle.courses.map((c) => (
                <li key={c.id} className="flex items-center gap-2 text-sm text-fg">
                  <ModuleTypeIcon moduleType={c.moduleType} size={14} />
                  {c.title}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Reason" htmlFor={ids.reason}>
            <select id={ids.reason} className={inputClass} value={reason} onChange={(e) => setReason(e.target.value as Reason)}>
              {ASSIGNMENT_REASONS.map((r) => (
                <option key={r} value={r}>
                  {humanize(r)}
                </option>
              ))}
            </select>
          </Field>
          <fieldset>
            <legend className="mb-1 block text-sm font-medium text-fg">Priority</legend>
            <div className="flex overflow-hidden rounded-md border border-border-strong">
              {PRIORITIES.map((p) => (
                <label
                  key={p}
                  className={cx(
                    'flex h-9 flex-1 cursor-pointer items-center justify-center text-sm focus-within:outline focus-within:outline-2 focus-within:outline-brand',
                    priority === p ? 'bg-brand text-brand-on' : 'bg-surface text-fg hover:bg-surface-hover',
                  )}
                >
                  <input
                    type="radio"
                    name="priority"
                    value={p}
                    checked={priority === p}
                    onChange={() => setPriority(p)}
                    className="sr-only"
                  />
                  {humanize(p)}
                </label>
              ))}
            </div>
          </fieldset>
          <Field label="Start date" htmlFor={ids.start} error={fieldErrors.startDate}>
            <input id={ids.start} type="date" className={inputClass} value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </Field>
          <Field label="Due date" htmlFor={ids.due} error={fieldErrors.dueDate}>
            <input id={ids.due} type="date" className={inputClass} value={dueDate} min={startDate} onChange={(e) => setDueDate(e.target.value)} />
          </Field>
          <Field label="Hours per day" htmlFor={ids.hours} error={fieldErrors.hoursPerDay}>
            <input
              id={ids.hours}
              type="number"
              inputMode="decimal"
              min={0.5}
              max={MAX_DAY_HOURS}
              step={0.5}
              className={inputClass}
              value={hoursText}
              onChange={(e) => setHoursText(e.target.value)}
            />
          </Field>
        </div>

        <section aria-labelledby="capacity-preview-heading" className="space-y-2">
          <h3 id="capacity-preview-heading" className="text-sm font-medium text-fg">
            Capacity preview
          </h3>
          {selectedRows.length === 0 || previewDays.length === 0 ? (
            <p className="text-sm text-fg-muted">
              {selectedRows.length === 0
                ? 'Select employees to preview where training will be booked.'
                : 'The chosen dates fall outside the visible week, so there is nothing to preview here. The server still checks capacity.'}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border-subtle">
              <table className="w-full text-sm">
                <caption className="sr-only">Training hours that would be booked per day</caption>
                <thead className="bg-surface-subtle text-xs text-fg-secondary">
                  <tr>
                    <th scope="col" className="px-3 py-2 text-left font-semibold">
                      Employee
                    </th>
                    {previewDays.map((d) => (
                      <th key={d} scope="col" className="px-2 py-2 text-center font-semibold">
                        {formatWeekday(d)} {formatShortDate(d)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {selectedRows.map((r) => (
                    <tr key={r.user.id} className="border-t border-border-subtle">
                      <th scope="row" className="px-3 py-2 text-left font-medium text-fg">
                        {r.user.fullName}
                      </th>
                      {previewDays.map((d) => {
                        const booking = previewPlans.get(r.user.id)?.booked.find((b) => b.date === d);
                        const free = r.days.find((x) => x.date === d)?.freeHours ?? 0;
                        return (
                          <td key={d} className="px-2 py-2 text-center">
                            <span
                              title={`${formatHours(free)} bench time`}
                              className={cx(
                                'inline-block whitespace-nowrap rounded-pill px-2 py-0.5 text-xs font-semibold',
                                booking ? 'bg-pill-dedicated-bg text-pill-dedicated-fg' : 'bg-surface-subtle text-fg-muted',
                              )}
                            >
                              {booking ? `${formatHours(booking.hours)} booked` : 'Skipped'}
                              <span className="sr-only">{booking ? '' : ', no bench time'}</span>
                            </span>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {previewDays.length > 0 && skippedCount > 0 && (
            <p className="flex items-start gap-2 text-xs text-fg-secondary">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              Training is booked only into bench hours. Days fully taken by projects are skipped, and a day with less bench time
              than requested gets only what is left.
            </p>
          )}
          {previewDays.length > 0 && noBench.length > 0 && dueDate <= (days[days.length - 1] ?? dueDate) && (
            <p className="flex items-start gap-2 text-xs text-pill-review-fg">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
              {noBench.map((r) => r.user.fullName).join(', ')} {noBench.length === 1 ? 'has' : 'have'} no bench time on these dates.
              Choose other dates.
            </p>
          )}
          {previewDays.length > 0 && isIsoDate(dueDate) && dueDate > (days[days.length - 1] ?? dueDate) && (
            <p className="text-xs text-fg-muted">Days after this week are checked by the server on submit.</p>
          )}
        </section>

        {serverError && (
          <p role="alert" className="flex items-start gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            {serverError}
          </p>
        )}
      </form>
    </Drawer>
  );
}
