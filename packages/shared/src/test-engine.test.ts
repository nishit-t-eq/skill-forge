import { describe, expect, it } from 'vitest';
import {
  drawAttempt,
  gradeAttempt,
  isCorrect,
  isPassingScore,
  mayReveal,
  mulberry32,
  seedNumber,
  shuffled,
  type FrozenQuestion,
  type FrozenTest,
} from './index';

const q = (key: string, over: Partial<FrozenQuestion> = {}): FrozenQuestion => ({
  key,
  type: 'MCQ_SINGLE',
  prompt: `Question ${key}`,
  options: [
    { id: 'a', text: 'A', isCorrect: true },
    { id: 'b', text: 'B', isCorrect: false },
    { id: 'c', text: 'C', isCorrect: false },
    { id: 'd', text: 'D', isCorrect: false },
  ],
  explanation: null,
  hint: null,
  points: 1,
  difficulty: 'EASY',
  tags: [],
  rule: null,
  ...over,
});

const fixed = (questions: FrozenQuestion[], shuffle = false): FrozenTest => ({
  selection: { mode: 'FIXED', questionIds: questions.map((x) => x.key) },
  shuffle,
  revealRule: 'NEVER',
  hintsAllowed: false,
  questions,
});

const SEED = '9f86d081884c7d65';

describe('random numbers and shuffling', () => {
  it('gives the same sequence for the same seed and values in [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(new Set(xs).size).toBe(100);
  });

  it('refuses a seed that is not hex text', () => {
    expect(() => seedNumber('xyz')).toThrow();
    expect(seedNumber('0000000a')).toBe(10);
  });

  it('shuffles into a new array with the same items', () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8];
    const out = shuffled(items, mulberry32(7));
    expect(out).not.toBe(items);
    expect([...out].sort()).toEqual(items);
  });
});

describe('drawAttempt', () => {
  it('keeps a fixed list in order with shuffling off', () => {
    const draw = drawAttempt(fixed([q('1'), q('2'), q('3')]), SEED);
    expect(draw.questionKeys).toEqual(['1', '2', '3']);
    expect(draw.optionOrder['1']).toEqual(['a', 'b', 'c', 'd']);
  });

  it('gives the same draw for the same seed, and different orders across seeds', () => {
    const test = fixed(Array.from({ length: 10 }, (_, i) => q(String(i))), true);
    expect(drawAttempt(test, SEED)).toEqual(drawAttempt(test, SEED));
    const orders = new Set(['00000001', '00000002', '00000003', '00000004'].map((s) => drawAttempt(test, s).questionKeys.join()));
    expect(orders.size).toBeGreaterThan(1);
  });

  it('never shuffles true or false options', () => {
    const tf = q('tf', {
      type: 'TRUE_FALSE',
      options: [
        { id: 't', text: 'True', isCorrect: true },
        { id: 'f', text: 'False', isCorrect: false },
      ],
    });
    for (const seed of ['00000001', '00000002', '00000003', '00000004', '00000005']) {
      expect(drawAttempt(fixed([tf], true), seed).optionOrder.tf).toEqual(['t', 'f']);
    }
  });

  it('draws each pool rule its count from its own questions', () => {
    const questions = [...['p1', 'p2', 'p3', 'p4'].map((k) => q(k, { rule: 0 })), ...['m1', 'm2'].map((k) => q(k, { rule: 1 }))];
    const test: FrozenTest = {
      selection: {
        mode: 'POOL',
        rules: [
          { count: 2, tags: ['phishing'], difficulty: null },
          { count: 1, tags: ['mobile'], difficulty: null },
        ],
      },
      shuffle: false,
      revealRule: 'NEVER',
      hintsAllowed: false,
      questions,
    };
    for (const seed of ['00000001', '00000002', '00000003']) {
      const keys = drawAttempt(test, seed).questionKeys;
      expect(keys).toHaveLength(3);
      expect(keys.slice(0, 2).every((k) => k.startsWith('p'))).toBe(true);
      expect(keys[2]!.startsWith('m')).toBe(true);
      expect(new Set(keys).size).toBe(3);
    }
    const draws = new Set(Array.from({ length: 20 }, (_, i) => drawAttempt(test, (i + 1).toString(16).padStart(8, '0')).questionKeys.join()));
    expect(draws.size).toBeGreaterThan(1);
  });

  it('refuses a pool rule with fewer questions than its count', () => {
    const test: FrozenTest = {
      selection: { mode: 'POOL', rules: [{ count: 3, tags: [], difficulty: null }] },
      shuffle: false,
      revealRule: 'NEVER',
      hintsAllowed: false,
      questions: [q('1', { rule: 0 })],
    };
    expect(() => drawAttempt(test, SEED)).toThrow(/Rule 1/);
  });
});

