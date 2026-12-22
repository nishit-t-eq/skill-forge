import {
  HOMEWORK_QUESTION_KEY,
  QUESTION_TYPES,
  rubricTotal,
  type HomeworkConfig,
  type WrittenConfig,
  type CertificateConfig,
  type FrozenGuidedStep,
  type GuidedConfig,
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
  written: WrittenConfig | null;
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
      'rubric',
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
    written: r.question_type === 'WRITTEN' && r.rubric ? (r.rubric as WrittenConfig) : null,
  }));
}

/** Which bank questions a course type may use: written answers for a Descriptive Exam, choice questions elsewhere. */
export type QuestionKind = 'CHOICE' | 'WRITTEN';
const fits = (q: BankQuestion, kind: QuestionKind) => (kind === 'WRITTEN') === (q.type === 'WRITTEN');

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
  ...(q.written ? { written: structuredClone(q.written) } : {}),
});

/**
 * Freezes the questions a test uses (spec 5.2, ADR-013). In pool mode every matching question is
 * frozen and belongs to the first rule it matches. Problems explain why the test cannot be published.
 */
export function freezeTest(
  test: TestConfig,
  allBank: BankQuestion[],
  kind: QuestionKind = 'CHOICE',
): { test: FrozenTest; problems: PublishProblem[] } {
  const bank = allBank.filter((q) => fits(q, kind));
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
    const wrongKind = ids.filter((id) => !byId.has(id) && allBank.some((q) => q.id === id)).length;
    const missing = ids.length - questions.length - wrongKind;
    if (ids.length === 0)
      problems.push({ field: 'test', message: 'Add at least one question to the test.' });
    if (wrongKind > 0)
      problems.push({
        field: 'test',
        message:
          kind === 'WRITTEN'
            ? 'A Descriptive Exam uses written answer questions only. Remove the choice questions.'
            : 'Written answer questions can be used in a Descriptive Exam only. Remove them from this test.',
      });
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
 * Freezes the questions of every checkpoint step (ADR-017), in the order the author chose.
 * Problems name the step so the author can find it.
 */
export function freezeGuided(
  guided: GuidedConfig,
  bank: BankQuestion[],
): { guided: { steps: FrozenGuidedStep[] }; problems: PublishProblem[] } {
  const byId = new Map(bank.filter((q) => fits(q, 'CHOICE')).map((q) => [q.id, q]));
  const problems: PublishProblem[] = [];
  const steps = guided.steps.map((step, i): FrozenGuidedStep => {
    if (step.type !== 'CHECKPOINT') return step;
    const questions = step.questionIds.flatMap((id) => {
      const q = byId.get(id);
      return q ? [frozen(q, null)] : [];
    });
    const name = `Step ${i + 1}`;
    if (step.questionIds.length === 0)
      problems.push({ field: 'guided', message: `${name}: add at least one question to the checkpoint.` });
    const missing = step.questionIds.length - questions.length;
    if (missing > 0)
      problems.push({
        field: 'guided',
        message: `${name}: ${missing} question${missing === 1 ? ' was' : 's were'} deleted from the question bank. Remove or replace ${missing === 1 ? 'it' : 'them'}.`,
      });
    return { ...step, questions };
  });
  return { guided: { steps }, problems };
}

/**
 * A Homework freezes as a test with one written question (ADR-025): the instructions are its prompt and
 * the rubric its written part, so attempts, answer saves, limits and grading reuse the test engine.
 */
export function homeworkTest(homework: HomeworkConfig): FrozenTest {
  return {
    selection: { mode: 'FIXED', questionIds: [] },
    shuffle: false,
    revealRule: 'NEVER',
    hintsAllowed: false,
    questions: [
      {
        key: HOMEWORK_QUESTION_KEY,
        type: 'WRITTEN',
        prompt: homework.instructions,
        options: [],
        explanation: null,
        hint: null,
        points: rubricTotal(homework.written.items),
        difficulty: 'MEDIUM',
        tags: [],
        rule: null,
        written: structuredClone(homework.written),
      },
    ],
  };
}

/**
 * The snapshot a draft would publish: the test settings and checkpoints with their frozen questions.
 * Parts that are null or missing (test, flashcards, guided) are left out, so versions published before
 * those parts existed keep the same hash. The certificate setting is kept only when it is on (ADR-018),
 * for the same reason.
 */
export function publishSnapshot(
  draft: CourseSnapshot,
  bank: BankQuestion[],
): { snapshot: CourseSnapshot; problems: PublishProblem[] } {
  const { test, flashcards, guided, certificate, homework, ...rest } = draft.config as Record<string, unknown> & {
    test?: TestConfig | null;
    flashcards?: unknown;
    guided?: GuidedConfig | null;
    certificate?: CertificateConfig | null;
    homework?: HomeworkConfig | null;
  };
  const config: Record<string, unknown> = { ...rest };
  const problems: PublishProblem[] = [];
  if (homework) {
    config.homework = homework;
    config.test = homeworkTest(homework);
  } else if (test) {
    const out = freezeTest(test, bank, draft.moduleType === 'DESCRIPTIVE_EXAM' ? 'WRITTEN' : 'CHOICE');
    config.test = out.test;
    problems.push(...out.problems);
  }
  if (flashcards) config.flashcards = flashcards;
  if (certificate?.enabled) config.certificate = { enabled: true, validMonths: certificate.validMonths ?? null };
  if (guided) {
    const out = freezeGuided(guided, bank);
    config.guided = out.guided;
    problems.push(...out.problems);
  }
  return { snapshot: { ...draft, config }, problems };
}

/** True when the draft uses bank questions (a test or a checkpoint), so the bank must be loaded to freeze it. */
export const needsBank = (config: Record<string, unknown>) =>
  !!config.test ||
  !!(config.guided as GuidedConfig | null | undefined)?.steps?.some((s) => s.type === 'CHECKPOINT');
