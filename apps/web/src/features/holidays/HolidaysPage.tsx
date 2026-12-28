import { createHolidaySchema, type HolidaySourceResponse, type PublicHoliday } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, ChevronLeft, ChevronRight, Trash2, TriangleAlert } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { formatLongDate, formatWeekday, todayIso } from '@/lib/formatters';

export const holidayKeys = { year: (year: number) => ['holidays', year] as const, source: ['holidays', 'source'] as const };

const fetchHolidays = (year: number, signal?: AbortSignal) =>
  api.get<PublicHoliday[]>('/holidays', { year: String(year) }, signal);

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';

/**
 * Company public holidays (ADR-008). A holiday has no working hours in the Weekly Matrix,
 * and training is never scheduled on it. While the resource tracker sync is on, holidays come from the
 * tracker and this screen is read-only (ADR-033).
 */
export function HolidaysPage() {
  const queryClient = useQueryClient();
  const [year, setYear] = useState(() => Number(todayIso().slice(0, 4)));
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const ids = { date: useId(), name: useId() };

  const list = useQuery({ queryKey: holidayKeys.year(year), queryFn: ({ signal }) => fetchHolidays(year, signal) });
  const source = useQuery({ queryKey: holidayKeys.source, queryFn: ({ signal }) => api.get<HolidaySourceResponse>('/holidays/source', undefined, signal) });
  const managedByTracker = source.data?.managedByTracker === true;

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['holidays'] });
    void queryClient.invalidateQueries({ queryKey: ['matrix'] });
  };

  const add = useMutation({
    mutationFn: (input: { date: string; name: string }) =>
      api.post<PublicHoliday & { affectedTrainingBlocks: number }>('/holidays', input),
    onSuccess: async (res) => {
      await refresh();
      setDate('');
      setName('');
      const n = res.affectedTrainingBlocks;
      toast.success(
        n > 0
          ? `Added ${res.name}. ${n} training session${n === 1 ? ' is' : 's are'} planned that day and now need re-planning.`
          : `Added ${res.name}.`,
      );
    },
    onError: (err) => setFormError(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.'),
  });

  const remove = useMutation({
    mutationFn: (h: PublicHoliday) => api.delete(`/holidays/${h.id}`),
    onSuccess: async (_res, h) => {
      await refresh();
      toast.success(`Removed ${h.name}.`);
    },
    onError: () => toast.error('Could not remove the holiday. Please try again.'),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = createHolidaySchema.safeParse({ date, name });
    if (!parsed.success) {
      setFormError('Enter a valid date and a name.');
      return;
    }
    setFormError(null);
    add.mutate(parsed.data);
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_320px]">
      <Card>
        <header className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
          <h2 className="text-lg font-semibold text-fg">Holidays in {year}</h2>
          <div className="flex gap-1">
            <Button variant="ghost" size="sm" aria-label="Previous year" onClick={() => setYear((y) => y - 1)}>
              <ChevronLeft size={16} aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="sm" aria-label="Next year" onClick={() => setYear((y) => y + 1)}>
              <ChevronRight size={16} aria-hidden="true" />
            </Button>
          </div>
        </header>
        {list.isPending ? (
          <div role="status" aria-label="Loading holidays" className="space-y-2 p-4">
            <div className="skeleton h-10" />
            <div className="skeleton h-10" />
          </div>
        ) : list.isError ? (
          <StateMessage role="alert" icon={TriangleAlert} title="Could not load holidays" body="Please try again in a moment." />
        ) : list.data.length === 0 ? (
          <StateMessage
            icon={CalendarDays}
            title={`No holidays for ${year} yet`}
            body="Until holidays are added, every weekday counts as an 8-hour working day."
          />
        ) : (
          <ul className="divide-y divide-border-subtle">
            {list.data.map((h) => (
              <li key={h.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div>
                  <p className="text-base font-medium text-fg">{h.name}</p>
                  <p className="text-sm text-fg-secondary">
                    {formatWeekday(h.date)}, {formatLongDate(h.date)}
                  </p>
                </div>
                {!managedByTracker && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove ${h.name}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(h)}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {managedByTracker ? (
        <Card className="h-fit p-4">
          <h2 className="text-lg font-semibold text-fg">Managed in the resource tracker</h2>
          <p className="mt-2 text-sm text-fg-secondary">
            {source.data?.adoptedAt
              ? 'Holidays come from the resource tracker. Add, rename or remove them there; SkillForge follows within the hour.'
              : 'Holidays will come from the resource tracker once a Super Admin takes them over on the Integrations page. Until then they are compared, and changes here are paused.'}
          </p>
        </Card>
      ) : (
      <Card className="h-fit p-4">
        <form onSubmit={submit} className="space-y-3" noValidate>
          <h2 className="text-lg font-semibold text-fg">Add a holiday</h2>
          <div className="space-y-1">
            <label htmlFor={ids.date} className="block text-sm font-medium text-fg">
              Date
            </label>
            <input id={ids.date} type="date" className={inputClass} value={date} onChange={(e) => setDate(e.target.value)} required />
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.name} className="block text-sm font-medium text-fg">
              Name
            </label>
            <input
              id={ids.name}
              className={inputClass}
              value={name}
              maxLength={120}
              onChange={(e) => setName(e.target.value)}
              placeholder="For example, Independence Day"
              required
            />
          </div>
          {formError && (
            <p role="alert" className="text-sm text-pill-review-fg">
              {formError}
            </p>
          )}
          <Button type="submit" variant="primary" className="w-full" disabled={add.isPending}>
            {add.isPending ? 'Adding…' : 'Add holiday'}
          </Button>
          <p className="text-xs text-fg-muted">
            Weekends are already days off. Training planned on a new holiday is flagged in the Weekly Matrix for re-planning.
          </p>
        </form>
      </Card>
      )}
    </div>
  );
}
