import { z } from 'zod';

/**
 * Written answers, Descriptive Exam and Homework (Content Studio Part 4b, ADR-025).
 * A written question has a rubric: items with a label, maximum points and optional keywords. On hand-in
 * the server suggests a draft score per item (`draftRubricScore`); a person finalizes it (Q7.9). No AI.
 * The model answer, the keywords and the draft points never reach the learner (ADR-013).
 */

export const ANSWER_SIZES = ['SHORT', 'LONG'] as const;
export type AnswerSize = (typeof ANSWER_SIZES)[number];
export const ANSWER_SIZE_LABELS: Record<AnswerSize, string> = { SHORT: 'Short box', LONG: 'Long box' };

/** Longest written answer, in characters (about 3,000 words). */
export const WRITTEN_ANSWER_MAX_CHARS = 20_000;
export const RUBRIC_MAX_ITEMS = 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
export const RUBRIC_MAX_KEYWORDS = 20;
/** Default pass mark of a Descriptive Exam or Homework: percent of the rubric points (spec 6.1). */
export const WRITTEN_DEFAULT_PASS_MARK = 70;
/** The single "question" a Homework attempt answers. */
export const HOMEWORK_QUESTION_KEY = 'homework';
/** The result note on Homework returned for changes (Q7.13). */
export const RETURNED_NOTE = 'Returned';

const halfSteps = (min: number, max: number) =>
  z
    .number()
    .min(min)
    .max(max)
    .refine((p) => Number.isInteger(p * 2), 'Use steps of 0.5 points');

export const rubricItemSchema = z.object({
  key: z.string().regex(/^[a-z0-9]{1,12}$/),
  label: z.string().trim().min(1, 'Give the rubric item a name.').max(200),
  maxPoints: halfSteps(0.5, 100),
  /** Words or phrases a good answer contains. Matched ignoring letter case and extra spaces. */
  keywords: z.array(z.string().trim().min(1).max(100)).max(RUBRIC_MAX_KEYWORDS),
});
export type RubricItem = z.infer<typeof rubricItemSchema>;

const writtenBase = z.object({
  /** For graders only. */
  modelAnswer: z.string().trim().max(10_000).nullable(),
  answerSize: z.enum(ANSWER_SIZES),
  /** Fewest words that meet the length check; 0 means any answer that is not empty. */
  minWords: z.number().int().min(0).max(3000),
  items: z.array(rubricItemSchema).max(RUBRIC_MAX_ITEMS),
});

const rubricChecks = (w: z.infer<typeof writtenBase>, ctx: z.RefinementCtx) => {
  if (new Set(w.items.map((i) => i.key)).size !== w.items.length) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: 'Each rubric item needs its own key.' });
  }
  if (rubricTotal(w.items) > 100) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: 'The rubric can be worth at most 100 points.' });
  }
};

/** The written part of a question (stored in the bank's `rubric` column, frozen with the version). */
export const writtenConfigSchema = writtenBase
  .extend({ items: z.array(rubricItemSchema).min(1, 'Add at least one rubric item.').max(RUBRIC_MAX_ITEMS) })
  .superRefine(rubricChecks);
export type WrittenConfig = z.infer<typeof writtenConfigSchema>;

/** Homework settings of a draft (spec 7.1). Starter files are library files the learner can download. */
export const homeworkConfigSchema = z.object({
  instructions: z.string().trim().max(20_000),
  starterAssetIds: z
    .array(z.string().uuid())
    .max(10)
    .refine((ids) => new Set(ids).size === ids.length, 'A file can be added once.'),
  /** A draft may have no rubric items yet; publishing needs at least one. */
  written: writtenBase.superRefine(rubricChecks),
});
export type HomeworkConfig = z.infer<typeof homeworkConfigSchema>;

export const emptyHomework = (): HomeworkConfig => ({
  instructions: '',
  starterAssetIds: [],
  written: { modelAnswer: null, answerSize: 'LONG', minWords: 0, items: [] },
});

export const rubricTotal = (items: readonly Pick<RubricItem, 'maxPoints'>[]) => round2(items.reduce((s, i) => s + i.maxPoints, 0));

/** Lower case, single spaces, trimmed: how answers and keywords are compared. */
export const normalizeText = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export const countWords = (s: string) => {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
};

export interface DraftItemScore {
  itemKey: string;
  draftPoints: number;
  maxPoints: number;
  keywordsFound: string[];
  keywordsMissing: string[];
  lengthMet: boolean;
}

/**
 * The suggested score per rubric item (Q7.9, ADR-025): every keyword found and the minimum length are
 * one check each; the item earns its share of checks passed, rounded down to half points. An item with
 * no keywords has the length check only. An empty answer earns nothing. A person always finalizes.
 */
export function draftRubricScore(answer: string, written: Pick<WrittenConfig, 'minWords' | 'items'>): DraftItemScore[] {
  const text = normalizeText(answer);
  const words = countWords(answer);
  const lengthMet = words > 0 && words >= written.minWords;
  return written.items.map((item) => {
    const found = item.keywords.filter((k) => text.includes(normalizeText(k)) && normalizeText(k) !== '');
    const missing = item.keywords.filter((k) => !found.includes(k));
    const checks = item.keywords.length + 1;
    const passed = words === 0 ? 0 : found.length + (lengthMet ? 1 : 0);
    const raw = (item.maxPoints * passed) / checks;
    return {
      itemKey: item.key,
      draftPoints: Math.floor(raw * 2) / 2,
      maxPoints: item.maxPoints,
      keywordsFound: found,
      keywordsMissing: missing,
      lengthMet,
    };
  });
}

