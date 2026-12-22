import {
  DIFFICULTIES,
  QUESTION_TYPE_LABELS,
  REVEAL_RULE_LABELS,
  REVEAL_RULES,
  type AuthorableModuleType,
  type Difficulty,
  type PoolRule,
  type QuestionItem,
  type RevealRule,
  type TestConfig,
} from '@skillforge/shared';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, CircleHelp, Plus, TriangleAlert, X } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import { StateMessage } from '@/components/ui/StateMessage';
import { questionApi, questionKeys } from '../questions/questionApi';

const inputClass =
  'h-9 w-full rounded-md border border-border-strong bg-surface px-3 text-base text-fg';
const DIFFICULTY_LABELS: Record<Difficulty, string> = {
  EASY: 'Easy',
  MEDIUM: 'Medium',
  HARD: 'Hard',
};
const short = (s: string) => (s.length > 90 ? `${s.slice(0, 89)}…` : s);

export const defaultTest = (moduleType: AuthorableModuleType): TestConfig => ({
  selection: { mode: 'FIXED', questionIds: [] },
  shuffle: true,
  revealRule:
    moduleType === 'DESCRIPTIVE_EXAM'
      ? 'NEVER'
      : moduleType === 'PRACTICE_TEST'
        ? 'AFTER_EACH_ATTEMPT'
        : 'AFTER_PASS_OR_LAST',
  hintsAllowed: moduleType === 'PRACTICE_TEST',
});

const matches = (q: QuestionItem, r: PoolRule) => {
  if (r.difficulty && q.difficulty !== r.difficulty) return false;
  if (r.tags.length === 0) return true;
  const have = new Set(q.tags.map((t) => t.toLowerCase()));
  return r.tags.some((t) => have.has(t.toLowerCase()));
};

/** How many bank questions each rule gets. A question matching several rules counts for the first, as at publish. */
export function poolCounts(rules: PoolRule[], bank: QuestionItem[]): number[] {
  const counts = rules.map(() => 0);
  for (const q of bank) {
    const i = rules.findIndex((r) => matches(q, r));
    if (i >= 0) counts[i] = (counts[i] ?? 0) + 1;
  }
  return counts;
}