describe('grading', () => {
  const multi = q('m', {
    type: 'MCQ_MULTI',
    points: 2,
    options: [
      { id: 'a', text: 'A', isCorrect: true },
      { id: 'b', text: 'B', isCorrect: true },
      { id: 'c', text: 'C', isCorrect: false },
    ],
  });

  it('gives multiple choice full points only for exactly the correct options', () => {
    expect(isCorrect(multi, ['a', 'b'])).toBe(true);
    expect(isCorrect(multi, ['b', 'a'])).toBe(true);
    expect(isCorrect(multi, ['a'])).toBe(false);
    expect(isCorrect(multi, ['a', 'b', 'c'])).toBe(false);
    expect(isCorrect(multi, ['a', 'a'])).toBe(false);
    expect(isCorrect(multi, [])).toBe(false);
    expect(isCorrect(multi, undefined)).toBe(false);
  });

  it('scores only the drawn questions and rounds to 2 decimals', () => {
    const test = fixed([q('1'), q('2'), q('3', { points: 0.5 }), multi]);
    const grade = gradeAttempt(test, { questionKeys: ['1', '2', 'm'], optionOrder: {} }, { '1': ['a'], '2': ['b'], m: ['a', 'b'] });
    expect(grade).toMatchObject({ pointsEarned: 3, pointsPossible: 4, score: 75 });
    expect(grade.questions.map((x) => x.correct)).toEqual([true, false, true]);
    const third = gradeAttempt(test, { questionKeys: ['1', '2', '3'], optionOrder: {} }, { '1': ['a'] });
    expect(third.score).toBe(40);
    const oneOfThree = gradeAttempt(fixed([q('1'), q('2'), q('4')]), { questionKeys: ['1', '2', '4'], optionOrder: {} }, { '1': ['a'] });
    expect(oneOfThree.score).toBe(33.33);
  });

  it('refuses a drawn question that the version does not have', () => {
    expect(() => gradeAttempt(fixed([q('1')]), { questionKeys: ['x'], optionOrder: {} }, {})).toThrow();
  });

  it('treats a missing pass mark as zero', () => {
    expect(isPassingScore(0, null)).toBe(true);
    expect(isPassingScore(69.99, 70)).toBe(false);
    expect(isPassingScore(70, 70)).toBe(true);
  });
});

describe('mayReveal', () => {
  const s = (passed: boolean, attemptsUsed: number, allowedAttempts: number | null) => ({ passed, attemptsUsed, allowedAttempts });
  it('applies the three reveal rules', () => {
    expect(mayReveal('NEVER', s(true, 3, 3))).toBe(false);
    expect(mayReveal('AFTER_EACH_ATTEMPT', s(false, 1, 3))).toBe(true);
    expect(mayReveal('AFTER_PASS_OR_LAST', s(false, 1, 3))).toBe(false);
    expect(mayReveal('AFTER_PASS_OR_LAST', s(true, 1, 3))).toBe(true);
    expect(mayReveal('AFTER_PASS_OR_LAST', s(false, 3, 3))).toBe(true);
    expect(mayReveal('AFTER_PASS_OR_LAST', s(false, 9, null))).toBe(false);
  });
});
