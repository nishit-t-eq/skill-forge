import { companyTimeZoneSchema, timeZoneNames, type CompanySettingsView } from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Globe } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { toast } from '@/components/ui/Toast';
import { api, ApiError } from '@/lib/apiClient';
import { useAuthStore } from '@/lib/authStore';
import { formatLongDate } from '@/lib/formatters';

export const companySettingsKey = ['company-settings'] as const;

export const companySettingsApi = {
  view: (signal?: AbortSignal) => api.get<CompanySettingsView>('/settings/company', undefined, signal),
  save: (timeZone: string) => api.put<CompanySettingsView>('/settings/company', { timeZone }),
};

/**
 * Settings → Company time zone (ADR-030 item 4): what "today" is for due dates, overdue, the Weekly
 * Matrix week, reports and reminder emails. Timestamps stay stored in UTC.
 */
export function CompanyTimeZoneCard() {
  const query = useQuery({ queryKey: companySettingsKey, queryFn: ({ signal }) => companySettingsApi.view(signal) });
  return (
    <Card className="h-fit space-y-3 p-4">
      <h2 className="flex items-center gap-2 text-lg font-semibold text-fg">
        <Globe size={16} aria-hidden="true" /> Company time zone
      </h2>
      {query.isPending ? (
        <div role="status" aria-label="Loading the company time zone" className="skeleton h-24" />
      ) : query.isError ? (
        <p role="alert" className="text-sm text-pill-review-fg">
          Could not load the company time zone. {query.error.message}
        </p>
      ) : (
        <TimeZoneForm view={query.data} />
      )}
    </Card>
  );
}

function TimeZoneForm({ view }: { view: CompanySettingsView }) {
  const queryClient = useQueryClient();
  const id = useId();
  const help = useId();
  const listId = useId();
  const zones = useMemo(() => timeZoneNames(), []);
  const [text, setText] = useState(view.timeZone);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setText(view.timeZone), [view]);

  const parsed = companyTimeZoneSchema.safeParse({ timeZone: text });
  const problem = parsed.success ? null : (parsed.error.issues[0]?.message ?? 'Choose a time zone from the list.');
  const changed = parsed.success && parsed.data.timeZone !== view.timeZone;

  const save = useMutation({
    mutationFn: (timeZone: string) => companySettingsApi.save(timeZone),
    onSuccess: (next) => {
      queryClient.setQueryData(companySettingsKey, next);
      // Dates on this browser follow the new zone at once; other people get it on their next sign-in or refresh.
      const { accessToken, user, setSession } = useAuthStore.getState();
      if (accessToken && user) setSession(accessToken, { ...user, companyTimeZone: next.timeZone });
      void queryClient.invalidateQueries();
      setError(null);
      toast.success(`Saved. The company now runs on ${next.timeZone}; today is ${formatLongDate(next.today)}.`);
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'Could not save. Please try again.'),
  });

  return (
    <form
      aria-label="Company time zone"
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (parsed.success && changed) save.mutate(parsed.data.timeZone);
      }}
    >
      <p className="text-sm text-fg-secondary">
        Decides what “today” is for due dates, overdue training, the Weekly Matrix week, report dates and reminder
        emails. Times are still stored in UTC.
      </p>
      <div className="space-y-1">
        <label htmlFor={id} className="block text-sm text-fg">
          Time zone
        </label>
        <input
          id={id}
          list={listId}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={problem ? true : undefined}
          aria-describedby={help}
          className="h-9 w-full max-w-xs rounded-md border border-border-strong bg-surface px-2 text-base text-fg"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <datalist id={listId}>
          {zones.map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
        <p id={help} className={problem ? 'text-xs font-semibold text-pill-review-fg' : 'text-xs text-fg-secondary'}>
          {problem ??
            `Type to search, for example Kolkata or London. The default is ${view.defaultTimeZone}. Today in the company is ${formatLongDate(view.today)}.`}
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm font-semibold text-pill-review-fg">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" disabled={!changed || save.isPending}>
        Save time zone
      </Button>
    </form>
  );
}