/** Test tab of the course editor (spec 5.2, 5.3): which questions, and how the test behaves. */
export function TestTab({
  moduleType,
  test,
  onChange,
}: {
  moduleType: AuthorableModuleType;
  test: TestConfig | null;
  onChange: (t: TestConfig | null) => void;
}) {
  const ids = { mode: useId(), add: useId(), reveal: useId() };
  const [adding, setAdding] = useState('');
  const bank = useQuery({
    queryKey: questionKeys.list({}),
    queryFn: ({ signal }) => questionApi.list({}, signal),
  });
  const practice = moduleType === 'PRACTICE_TEST';
  // A Descriptive Exam uses written answer questions only; other tests use choice questions (ADR-025).
  const written = moduleType === 'DESCRIPTIVE_EXAM';
  const usable = (bank.data ?? []).filter((q) => (q.type === 'WRITTEN') === written);

  if (!test) {
    return (
      <StateMessage
        icon={CircleHelp}
        title="No test yet"
        body={
          written
            ? 'A Descriptive Exam needs written answer questions before it can be published.'
            : practice
            ? 'A practice test needs questions before it can be published.'
            : 'Add a test to make employees pass it after the content.'
        }
        action={
          <Button variant="primary" onClick={() => onChange(defaultTest(moduleType))}>
            <Plus size={16} aria-hidden="true" /> Add a test
          </Button>
        }
      />
    );
  }

  const set = (patch: Partial<TestConfig>) => onChange({ ...test, ...patch });
  const byId = new Map((bank.data ?? []).map((q) => [q.id, q]));
  const sel = test.selection;

  const fixedList = () => {
    if (sel.mode !== 'FIXED') return null;
    const move = (i: number, d: number) => {
      const next = [...sel.questionIds];
      [next[i], next[i + d]] = [next[i + d]!, next[i]!];
      set({ selection: { mode: 'FIXED', questionIds: next } });
    };
    const available = usable.filter((q) => !sel.questionIds.includes(q.id));
    return (
      <div className="space-y-3">
        {sel.questionIds.length === 0 ? (
          <p className="text-sm text-fg-secondary">No questions chosen yet.</p>
        ) : (
          <ol className="divide-y divide-border-subtle rounded-md border border-border-subtle">
            {sel.questionIds.map((id, i) => {
              const q = byId.get(id);
              return (
                <li key={id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="w-6 text-fg-secondary">{i + 1}.</span>
                  <span className="flex-1 text-fg">
                    {q ? (
                      short(q.prompt)
                    ) : bank.isPending ? (
                      'Loading…'
                    ) : (
                      <Pill tone="review">Deleted from the question bank</Pill>
                    )}
                  </span>
                  {q && (
                    <span className="text-xs text-fg-secondary">
                      {QUESTION_TYPE_LABELS[q.type]}, {q.points} pt
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Move question ${i + 1} up`}
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  >
                    <ArrowUp size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Move question ${i + 1} down`}
                    disabled={i === sel.questionIds.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove question ${i + 1}`}
                    onClick={() =>
                      set({
                        selection: {
                          mode: 'FIXED',
                          questionIds: sel.questionIds.filter((x) => x !== id),
                        },
                      })
                    }
                  >
                    <X size={14} aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
          </ol>
        )}
        <div className="flex items-end gap-2">
          <div className="flex-1 space-y-1">
            <label htmlFor={ids.add} className="text-sm font-medium text-fg">
              Add a question
            </label>
            <select
              id={ids.add}
              className={inputClass}
              value={adding}
              onChange={(e) => setAdding(e.target.value)}
            >
              <option value="">
                {available.length ? 'Choose a question' : 'No more questions in the bank'}
              </option>
              {available.map((q) => (
                <option key={q.id} value={q.id}>
                  {short(q.prompt)}
                </option>
              ))}
            </select>
          </div>
          <Button
            disabled={!adding}
            onClick={() => {
              set({ selection: { mode: 'FIXED', questionIds: [...sel.questionIds, adding] } });
              setAdding('');
            }}
          >
            Add
          </Button>
        </div>
      </div>
    );
  };

  const poolRules = () => {
    if (sel.mode !== 'POOL') return null;
    const counts = poolCounts(sel.rules, usable);
    const setRules = (rules: PoolRule[]) => set({ selection: { mode: 'POOL', rules } });
    return (
      <div className="space-y-3">
        <p className="text-sm text-fg-secondary">
          Each attempt draws its questions at random from these rules. A question that fits several
          rules counts for the first one.
        </p>
        {sel.rules.map((r, i) => (
          <RuleRow
            key={i}
            index={i}
            rule={r}
            matching={bank.isPending ? null : (counts[i] ?? 0)}
            canRemove={sel.rules.length > 1}
            onChange={(rule) => setRules(sel.rules.map((x, j) => (j === i ? rule : x)))}
            onRemove={() => setRules(sel.rules.filter((_, j) => j !== i))}
          />
        ))}
        {sel.rules.length < 20 && (
          <Button
            size="sm"
            onClick={() => setRules([...sel.rules, { count: 1, tags: [], difficulty: null }])}
          >
            <Plus size={14} aria-hidden="true" /> Add rule
          </Button>
        )}
      </div>
    );
  };

  return (
    <div className="grid max-w-3xl gap-6">
      {bank.isError && (
        <p
          role="alert"
          className="flex items-center gap-2 rounded-md bg-pill-review-bg p-3 text-sm text-pill-review-fg"
        >
          <TriangleAlert size={16} aria-hidden="true" /> Could not load the question bank. Please
          try again in a moment.
        </p>
      )}
      {bank.data && usable.length === 0 && (
        <p className="text-sm text-fg-secondary">
          {written ? 'The question bank has no written answer questions.' : 'The question bank is empty.'}{' '}
          <Link to="../../questions" relative="path" className="text-brand hover:underline">
            Add questions
          </Link>{' '}
          first.
        </p>
      )}
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-fg">Questions</legend>
        <div className="flex gap-4 text-sm text-fg">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={ids.mode}
              checked={sel.mode === 'FIXED'}
              onChange={() => set({ selection: { mode: 'FIXED', questionIds: [] } })}
            />
            Fixed list
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={ids.mode}
              checked={sel.mode === 'POOL'}
              onChange={() =>
                set({
                  selection: { mode: 'POOL', rules: [{ count: 5, tags: [], difficulty: null }] },
                })
              }
            />
            Pool draws
          </label>
        </div>
      </fieldset>
      {fixedList()}
      {poolRules()}

      <div className="space-y-3 border-t border-border-subtle pt-4">
        <label className="flex items-center gap-2 text-sm text-fg">
          <input
            type="checkbox"
            checked={test.shuffle}
            onChange={(e) => set({ shuffle: e.target.checked })}
          />
          Shuffle questions and options for each attempt
        </label>
        {practice && (
          <label className="flex items-center gap-2 text-sm text-fg">
            <input
              type="checkbox"
              checked={test.hintsAllowed}
              onChange={(e) => set({ hintsAllowed: e.target.checked })}
            />
            Allow hints
          </label>
        )}
        {written ? (
          <p className="text-sm text-fg-secondary">
            Model answers and keywords are shown to graders only. Employees see their points per rubric item and the
            feedback once their work has been graded.
          </p>
        ) : (
        <div className="max-w-sm space-y-1">
          <label htmlFor={ids.reveal} className="text-sm font-medium text-fg">
            Show correct answers and explanations
          </label>
          <select
            id={ids.reveal}
            className={inputClass}
            value={test.revealRule}
            onChange={(e) => set({ revealRule: e.target.value as RevealRule })}
          >
            {REVEAL_RULES.map((r) => (
              <option key={r} value={r}>
                {REVEAL_RULE_LABELS[r]}
              </option>
            ))}
          </select>
        </div>
        )}
      </div>
      {!practice && !written && (
        <div>
          <Button onClick={() => onChange(null)}>Remove the test</Button>
        </div>
      )}
    </div>
  );
}

function RuleRow({
  index,
  rule,
  matching,
  canRemove,
  onChange,
  onRemove,
}: {
  index: number;
  rule: PoolRule;
  matching: number | null;
  canRemove: boolean;
  onChange: (r: PoolRule) => void;
  onRemove: () => void;
}) {
  const ids = { count: useId(), tags: useId(), difficulty: useId() };
  // Tags are typed as text, so a trailing comma survives while the next tag is typed.
  const [tagText, setTagText] = useState(rule.tags.join(', '));
  const short = matching != null && matching < rule.count;
  return (
    <div className="grid grid-cols-[6rem_1fr_9rem_auto] items-end gap-2 rounded-md border border-border-subtle p-3">
      <div className="space-y-1">
        <label htmlFor={ids.count} className="text-xs font-medium text-fg">
          Rule {index + 1}: draw
        </label>
        <input
          id={ids.count}
          type="number"
          min={1}
          max={100}
          className={inputClass}
          value={rule.count}
          onChange={(e) =>
            onChange({
              ...rule,
              count: Math.max(1, Math.min(100, Math.trunc(Number(e.target.value)) || 1)),
            })
          }
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={ids.tags} className="text-xs font-medium text-fg">
          With any of these tags (empty for any)
        </label>
        <input
          id={ids.tags}
          className={inputClass}
          value={tagText}
          onChange={(e) => {
            setTagText(e.target.value);
            onChange({
              ...rule,
              tags: [
                ...new Set(
                  e.target.value
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean),
                ),
              ].slice(0, 10),
            });
          }}
        />
      </div>
      <div className="space-y-1">
        <label htmlFor={ids.difficulty} className="text-xs font-medium text-fg">
          Difficulty
        </label>
        <select
          id={ids.difficulty}
          className={inputClass}
          value={rule.difficulty ?? ''}
          onChange={(e) =>
            onChange({ ...rule, difficulty: (e.target.value || null) as Difficulty | null })
          }
        >
          <option value="">Any</option>
          {DIFFICULTIES.map((d) => (
            <option key={d} value={d}>
              {DIFFICULTY_LABELS[d]}
            </option>
          ))}
        </select>
      </div>
      {canRemove ? (
        <Button
          size="sm"
          variant="ghost"
          aria-label={`Remove rule ${index + 1}`}
          onClick={onRemove}
        >
          <X size={14} aria-hidden="true" />
        </Button>
      ) : (
        <span />
      )}
      {matching != null && (
        <p
          className={
            short
              ? 'col-span-4 text-xs text-pill-review-fg'
              : 'col-span-4 text-xs text-fg-secondary'
          }
        >
          {matching} matching question{matching === 1 ? '' : 's'}
          {short && `: add ${rule.count - matching} more to the bank or lower the number.`}
        </p>
      )}
    </div>
  );
}
