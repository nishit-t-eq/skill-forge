import {
  GUIDED_STEP_LABELS,
  type AssetKind,
  type LearnerEnrollment,
  type LearnerGuidedStep,
  type LearnerStepDetail,
  type StepResult,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Circle, CircleCheck, Lock, TriangleAlert } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { cx } from '@/components/ui/cx';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { AssetViewer } from '@/features/content-studio/viewer/AssetViewer';
import { ApiError } from '@/lib/apiClient';
import { learningApi, learningKeys } from './learningApi';
import { useProgressReporter } from './useProgressReporter';

const MarkdownView = lazy(() =>
  import('@/features/content-studio/viewer/MarkdownView').then((m) => ({
    default: m.MarkdownView,
  })),
);
const errorText = (err: unknown) =>
  err instanceof ApiError ? err.message : 'Something went wrong. Please try again.';

function StepRow({
  step,
  n,
  active,
  onOpen,
}: {
  step: LearnerGuidedStep;
  n: number;
  active: boolean;
  onOpen: () => void;
}) {
  const locked = step.status === 'LOCKED';
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        disabled={locked}
        aria-current={active ? 'step' : undefined}
        aria-describedby={locked ? `locked-${step.key}` : undefined}
        className={cx(
          'flex w-full items-center gap-3 rounded-md px-3 py-2 text-left',
          active
            ? 'bg-brand-soft'
            : locked
              ? 'cursor-not-allowed opacity-70'
              : 'hover:bg-surface-hover',
        )}
      >
        {step.status === 'DONE' ? (
          <CircleCheck size={16} className="text-brand" aria-label="Done" />
        ) : locked ? (
          <Lock size={16} className="text-fg-secondary" aria-label="Locked" />
        ) : (
          <Circle size={16} className="text-brand" aria-label="Open" />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-fg">
            {n}. {step.title}
          </span>
          <span id={`locked-${step.key}`} className="block text-xs text-fg-secondary">
            {locked ? `Finish step ${n - 1} first` : GUIDED_STEP_LABELS[step.type]}
          </span>
        </span>
      </button>
    </li>
  );
}

/** Guided Learning (spec Part 3 section 5.2): the steps in order, one open at a time. */
export function GuidedPlayer({ e }: { e: LearnerEnrollment }) {
  const steps = e.steps ?? [];
  const [chosen, setChosen] = useState<string | null>(null);
  const current = steps.find((s) => s.status === 'OPEN') ?? steps[steps.length - 1];
  const active = steps.find((s) => s.key === chosen && s.status !== 'LOCKED') ?? current;
  return (
    <div className="grid gap-4 lg:grid-cols-[18rem_1fr]">
      <Card className="h-fit p-2">
        <h2 className="px-3 py-2 text-sm font-semibold text-fg">Steps</h2>
        <ol aria-label="Course steps" className="space-y-1">
          {steps.map((s, i) => (
            <StepRow
              key={s.key}
              step={s}
              n={i + 1}
              active={s.key === active?.key}
              onOpen={() => setChosen(s.key)}
            />
          ))}
        </ol>
      </Card>
      <Card className="min-h-72 p-4">
        {active ? <StepView key={active.key} e={e} stepKey={active.key} /> : null}
      </Card>
    </div>
  );
}

function useStepDone(e: LearnerEnrollment, stepKey: string) {
  const queryClient = useQueryClient();
  return (r: Pick<StepResult, 'completed'>) => {
    void queryClient.invalidateQueries({ queryKey: learningKeys.enrollment(e.id) });
    void queryClient.invalidateQueries({ queryKey: learningKeys.step(e.id, stepKey) });
    if (r.completed) {
      toast.success('Course complete. Well done!');
      void queryClient.invalidateQueries({ queryKey: learningKeys.assignments });
    }
  };
}

function StepView({ e, stepKey }: { e: LearnerEnrollment; stepKey: string }) {
  const step = useQuery({
    queryKey: learningKeys.step(e.id, stepKey),
    queryFn: ({ signal }) => learningApi.step(e.id, stepKey, signal),
  });
  if (step.isPending)
    return <div role="status" aria-label="Loading the step" className="skeleton h-48" />;
  if (step.isError)
    return (
      <StateMessage
        role="alert"
        icon={TriangleAlert}
        title="Could not open this step"
        body={step.error.message}
      />
    );
  const s = step.data;
  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-fg">{s.title}</h2>
        {s.status === 'DONE' && <Pill tone="dedicated">Done</Pill>}
      </header>
      {s.type === 'READING' && <ReadingStep e={e} s={s} />}
      {s.type === 'CHECKPOINT' && <CheckpointStep e={e} s={s} />}
      {s.type === 'REFLECTION' && <ReflectionStep e={e} s={s} />}
    </div>
  );
}

function ReadingStep({
  e,
  s,
}: {
  e: LearnerEnrollment;
  s: Extract<LearnerStepDetail, { type: 'READING' }>;
}) {
  const onDone = useStepDone(e, s.key);
  const done = useMutation({
    mutationFn: () => learningApi.stepDone(e.id, s.key),
    onSuccess: onDone,
    onError: (err) => toast.error(errorText(err)),
  });
  if (s.file) return <StepFile e={e} s={s} file={s.file} />;
  return (
    <>
      <Suspense fallback={<div className="skeleton h-32" />}>
        <MarkdownView text={s.bodyMd ?? ''} />
      </Suspense>
      {s.status !== 'DONE' && (
        <Button variant="primary" disabled={done.isPending} onClick={() => done.mutate()}>
          Done reading
        </Button>
      )}
    </>
  );
}

