import {
  FATAL_CAPABLE_EVENTS,
  INTEGRITY_EVENT_LABELS,
  integrityRulesSchema,
  sameIntegrityRules,
  type IntegrityPolicyView,
  type IntegrityRules,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { History, Info, RotateCcw, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { INTEGRITY_DISCLAIMER, reviewApi, reviewKeys } from './reviewApi';
import { CompanyTimeZoneCard } from './CompanyTimeZoneCard';
import { ScormMinTimeCard } from './ScormMinTimeCard';

const dateTime = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });

interface NumberField {
  path: string;
  label: string;
  help?: string;
  min: number;
  max: number;
  step?: number;
}

interface Group {
  key: string;
  title: string;
  help: string;
  fields: NumberField[];
}

const points = (path: string, label = 'Points each time'): NumberField => ({
  path,
  label,
  min: 0,
  max: 100,
});
const cap = (path: string): NumberField => ({
  path,
  label: 'Most points lost in total',
  min: 0,
  max: 100,
});

/** The rules in plain words; limits follow the shared schema. */
const GROUPS: Group[] = [
  {
    key: 'FOCUS_LOST',
    title: INTEGRITY_EVENT_LABELS.FOCUS_LOST,
    help: 'Leaving the exam window or hiding its tab. One switch that does both counts once.',
    fields: [
      {
        path: 'rules.FOCUS_LOST.first_free',
        label: 'Free times',
        help: 'Times that cost nothing.',
        min: 0,
        max: 20,
      },
      points('rules.FOCUS_LOST.weight', 'Points each time after the free ones'),
      {
        path: 'rules.FOCUS_LOST.high_weight_after',
        label: 'Higher points after this many times',
        min: 0,
        max: 50,
      },
      points('rules.FOCUS_LOST.high_weight', 'Higher points each time'),
      {
        path: 'rules.FOCUS_LOST.max_events_cap',
        label: 'Most points lost in total',
        min: 0,
        max: 100,
      },
    ],
  },
  {
    key: 'TAB_AWAY_TOTAL_SECONDS',
    title: INTEGRITY_EVENT_LABELS.TAB_AWAY_TOTAL_SECONDS,
    help: 'All the time spent away from the exam, added up.',
    fields: [
      points('rules.TAB_AWAY_TOTAL_SECONDS.weight_per_30s', 'Points per 30 seconds away'),
      cap('rules.TAB_AWAY_TOTAL_SECONDS.cap'),
    ],
  },
  {
    key: 'FULLSCREEN_EXIT',
    title: INTEGRITY_EVENT_LABELS.FULLSCREEN_EXIT,
    help: 'Leaving full screen during the exam.',
    fields: [points('rules.FULLSCREEN_EXIT.weight'), cap('rules.FULLSCREEN_EXIT.cap')],
  },
  {
    key: 'PASTE_DETECTED',
    title: INTEGRITY_EVENT_LABELS.PASTE_DETECTED,
    help: 'Pasting is blocked; each try is recorded with the number of characters.',
    fields: [
      points('rules.PASTE_DETECTED.weight'),
      {
        path: 'rules.PASTE_DETECTED.min_chars_trigger',
        label: 'Counts from this many characters',
        help: 'Shorter pastes are recorded but cost nothing.',
        min: 0,
        max: 10000,
      },
      cap('rules.PASTE_DETECTED.cap'),
    ],
  },
  {
    key: 'COPY_DETECTED',
    title: INTEGRITY_EVENT_LABELS.COPY_DETECTED,
    help: 'Copying and cutting are blocked; each try is recorded.',
    fields: [points('rules.COPY_DETECTED.weight'), cap('rules.COPY_DETECTED.cap')],
  },
  {
    key: 'BLOCKED_ACTION',
    title: INTEGRITY_EVENT_LABELS.BLOCKED_ACTION,
    help: 'The right-click menu, dragging and shortcuts such as print or save are blocked; each try is recorded.',
    fields: [points('rules.BLOCKED_ACTION.weight'), cap('rules.BLOCKED_ACTION.cap')],
  },
  {
    key: 'DEVTOOLS_SUSPECTED',
    title: INTEGRITY_EVENT_LABELS.DEVTOOLS_SUSPECTED,
    help: 'A guess from the window size only: the page shrank while the window did not.',
    fields: [points('rules.DEVTOOLS_SUSPECTED.weight')],
  },
  {
    key: 'DUPLICATE_SESSION',
    title: INTEGRITY_EVENT_LABELS.DUPLICATE_SESSION,
    help: 'The exam was opened in a second tab, window or browser. The second one is blocked.',
    fields: [points('rules.DUPLICATE_SESSION.weight', 'Points')],
  },
  {
    key: 'IP_UA_CHANGE',
    title: INTEGRITY_EVENT_LABELS.IP_UA_CHANGE,
    help: 'The network address or the browser changed during the exam.',
    fields: [points('rules.IP_UA_CHANGE.weight')],
  },
  {
    key: 'EXAM_TAKEOVER',
    title: INTEGRITY_EVENT_LABELS.EXAM_TAKEOVER,
    help: 'The learner chose “Continue here” to move the exam from another tab or browser. It replaces the second-tab event for that browser.',
    fields: [points('rules.EXAM_TAKEOVER.weight'), cap('rules.EXAM_TAKEOVER.cap')],
  },
  {
    key: 'IMPOSSIBLE_LATENCY',
    title: INTEGRITY_EVENT_LABELS.IMPOSSIBLE_LATENCY,
    help: 'Questions answered much faster than people usually take.',
    fields: [
      points('rules.IMPOSSIBLE_LATENCY.weight', 'Points'),
      {
        path: 'rules.IMPOSSIBLE_LATENCY.ratio_threshold',
        label: 'Too fast below this share of the usual time',
        help: 'For example 0.15 is 15% of the middle time for the question.',
        min: 0.01,
        max: 1,
        step: 0.01,
      },
      {
        path: 'rules.IMPOSSIBLE_LATENCY.floor_seconds',
        label: 'Seconds per question until there is enough history',
        min: 1,
        max: 600,
      },
      {
        path: 'rules.IMPOSSIBLE_LATENCY.min_attempts_for_median',
        label: 'Finished attempts needed for the usual time',
        min: 1,
        max: 1000,
      },
      {
        path: 'rules.IMPOSSIBLE_LATENCY.heavy_share',
        label: 'Double the points above this share of questions',
        help: 'For example 0.3 is 30% of the questions.',
        min: 0.01,
        max: 1,
        step: 0.01,
      },
    ],
  },
];

