import {
  DIFFICULTIES,
  QUESTION_TYPE_LABELS,
  QUESTION_TYPES,
  saveQuestionSchema,
  type Difficulty,
  type QuestionItem,
  type QuestionListQuery,
  type QuestionOption,
  type QuestionType,
  type SaveQuestionInput,
} from '@skillforge/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleHelp, Pencil, Plus, Trash2, TriangleAlert, X } from 'lucide-react';
import { useDeferredValue, useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Drawer } from '@/components/ui/Drawer';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { toast } from '@/components/ui/Toast';
import { ApiError } from '@/lib/apiClient';
import { emptyWrittenForm, RubricEditor, writtenError, writtenFormOf, writtenFormTotal, writtenInputOf, type WrittenForm } from '../written/RubricEditor';
import { questionApi, questionKeys } from './questionApi';

const inputClass = 'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const areaClass = 'w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-base text-fg';

const DIFFICULTY_LABELS: Record<Difficulty, string> = { EASY: 'Easy', MEDIUM: 'Medium', HARD: 'Hard' };
const OPTION_IDS = 'abcdefgh'.split('');
const TRUE_FALSE_OPTIONS: QuestionOption[] = [
  { id: 't', text: 'True', isCorrect: true },
  { id: 'f', text: 'False', isCorrect: false },
];

interface Form {
  type: QuestionType;
  prompt: string;
  options: QuestionOption[];
  explanation: string;
  hint: string;
  points: string;
  difficulty: Difficulty;
  tags: string;
  /** Written answers only (ADR-025). */
  written: WrittenForm;
}

const emptyForm = (): Form => ({
  type: 'MCQ_SINGLE',
  prompt: '',
  options: [
    { id: 'a', text: '', isCorrect: true },
    { id: 'b', text: '', isCorrect: false },
  ],
  explanation: '',
  hint: '',
  points: '1',
  difficulty: 'MEDIUM',
  tags: '',
  written: emptyWrittenForm(),
});

const formOf = (q: QuestionItem): Form => ({
  type: q.type,
  prompt: q.prompt,
  options: q.options.map((o) => ({ ...o })),
  explanation: q.explanation ?? '',
  hint: q.hint ?? '',
  points: String(q.points),
  difficulty: q.difficulty,
  tags: q.tags.join(', '),
  written: q.written ? writtenFormOf(q.written) : emptyWrittenForm(),
});

/** Turns the form into the save input. Blank optional text becomes null; tags are split on commas. */
function inputOf(f: Form): SaveQuestionInput {
  const tags = [...new Set(f.tags.split(',').map((t) => t.trim()).filter(Boolean))];
  if (f.type === 'WRITTEN') {
    return {
      type: f.type,
      prompt: f.prompt,
      options: [],
      explanation: null,
      hint: null,
      points: writtenFormTotal(f.written),
      difficulty: f.difficulty,
      tags,
      written: writtenInputOf(f.written),
    };
  }
  return {
    type: f.type,
    prompt: f.prompt,
    options: f.options,
    explanation: f.explanation.trim() || null,
    hint: f.hint.trim() || null,
    points: Number(f.points),
    difficulty: f.difficulty,
    tags: [...new Set(f.tags.split(',').map((t) => t.trim()).filter(Boolean))],
  };
}

const errorText = (err: unknown) => (err instanceof ApiError ? err.message : 'Something went wrong. Please try again.');

