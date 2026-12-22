import {
  SCORM_MIN_PASS_MINUTES_MAX,
  scormSettingsSchema,
  type ScormSettingsView,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Timer } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { reviewApi, reviewKeys } from './reviewApi';

/**
 * Settings → Exam integrity, SCORM part (TD-SC8, ADR-029): the company minimum time for a SCORM pass.
 * A pass reported faster than this waits in the review queue. 0 turns the check off.
 */
export function ScormMinTimeCard() {
  const query = useQuery({
    queryKey: reviewKeys.scormSettings,
    queryFn: ({ signal }) => reviewApi.scormSettings(signal),
  });
  return (
    <Card className="h-fit space-y-3 p-4">
      <h2 className="flex items-center gap-2 text-lg font-semibold text-fg">
        <Timer size={16} aria-hidden="true" /> SCORM courses
      </h2>
      {query.isPending ? (
        <div role="status" aria-label="Loading the SCORM minimum time" className="skeleton h-24" />
      ) : query.isError ? (
        <p role="alert" className="text-sm text-pill-review-fg">
          Could not load the SCORM minimum time. {query.error.message}
        </p>
      ) : (
        <MinTimeForm view={query.data} />
      )}
    </Card>
  );
}

function MinTimeForm({ view }: { view: ScormSettingsView }) {
  const queryClient = useQueryClient();
  const id = useId();
  const help = useId();
  const [text, setText] = useState(String(view.minPassMinutes));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setText(String(view.minPassMinutes)), [view]);

  const value = text.trim() === '' ? Number.NaN : Number(text);
  const parsed = scormSettingsSchema.safeParse({ minPassMinutes: value });
  const problem = parsed.success
    ? null
    : Number.isNaN(value)
      ? 'Enter a number of minutes.'
      : (parsed.error.issues[0]?.message ?? 'Not a valid number of minutes.');
  const changed = parsed.success && parsed.data.minPassMinutes !== view.minPassMinutes;

  const save = useMutation({
    mutationFn: (minPassMinutes: number) => reviewApi.saveScormSettings({ minPassMinutes }),
    onSuccess: (next) => {
      queryClient.setQueryData(reviewKeys.scormSettings, next);
      setError(null);
      toast.success(
        next.minPassMinutes === 0
          ? 'Saved. SCORM passes are no longer checked for time.'
          : `Saved. SCORM passes under ${next.minPassMinutes} minutes now wait for review.`,
      );
    },
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Could not save. Please try again.'),
  });

  return (
    <form
      aria-label="SCORM minimum time"
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (parsed.success && changed) save.mutate(parsed.data.minPassMinutes);
      }}
    >
      <p className="text-sm text-fg-secondary">
        A SCORM course scores itself in the browser. When it reports a pass faster than this,
        measured by the server, the attempt waits in the review queue and the manager approves the
        pass or confirms a fail.
      </p>
      <div className="space-y-1">
        <label htmlFor={id} className="block text-sm text-fg">
          Minimum time for a pass (minutes)
        </label>
        <input
          id={id}
          type="number"
          min={0}
          max={SCORM_MIN_PASS_MINUTES_MAX}
          step={1}
          aria-invalid={problem ? true : undefined}
          aria-describedby={help}
          className="h-9 w-28 rounded-md border border-border-strong bg-surface px-2 text-base text-fg"
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <p
          id={help}
          className={
            problem ? 'text-xs font-semibold text-pill-review-fg' : 'text-xs text-fg-secondary'
          }
        >
          {problem ??
            `From 0 to ${SCORM_MIN_PASS_MINUTES_MAX}. 0 turns the check off. The default is ${view.defaultMinPassMinutes}.`}
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm font-semibold text-pill-review-fg">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" disabled={!changed || save.isPending}>
        Save minimum time
      </Button>
    </form>
  );
}
