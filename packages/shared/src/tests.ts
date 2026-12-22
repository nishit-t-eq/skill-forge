import type { LearnerScormInfo } from './scorm';
import { z } from 'zod';
import type { LearnerFlashcardSummary } from './flashcards';
import type { LearnerGuidedStep } from './guided';
import { writtenConfigSchema, type LearnerGrading, type LearnerHomeworkInfo, type SubmissionFileView, type WrittenConfig, WRITTEN_ANSWER_MAX_CHARS } from './written';

/**
 * Question types. Choice questions (Part 2) are marked by the server; a written answer (Part 4b) is
 * graded by a person with a rubric and is used by Descriptive Exams only.
 */
export const QUESTION_TYPES = ['MCQ_SINGLE', 'MCQ_MULTI', 'TRUE_FALSE', 'WRITTEN'] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
export const CHOICE_QUESTION_TYPES = ['MCQ_SINGLE', 'MCQ_MULTI', 'TRUE_FALSE'] as const satisfies readonly QuestionType[];
export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  MCQ_SINGLE: 'Single choice',
  MCQ_MULTI: 'Multiple choice',
  TRUE_FALSE: 'True or false',
  WRITTEN: 'Written answer',
};
export const isWrittenType = (t: string) => t === 'WRITTEN';

export const DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** When an employee may see correct answers and explanations (spec 5.5 point 6). */
export const REVEAL_RULES = ['NEVER', 'AFTER_EACH_ATTEMPT', 'AFTER_PASS_OR_LAST'] as const;
export type RevealRule = (typeof REVEAL_RULES)[number];
export const REVEAL_RULE_LABELS: Record<RevealRule, string> = {
  NEVER: 'Never',
  AFTER_EACH_ATTEMPT: 'After each attempt',
  AFTER_PASS_OR_LAST: 'After passing or the last attempt',
};

/** Answers saved after the deadline are refused, except within this allowance for network delay. */
export const DEADLINE_GRACE_SECONDS = 5;

const tag = z.string().trim().min(1).max(40);
const optionId = z.string().regex(/^[a-z0-9]{1,12}$/);

export const questionOptionSchema = z.object({
  id: optionId,
  text: z.string().trim().min(1).max(1000),
  isCorrect: z.boolean(),
});
export type QuestionOption = z.infer<typeof questionOptionSchema>;

export const saveQuestionSchema = z
  .object({
    type: z.enum(QUESTION_TYPES),
    prompt: z.string().trim().min(1).max(10000),
    /** Choice questions: 2 to 8 options. A written answer has none. */
    options: z.array(questionOptionSchema).max(8),
    explanation: z.string().trim().max(5000).nullable(),
    hint: z.string().trim().max(2000).nullable(),
    points: z
      .number()
      .min(0.5)
      .max(100)
      .refine((p) => Number.isInteger(p * 2), 'Use steps of 0.5 points'),
    difficulty: z.enum(DIFFICULTIES),
    tags: z.array(tag).max(20),
    /** Written answers only: model answer, box size, minimum words and rubric (ADR-025). */
    written: writtenConfigSchema.nullable().optional(),
  })
  .superRefine((q, ctx) => {
    if (q.type === 'WRITTEN') {
      if (!q.written) ctx.addIssue({ code: 'custom', path: ['written'], message: 'A written answer needs a rubric.' });
      if (q.options.length > 0) ctx.addIssue({ code: 'custom', path: ['options'], message: 'A written answer has no options.' });
      const total = q.written ? q.written.items.reduce((s, i) => s + i.maxPoints, 0) : 0;
      if (q.written && Math.abs(total - q.points) > 0.001) {
        ctx.addIssue({ code: 'custom', path: ['points'], message: 'The points must equal the rubric total.' });
      }
      return;
    }
    if (q.written) ctx.addIssue({ code: 'custom', path: ['written'], message: 'Only a written answer has a rubric.' });
    if (q.options.length < 2) ctx.addIssue({ code: 'custom', path: ['options'], message: 'Add at least two options.' });
    const correct = q.options.filter((o) => o.isCorrect).length;
    if (new Set(q.options.map((o) => o.id)).size !== q.options.length) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Each option needs its own id.' });
    }
    if (q.type === 'TRUE_FALSE' && q.options.length !== 2) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'A true or false question has exactly two options.' });
    }
    if (q.type !== 'MCQ_MULTI' && correct !== 1) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Mark exactly one option as correct.' });
    }
    if (q.type === 'MCQ_MULTI' && correct < 1) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'Mark at least one option as correct.' });
    }
  });
