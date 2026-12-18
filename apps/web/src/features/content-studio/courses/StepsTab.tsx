import {
  ASSET_KIND_LABELS,
  GUIDED_FILE_KINDS,
  GUIDED_LIMITS,
  GUIDED_STEP_LABELS,
  type AssetItem,
  type GuidedConfig,
  type GuidedStep,
  type GuidedStepType,
} from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { questionApi, questionKeys } from '../questions/questionApi';
import { newKey } from './CardsTab';

const inputClass =
  'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const areaClass =
  'w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg';
const short = (s: string) => (s.length > 90 ? `${s.slice(0, 89)}…` : s);

const newStep = (type: GuidedStepType): GuidedStep => {
  const key = newKey();
  if (type === 'READING')
    return { key, type, title: '', bodyMd: '', assetId: null, requiredPct: 100 };
  if (type === 'CHECKPOINT')
    return { key, type, title: '', questionIds: [], passPct: GUIDED_LIMITS.defaultPassPct };
  return { key, type, title: '', prompt: '', minChars: GUIDED_LIMITS.defaultMinChars };
};

/**
 * Steps tab of the course editor for Guided Learning (spec Part 3 section 5.1). Learners open the
 * steps one at a time, in this order.
 */
export function StepsTab({
  guided,
  library,
  names,
  onChange,
}: {
  guided: GuidedConfig;
  library: AssetItem[];
  names: Map<string, { name: string; kind: string }>;
  onChange: (guided: GuidedConfig) => void;
}) {
  const steps = guided.steps;
  const bank = useQuery({
    queryKey: questionKeys.list({}),
    queryFn: ({ signal }) => questionApi.list({}, signal),
  });
  const files = library.filter((a) => (GUIDED_FILE_KINDS as readonly string[]).includes(a.kind));
  const full = steps.length >= GUIDED_LIMITS.maxSteps;

  const setSteps = (next: GuidedStep[]) => onChange({ steps: next });
  const setStep = (i: number, step: GuidedStep) =>
    setSteps(steps.map((s, j) => (j === i ? step : s)));
  const move = (i: number, by: number) => {
    const next = [...steps];
    const [s] = next.splice(i, 1);
    next.splice(i + by, 0, s!);
    setSteps(next);
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-fg-secondary">
        {steps.length} of {GUIDED_LIMITS.maxSteps} steps. Each step opens when the one before it is
        done.
      </p>
      {steps.length === 0 ? (
        <p className="text-sm text-fg-secondary">
          No steps yet. Add a reading, a checkpoint or a reflection.
        </p>
      ) : (
        <ol className="space-y-3">
          {steps.map((s, i) => {
            const n = i + 1;
            return (
              <li key={s.key} className="rounded-md border border-border-subtle p-3">
                <fieldset className="space-y-2">
                  <legend className="flex w-full items-center justify-between text-sm font-semibold text-fg">
                    <span>
                      Step {n}: {GUIDED_STEP_LABELS[s.type]}
                    </span>
                    <span className="flex">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Move step ${n} up`}
                        disabled={i === 0}
                        onClick={() => move(i, -1)}
                      >
                        <ArrowUp size={14} aria-hidden="true" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Move step ${n} down`}
                        disabled={i === steps.length - 1}
                        onClick={() => move(i, 1)}
                      >
                        <ArrowDown size={14} aria-hidden="true" />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove step ${n}`}
                        onClick={() => setSteps(steps.filter((_, j) => j !== i))}
                      >
                        <X size={14} aria-hidden="true" />
                      </Button>
                    </span>
                  </legend>
                  <label className="block space-y-1 text-sm text-fg-secondary">
                    Title
                    <input
                      className={inputClass}
                      maxLength={GUIDED_LIMITS.title}
                      value={s.title}
                      onChange={(e) => setStep(i, { ...s, title: e.target.value })}
                    />
                  </label>
                  {s.type === 'READING' && (
                    <ReadingFields
                      step={s}
                      n={n}
                      files={files}
                      names={names}
                      onChange={(st) => setStep(i, st)}
                    />
                  )}
                  {s.type === 'CHECKPOINT' && (
                    <CheckpointFields
                      step={s}
                      bank={bank.data ?? []}
                      loading={bank.isPending}
                      onChange={(st) => setStep(i, st)}
                    />
                  )}
                  {s.type === 'REFLECTION' && (
                    <div className="grid gap-2 md:grid-cols-[1fr_auto]">
                      <label className="space-y-1 text-sm text-fg-secondary">
                        Prompt
                        <textarea
                          rows={2}
                          className={areaClass}
                          maxLength={GUIDED_LIMITS.prompt}
                          value={s.prompt}
                          onChange={(e) => setStep(i, { ...s, prompt: e.target.value })}
                        />
                      </label>
                      <label className="space-y-1 text-sm text-fg-secondary">
                        Minimum characters
                        <input
                          type="number"
                          min={1}
                          max={GUIDED_LIMITS.maxMinChars}
                          className={`${inputClass} max-w-32`}
                          value={s.minChars}
                          onChange={(e) => setStep(i, { ...s, minChars: Number(e.target.value) })}
                        />
                      </label>
                    </div>
                  )}
                </fieldset>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex flex-wrap gap-2">
        {(['READING', 'CHECKPOINT', 'REFLECTION'] as const).map((t) => (
          <Button key={t} disabled={full} onClick={() => setSteps([...steps, newStep(t)])}>
            <Plus size={16} aria-hidden="true" />{' '}
            {t === 'READING'
              ? 'Add reading'
              : t === 'CHECKPOINT'
                ? 'Add checkpoint'
                : 'Add reflection'}
          </Button>
        ))}
      </div>
    </div>
  );
}

type Reading = Extract<GuidedStep, { type: 'READING' }>;
type Checkpoint = Extract<GuidedStep, { type: 'CHECKPOINT' }>;

function ReadingFields({
  step,
  n,
  files,
  names,
  onChange,
}: {
  step: Reading;
  n: number;
  files: AssetItem[];
  names: Map<string, { name: string; kind: string }>;
  onChange: (s: Reading) => void;
}) {
  const usesFile = step.assetId != null || step.bodyMd == null;
  return (
    <div className="space-y-2">
      <div
        role="radiogroup"
        aria-label={`Step ${n} content`}
        className="flex gap-4 text-sm text-fg"
      >
        <label className="flex items-center gap-1">
          <input
            type="radio"
            checked={!usesFile}
            onChange={() => onChange({ ...step, bodyMd: '', assetId: null })}
          />{' '}
          Write text
        </label>
        <label className="flex items-center gap-1">
          <input
            type="radio"
            checked={usesFile}
            onChange={() => onChange({ ...step, bodyMd: null, assetId: null })}
          />{' '}
          Use a file
        </label>
      </div>
      {usesFile ? (
        <div className="grid gap-2 md:grid-cols-[1fr_auto]">
          <label className="space-y-1 text-sm text-fg-secondary">
            File
            <select
              className={inputClass}
              value={step.assetId ?? ''}
              onChange={(e) => onChange({ ...step, assetId: e.target.value || null })}
            >
              <option value="">Choose a file</option>
              {step.assetId && !files.some((a) => a.id === step.assetId) && (
                <option value={step.assetId}>
                  {names.get(step.assetId)?.name ?? 'File no longer in the library'}
                </option>
              )}
              {files.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({ASSET_KIND_LABELS[a.kind]})
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm text-fg-secondary">
            Required %
            <input
              type="number"
              min={0}
              max={100}
              className={`${inputClass} max-w-24`}
              value={step.requiredPct}
              onChange={(e) => onChange({ ...step, requiredPct: Number(e.target.value) })}
            />
          </label>
        </div>
      ) : (
        <label className="block space-y-1 text-sm text-fg-secondary">
          Text (Markdown)
          <textarea
            rows={6}
            className={areaClass}
            maxLength={GUIDED_LIMITS.body}
            value={step.bodyMd ?? ''}
            onChange={(e) => onChange({ ...step, bodyMd: e.target.value })}
          />
        </label>
      )}
    </div>
  );
}

function CheckpointFields({
  step,
  bank,
  loading,
  onChange,
}: {
  step: Checkpoint;
  bank: { id: string; prompt: string }[];
  loading: boolean;
  onChange: (s: Checkpoint) => void;
}) {
  const [adding, setAdding] = useState('');
  const prompt = (id: string) => bank.find((q) => q.id === id)?.prompt;
  const available = bank.filter((q) => !step.questionIds.includes(q.id));
  const full = step.questionIds.length >= GUIDED_LIMITS.maxQuestions;
  return (
    <div className="space-y-2">
      <label className="block space-y-1 text-sm text-fg-secondary">
        Pass mark (%)
        <input
          type="number"
          min={0}
          max={100}
          className={`${inputClass} max-w-24`}
          value={step.passPct}
          onChange={(e) => onChange({ ...step, passPct: Number(e.target.value) })}
        />
      </label>
      {step.questionIds.length === 0 ? (
        <p className="text-sm text-fg-secondary">No questions yet.</p>
      ) : (
        <ol className="list-decimal space-y-1 pl-5 text-sm text-fg">
          {step.questionIds.map((id) => (
            <li key={id}>
              <span className="inline-flex items-center gap-1">
                {short(prompt(id) ?? (loading ? 'Loading…' : 'Question deleted from the bank'))}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove question ${short(prompt(id) ?? '')}`}
                  onClick={() =>
                    onChange({ ...step, questionIds: step.questionIds.filter((q) => q !== id) })
                  }
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <div className="flex max-w-xl items-end gap-2">
        <label className="flex-1 space-y-1 text-sm text-fg-secondary">
          Add a question from the bank
          <select
            className={inputClass}
            value={adding}
            disabled={full}
            onChange={(e) => setAdding(e.target.value)}
          >
            <option value="">{loading ? 'Loading questions…' : 'Choose a question'}</option>
            {available.map((q) => (
              <option key={q.id} value={q.id}>
                {short(q.prompt)}
              </option>
            ))}
          </select>
        </label>
        <Button
          disabled={!adding || full}
          onClick={() => {
            onChange({ ...step, questionIds: [...step.questionIds, adding] });
            setAdding('');
          }}
        >
          Add
        </Button>
      </div>
      <p className="text-xs text-fg-secondary">
        1 to {GUIDED_LIMITS.maxQuestions} questions. Learners can retry at once; they see their
        score and which questions were wrong, never the answers.
      </p>
    </div>
  );
}
