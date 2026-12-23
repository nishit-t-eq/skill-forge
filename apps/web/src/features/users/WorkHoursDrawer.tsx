import {
  DEFAULT_WORK_WEEK,
  describeWeek,
  MAX_DAY_HOURS,
  workPatternSchema,
  type UserListItem,
  type WorkPattern,
  type WorkPatternsResponse,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { formatLongDate, todayIso } from '@/lib/formatters';

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

export interface WorkHoursDrawerProps {
  user: Pick<UserListItem, 'id' | 'fullName' | 'workHours'>;
  onClose: () => void;
}

/**
 * Sets one employee's working hours from a start date (ADR-009). Earlier weeks keep their old hours.
 * The standard is 8 hours Monday to Friday; this is for part-time and flexible exceptions.
 */
export function WorkHoursDrawer({ user, onClose }: WorkHoursDrawerProps) {
  const queryClient = useQueryClient();
  const [hours, setHours] = useState<string[]>(() => user.workHours.map(String));
  const [effectiveFrom, setEffectiveFrom] = useState(todayIso());
  const [error, setError] = useState<string | null>(null);
  const baseId = useId();
  const ids = { from: `${baseId}-from`, days: DAY_NAMES.map((_, i) => `${baseId}-day${i}`) };

  const history = useQuery({
    queryKey: ['work-patterns', user.id],
    queryFn: ({ signal }) => api.get<WorkPatternsResponse>(`/users/${user.id}/work-patterns`, undefined, signal),
  });

  const save = useMutation({
    mutationFn: (input: { hours: number[]; effectiveFrom: string }) => api.put<WorkPattern>(`/users/${user.id}/work-pattern`, input),
    onSuccess: async (res) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['users'] }),
        queryClient.invalidateQueries({ queryKey: ['people'] }),
        queryClient.invalidateQueries({ queryKey: ['work-patterns', user.id] }),
        queryClient.invalidateQueries({ queryKey: ['matrix'] }),
      ]);
      toast.success(`${user.fullName}: ${describeWeek(res.hours)} from ${formatLongDate(res.effectiveFrom)}.`);
      onClose();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = workPatternSchema.safeParse({ hours: hours.map((h) => (h.trim() === '' ? Number.NaN : Number(h))), effectiveFrom });
    if (!parsed.success) {
      setError(`Enter hours from 0 to ${MAX_DAY_HOURS} for each day (in steps of 0.25) and a valid start date.`);
      return;
    }
    setError(null);
    save.mutate(parsed.data);
  };

  const total = hours.reduce((sum, h) => sum + (Number(h) || 0), 0);
  const formId = 'work-hours-form';

  return (
    <Drawer
      open
      onClose={onClose}
      title={`Working hours · ${user.fullName}`}
      description="The standard is 8 hours a day, Monday to Friday. Set different hours only for part-time or flexible employees."
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : 'Save hours'}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-5">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-fg">Hours per day</legend>
          <div className="grid grid-cols-5 gap-2">
            {DAY_NAMES.map((day, i) => (
              <div key={day} className="space-y-1">
                <label htmlFor={ids.days[i]} className="block text-xs font-medium text-fg-secondary">
                  {day.slice(0, 3)}
                </label>
                <input
                  id={ids.days[i]}
                  aria-label={`${day} hours`}
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={MAX_DAY_HOURS}
                  step={0.25}
                  className={inputClass}
                  value={hours[i]}
                  onChange={(e) => setHours((prev) => prev.map((h, j) => (j === i ? e.target.value : h)))}
                />
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between">
            <p className="text-xs text-fg-secondary">
              {Math.round(total * 100) / 100}h a week. Use 0 for a day off.
            </p>
            <Button size="sm" variant="ghost" onClick={() => setHours(DEFAULT_WORK_WEEK.map(String))}>
              Reset to standard 8h
            </Button>
          </div>
        </fieldset>

        <div className="space-y-1">
          <label htmlFor={ids.from} className="block text-sm font-medium text-fg">
            Starts on
          </label>
          <input id={ids.from} type="date" className={inputClass} value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} />
          <p className="text-xs text-fg-muted">Weeks before this date keep their old hours. Training already planned is not moved; days that no longer fit are flagged in the Weekly Matrix.</p>
        </div>

        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            <TriangleAlert size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}

        <section aria-labelledby="hours-history-heading" className="space-y-2">
          <h3 id="hours-history-heading" className="text-sm font-medium text-fg">
            History
          </h3>
          {history.isPending ? (
            <div className="skeleton h-8" role="status" aria-label="Loading history" />
          ) : history.isError ? (
            <p className="text-sm text-fg-muted">Could not load the history.</p>
          ) : history.data.patterns.length === 0 ? (
            <p className="text-sm text-fg-muted">Standard 8-hour days since joining.</p>
          ) : (
            <ul className="divide-y divide-border-subtle rounded-md border border-border-subtle">
              {history.data.patterns.map((p) => (
                <li key={p.id} className="px-3 py-2 text-sm">
                  <span className="font-medium text-fg">From {formatLongDate(p.effectiveFrom)}</span>
                  <span className="block text-fg-secondary">{describeWeek(p.hours)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </form>
    </Drawer>
  );
}
