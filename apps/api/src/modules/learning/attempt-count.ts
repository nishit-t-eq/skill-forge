import type { LearnerAttemptSummary } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../../db/types';

/**
 * The one rule for "attempts used" (spec 5.6, Q7.3, ADR-024): every attempt a learner started counts,
 * whatever its outcome (passed, failed, under review, voided, waiting to be graded), except one a reviewer gave back.
 * Every place that counts attempts uses these helpers: starting an attempt, My Learning, attempt
 * history and limits, reviews and reports.
 */
export const LEARNER_ATTEMPT_STATUSES = ['IN_PROGRESS', 'PASSED', 'FAILED', 'NEEDS_REVIEW', 'VOIDED', 'GRADING'] as const;

/** Attempts that count against the limit, for one enrollment. */
export async function attemptsUsed(db: Kysely<Database>, enrollmentId: string): Promise<number> {
  const r = await db
    .selectFrom('attempts')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('enrollment_id', '=', enrollmentId)
    .where('status', 'in', [...LEARNER_ATTEMPT_STATUSES])
    .where('attempt_given_back', '=', 0)
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

/** The same count from attempt summaries already loaded. */
export const usedOf = (attempts: readonly Pick<LearnerAttemptSummary, 'givenBack'>[]): number => attempts.filter((a) => !a.givenBack).length;
