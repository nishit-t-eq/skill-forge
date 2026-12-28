import { MAX_DAY_HOURS, type AssignmentActionResult, type AssignmentFilterOptions, type AssignmentListItem, type ChangeAssignmentInput } from '@skillforge/shared';
import { useMutation } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';
import { formatLongDate, isIsoDate, todayIso } from '@/lib/formatters';
import { assignmentsApi } from './assignmentsApi';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

interface DrawerProps {
  item: AssignmentListItem;
  onClose: () => void;
  /** Refreshes the list and the matrix. */
  onDone: () => Promise<unknown>;
}

function ErrorBox({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p role="alert" className="flex items-start gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
      <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
      {message}
    </p>
  );
}

const errorOf = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');

function planText(res: AssignmentActionResult): string {
  const finish = res.plan?.finishDate;
  return finish ? ` Planned to finish on ${formatLongDate(finish)}${res.plan?.lateForDue ? ', after the due date' : ''}.` : '';
}

/**
 * Change the due date and/or the hours per day, and the start date while nothing is started. New hours
 * or a new start re-plan the hours still to do into bench time; the server refuses if they do not fit.
 */
export function ChangeAssignmentDrawer({ item, onClose, onDone, heading = 'Change dates' }: DrawerProps & { heading?: string }) {
  const started = item.progress.pct > 0 || item.progress.passed > 0;
  const [dueDate, setDueDate] = useState(item.dueDate ?? '');
  const [hours, setHours] = useState(item.hoursPerDay == null ? '' : String(item.hoursPerDay));
  const [startDate, setStartDate] = useState(item.startDate ?? '');
  const [error, setError] = useState<string | null>(null);
  const base = useId();
  const ids = { due: `${base}-due`, hours: `${base}-hours`, hoursHint: `${base}-hours-hint`, start: `${base}-start`, startHint: `${base}-start-hint` };

  const save = useMutation({
    mutationFn: (input: ChangeAssignmentInput) => assignmentsApi.change(item.id, input),
    onSuccess: async (res) => {
      await onDone();
      toast.success(`Changed: ${item.bundle.title} for ${item.person.fullName}.${planText(res)}`);
      onClose();
    },
    onError: (err) => setError(errorOf(err)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input: ChangeAssignmentInput = {};
    if (dueDate !== (item.dueDate ?? '')) {
      if (dueDate !== '' && !isIsoDate(dueDate)) return setError('Enter a valid due date.');
      input.dueDate = dueDate === '' ? null : dueDate;
    }
    if (hours.trim() !== (item.hoursPerDay == null ? '' : String(item.hoursPerDay))) {
      const h = Number(hours);
      if (hours.trim() === '' || !Number.isFinite(h) || h < 0.5 || h > MAX_DAY_HOURS) return setError(`Enter hours per day from 0.5 to ${MAX_DAY_HOURS}.`);
      input.hoursPerDay = h;
    }
    if (!started && startDate !== (item.startDate ?? '')) {
      if (!isIsoDate(startDate)) return setError('Enter a valid start date.');
      input.startDate = startDate;
    }
    if (Object.keys(input).length === 0) return setError('Nothing changed yet.');
    setError(null);
    save.mutate(input);
  };

  const formId = `${base}-form`;
  return (
    <Drawer
      open
      onClose={onClose}
      title={`${heading} · ${item.person.fullName}`}
      description={`${item.bundle.title}. New hours or a new start re-plan the training still to do into bench time.`}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button type="submit" form={formId} variant="primary" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Save changes'}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-5">
        <div className="space-y-1">
          <label htmlFor={ids.due} className="block text-sm font-medium text-fg">
            Due date
          </label>
          <input id={ids.due} type="date" min={todayIso()} className={inputClass} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          <p className="text-xs text-fg-muted">Leave empty for no due date. A due date before the planned finish is allowed and shows as late.</p>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.hours} className="block text-sm font-medium text-fg">
            Hours per day
          </label>
          <input
            id={ids.hours}
            type="number"
            inputMode="decimal"
            min={0.5}
            max={MAX_DAY_HOURS}
            step={0.5}
            className={inputClass}
            value={hours}
            onChange={(e) => setHours(e.target.value)}
            aria-describedby={ids.hoursHint}
          />
          <p id={ids.hoursHint} className="text-xs text-fg-muted">
            Booked only into bench time, never over project work.
          </p>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.start} className="block text-sm font-medium text-fg">
            Start date
          </label>
          <input
            id={ids.start}
            type="date"
            min={todayIso()}
            className={inputClass}
            value={startDate}
            disabled={started}
            onChange={(e) => setStartDate(e.target.value)}
            aria-describedby={ids.startHint}
          />
          <p id={ids.startHint} className="text-xs text-fg-muted">
            {started ? 'The training has started, so the start date cannot move.' : 'Move the start while nothing is started yet.'}
          </p>
        </div>
        <ErrorBox message={error} />
      </form>
    </Drawer>
  );
}

