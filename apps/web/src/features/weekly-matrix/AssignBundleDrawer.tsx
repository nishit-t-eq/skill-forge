import {
  ASSIGNMENT_REASONS,
  createAssignmentSchema,
  formatHours,
  MAX_DAY_HOURS,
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
import { formatShortDate, formatWeekday, humanize } from '@/lib/formatters';
import { createAssignments, fetchBundles, matrixKeys, previewAssignments } from './matrixApi';

type Priority = CreateAssignmentInput['priority'];
type Reason = CreateAssignmentInput['reason'];
const PRIORITIES: Priority[] = ['LOW', 'NORMAL', 'HIGH'];

export interface AssignBundleDrawerProps {
  open: boolean;
  onClose: () => void;
  rows: Pick<MatrixRow, 'user' | 'summary'>[];
  /** Mon–Fri of the visible week; the start date defaults to its first day still ahead. */
  days: string[];
  /** Public holidays in the visible week. The server skips holidays when scheduling. */
  holidays?: PublicHoliday[];
  today: string;
  preselectedIds: string[];
}

function defaultDates(days: string[], today: string): { start: string; due: string } {
  const first = days[0] ?? today;
  const start = first > today ? first : (days.find((d) => d >= today) ?? today);
  return { start, due: '' };
}

/** `Fri, Dec 18`. */
const dayText = (date: string) => `${formatWeekday(date)}, ${formatShortDate(date)}`;

/** Toast text after assigning: hours and finish date per employee (spec 4.8). */
export function assignmentSummary(bundleTitle: string, results: readonly AssignmentResult[]): string {
  if (results.length === 1) {
    const r = results[0]!;
    const finish = r.finishDate ? `, finishing ${dayText(r.finishDate)}` : '';
    return `Assigned “${bundleTitle}” to ${r.fullName}: ${formatHours(r.scheduledHours)} of training${finish}.${r.lateForDue ? ' This is after the due date.' : ''}`;
  }
  const last = results
    .map((r) => r.finishDate)
    .filter((d): d is string => !!d)
    .sort()
    .at(-1);
  const late = results.filter((r) => r.lateForDue).length;
  const lateText = late > 0 ? ` ${late} of them finish${late === 1 ? 'es' : ''} after the due date.` : '';
  return `Assigned “${bundleTitle}” to ${results.length} employees.${last ? ` The last one finishes ${dayText(last)}.` : ''}${lateText}`;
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

export function AssignBundleDrawer({ open, onClose, rows, days, today, preselectedIds }: AssignBundleDrawerProps) {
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

  const visibleRows = rows.filter((r) => r.user.fullName.toLowerCase().includes(peopleFilter.trim().toLowerCase()));

  // Finish dates come from the server, which sees each employee's bench time for the next 26 weeks.
  const previewInput = createAssignmentSchema.safeParse({
    assigneeIds: [...selected].sort(),
    bundleId,
    reason,
    priority,
    startDate,
    dueDate: dueDate || null,
    hoursPerDay,
  });
  const previewData = previewInput.success ? previewInput.data : null;
  const preview = useQuery({
    queryKey: ['assignment-preview', previewData],
    queryFn: ({ signal }) => previewAssignments(previewData!, signal),
    enabled: open && previewData !== null,
    staleTime: 30_000,
  });
  const shortfall = preview.data?.results.filter((r) => r.shortfallHours > 0) ?? [];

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
      dueDate: dueDate || null,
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
      description="Training is booked into each employee's bench hours from the start date until the course hours are covered."
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={mutation.isPending || shortfall.length > 0}>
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
          <Field label="Due date (optional)" htmlFor={ids.due} error={fieldErrors.dueDate}>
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

        <section aria-labelledby="finish-preview-heading" className="space-y-2">
          <h3 id="finish-preview-heading" className="text-sm font-medium text-fg">
            Finish dates
          </h3>
          {previewData === null ? (
            <p className="text-sm text-fg-muted">Choose employees, a bundle, a start date and hours per day to see when each employee finishes.</p>
          ) : preview.isPending ? (
            <div role="status" aria-label="Calculating finish dates" className="skeleton h-16" />
          ) : preview.isError ? (
            <p role="alert" className="text-sm text-pill-review-fg">
              {preview.error instanceof ApiError ? preview.error.message : 'Could not calculate finish dates.'}
            </p>
          ) : (
            <>
              <p className="text-sm text-fg-secondary">
                {formatHours(preview.data.requiredHours)} of required courses
                {preview.data.optionalHours > 0 && ` (plus ${formatHours(preview.data.optionalHours)} optional, not scheduled)`}.
              </p>
              <ul aria-label="Finish date per employee" className="divide-y divide-border-subtle rounded-md border border-border-subtle text-sm">
                {preview.data.results.map((r) => (
                  <li key={r.userId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <span className="font-medium text-fg">{r.fullName}</span>
                    {r.shortfallHours > 0 ? (
                      <span className="text-pill-review-fg">
                        Only {formatHours(r.scheduledHours)} of {formatHours(r.requiredHours)} fit by{' '}
                        {r.searchedUntil ? dayText(r.searchedUntil) : 'the end of the search'}
                      </span>
                    ) : r.finishDate ? (
                      <span className={r.lateForDue ? 'text-pill-review-fg' : 'text-fg'}>
                        Finishes {dayText(r.finishDate)} ({r.bookedDays} day{r.bookedDays === 1 ? '' : 's'})
                        {r.lateForDue && ', after the due date'}
                      </span>
                    ) : (
                      <span className="text-fg-muted">Nothing to schedule</span>
                    )}
                  </li>
                ))}
              </ul>
              {shortfall.length > 0 && (
                <p className="flex items-start gap-2 text-xs text-pill-review-fg">
                  <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                  {shortfall.map((r) => r.fullName).join(', ')} {shortfall.length === 1 ? 'does' : 'do'} not have enough bench time in
                  the next 26 weeks. Remove {shortfall.length === 1 ? 'this employee' : 'them'}, or choose a later start date.
                </p>
              )}
              {shortfall.length === 0 && preview.data.results.some((r) => r.lateForDue) && (
                <p className="text-xs text-fg-secondary">You can still assign: the due date is a target and does not limit scheduling.</p>
              )}
            </>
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
