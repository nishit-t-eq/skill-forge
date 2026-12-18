import { describe, expect, it } from 'vitest';
import { checkpointTrySchema, gradeCheckpoint, guidedConfigSchema, guidedPercent, stepStatuses } from './guided';
import type { FrozenQuestion } from './tests';

const q = (key: string, correct: string[], points = 1): FrozenQuestion => ({
  key,
  type: correct.length > 1 ? 'MCQ_MULTI' : 'MCQ_SINGLE',
  prompt: 'Question',
  options: ['a', 'b', 'c'].map((id) => ({ id, text: id.toUpperCase(), isCorrect: correct.includes(id) })),
  explanation: null,
  hint: null,
  points,
  difficulty: 'EASY',
  tags: [],
  rule: null,
});

const ids = ['0190a0a0-0000-7000-8000-000000000001', '0190a0a0-0000-7000-8000-000000000002', '0190a0a0-0000-7000-8000-000000000003'] as const;

describe('stepStatuses', () => {
  it('opens only the first step that is not done and locks the rest', () => {
    const keys = ['step-0001', 'step-0002', 'step-0003'];
    expect(stepStatuses(keys, new Set())).toEqual(['OPEN', 'LOCKED', 'LOCKED']);
    expect(stepStatuses(keys, new Set(['step-0001']))).toEqual(['DONE', 'OPEN', 'LOCKED']);
    expect(stepStatuses(keys, new Set(keys))).toEqual(['DONE', 'DONE', 'DONE']);
    // A later step marked done does not open anything before its turn.
    expect(stepStatuses(keys, new Set(['step-0003']))).toEqual(['OPEN', 'LOCKED', 'LOCKED']);
  });

  it('works out the percentage of steps done', () => {
    expect(guidedPercent(1, 3)).toBe(33);
    expect(guidedPercent(3, 3)).toBe(100);
    expect(guidedPercent(0, 0)).toBe(0);
  });
});

describe('gradeCheckpoint', () => {
  const questions = [q(ids[0], ['a']), q(ids[1], ['a', 'b']), q(ids[2], ['c'], 2)];

  it('scores by points, lists the wrong questions and applies the pass mark', () => {
    const g = gradeCheckpoint(questions, { [ids[0]]: ['a'], [ids[1]]: ['a'], [ids[2]]: ['c'] }, 70);
    expect(g).toEqual({ score: 75, passed: true, wrongKeys: [ids[1]] });
    expect(gradeCheckpoint(questions, {}, 70)).toEqual({ score: 0, passed: false, wrongKeys: [...ids] });
    expect(gradeCheckpoint(questions, { [ids[2]]: ['c'] }, 70).passed).toBe(false);
  });

  it('accepts only option ids in the expected format', () => {
    expect(checkpointTrySchema.safeParse({ answers: { [ids[0]]: ['a'] } }).success).toBe(true);
    expect(checkpointTrySchema.safeParse({ answers: { [ids[0]]: ['<b>'] } }).success).toBe(false);
    expect(checkpointTrySchema.safeParse({ answers: { 'not-a-uuid': ['a'] } }).success).toBe(false);
  });
});

describe('guidedConfigSchema', () => {
  const reading = { key: 'step-0001', type: 'READING', title: 'Read this', bodyMd: 'Hello' };

  it('fills defaults for each step type', () => {
    const cfg = guidedConfigSchema.parse({
      steps: [
        reading,
        { key: 'step-0002', type: 'CHECKPOINT', title: 'Check', questionIds: [ids[0]] },
        { key: 'step-0003', type: 'REFLECTION', title: 'Think', prompt: 'What will you change?' },
      ],
    });
    expect(cfg.steps[0]).toMatchObject({ assetId: null, requiredPct: 100 });
    expect(cfg.steps[1]).toMatchObject({ passPct: 70 });
    expect(cfg.steps[2]).toMatchObject({ minChars: 120 });
  });

  it('rejects repeated keys, text with a file, repeated questions and too many steps', () => {
    expect(guidedConfigSchema.safeParse({ steps: [reading, reading] }).success).toBe(false);
    expect(
      guidedConfigSchema.safeParse({ steps: [{ ...reading, assetId: ids[0] }] }).success,
    ).toBe(false);
    expect(
      guidedConfigSchema.safeParse({ steps: [{ key: 'step-0002', type: 'CHECKPOINT', title: 'C', questionIds: [ids[0], ids[0]] }] }).success,
    ).toBe(false);
    const many = Array.from({ length: 31 }, (_, i) => ({ ...reading, key: `step-${String(i).padStart(4, '0')}` }));
    expect(guidedConfigSchema.safeParse({ steps: many }).success).toBe(false);
    expect(guidedConfigSchema.safeParse({ steps: [{ ...reading, type: 'VIDEO' }] }).success).toBe(false);
  });

  it('drops frozen questions sent with a draft', () => {
    const cfg = guidedConfigSchema.parse({
      steps: [{ key: 'step-0002', type: 'CHECKPOINT', title: 'C', questionIds: [ids[0]], questions: [{ isCorrect: true }] }],
    });
    expect(cfg.steps[0]).not.toHaveProperty('questions');
  });
});