function getAt(o: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined),
      o,
    );
}

function setAt<T>(o: T, path: string, value: unknown): T {
  const copy = structuredClone(o) as Record<string, unknown>;
  const keys = path.split('.');
  let v = copy;
  for (const k of keys.slice(0, -1)) v = v[k] as Record<string, unknown>;
  v[keys[keys.length - 1]!] = value;
  return copy as T;
}

/** Problems per field path, from the shared schema (the same check the server makes). */
function problemsOf(rules: IntegrityRules): Map<string, string> {
  const parsed = integrityRulesSchema.safeParse(rules);
  const out = new Map<string, string>();
  if (!parsed.success)
    for (const issue of parsed.error.issues) out.set(issue.path.join('.'), issue.message);
  return out;
}

function NumberInput({
  field,
  rules,
  problem,
  onChange,
}: {
  field: NumberField;
  rules: IntegrityRules;
  problem?: string;
  onChange: (v: number) => void;
}) {
  const id = useId();
  const help = useId();
  const value = getAt(rules, field.path) as number;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm text-fg">
        {field.label}
      </label>
      <input
        id={id}
        type="number"
        min={field.min}
        max={field.max}
        step={field.step ?? 1}
        aria-invalid={problem ? true : undefined}
        aria-describedby={help}
        className="h-9 w-28 rounded-md border border-border-strong bg-surface px-2 text-base text-fg"
        value={Number.isFinite(value) ? value : ''}
        onChange={(e) => onChange(e.target.value === '' ? Number.NaN : Number(e.target.value))}
      />
      <p
        id={help}
        className={
          problem ? 'text-xs font-semibold text-pill-review-fg' : 'text-xs text-fg-secondary'
        }
      >
        {problem ?? `${field.help ? `${field.help} ` : ''}From ${field.min} to ${field.max}.`}
      </p>
    </div>
  );
}

