import { describe, expect, it } from 'vitest';
import { courseConfigSchema, saveQuestionSchema, setAttemptLimitSchema, testSelectionSchema } from './index';

const question = (over: Record<string, unknown> = {}) => ({
  type: 'MCQ_SINGLE',
  prompt: 'Which link is safe to open?',
  options: [
    { id: 'a', text: 'The one in the email from an unknown sender', isCorrect: false },
    { id: 'b', text: 'The one you typed yourself', isCorrect: true },
  ],
  explanation: null,
  hint: null,
  points: 1,
  difficulty: 'EASY',
  tags: ['phishing'],
  ...over,
});

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues.map((i) => i.message) ?? [];

describe('question rules', () => {
  it('accepts a single choice question with one correct option', () => {
    expect(saveQuestionSchema.safeParse(question()).success).toBe(true);
  });

  it('needs exactly one correct option for single choice and true or false', () => {
    const two = question({ options: [{ id: 'a', text: 'A', isCorrect: true }, { id: 'b', text: 'B', isCorrect: true }] });
    expect(messages(saveQuestionSchema.safeParse(two))).toContain('Mark exactly one option as correct.');
    const tf = question({ type: 'TRUE_FALSE', options: [{ id: 't', text: 'True', isCorrect: true }, { id: 'f', text: 'False', isCorrect: false }, { id: 'x', text: 'Maybe', isCorrect: false }] });
    expect(messages(saveQuestionSchema.safeParse(tf))).toContain('A true or false question has exactly two options.');
  });

  it('needs at least one correct option for multiple choice, and distinct option ids', () => {
    const none = question({ type: 'MCQ_MULTI', options: [{ id: 'a', text: 'A', isCorrect: false }, { id: 'b', text: 'B', isCorrect: false }] });
    expect(messages(saveQuestionSchema.safeParse(none))).toContain('Mark at least one option as correct.');
    const dup = question({ options: [{ id: 'a', text: 'A', isCorrect: true }, { id: 'a', text: 'B', isCorrect: false }] });
    expect(messages(saveQuestionSchema.safeParse(dup))).toContain('Each option needs its own id.');
  });

  it('allows points in half steps only', () => {
    expect(saveQuestionSchema.safeParse(question({ points: 2.5 })).success).toBe(true);
    expect(saveQuestionSchema.safeParse(question({ points: 2.25 })).success).toBe(false);
  });
});

describe('test selection and limits', () => {
  it('refuses the same question twice in a fixed list', () => {
    const id = '01900000-0000-7000-8000-000000000001';
    expect(testSelectionSchema.safeParse({ mode: 'FIXED', questionIds: [id, id] }).success).toBe(false);
  });

  it('treats a missing test as not set up yet', () => {
    expect(courseConfigSchema.parse({ contentItems: [] }).test).toBeNull();
  });

  it('requires a reason when changing allowed attempts', () => {
    expect(setAttemptLimitSchema.safeParse({ allowedAttempts: 4, reason: 'ok' }).success).toBe(false);
    expect(setAttemptLimitSchema.safeParse({ allowedAttempts: null, reason: 'Retake after training' }).success).toBe(true);
  });
});
