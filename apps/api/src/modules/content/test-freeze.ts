import {
  QUESTION_TYPES,
  type Difficulty,
  type FrozenQuestion,
  type FrozenTest,
  type PoolRule,
  type PublishProblem,
  type QuestionOption,
  type QuestionType,
  type TestConfig,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';
import type { CourseSnapshot } from './course-snapshot';

/** A live question from the bank, as freezing needs it. */
export interface BankQuestion {
  id: string;
  type: QuestionType;
  prompt: string;
  options: QuestionOption[];
  explanation: string | null;
  hint: string | null;
  points: number;
  difficulty: Difficulty;
  tags: string[];
}

/** Every live question of a company, oldest first, so a pool freezes in a stable order. */
export async function loadBank(db: Kysely<Database>, tenantId: string): Promise<BankQuestion[]> {
  const rows = await db
    .selectFrom('question_bank_items')
    .select([
      'id',
      'question_type',
      'prompt',
      'options',
      'explanation',
      'hint',
      'points',
      'difficulty',
      'tags',
    ])
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .where('question_type', 'in', [...QUESTION_TYPES])
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    type: r.question_type as QuestionType,
    prompt: r.prompt,
    options: (r.options ?? []) as unknown as QuestionOption[],
    explanation: r.explanation,
    hint: r.hint,
    points: Number(r.points),
    difficulty: (r.difficulty ?? 'MEDIUM') as Difficulty,
    tags: (r.tags ?? []) as string[],
  }));
}

export function matchesRule(q: BankQuestion, rule: PoolRule): boolean {
  if (rule.difficulty && q.difficulty !== rule.difficulty) return false;
  if (rule.tags.length === 0) return true;
  const have = new Set(q.tags.map((t) => t.toLowerCase()));
  return rule.tags.some((t) => have.has(t.toLowerCase()));
}

const frozen = (q: BankQuestion, rule: number | null): FrozenQuestion => ({
  key: q.id,
  type: q.type,
  prompt: q.prompt,
  options: q.options.map((o) => ({ id: o.id, text: o.text, isCorrect: o.isCorrect })),
  explanation: q.explanation,
  hint: q.hint,
  points: q.points,
  difficulty: q.difficulty,
  tags: [...q.tags],
  rule,
});

/**
 * Freezes the questions a test uses (spec 5.2, ADR-013). In pool mode every matching question is
 * frozen and belongs to the first rule it matches. Problems explain why the test cannot be published.
 */
export function freezeTest(
  test: TestConfig,
  bank: BankQuestion[],
): { test: FrozenTest; problems: PublishProblem[] } {
  const settings = {
    selection: test.selection,
    shuffle: test.shuffle,
    revealRule: test.revealRule,
    hintsAllowed: test.hintsAllowed,
  };
  const problems: PublishProblem[] = [];
  const byId = new Map(bank.map((q) => [q.id, q]));

  if (test.selection.mode === 'FIXED') {
    const ids = test.selection.questionIds;
    const questions = ids.flatMap((id) => {
      const q = byId.get(id);
      return q ? [frozen(q, null)] : [];
    });
    const missing = ids.length - questions.length;
    if (ids.length === 0)
      problems.push({ field: 'test', message: 'Add at least one question to the test.' });
    if (missing > 0) {
      problems.push({
        field: 'test',
        message: `${missing} question${missing === 1 ? ' was' : 's were'} deleted from the question bank. Remove or replace ${missing === 1 ? 'it' : 'them'}.`,
      });
    }
    return { test: { ...settings, questions }, problems };
  }

  const rules = test.selection.rules;
  const counts = rules.map(() => 0);
  const questions: FrozenQuestion[] = [];
  for (const q of bank) {
    const rule = rules.findIndex((r) => matchesRule(q, r));
    if (rule < 0) continue;
    counts[rule] = (counts[rule] ?? 0) + 1;
    questions.push(frozen(q, rule));
  }
  rules.forEach((r, i) => {
    const n = counts[i] ?? 0;
    if (n < r.count) {
      problems.push({
        field: 'test',
        message: `Rule ${i + 1} draws ${r.count} question${r.count === 1 ? '' : 's'}, but only ${n} match.`,
      });
    }
  });
  return { test: { ...settings, questions }, problems };
}

/**
 * The snapshot a draft would publish: the test settings with their frozen questions. A draft with
 * no test has no `test` key, so versions published before tests existed keep the same hash.
 */
export function publishSnapshot(
  draft: CourseSnapshot,
  bank: BankQuestion[],
): { snapshot: CourseSnapshot; problems: PublishProblem[] } {
  const { test, ...rest } = draft.config as Record<string, unknown> & { test?: TestConfig | null };
  if (!test) return { snapshot: { ...draft, config: rest }, problems: [] };
  const out = freezeTest(test, bank);
  return { snapshot: { ...draft, config: { ...rest, test: out.test } }, problems: out.problems };
}

/** True when the draft has a test, so the bank must be loaded to freeze it. */
export const hasTest = (config: Record<string, unknown>) => !!config.test;