/**
 * Settings → Exam integrity (spec 4.4, Q7.6): the company's integrity rules. Saving makes a new version;
 * attempts keep the version they started with. L&D Admins and Super Admins.
 */
export function IntegrityPolicyPage() {
  const query = useQuery({
    queryKey: reviewKeys.policy,
    queryFn: ({ signal }) => reviewApi.policy(signal),
  });
  if (query.isPending)
    return (
      <div role="status" aria-label="Loading the exam integrity rules" className="skeleton h-96" />
    );
  if (query.isError) {
    return (
      <Card>
        <StateMessage
          role="alert"
          icon={TriangleAlert}
          title="Could not load the exam integrity rules"
          body={query.error.message}
        />
      </Card>
    );
  }
  return <PolicyEditor view={query.data} />;
}

function PolicyEditor({ view }: { view: IntegrityPolicyView }) {
  const queryClient = useQueryClient();
  const [rules, setRules] = useState<IntegrityRules>(view.rules);
  const [confirmReset, setConfirmReset] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setRules(view.rules), [view]);

  const done = (next: IntegrityPolicyView, message: string) => {
    queryClient.setQueryData(reviewKeys.policy, next);
    setError(null);
    setConfirmReset(false);
    toast.success(message);
  };
  const save = useMutation({
    mutationFn: () => reviewApi.savePolicy(rules),
    onSuccess: (next) =>
      done(
        next,
        `Saved as version ${next.version}. New exams use it; exams already started keep their rules.`,
      ),
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Could not save. Please try again.'),
  });
  const reset = useMutation({
    mutationFn: () => reviewApi.resetPolicy(),
    onSuccess: (next) => done(next, `The defaults are saved as version ${next.version}.`),
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Could not reset. Please try again.'),
  });

  const problems = problemsOf(rules);
  const changed = !sameIntegrityRules(rules, view.rules);
  const set = (path: string, value: unknown) => setRules((r) => setAt(r, path, value));
  const setReviewMin = (v: number) =>
    setRules((r) => setAt(setAt(r, 'verdicts.REVIEW_MIN_SCORE', v), 'verdicts.INVALID_BELOW', v));
  const toggleFatal = (event: (typeof FATAL_CAPABLE_EVENTS)[number], on: boolean) =>
    setRules((r) => {
      const list = on
        ? [...new Set([...r.fatal_events, event])]
        : r.fatal_events.filter((e) => e !== event);
      const next = setAt(r, 'fatal_events', list);
      return event === 'DUPLICATE_SESSION'
        ? setAt(next, 'rules.DUPLICATE_SESSION.fatal', on)
        : next;
    });
  const verdictProblem =
    problems.get('verdicts.CLEAN_MIN_SCORE') ??
    problems.get('verdicts.REVIEW_MIN_SCORE') ??
    problems.get('verdicts.INVALID_BELOW');

  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_20rem]">
      <form
        aria-label="Exam integrity rules"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (problems.size === 0 && changed) save.mutate();
        }}
      >
        <Card className="space-y-2 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold text-fg">Rules in use: version {view.version}</h2>
            {view.isDefault && <Pill tone="brand">Defaults</Pill>}
          </div>
          <p className="text-sm text-fg-secondary">
            Every proctored exam starts with 100 points. Each recorded event takes points away.
            Saving makes a new version: exams that have already started keep the rules they started
            with.
          </p>
          <p className="flex items-start gap-2 rounded-md bg-surface-subtle p-3 text-xs text-fg-secondary">
            <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            {INTEGRITY_DISCLAIMER}
          </p>
        </Card>

        <Card className="space-y-3 p-4">
          <h2 className="text-lg font-semibold text-fg">Results</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <NumberInput
              field={{
                path: 'verdicts.CLEAN_MIN_SCORE',
                label: 'Clean from this score',
                help: 'The result stands.',
                min: 1,
                max: 100,
              }}
              rules={rules}
              onChange={(v) => set('verdicts.CLEAN_MIN_SCORE', v)}
            />
            <NumberInput
              field={{
                path: 'verdicts.REVIEW_MIN_SCORE',
                label: 'Review from this score',
                help: 'Up to the clean score the manager reviews; below it the attempt is voided.',
                min: 0,
                max: 99,
              }}
              rules={rules}
              onChange={setReviewMin}
            />
          </div>
          {verdictProblem && (
            <p role="alert" className="text-sm font-semibold text-pill-review-fg">
              {verdictProblem}
            </p>
          )}
        </Card>

        {GROUPS.map((g) => (
          <Card key={g.key} className="p-4">
            <fieldset className="space-y-3">
              <legend className="text-base font-semibold text-fg">{g.title}</legend>
              <p className="text-sm text-fg-secondary">{g.help}</p>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {g.fields.map((f) => (
                  <NumberInput
                    key={f.path}
                    field={f}
                    rules={rules}
                    problem={problems.get(f.path)}
                    onChange={(v) => set(f.path, v)}
                  />
                ))}
              </div>
              {(FATAL_CAPABLE_EVENTS as readonly string[]).includes(g.key) && (
                <label className="flex items-start gap-2 text-sm text-fg">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={rules.fatal_events.includes(
                      g.key as (typeof FATAL_CAPABLE_EVENTS)[number],
                    )}
                    onChange={(e) =>
                      toggleFatal(g.key as (typeof FATAL_CAPABLE_EVENTS)[number], e.target.checked)
                    }
                  />
                  <span>Voids the attempt at once, whatever the score</span>
                </label>
              )}
            </fieldset>
          </Card>
        ))}

        <Card className="sticky bottom-2 flex flex-wrap items-center gap-3 p-4">
          {error && (
            <p role="alert" className="w-full text-sm font-semibold text-pill-review-fg">
              {error}
            </p>
          )}
          {problems.size > 0 && (
            <p className="w-full text-sm text-pill-review-fg">
              Fix the values marked above to save.
            </p>
          )}
          <Button
            type="submit"
            variant="primary"
            disabled={!changed || problems.size > 0 || save.isPending}
          >
            Save as a new version
          </Button>
          <Button disabled={!changed} onClick={() => setRules(view.rules)}>
            Undo changes
          </Button>
          {confirmReset ? (
            <span className="flex flex-wrap items-center gap-2 text-sm text-fg">
              Reset every rule to the defaults? This saves a new version.
              <Button
                size="sm"
                variant="primary"
                disabled={reset.isPending}
                onClick={() => reset.mutate()}
              >
                Reset
              </Button>
              <Button size="sm" onClick={() => setConfirmReset(false)}>
                Cancel
              </Button>
            </span>
          ) : (
            <Button variant="ghost" disabled={view.isDefault} onClick={() => setConfirmReset(true)}>
              <RotateCcw size={14} aria-hidden="true" /> Reset to defaults
            </Button>
          )}
        </Card>
      </form>

      <div className="space-y-4">
        <CompanyTimeZoneCard />
        <ScormMinTimeCard />
        <Card className="h-fit p-4">
          <h2 className="flex items-center gap-2 pb-3 text-lg font-semibold text-fg">
            <History size={16} aria-hidden="true" /> Versions
          </h2>
          <ol aria-label="Versions" className="space-y-2">
            {view.history.map((h) => (
              <li key={h.id} className="border-b border-border-subtle pb-2 text-sm last:border-0">
                <span className="flex items-center gap-2 font-semibold text-fg">
                  Version {h.version}
                  {h.id === view.id && <Pill tone="dedicated">In use</Pill>}
                </span>
                <span className="block text-xs text-fg-secondary">
                  {dateTime.format(new Date(h.createdAt))} ·{' '}
                  {h.createdBy?.fullName ?? 'Set up by the system'}
                </span>
              </li>
            ))}
          </ol>
        </Card>
      </div>
    </div>
  );
}
