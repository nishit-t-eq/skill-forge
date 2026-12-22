import { describe, expect, it } from 'vitest';
import { saveQuestionSchema } from './tests';
import {
  countWords,
  draftRubricScore,
  gradeInputSchema,
  homeworkConfigSchema,
  normalizeText,
  percentOf,
  rubricTotal,
  saveTextAnswerSchema,
  submissionKindFromMime,
  writtenConfigSchema,
  type WrittenConfig,
} from './written';

const written: WrittenConfig = {
  modelAnswer: 'Ask open questions, then summarise the need.',
  answerSize: 'LONG',
  minWords: 5,
  items: [
    { key: 'a', label: 'Uses open questions', maxPoints: 4, keywords: ['open question', 'Why'] },
    { key: 'b', label: 'Clear writing', maxPoints: 2, keywords: [] },
  ],
};

describe('draftRubricScore', () => {
  it('gives each item its share of keyword and length checks, rounded down to half points', () => {
    const [a, b] = draftRubricScore('I would ask an OPEN   question first and listen.', written);
    // a: keyword "open question" found (spaces and case ignored), "why" missing, length met → 2 of 3 checks
    expect(a).toMatchObject({ itemKey: 'a', draftPoints: 2.5, keywordsFound: ['open question'], keywordsMissing: ['Why'], lengthMet: true });
    // b: no keywords, length met → full points
    expect(b).toMatchObject({ itemKey: 'b', draftPoints: 2, lengthMet: true });
  });

  it('withholds the length check when the answer is too short', () => {
    const [a, b] = draftRubricScore('Why open question', written);
    expect(a!.lengthMet).toBe(false);
    expect(a!.draftPoints).toBe(2.5); // 2 of 3 checks of 4 points = 2.67 → 2.5
    expect(b!.draftPoints).toBe(0);
  });

  it('gives nothing for an empty answer', () => {
    expect(draftRubricScore('   ', written).map((d) => d.draftPoints)).toEqual([0, 0]);
    expect(draftRubricScore('', { ...written, minWords: 0 }).map((d) => d.draftPoints)).toEqual([0, 0]);
  });

  it('with no minimum, any answer meets the length check', () => {
    expect(draftRubricScore('Fine.', { ...written, minWords: 0 })[1]!.draftPoints).toBe(2);
  });
});

describe('text helpers', () => {
  it('normalizes case and spaces and counts words', () => {
    expect(normalizeText('  Hello\n\tWORLD  ')).toBe('hello world');
    expect(countWords(' one two\nthree ')).toBe(3);
    expect(countWords('   ')).toBe(0);
    expect(rubricTotal(written.items)).toBe(6);
    expect(percentOf(4.5, 6)).toBe(75);
    expect(percentOf(1, 0)).toBe(0);
  });
});

describe('schemas', () => {
  it('accepts a written question whose points equal the rubric total', () => {
    const q = { type: 'WRITTEN', prompt: 'Describe a discovery call.', options: [], explanation: null, hint: null, points: 6, difficulty: 'MEDIUM', tags: [], written };
    expect(saveQuestionSchema.safeParse(q).success).toBe(true);
    expect(saveQuestionSchema.safeParse({ ...q, points: 5 }).success).toBe(false);
    expect(saveQuestionSchema.safeParse({ ...q, written: null }).success).toBe(false);
    expect(saveQuestionSchema.safeParse({ ...q, options: [{ id: 'a', text: 'x', isCorrect: true }] }).success).toBe(false);
  });

  it('refuses a rubric on a choice question and keeps the two-option minimum', () => {
    const q = {
      type: 'MCQ_SINGLE',
      prompt: 'Pick one',
      options: [
        { id: 'a', text: 'A', isCorrect: true },
        { id: 'b', text: 'B', isCorrect: false },
      ],
      explanation: null,
      hint: null,
      points: 1,
      difficulty: 'EASY',
      tags: [],
    };
    expect(saveQuestionSchema.safeParse(q).success).toBe(true);
    expect(saveQuestionSchema.safeParse({ ...q, written }).success).toBe(false);
    expect(saveQuestionSchema.safeParse({ ...q, options: q.options.slice(0, 1) }).success).toBe(false);
  });

  it('limits rubrics: unique keys, at most 100 points, at least one item', () => {
    expect(writtenConfigSchema.safeParse({ ...written, items: [] }).success).toBe(false);
    expect(writtenConfigSchema.safeParse({ ...written, items: [written.items[0], written.items[0]] }).success).toBe(false);
    expect(writtenConfigSchema.safeParse({ ...written, items: [{ ...written.items[0]!, maxPoints: 100 }, written.items[1]] }).success).toBe(false);
    expect(homeworkConfigSchema.safeParse({ instructions: 'Write a reflection.', starterAssetIds: [], written }).success).toBe(true);
  });

  it('checks grading input: feedback length and give-back only with void', () => {
    const base = { items: [{ questionKey: 'q', itemKey: 'a', points: 3.5 }], feedback: 'Good structure, add examples.' };
    expect(gradeInputSchema.safeParse(base).success).toBe(true);
    expect(gradeInputSchema.safeParse({ ...base, feedback: 'ok' }).success).toBe(false);
    expect(gradeInputSchema.safeParse({ ...base, giveBack: true, integrity: 'ACCEPT' }).success).toBe(false);
    expect(gradeInputSchema.safeParse({ ...base, giveBack: true, integrity: 'VOID' }).success).toBe(true);
    expect(gradeInputSchema.safeParse({ ...base, items: [{ questionKey: 'q', itemKey: 'a', points: 3.3 }] }).success).toBe(false);
    expect(saveTextAnswerSchema.safeParse({ text: 'x'.repeat(20_001) }).success).toBe(false);
  });

  it('maps hand-in file types', () => {
    expect(submissionKindFromMime('text/csv')).toBe('CSV');
    expect(submissionKindFromMime('video/mp4')).toBeNull();
  });
});