export type SaveQuestionInput = z.infer<typeof saveQuestionSchema>;

export const questionListQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  type: z.enum(QUESTION_TYPES).optional(),
  difficulty: z.enum(DIFFICULTIES).optional(),
  tag: tag.optional(),
});
export type QuestionListQuery = z.infer<typeof questionListQuerySchema>;

/** A pool rule: draw `count` questions with any of `tags` (all questions when empty) and the given difficulty. */
export const poolRuleSchema = z.object({
  count: z.number().int().min(1).max(100),
  tags: z.array(tag).max(10),
  difficulty: z.enum(DIFFICULTIES).nullable(),
});
export type PoolRule = z.infer<typeof poolRuleSchema>;

export const testSelectionSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('FIXED'),
    questionIds: z
      .array(z.string().uuid())
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length, 'A question can be used once.'),
  }),
  z.object({ mode: z.literal('POOL'), rules: z.array(poolRuleSchema).min(1).max(20) }),
]);
export type TestSelection = z.infer<typeof testSelectionSchema>;

/** Test settings of a Quiz or Practice Test draft; frozen with the version (ADR-012). */
export const testConfigSchema = z.object({
  selection: testSelectionSchema,
  shuffle: z.boolean(),
  revealRule: z.enum(REVEAL_RULES),
  hintsAllowed: z.boolean(),
});
export type TestConfig = z.infer<typeof testConfigSchema>;

/** A question as frozen into a published version. Server side only: it holds the answer key. */
export interface FrozenQuestion {
  key: string;
  type: QuestionType;
  prompt: string;
  options: QuestionOption[];
  explanation: string | null;
  hint: string | null;
  points: number;
  difficulty: Difficulty;
  tags: string[];
  /** Index of the pool rule this question belongs to (pool mode only). */
  rule: number | null;
  /** Written answers only (model answer and keywords stay on the server). */
  written?: WrittenConfig;
}

/** What a published version's `config.test` holds. Server side only. */
export interface FrozenTest extends TestConfig {
  questions: FrozenQuestion[];
}

/** The questions and option order chosen for one attempt (stored on `attempts.draw`). */
export interface AttemptDraw {
  questionKeys: string[];
  optionOrder: Record<string, string[]>;
}

/** Per question key: the option ids chosen, or the text of a written answer. */
export type AttemptAnswers = Record<string, string[] | string>;

export const saveAnswerSchema = z.union([
  z.object({ optionIds: z.array(optionId).max(8) }).strict(),
  z.object({ text: z.string().max(WRITTEN_ANSWER_MAX_CHARS, 'The answer is too long.') }).strict(),
]);
export type SaveAnswerInput = z.infer<typeof saveAnswerSchema>;

export const setAttemptLimitSchema = z.object({
  allowedAttempts: z.number().int().min(1).max(100).nullable(),
  reason: z.string().trim().min(5).max(500),
});
export type SetAttemptLimitInput = z.infer<typeof setAttemptLimitSchema>;

// ---------------------------------------------------------------------------
// Author-facing types (content:manage)