/** Reassign to another person in scope: a new assignment planned for them; this one is cancelled with a link. */
export function ReassignDrawer({ item, people, onClose, onDone }: DrawerProps & { people: AssignmentFilterOptions['people'] }) {
  const today = todayIso();
  const [assigneeId, setAssigneeId] = useState('');
  const [startDate, setStartDate] = useState(item.startDate && item.startDate > today ? item.startDate : today);
  const [dueDate, setDueDate] = useState(item.dueDate && item.dueDate >= today ? item.dueDate : '');
  const [hours, setHours] = useState(item.hoursPerDay == null ? '2' : String(item.hoursPerDay));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const base = useId();
  const ids = { person: `${base}-person`, start: `${base}-start`, due: `${base}-due`, hours: `${base}-hours`, reason: `${base}-reason`, reasonHint: `${base}-reason-hint` };
  const me = useAuthStore((s) => s.user);
  // Not the current person, and not oneself: the server refuses reassigning work to the person doing it.
  const choices = people.filter((p) => p.id !== item.person.id && p.id !== me?.id);

  const save = useMutation({
    mutationFn: () =>
      assignmentsApi.reassign(item.id, { assigneeId, reason: reason.trim(), startDate, dueDate: dueDate === '' ? null : dueDate, hoursPerDay: Number(hours) }),
    onSuccess: async (res) => {
      await onDone();
      const to = people.find((p) => p.id === assigneeId)?.fullName ?? 'the new person';
      toast.success(`Reassigned ${item.bundle.title} from ${item.person.fullName} to ${to}.${planText(res)}`);
      onClose();
    },
    onError: (err) => setError(errorOf(err)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const h = Number(hours);
    if (!assigneeId) return setError('Choose the person to give this training to.');
    if (!isIsoDate(startDate)) return setError('Enter a valid start date.');
    if (dueDate !== '' && !isIsoDate(dueDate)) return setError('Enter a valid due date.');
    if (!Number.isFinite(h) || h < 0.5 || h > MAX_DAY_HOURS) return setError(`Enter hours per day from 0.5 to ${MAX_DAY_HOURS}.`);
    if (reason.trim().length < 3) return setError('Write a reason of at least 3 characters.');
    setError(null);
    save.mutate();
  };

  const formId = `${base}-form`;
  return (
    <Drawer
      open
      onClose={onClose}
      title={`Reassign · ${item.bundle.title}`}
      description={`From ${item.person.fullName}. A new assignment is planned for the person you choose, and this one is cancelled with your reason.`}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button type="submit" form={formId} variant="primary" disabled={save.isPending}>
            {save.isPending ? 'Reassigning…' : 'Reassign'}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-5">
        <div className="space-y-1">
          <label htmlFor={ids.person} className="block text-sm font-medium text-fg">
            New person
          </label>
          <select id={ids.person} className={inputClass} value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)} aria-required="true">
            <option value="">Choose a person</option>
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.fullName} ({p.email})
              </option>
            ))}
          </select>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor={ids.start} className="block text-sm font-medium text-fg">
              Start date
            </label>
            <input id={ids.start} type="date" min={today} className={inputClass} value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.due} className="block text-sm font-medium text-fg">
              Due date
            </label>
            <input id={ids.due} type="date" min={today} className={inputClass} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.hours} className="block text-sm font-medium text-fg">
              Hours per day
            </label>
            <input id={ids.hours} type="number" inputMode="decimal" min={0.5} max={MAX_DAY_HOURS} step={0.5} className={inputClass} value={hours} onChange={(e) => setHours(e.target.value)} />
          </div>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.reason} className="block text-sm font-medium text-fg">
            Reason
          </label>
          <textarea
            id={ids.reason}
            rows={3}
            maxLength={500}
            className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            aria-required="true"
            aria-describedby={ids.reasonHint}
          />
          <p id={ids.reasonHint} className="text-xs text-fg-muted">
            Kept with the cancelled assignment and in the audit log. 3 to 500 characters.
          </p>
        </div>
        <ErrorBox message={error} />
      </form>
    </Drawer>
  );
}