/** Score in percent from points, rounded to 2 decimals. */
export const percentOf = (earned: number, possible: number) => (possible > 0 ? round2((earned / possible) * 100) : 0);

// ---- Hand-in files (spec 7.2, Q7.11) ----

export const SUBMISSION_MAX_FILES = 5;
export const SUBMISSION_MAX_BYTES = 25 * 1024 * 1024;
export const SUBMISSION_KINDS = ['PDF', 'DOCX', 'XLSX', 'PPTX', 'PNG', 'JPEG', 'TEXT', 'CSV', 'ZIP'] as const;
export type SubmissionKind = (typeof SUBMISSION_KINDS)[number];
export const SUBMISSION_KIND_MIME: Record<SubmissionKind, string> = {
  PDF: 'application/pdf',
  DOCX: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  PPTX: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  PNG: 'image/png',
  JPEG: 'image/jpeg',
  TEXT: 'text/plain',
  CSV: 'text/csv',
  ZIP: 'application/zip',
};
export const SUBMISSION_KIND_LABELS: Record<SubmissionKind, string> = {
  PDF: 'PDF',
  DOCX: 'Word',
  XLSX: 'Excel',
  PPTX: 'PowerPoint',
  PNG: 'Image',
  JPEG: 'Image',
  TEXT: 'Text',
  CSV: 'CSV',
  ZIP: 'ZIP',
};
export const SUBMISSION_ACCEPT = '.pdf,.docx,.xlsx,.pptx,.png,.jpg,.jpeg,.txt,.csv,.zip';
export const SUBMISSION_TYPES_TEXT = 'PDF, Word, Excel, PowerPoint, PNG or JPEG image, text, CSV or ZIP';

export const submissionKindFromMime = (mime: string): SubmissionKind | null =>
  (Object.entries(SUBMISSION_KIND_MIME) as [SubmissionKind, string][]).find(([, m]) => m === mime)?.[0] ?? null;

export interface SubmissionFileView {
  id: string;
  name: string;
  kind: SubmissionKind;
  sizeBytes: number;
  uploadedAt: string;
}

// ---- Answer saves and grading input ----

export const saveTextAnswerSchema = z.object({ text: z.string().max(WRITTEN_ANSWER_MAX_CHARS, 'The answer is too long.') }).strict();
export type SaveTextAnswerInput = z.infer<typeof saveTextAnswerSchema>;

/** One decision covers grading and integrity (spec 6.3): how the integrity flag is settled when grading. */
export const GRADE_INTEGRITY_ACTIONS = ['ACCEPT', 'CONFIRM_FAIL', 'VOID'] as const;
export type GradeIntegrityAction = (typeof GRADE_INTEGRITY_ACTIONS)[number];
export const GRADE_INTEGRITY_LABELS: Record<GradeIntegrityAction, string> = {
  ACCEPT: 'Accept: the grade decides',
  CONFIRM_FAIL: 'Fail for integrity',
  VOID: 'Void the attempt',
};

const feedback = z.string().trim().min(10, 'Write feedback of at least 10 characters.').max(5000, 'Keep the feedback under 5000 characters.');

export const gradeInputSchema = z
  .object({
    items: z
      .array(
        z.object({
          questionKey: z.string().min(1).max(64),
          itemKey: z.string().regex(/^[a-z0-9]{1,12}$/),
          points: z.number().min(0).max(100).refine((p) => Number.isInteger(p * 2), 'Use steps of 0.5 points'),
        }),
      )
      .min(1)
      .max(500),
    feedback,
    /** Required when the attempt is also flagged for integrity review (and only then). */
    integrity: z.enum(GRADE_INTEGRITY_ACTIONS).optional(),
    /** Only with integrity VOID: the attempt does not count against the limit (Q7.3). */
    giveBack: z.boolean().optional(),
  })
  .strict()
  .refine((d) => !d.giveBack || d.integrity === 'VOID', { path: ['giveBack'], message: 'Only a voided attempt can be given back.' });
export type GradeInput = z.infer<typeof gradeInputSchema>;

export const returnInputSchema = z.object({ feedback }).strict();
export type ReturnInput = z.infer<typeof returnInputSchema>;

// ---- Views ----

/** The final points per rubric item the learner sees after grading (never keywords or drafts). */
export interface LearnerRubricResult {
  questionKey: string;
  itemKey: string;
  label: string;
  maxPoints: number;
  points: number;
}

export interface LearnerGrading {
  items: LearnerRubricResult[];
  pointsEarned: number;
  pointsPossible: number;
  feedback: string | null;
  /** "Returned" when the homework was returned for changes. */
  resultNote: string | null;
}

/** What the learner sees of a Homework before starting (no model answer, no keywords). */
export interface LearnerHomeworkInfo {
  instructions: string;
  starterFiles: { assetId: string; name: string; kind: string }[];
  rubric: { label: string; maxPoints: number }[];
  minWords: number;
}

/** One rubric item on the grading screen. */
export interface GradingItemView {
  itemKey: string;
  label: string;
  maxPoints: number;
  keywords: string[];
  draftPoints: number | null;
  finalPoints: number | null;
}

export interface GradingQuestionView {
  questionKey: string;
  prompt: string;
  modelAnswer: string | null;
  minWords: number;
  answer: string;
  wordCount: number;
  items: GradingItemView[];
}

export interface GradingView {
  kind: 'DESCRIPTIVE_EXAM' | 'HOMEWORK_HELPER';
  questions: GradingQuestionView[];
  files: SubmissionFileView[];
  pointsPossible: number;
  feedback: string | null;
  resultNote: string | null;
  /** The attempt is also flagged for integrity: the grade must settle it too (one decision). */
  integrityDecisionNeeded: boolean;
  canGrade: boolean;
  canReturn: boolean;
}
