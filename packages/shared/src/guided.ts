import { z } from 'zod';
import { itemKeySchema } from './flashcards';
import type { CertificateItem } from './certificates';
import type { AttemptAnswers, FrozenQuestion, LearnerQuestion } from './tests';
import { isCorrect } from './test-engine';

/**
 * Guided Learning (spec 2026-12-18-content-studio-part3-design section 5, ADR-017).
 * Steps in order; each unlocks when the one before it is done.
 */

export const GUIDED_LIMITS = {
  maxSteps: 30,
  title: 150,
  body: 20000,
  maxQuestions: 20,
  defaultPassPct: 70,
  prompt: 1000,
  defaultMinChars: 120,
  maxMinChars: 2000,
  answer: 5000,
} as const;

export const GUIDED_STEP_TYPES = ['READING', 'CHECKPOINT', 'REFLECTION'] as const;
export type GuidedStepType = (typeof GUIDED_STEP_TYPES)[number];
export const GUIDED_STEP_LABELS: Record<GuidedStepType, string> = {
  READING: 'Reading or file',
  CHECKPOINT: 'Checkpoint questions',
  REFLECTION: 'Reflection',
};

/** File kinds a Reading step may use. Images belong on cards, not steps. */
export const GUIDED_FILE_KINDS = ['MP4', 'PDF', 'DOCX', 'MARKDOWN'] as const;

const title = z.string().trim().max(GUIDED_LIMITS.title);

export const readingStepSchema = z.object({
  key: itemKeySchema,
  type: z.literal('READING'),
  title,
  /** Markdown written in the editor, or null when the step uses a file. */
  bodyMd: z.string().max(GUIDED_LIMITS.body).nullable().default(null),
  assetId: z.string().uuid().nullable().default(null),
  /** For a file: the share that must be watched or read. */
  requiredPct: z.number().int().min(0).max(100).default(100),
});

export const checkpointStepSchema = z.object({
  key: itemKeySchema,
  type: z.literal('CHECKPOINT'),
  title,
  questionIds: z
    .array(z.string().uuid())
    .max(GUIDED_LIMITS.maxQuestions)
    .refine((ids) => new Set(ids).size === ids.length, 'A question can be in a checkpoint only once'),
  passPct: z.number().int().min(0).max(100).default(GUIDED_LIMITS.defaultPassPct),
});

export const reflectionStepSchema = z.object({
  key: itemKeySchema,
  type: z.literal('REFLECTION'),
  title,
  prompt: z.string().trim().max(GUIDED_LIMITS.prompt),
  minChars: z.number().int().min(1).max(GUIDED_LIMITS.maxMinChars).default(GUIDED_LIMITS.defaultMinChars),
});

export const guidedStepSchema = z.discriminatedUnion('type', [readingStepSchema, checkpointStepSchema, reflectionStepSchema]);
export type GuidedStep = z.infer<typeof guidedStepSchema>;
export type ReadingStep = z.infer<typeof readingStepSchema>;
export type CheckpointStep = z.infer<typeof checkpointStepSchema>;
export type ReflectionStep = z.infer<typeof reflectionStepSchema>;

export const guidedConfigSchema = z
  .object({
    steps: z.array(guidedStepSchema).max(GUIDED_LIMITS.maxSteps),
  })
  .superRefine((cfg, ctx) => {
    if (new Set(cfg.steps.map((s) => s.key)).size !== cfg.steps.length)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps'], message: 'Each step needs its own key' });
    cfg.steps.forEach((s, i) => {
      if (s.type === 'READING' && s.bodyMd?.trim() && s.assetId)
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['steps', i], message: 'Use text or a file, not both' });
    });
  });
export type GuidedConfig = z.infer<typeof guidedConfigSchema>;

/** A checkpoint as frozen into a published version: the questions with their answer key. Server side only. */
export type FrozenCheckpointStep = CheckpointStep & { questions: FrozenQuestion[] };
export type FrozenGuidedStep = ReadingStep | FrozenCheckpointStep | ReflectionStep;

// ---------------------------------------------------------------------------
// Rules

