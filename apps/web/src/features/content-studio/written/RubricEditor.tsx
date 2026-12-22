import {
  ANSWER_SIZE_LABELS,
  ANSWER_SIZES,
  RUBRIC_MAX_ITEMS,
  rubricTotal,
  type AnswerSize,
  type RubricItem,
} from '@skillforge/shared';
import { Plus, X } from 'lucide-react';
import { useId } from 'react';
import { Button } from '@/components/ui/Button';

const inputClass =
  'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const areaClass =
  'w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg';

/** The editable written part of a question or a Homework (ADR-025). Keywords are typed comma-separated. */
export interface WrittenForm {
  modelAnswer: string;
  answerSize: AnswerSize;
  minWords: string;
  items: { key: string; label: string; maxPoints: string; keywords: string }[];
}

export const emptyWrittenForm = (): WrittenForm => ({
  modelAnswer: '',
  answerSize: 'LONG',
  minWords: '0',
  items: [{ key: 'i1', label: '', maxPoints: '5', keywords: '' }],
});

export const writtenFormOf = (w: {
  modelAnswer: string | null;
  answerSize: AnswerSize;
  minWords: number;
  items: RubricItem[];
}): WrittenForm => ({
  modelAnswer: w.modelAnswer ?? '',
  answerSize: w.answerSize,
  minWords: String(w.minWords),
  items: w.items.map((i) => ({
    key: i.key,
    label: i.label,
    maxPoints: String(i.maxPoints),
    keywords: i.keywords.join(', '),
  })),
});

const splitKeywords = (s: string) => [
  ...new Set(
    s
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
  ),
];

export const writtenInputOf = (f: WrittenForm) => ({
  modelAnswer: f.modelAnswer.trim() || null,
  answerSize: f.answerSize,
  minWords: Number(f.minWords) || 0,
  items: f.items.map((i) => ({
    key: i.key,
    label: i.label,
    maxPoints: Number(i.maxPoints),
    keywords: splitKeywords(i.keywords),
  })),
});

/** Plain words for a problem in the written part of a form; `path` starts at the written config. */
export function writtenError(path: PropertyKey[], message: string | undefined): string {
  const [, part, , field] = path;
  if (part === 'items' && field === 'label') return 'Give every rubric item a name.';
  if (part === 'items' && field === 'maxPoints') return 'Rubric item points must be between 0.5 and 100, in steps of 0.5.';
  if (part === 'items' && field === 'keywords') return 'Keywords can be up to 100 characters each, and at most 20 per item.';
  if (part === 'minWords') return 'The minimum words must be a whole number from 0 to 3000.';
  return message ?? 'Please check the rubric.';
}

export const writtenFormTotal = (f: WrittenForm) =>
  rubricTotal(f.items.map((i) => ({ maxPoints: Number(i.maxPoints) || 0 })));

/**
 * Model answer, answer box, minimum words and the rubric. Keywords and the model answer are for graders:
 * the server suggests draft points from them, and a person decides (Q7.9).
 */
export function RubricEditor({
  value,
  onChange,
  idPrefix,
}: {
  value: WrittenForm;
  onChange: (f: WrittenForm) => void;
  idPrefix: string;
}) {
  const ids = { model: useId(), size: useId(), minWords: useId() };
  const set = (patch: Partial<WrittenForm>) => onChange({ ...value, ...patch });
  const setItem = (key: string, patch: Partial<WrittenForm['items'][number]>) =>
    set({ items: value.items.map((i) => (i.key === key ? { ...i, ...patch } : i)) });
  const addItem = () => {
    let n = value.items.length + 1;
    while (value.items.some((i) => i.key === `i${n}`)) n += 1;
    set({ items: [...value.items, { key: `i${n}`, label: '', maxPoints: '5', keywords: '' }] });
  };
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label htmlFor={ids.model} className="text-sm font-medium text-fg">
          Model answer (optional, for graders only)
        </label>
        <textarea
          id={ids.model}
          rows={4}
          className={areaClass}
          value={value.modelAnswer}
          onChange={(e) => set({ modelAnswer: e.target.value })}
          maxLength={10000}
        />
        <p className="text-xs text-fg-secondary">Never shown to the person answering.</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <label htmlFor={ids.size} className="text-sm font-medium text-fg">
            Answer box
          </label>
          <select
            id={ids.size}
            className={inputClass}
            value={value.answerSize}
            onChange={(e) => set({ answerSize: e.target.value as AnswerSize })}
          >
            {ANSWER_SIZES.map((s) => (
              <option key={s} value={s}>
                {ANSWER_SIZE_LABELS[s]}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.minWords} className="text-sm font-medium text-fg">
            Minimum words
          </label>
          <input
            id={ids.minWords}
            type="number"
            min={0}
            max={3000}
            step={1}
            className={inputClass}
            value={value.minWords}
            onChange={(e) => set({ minWords: e.target.value })}
          />
        </div>
      </div>
      <fieldset className="space-y-3">
        <legend className="text-sm font-medium text-fg">
          Rubric{' '}
          <span className="font-normal text-fg-secondary">
            ({writtenFormTotal(value)} points in total)
          </span>
        </legend>
        <p className="text-xs text-fg-secondary">
          Each item gets draft points from its keywords and the minimum length. The grader always
          decides the final points.
        </p>
        {value.items.map((item, i) => (
          <div key={item.key} className="space-y-2 rounded-md border border-border-subtle p-3">
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <label
                  htmlFor={`${idPrefix}-${item.key}-label`}
                  className="text-xs font-medium text-fg"
                >
                  Item {i + 1}
                </label>
                <input
                  id={`${idPrefix}-${item.key}-label`}
                  className={inputClass}
                  value={item.label}
                  maxLength={200}
                  onChange={(e) => setItem(item.key, { label: e.target.value })}
                />
              </div>
              <div className="w-24 space-y-1">
                <label
                  htmlFor={`${idPrefix}-${item.key}-points`}
                  className="text-xs font-medium text-fg"
                >
                  Points
                </label>
                <input
                  id={`${idPrefix}-${item.key}-points`}
                  type="number"
                  min={0.5}
                  max={100}
                  step={0.5}
                  className={inputClass}
                  value={item.maxPoints}
                  onChange={(e) => setItem(item.key, { maxPoints: e.target.value })}
                />
              </div>
              {value.items.length > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove rubric item ${i + 1}`}
                  onClick={() => set({ items: value.items.filter((x) => x.key !== item.key) })}
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              )}
            </div>
            <div className="space-y-1">
              <label
                htmlFor={`${idPrefix}-${item.key}-keywords`}
                className="text-xs font-medium text-fg"
              >
                Keywords (optional, separate with commas)
              </label>
              <input
                id={`${idPrefix}-${item.key}-keywords`}
                className={inputClass}
                value={item.keywords}
                onChange={(e) => setItem(item.key, { keywords: e.target.value })}
              />
            </div>
          </div>
        ))}
        {value.items.length < RUBRIC_MAX_ITEMS && (
          <Button size="sm" onClick={addItem}>
            <Plus size={14} aria-hidden="true" /> Add rubric item
          </Button>
        )}
      </fieldset>
    </div>
  );
}