function StepFile({
  e,
  s,
  file,
}: {
  e: LearnerEnrollment;
  s: LearnerStepDetail;
  file: NonNullable<Extract<LearnerStepDetail, { type: 'READING' }>['file']>;
}) {
  const onDone = useStepDone(e, s.key);
  const [percent, setPercent] = useState(file.percent);
  const item = { ...file, role: 'PRIMARY' as const, percent };
  const progress = useProgressReporter(
    e.id,
    item,
    (r) => {
      setPercent(r.item.percent);
      if (s.status !== 'DONE' && r.item.percent >= file.requiredPct)
        onDone({ completed: r.status === 'PASSED' });
    },
    s.key,
  );
  return (
    <>
      <p className="text-sm text-fg-secondary">
        {percent >= file.requiredPct ? 'Done' : `${percent}% of ${file.requiredPct}% needed`}
      </p>
      <AssetViewer
        asset={{ id: file.assetId, name: file.name, kind: file.kind as AssetKind }}
        progress={progress}
      />
    </>
  );
}

function CheckpointStep({
  e,
  s,
}: {
  e: LearnerEnrollment;
  s: Extract<LearnerStepDetail, { type: 'CHECKPOINT' }>;
}) {
  const queryClient = useQueryClient();
  const onDone = useStepDone(e, s.key);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [result, setResult] = useState<StepResult['try'] | null>(null);
  const check = useMutation({
    mutationFn: () => learningApi.checkpoint(e.id, s.key, { answers }),
    onSuccess: (r) => {
      setResult(r.try ?? null);
      if (r.stepDone && s.status !== 'DONE') onDone(r);
    },
    onError: (err) => toast.error(errorText(err)),
  });
  const retry = () => {
    setAnswers({});
    setResult(null);
    void queryClient.invalidateQueries({ queryKey: learningKeys.step(e.id, s.key) });
  };
  const wrong = new Set(result?.wrongKeys ?? []);
  const toggle = (key: string, id: string, multi: boolean) =>
    setAnswers((a) => {
      const now = a[key] ?? [];
      return {
        ...a,
        [key]: multi ? (now.includes(id) ? now.filter((x) => x !== id) : [...now, id]) : [id],
      };
    });

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-secondary">
        Pass mark {s.passPct}%. You can try again as often as you need.
        {s.tries > 0 && ` Tries so far: ${s.tries}, best score ${s.bestScore}%.`}
      </p>
      <ol className="space-y-4">
        {s.questions.map((q, i) => {
          const multi = q.type === 'MCQ_MULTI';
          return (
            <li key={q.key}>
              <fieldset className="space-y-2" disabled={!!result}>
                <legend className="text-base font-medium text-fg">
                  {i + 1}. {q.prompt}
                  {multi && (
                    <span className="ml-2 text-xs text-fg-secondary">Choose all that apply</span>
                  )}
                  {result && wrong.has(q.key) && (
                    <span className="ml-2">
                      <Pill tone="review">Not right</Pill>
                    </span>
                  )}
                </legend>
                {q.options.map((o) => (
                  <label key={o.id} className="flex items-center gap-2 text-sm text-fg">
                    <input
                      type={multi ? 'checkbox' : 'radio'}
                      name={`q-${q.key}`}
                      checked={(answers[q.key] ?? []).includes(o.id)}
                      onChange={() => toggle(q.key, o.id, multi)}
                    />
                    {o.text}
                  </label>
                ))}
              </fieldset>
            </li>
          );
        })}
      </ol>
      {result ? (
        <div role="status" className="space-y-2 rounded-md bg-surface-subtle p-3 text-sm">
          <p className="font-semibold text-fg">
            Score {result.score}%:{' '}
            {result.passed ? 'passed. Well done!' : `not passed yet (${s.passPct}% needed).`}
          </p>
          {!result.passed && (
            <p className="text-fg-secondary">
              The questions marked “Not right” need another look. The options are shuffled again.
            </p>
          )}
          {!result.passed && <Button onClick={retry}>Try again</Button>}
        </div>
      ) : (
        <Button variant="primary" disabled={check.isPending} onClick={() => check.mutate()}>
          Check answers
        </Button>
      )}
    </div>
  );
}

function ReflectionStep({
  e,
  s,
}: {
  e: LearnerEnrollment;
  s: Extract<LearnerStepDetail, { type: 'REFLECTION' }>;
}) {
  const onDone = useStepDone(e, s.key);
  const [text, setText] = useState('');
  const submit = useMutation({
    mutationFn: () => learningApi.reflection(e.id, s.key, text),
    onSuccess: onDone,
    onError: (err) => toast.error(errorText(err)),
  });
  const length = text.trim().length;
  return (
    <div className="space-y-3">
      <p className="whitespace-pre-wrap text-base text-fg">{s.prompt}</p>
      {s.answer != null ? (
        <div className="space-y-1">
          <p className="text-sm font-medium text-fg-secondary">Your answer</p>
          <p className="whitespace-pre-wrap rounded-md bg-surface-subtle p-3 text-base text-fg">
            {s.answer}
          </p>
        </div>
      ) : (
        <>
          <label className="block space-y-1">
            <span className="text-sm font-medium text-fg">Your answer</span>
            <textarea
              rows={6}
              maxLength={s.maxChars}
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg"
              value={text}
              onChange={(ev) => setText(ev.target.value)}
              aria-describedby={`count-${s.key}`}
            />
          </label>
          <p
            id={`count-${s.key}`}
            className={cx('text-sm', length >= s.minChars ? 'text-fg-secondary' : 'text-fg')}
            aria-live="polite"
          >
            {length} characters, at least {s.minChars} needed
          </p>
          <Button
            variant="primary"
            disabled={length < s.minChars || submit.isPending}
            onClick={() => submit.mutate()}
          >
            Submit
          </Button>
        </>
      )}
    </div>
  );
}