export type StepStatus = 'DONE' | 'OPEN' | 'LOCKED';

/** A step is open when every step before it is done; steps after the first open one are locked. */
export function stepStatuses(stepKeys: readonly string[], done: ReadonlySet<string>): StepStatus[] {
  let blocked = false;
  return stepKeys.map((key) => {
    if (blocked) return 'LOCKED';
    if (done.has(key)) return 'DONE';
    blocked = true;
    return 'OPEN';
  });
}

export const guidedPercent = (doneCount: number, total: number) =>
  total === 0 ? 0 : Math.min(100, Math.floor((doneCount / total) * 100));

export interface CheckpointGrade {
  /** Percent, rounded to 2 decimals. */
  score: number;
  passed: boolean;
  /** Keys of the questions answered wrongly. The correct answers are never returned. */
  wrongKeys: string[];
}

export function gradeCheckpoint(questions: readonly FrozenQuestion[], answers: AttemptAnswers, passPct: number): CheckpointGrade {
  let possible = 0;
  let earned = 0;
  const wrongKeys: string[] = [];
  for (const q of questions) {
    possible += q.points;
    if (isCorrect(q, answers[q.key])) earned += q.points;
    else wrongKeys.push(q.key);
  }
  const score = possible > 0 ? Math.round((earned / possible) * 10000) / 100 : 0;
  return { score, passed: score >= passPct, wrongKeys };
}

// ---------------------------------------------------------------------------
// Learner requests and responses

export const checkpointTrySchema = z.object({
  /** Option ids chosen per question key (question keys are bank question ids). */
  answers: z.record(z.string().uuid(), z.array(z.string().regex(/^[a-z0-9]{1,12}$/)).max(8)),
});
export type CheckpointTryInput = z.infer<typeof checkpointTrySchema>;

export const reflectionSchema = z.object({
  text: z.string().trim().max(GUIDED_LIMITS.answer),
});
export type ReflectionInput = z.infer<typeof reflectionSchema>;

export interface LearnerGuidedStep {
  key: string;
  type: GuidedStepType;
  title: string;
  status: StepStatus;
  completedAt: string | null;
}

export interface LearnerCheckpointTry {
  score: number;
  passed: boolean;
  wrongKeys: string[];
  at: string;
}

interface StepDetailBase {
  key: string;
  title: string;
  status: StepStatus;
  completedAt: string | null;
}

export type LearnerStepDetail =
  | (StepDetailBase & {
      type: 'READING';
      bodyMd: string | null;
      /** The file of the step, with the learner's progress, or null for a text step. */
      file: {
        assetId: string;
        name: string;
        kind: string;
        requiredPct: number;
        percent: number;
        pageCount: number | null;
        durationSeconds: number | null;
      } | null;
    })
  | (StepDetailBase & {
      type: 'CHECKPOINT';
      passPct: number;
      /** Options are shuffled for every try. */
      questions: LearnerQuestion[];
      tries: number;
      bestScore: number | null;
      lastTry: LearnerCheckpointTry | null;
    })
  | (StepDetailBase & {
      type: 'REFLECTION';
      prompt: string;
      minChars: number;
      maxChars: number;
      answer: string | null;
    });

export interface StepResult {
  stepDone: boolean;
  status: string;
  progressPct: number;
  /** True when this step passed the course. */
  completed: boolean;
  /** Checkpoint only. */
  try?: LearnerCheckpointTry;
}

// ---------------------------------------------------------------------------
// What managers, L&D and Auditors see (course details drawer)

export interface LearningRecord {
  enrollmentId: string;
  moduleType: string;
  flashcards: {
    total: number;
    learned: number;
    needed: number;
    sessions: number;
    totalAnswers: number;
    lastActivityAt: string | null;
  } | null;
  guided: {
    steps: {
      key: string;
      type: GuidedStepType;
      title: string;
      status: StepStatus;
      completedAt: string | null;
      tries: { score: number; passed: boolean; at: string }[];
      reflection: string | null;
    }[];
  } | null;
  /** The certificate this enrollment earned, if any (ADR-018). */
  certificate: CertificateItem | null;
}