/** Questions tab of Content Studio (spec 5.2): the shared bank that quizzes and practice tests draw from. */
export function QuestionBankPage() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [type, setType] = useState<QuestionType | ''>('');
  const [difficulty, setDifficulty] = useState<Difficulty | ''>('');
  const [tag, setTag] = useState('');
  const [editing, setEditing] = useState<{ id: string | null; form: Form } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<QuestionItem | null>(null);
  const ids = { search: useId(), type: useId(), difficulty: useId(), tag: useId() };

  const filters: QuestionListQuery = {
    q: useDeferredValue(search.trim()) || undefined,
    type: type || undefined,
    difficulty: difficulty || undefined,
    tag: useDeferredValue(tag.trim()) || undefined,
  };
  const list = useQuery({ queryKey: questionKeys.list(filters), queryFn: ({ signal }) => questionApi.list(filters, signal) });
  const filtered = !!(filters.q || filters.type || filters.difficulty || filters.tag);

  const save = useMutation({
    mutationFn: ({ id, input }: { id: string | null; input: SaveQuestionInput }) =>
      id ? questionApi.update(id, input) : questionApi.create(input),
    onSuccess: async (_q, { id }) => {
      await queryClient.invalidateQueries({ queryKey: questionKeys.all });
      setEditing(null);
      toast.success(id ? 'Question saved.' : 'Question added.');
    },
    onError: (err) => setError(errorText(err)),
  });

  const remove = useMutation({
    mutationFn: (q: QuestionItem) => questionApi.remove(q.id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: questionKeys.all });
      setConfirmDelete(null);
      toast.success('Question deleted.');
    },
    onError: (err) => {
      setConfirmDelete(null);
      toast.error(errorText(err));
    },
  });

  const open = (q: QuestionItem | null) => {
    setError(null);
    setEditing({ id: q?.id ?? null, form: q ? formOf(q) : emptyForm() });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const parsed = saveQuestionSchema.safeParse(inputOf(editing.form));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path[0];
      setError(
        field === 'prompt'
          ? 'Enter the question text.'
          : field === 'options' && issue?.path.length && issue.path.length > 1
            ? 'Every option needs some text.'
            : field === 'written'
              ? writtenError(issue?.path ?? [], issue?.message)
              : field === 'points'
                ? editing.form.type === 'WRITTEN'
                  ? 'The rubric must be worth between 0.5 and 100 points.'
                  : 'Points must be between 0.5 and 100, in steps of 0.5.'
              : (issue?.message ?? 'Please check the form.'),
      );
      return;
    }
    setError(null);
    save.mutate({ id: editing.id, input: parsed.data });
  };

  return (
    <Card>
      <header className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
        <h2 className="text-lg font-semibold text-fg">Question bank</h2>
        <Button variant="primary" onClick={() => open(null)}>
          <Plus size={16} aria-hidden="true" /> New question
        </Button>
      </header>
      <div className="grid gap-3 border-b border-border-subtle px-4 py-3 sm:grid-cols-4">
        <div className="space-y-1">
          <label htmlFor={ids.search} className="text-sm font-medium text-fg">
            Search
          </label>
          <input id={ids.search} type="search" className={inputClass} value={search} onChange={(e) => setSearch(e.target.value)} maxLength={100} />
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.type} className="text-sm font-medium text-fg">
            Type
          </label>
          <select id={ids.type} className={inputClass} value={type} onChange={(e) => setType(e.target.value as QuestionType | '')}>
            <option value="">All types</option>
            {QUESTION_TYPES.map((t) => (
              <option key={t} value={t}>
                {QUESTION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.difficulty} className="text-sm font-medium text-fg">
            Difficulty
          </label>
          <select id={ids.difficulty} className={inputClass} value={difficulty} onChange={(e) => setDifficulty(e.target.value as Difficulty | '')}>
            <option value="">All levels</option>
            {DIFFICULTIES.map((d) => (
              <option key={d} value={d}>
                {DIFFICULTY_LABELS[d]}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.tag} className="text-sm font-medium text-fg">
            Tag
          </label>
          <input id={ids.tag} className={inputClass} value={tag} onChange={(e) => setTag(e.target.value)} maxLength={40} />
        </div>
      </div>

      {list.isPending ? (
        <div role="status" aria-label="Loading questions" className="space-y-2 p-4">
          <div className="skeleton h-10" />
          <div className="skeleton h-10" />
        </div>
      ) : list.isError ? (
        <StateMessage role="alert" icon={TriangleAlert} title="Could not load questions" body="Please try again in a moment." />
      ) : list.data.length === 0 ? (
        filtered ? (
          <StateMessage icon={CircleHelp} title="No matching questions" body="Try other filters." />
        ) : (
          <StateMessage icon={CircleHelp} title="No questions yet" body="Add questions here, then use them in quizzes, practice tests and Descriptive Exams." />
        )
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-fg-secondary">
              <tr>
                <th className="px-4 py-2 font-medium">Question</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Difficulty</th>
                <th className="px-4 py-2 font-medium">Points</th>
                <th className="px-4 py-2 font-medium">Tags</th>
                <th className="px-4 py-2 font-medium">Used by</th>
                <th className="px-4 py-2 font-medium">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {list.data.map((q) => (
                <tr key={q.id}>
                  <td className="max-w-md px-4 py-2 font-medium text-fg">
                    <span className="line-clamp-2">{q.prompt}</span>
                  </td>
                  <td className="px-4 py-2 text-fg-secondary">{QUESTION_TYPE_LABELS[q.type]}</td>
                  <td className="px-4 py-2 text-fg-secondary">{DIFFICULTY_LABELS[q.difficulty]}</td>
                  <td className="px-4 py-2 text-fg-secondary">{q.points}</td>
                  <td className="px-4 py-2">
                    <div className="flex flex-wrap gap-1">
                      {q.tags.map((t) => (
                        <Pill key={t}>{t}</Pill>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-2 text-fg-secondary">{q.usedBy.length ? q.usedBy.map((u) => u.title).join(', ') : '—'}</td>
                  <td className="whitespace-nowrap px-4 py-2 text-right">
                    <Button size="sm" variant="ghost" aria-label={`Edit question: ${q.prompt.slice(0, 60)}`} onClick={() => open(q)}>
                      <Pencil size={14} aria-hidden="true" />
                    </Button>
                    <Button size="sm" variant="ghost" aria-label={`Delete question: ${q.prompt.slice(0, 60)}`} onClick={() => setConfirmDelete(q)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Drawer
        open={!!editing}
        onClose={() => setEditing(null)}
        title={editing?.id ? 'Edit question' : 'New question'}
        description="Changes reach a course only when that course is published again."
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setEditing(null)}>Cancel</Button>
            <Button variant="primary" type="submit" form="question-form" disabled={save.isPending}>
              Save question
            </Button>
          </div>
        }
      >
        {editing && (
          <QuestionForm
            form={editing.form}
            onChange={(form) => setEditing({ ...editing, form })}
            onSubmit={submit}
            error={error}
          />
        )}
      </Drawer>

      <Drawer
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        title="Delete this question?"
        description={confirmDelete?.prompt.slice(0, 200)}
        footer={
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirmDelete(null)}>Cancel</Button>
            <Button variant="primary" disabled={remove.isPending} onClick={() => confirmDelete && remove.mutate(confirmDelete)}>
              Delete question
            </Button>
          </div>
        }
      >
        {confirmDelete && confirmDelete.usedBy.length > 0 ? (
          <p className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            Used by {confirmDelete.usedBy.map((u) => u.title).join(', ')}. Published versions keep their own copy, but a course
            draft that picks this question cannot be published until you replace it.
          </p>
        ) : (
          <p className="text-sm text-fg-secondary">No course uses this question.</p>
        )}
      </Drawer>
    </Card>
  );
}

function QuestionForm({
  form,
  onChange,
  onSubmit,
  error,
}: {
  form: Form;
  onChange: (f: Form) => void;
  onSubmit: (e: FormEvent) => void;
  error: string | null;
}) {
  const ids = {
    type: useId(),
    prompt: useId(),
    explanation: useId(),
    hint: useId(),
    points: useId(),
    difficulty: useId(),
    tags: useId(),
  };
  const multi = form.type === 'MCQ_MULTI';
  const written = form.type === 'WRITTEN';
  const set = (patch: Partial<Form>) => onChange({ ...form, ...patch });
  const setOption = (id: string, patch: Partial<QuestionOption>) =>
    set({ options: form.options.map((o) => (o.id === id ? { ...o, ...patch } : o)) });
  const markCorrect = (id: string, checked: boolean) =>
    set({ options: form.options.map((o) => (multi ? (o.id === id ? { ...o, isCorrect: checked } : o) : { ...o, isCorrect: o.id === id })) });

  const changeType = (type: QuestionType) => {
    if (type === 'WRITTEN') return set({ type });
    if (form.type === 'WRITTEN') return set({ type, options: type === 'TRUE_FALSE' ? TRUE_FALSE_OPTIONS.map((o) => ({ ...o })) : emptyForm().options });
    if (type === 'TRUE_FALSE') return set({ type, options: TRUE_FALSE_OPTIONS.map((o) => ({ ...o })) });
    let options = form.type === 'TRUE_FALSE' ? emptyForm().options : form.options;
    // Single choice keeps only the first correct mark.
    if (type === 'MCQ_SINGLE') {
      const first = options.findIndex((o) => o.isCorrect);
      options = options.map((o, i) => ({ ...o, isCorrect: i === (first < 0 ? 0 : first) }));
    }
    set({ type, options });
  };

  const addOption = () => {
    const id = OPTION_IDS.find((c) => !form.options.some((o) => o.id === c));
    if (id) set({ options: [...form.options, { id, text: '', isCorrect: false }] });
  };

  const removeOption = (id: string) => {
    const options = form.options.filter((o) => o.id !== id);
    if (!multi && !options.some((o) => o.isCorrect) && options[0]) options[0] = { ...options[0], isCorrect: true };
    set({ options });
  };

  return (
    <div className="space-y-6">
      <form id="question-form" onSubmit={onSubmit} className="space-y-4">
        <div className="space-y-1">
          <label htmlFor={ids.type} className="text-sm font-medium text-fg">
            Type
          </label>
          <select id={ids.type} className={inputClass} value={form.type} onChange={(e) => changeType(e.target.value as QuestionType)}>
            {QUESTION_TYPES.map((t) => (
              <option key={t} value={t}>
                {QUESTION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.prompt} className="text-sm font-medium text-fg">
            Question
          </label>
          <textarea id={ids.prompt} rows={3} className={areaClass} value={form.prompt} onChange={(e) => set({ prompt: e.target.value })} maxLength={10000} />
        </div>
        {written ? (
          <RubricEditor idPrefix="question-rubric" value={form.written} onChange={(w) => set({ written: w })} />
        ) : (
          <>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-fg">
            Options <span className="font-normal text-fg-secondary">({multi ? 'tick every correct option' : 'pick the correct option'})</span>
          </legend>
          {form.options.map((o, i) => (
            <div key={o.id} className="flex items-center gap-2">
              <input
                type={multi ? 'checkbox' : 'radio'}
                name="correct-option"
                aria-label={`Option ${i + 1} is correct`}
                checked={o.isCorrect}
                onChange={(e) => markCorrect(o.id, e.target.checked)}
              />
              <input
                aria-label={`Option ${i + 1} text`}
                className={inputClass}
                value={o.text}
                readOnly={form.type === 'TRUE_FALSE'}
                onChange={(e) => setOption(o.id, { text: e.target.value })}
                maxLength={1000}
              />
              {form.type !== 'TRUE_FALSE' && form.options.length > 2 && (
                <Button size="sm" variant="ghost" aria-label={`Remove option ${i + 1}`} onClick={() => removeOption(o.id)}>
                  <X size={14} aria-hidden="true" />
                </Button>
              )}
            </div>
          ))}
          {form.type !== 'TRUE_FALSE' && form.options.length < OPTION_IDS.length && (
            <Button size="sm" onClick={addOption}>
              <Plus size={14} aria-hidden="true" /> Add option
            </Button>
          )}
        </fieldset>
        <div className="space-y-1">
          <label htmlFor={ids.explanation} className="text-sm font-medium text-fg">
            Explanation (optional)
          </label>
          <textarea id={ids.explanation} rows={2} className={areaClass} value={form.explanation} onChange={(e) => set({ explanation: e.target.value })} maxLength={5000} />
          <p className="text-xs text-fg-secondary">Shown with the correct answer, when the course setting allows it.</p>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.hint} className="text-sm font-medium text-fg">
            Hint (optional)
          </label>
          <textarea id={ids.hint} rows={2} className={areaClass} value={form.hint} onChange={(e) => set({ hint: e.target.value })} maxLength={2000} />
          <p className="text-xs text-fg-secondary">Shown only in practice tests that allow hints.</p>
        </div>
          </>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label htmlFor={ids.points} className="text-sm font-medium text-fg">
              Points
            </label>
            {written ? (
              <>
                <input id={ids.points} readOnly className={inputClass} value={writtenFormTotal(form.written)} aria-describedby={`${ids.points}-help`} />
                <p id={`${ids.points}-help`} className="text-xs text-fg-secondary">
                  The rubric total.
                </p>
              </>
            ) : (
              <input id={ids.points} type="number" min={0.5} max={100} step={0.5} className={inputClass} value={form.points} onChange={(e) => set({ points: e.target.value })} />
            )}
          </div>
          <div className="space-y-1">
            <label htmlFor={ids.difficulty} className="text-sm font-medium text-fg">
              Difficulty
            </label>
            <select id={ids.difficulty} className={inputClass} value={form.difficulty} onChange={(e) => set({ difficulty: e.target.value as Difficulty })}>
              {DIFFICULTIES.map((d) => (
                <option key={d} value={d}>
                  {DIFFICULTY_LABELS[d]}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.tags} className="text-sm font-medium text-fg">
            Tags (separate with commas)
          </label>
          <input id={ids.tags} className={inputClass} value={form.tags} onChange={(e) => set({ tags: e.target.value })} />
        </div>
        {error && (
          <p role="alert" className="rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg">
            {error}
          </p>
        )}
      </form>

      <section aria-label="Preview" className="space-y-2 rounded-md border border-border-subtle bg-surface-subtle p-4">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-secondary">What the employee sees</h3>
        <p className="whitespace-pre-wrap text-base text-fg">{form.prompt.trim() || 'Your question appears here.'}</p>
        {written && (
          <textarea
            disabled
            aria-hidden="true"
            tabIndex={-1}
            rows={form.written.answerSize === 'LONG' ? 6 : 2}
            className={areaClass}
            placeholder={Number(form.written.minWords) > 0 ? `At least ${form.written.minWords} words` : 'Your answer'}
          />
        )}
        <ul className="space-y-1">
          {(written ? [] : form.options).map((o) => (
            <li key={o.id} className="flex items-center gap-2 text-sm text-fg">
              <input type={multi ? 'checkbox' : 'radio'} disabled aria-hidden="true" tabIndex={-1} />
              <span>{o.text.trim() || '…'}</span>
            </li>
          ))}
        </ul>
        {multi && <p className="text-xs text-fg-secondary">Select every correct answer.</p>}
        {form.hint.trim() && <p className="text-xs text-fg-secondary">A hint is available in practice tests.</p>}
      </section>
    </div>
  );
}
