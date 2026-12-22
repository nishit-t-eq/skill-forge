import type { AttemptAnswers, AttemptDraw, FrozenQuestion, FrozenTest, RevealRule } from './tests';

/**
 * The test engine (spec 5.5, ADR-013): pure functions shared by the server and the unit tests.
 * Nothing here reads the clock or `Math.random`, so the same seed always gives the same attempt.
 */

/** mulberry32: a small, fast seeded random number generator. Returns numbers in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Turns a stored seed (hex text, at least 8 characters) into a number for `mulberry32`. */
export function seedNumber(seed: string): number {
  if (!/^[0-9a-f]{8,}$/i.test(seed)) throw new Error('A seed is hex text of at least 8 characters.');
  return Number.parseInt(seed.slice(0, 8), 16);
}

/** Fisher–Yates shuffle into a new array. */
export function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Chooses the questions and the option order for one attempt.
 * - Fixed list: every question, in the chosen order unless shuffling is on.
 * - Pool: each rule draws its count at random from its own questions; the rules' picks follow each
 *   other in rule order unless shuffling is on.
 * True or false options always stay in their order.
 */
export function drawAttempt(test: FrozenTest, seed: string): AttemptDraw {
  const rand = mulberry32(seedNumber(seed));
  let picked: FrozenQuestion[];
  if (test.selection.mode === 'POOL') {
    picked = test.selection.rules.flatMap((rule, i) => {
      const own = test.questions.filter((q) => q.rule === i);
      if (own.length < rule.count) throw new Error(`Rule ${i + 1} has ${own.length} questions for a draw of ${rule.count}.`);
      // Keep the frozen order within a rule's picks, so turning shuffling off gives a stable order.
      const chosen = new Set(shuffled(own, rand).slice(0, rule.count).map((q) => q.key));
      return own.filter((q) => chosen.has(q.key));
    });
  } else {
    picked = [...test.questions];
  }
  if (test.shuffle) picked = shuffled(picked, rand);
  const optionOrder: Record<string, string[]> = {};
  for (const q of picked) {
    const ids = q.options.map((o) => o.id);
    optionOrder[q.key] = test.shuffle && q.type !== 'TRUE_FALSE' ? shuffled(ids, rand) : ids;
  }
  return { questionKeys: picked.map((q) => q.key), optionOrder };
}

export interface QuestionGrade {
  key: string;
  correct: boolean;
  pointsEarned: number;
  points: number;
}

export interface AttemptGrade {
  pointsEarned: number;
  pointsPossible: number;
  /** Percent, rounded to 2 decimals. */
  score: number;
  questions: QuestionGrade[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** True only when exactly the correct options were chosen (no partial credit). */
export function isCorrect(q: FrozenQuestion, chosen: readonly string[] | string | undefined): boolean {
  if (!chosen || typeof chosen === 'string' || chosen.length === 0) return false;
  const correct = new Set(q.options.filter((o) => o.isCorrect).map((o) => o.id));
  const picked = new Set(chosen);
  if (picked.size !== chosen.length || picked.size !== correct.size) return false;
  return [...picked].every((id) => correct.has(id));
}

/** Grades the drawn questions of an attempt. Questions that were not drawn do not count. */
export function gradeAttempt(test: FrozenTest, draw: AttemptDraw, answers: AttemptAnswers): AttemptGrade {
  const byKey = new Map(test.questions.map((q) => [q.key, q]));
  const questions = draw.questionKeys.map((key): QuestionGrade => {
    const q = byKey.get(key);
    if (!q) throw new Error(`Question ${key} is not in this version.`);
    const correct = isCorrect(q, answers[key]);
    return { key, correct, pointsEarned: correct ? q.points : 0, points: q.points };
  });
  const pointsPossible = round2(questions.reduce((s, q) => s + q.points, 0));
  const pointsEarned = round2(questions.reduce((s, q) => s + q.pointsEarned, 0));
  const score = pointsPossible > 0 ? round2((pointsEarned / pointsPossible) * 100) : 0;
  return { pointsEarned, pointsPossible, score, questions };
}

/** A missing pass mark means any finished attempt passes (Practice Test default, spec 5.3). */
export const isPassingScore = (score: number, passingScore: number | null) => score >= (passingScore ?? 0);

/**
 * Whether correct answers and explanations may be shown after an attempt (spec 5.5 point 6).
 * `allowedAttempts` null means unlimited, so "last attempt" never comes.
 */
export function mayReveal(rule: RevealRule, s: { passed: boolean; attemptsUsed: number; allowedAttempts: number | null }): boolean {
  if (rule === 'NEVER') return false;
  if (rule === 'AFTER_EACH_ATTEMPT') return true;
  return s.passed || (s.allowedAttempts != null && s.attemptsUsed >= s.allowedAttempts);
}