export interface QuestionItem extends SaveQuestionInput {
  id: string;
  usedBy: { courseId: string; title: string }[];
  createdBy: { id: string; fullName: string } | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Learner-facing types (ADR-013). They have no answer, explanation or hint fields except where a
// rule allows them, and are built field by field on the server, never by copying frozen questions.

export interface LearnerOption {
  id: string;
  text: string;
}

export interface LearnerQuestion {
  key: string;
  type: QuestionType;
  prompt: string;
  options: LearnerOption[];
  points: number;
  /** Only when the course allows hints. */
  hint?: string;
  /** Written answers: the box size and the fewest words expected. */
  answerSize?: 'SHORT' | 'LONG';
  minWords?: number;
}

export interface LearnerQuestionReview {
  key: string;
  correctOptionIds: string[];
  explanation: string | null;
  earned: number;
}

/**
 * NEEDS_REVIEW is shown as "Under review" and VOIDED as "Voided". Learners see the status only (Q7.5):
 * never the integrity score or the recorded events; score and result stay hidden until a decision.
 */
export type LearnerAttemptStatus = 'IN_PROGRESS' | 'PASSED' | 'FAILED' | 'NEEDS_REVIEW' | 'VOIDED' | 'GRADING';

export interface LearnerAttemptSummary {
  id: string;
  attemptNumber: number;
  status: LearnerAttemptStatus;
  startedAt: string;
  submittedAt: string | null;
  autoSubmitted: boolean;
  score: number | null;
  passed: boolean | null;
  /** A reviewer gave this voided attempt back: it does not count against the limit (Q7.3). */
  givenBack: boolean;
  /** "Returned" when a Homework was returned for changes (Q7.13). */
  resultNote: string | null;
}

export interface LearnerAttempt extends LearnerAttemptSummary {
  /** Proctored exam (ADR-024): the page runs in proctored mode and sends the tab's session id. */
  proctored: boolean;
  deadlineAt: string | null;
  serverNow: string;
  questions: LearnerQuestion[];
  answers: AttemptAnswers;
  result: { pointsEarned: number; pointsPossible: number } | null;
  /** Only when the reveal rule allows it. */
  review: LearnerQuestionReview[] | null;
  attemptsUsed: number;
  allowedAttempts: number | null;
  /** Homework hand-in files (Part 4b). */
  files: SubmissionFileView[];
  /** Written work, once a person finalized the grade: points per rubric item and feedback. */
  grading: LearnerGrading | null;
}

export interface LearnerContentItem {
  assetId: string;
  name: string;
  kind: string;
  role: 'PRIMARY' | 'SUPPLEMENTAL';
  requiredPct: number;
  percent: number;
  pageCount: number | null;
  durationSeconds: number | null;
}

export interface LearnerTestInfo {
  questionCount: number;
  passingScore: number;
  timeLimitMinutes: number | null;
  hintsAllowed: boolean;
  /** Proctored exam (spec 6.1): check screen, full screen, desktop or laptop only (ADR-024). */
  proctored: boolean;
  attemptsUsed: number;
  allowedAttempts: number | null;
  /** Null when the test can be started; otherwise what is left to do, in plain words. */
  lockedReason: string | null;
  openAttemptId: string | null;
}

export interface LearnerEnrollment {
  id: string;
  course: { id: string; title: string; moduleType: string; description: string | null };
  versionNumber: number;
  estimatedHours: number;
  status: string;
  progressPct: number;
  contentItems: LearnerContentItem[];
  test: LearnerTestInfo | null;
  attempts: LearnerAttemptSummary[];
  /** Flashcards courses only. */
  flashcards: LearnerFlashcardSummary | null;
  /** Guided Learning courses only. */
  steps: LearnerGuidedStep[] | null;
  /** Homework courses only. */
  homework: LearnerHomeworkInfo | null;
  /** SCORM courses only (ADR-026). */
  scorm?: LearnerScormInfo | null;
}

/** Set when the file belongs to a Guided Learning step rather than to the course's files. */
const stepKey = z.string().regex(/^[a-z0-9-]{8,40}$/).optional();

export const progressReportSchema = z.discriminatedUnion('kind', [
  /** Video: the span of the video played since the last report, in seconds. */
  z.object({ kind: z.literal('VIDEO'), assetId: z.string().uuid(), stepKey, from: z.number().min(0), to: z.number().min(0) }),
  /** PDF: the page on screen since the last report. */
  z.object({ kind: z.literal('PDF'), assetId: z.string().uuid(), stepKey, page: z.number().int().min(1) }),
  /** Markdown, images and Word files: whether the end has been reached. */
  z.object({ kind: z.literal('DOCUMENT'), assetId: z.string().uuid(), stepKey, reachedEnd: z.boolean() }),
]);
export type ProgressReport = z.infer<typeof progressReportSchema>;

/** The report kind a file kind takes: video position for MP4, page for PDF, reaching the end for the rest. */
export const progressKindFor = (assetKind: string): ProgressReport['kind'] =>
  assetKind === 'MP4' ? 'VIDEO' : assetKind === 'PDF' ? 'PDF' : 'DOCUMENT';

/** Answer to a progress report: the file's credited progress and the enrollment's state after it. */
export interface ProgressResult {
  item: LearnerContentItem;
  status: string;
  progressPct: number;
  /** Set when the test is open now that the main content is done. */
  testUnlocked: boolean;
}

// ---------------------------------------------------------------------------
// Attempt history for managers and admins (attempt:limit or assignment:read, in scope).

export interface AttemptHistoryEntry {
  kind: 'ATTEMPT' | 'LIMIT_CHANGE';
  at: string;
  attempt?: LearnerAttemptSummary;
  limitChange?: {
    oldLimit: number | null;
    newLimit: number | null;
    attemptsUsed: number;
    reason: string;
    changedBy: string;
  };
}

export interface AttemptHistory {
  enrollmentId: string;
  employee: { id: string; fullName: string };
  course: { id: string; title: string };
  status: string;
  attemptsUsed: number;
  allowedAttempts: number | null;
  entries: AttemptHistoryEntry[];
}
