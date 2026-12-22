import { isScormType, scaledToPercent, type LearnerAttemptSummary, type LearnerScormInfo } from '@skillforge/shared';
import type { DB } from '../../db/database';
import { usedOf } from '../learning/attempt-count';
import type { EnrollmentRow } from '../learning/learning.service';

export const NO_PACKAGE_MESSAGE = 'This course has no SCORM package yet. Ask the course author.';
export const NO_ATTEMPTS_MESSAGE = 'No attempts left. Your manager or an admin can allow more attempts.';

export const HELD_MESSAGE =
  'Your result is being checked. You finished faster than usual, so your manager will confirm it. You will see the result here once they have.';

/**
 * What the launch button does for this enrollment now, and why not when it cannot (ADR-026). An attempt
 * waiting in the review queue (ADR-029) blocks a new one, as for exams; a given-back attempt does not count.
 */
export function scormAction(
  e: Pick<EnrollmentRow, 'status' | 'allowedAttempts' | 'version'>,
  attempts: Pick<LearnerAttemptSummary, 'status' | 'givenBack'>[],
): { action: LearnerScormInfo['action']; lockedReason: string | null } {
  if (!e.version.scorm) return { action: null, lockedReason: NO_PACKAGE_MESSAGE };
  if (e.status === 'PASSED') return { action: 'review', lockedReason: null };
  if (attempts.some((a) => a.status === 'IN_PROGRESS')) return { action: 'resume', lockedReason: null };
  if (attempts.some((a) => a.status === 'NEEDS_REVIEW')) return { action: null, lockedReason: HELD_MESSAGE };
  const used = usedOf(attempts);
  if (e.allowedAttempts != null && used >= e.allowedAttempts)
    return { action: attempts.length > 0 ? 'review' : null, lockedReason: NO_ATTEMPTS_MESSAGE };
  return { action: 'start', lockedReason: null };
}

/** The SCORM part of the learner's course screen; null for other course types. */
export async function scormInfo(db: DB, e: EnrollmentRow, attempts: LearnerAttemptSummary[]): Promise<LearnerScormInfo | null> {
  if (!isScormType(e.version.moduleType)) return null;
  const pkg = e.version.scorm;
  const last = attempts.length
    ? await db
        .selectFrom('scorm_runtime_state')
        .select(['completion_status', 'success_status', 'score_scaled', 'total_seconds'])
        .where('attempt_id', '=', attempts[attempts.length - 1]!.id)
        .executeTakeFirst()
    : undefined;
  return {
    version: pkg?.version ?? (e.version.moduleType === 'SCORM_12' ? '1.2' : '2004'),
    title: pkg?.title ?? e.course.title,
    passingScore: e.version.passingScore,
    attemptsUsed: usedOf(attempts),
    allowedAttempts: e.allowedAttempts,
    openAttemptId: attempts.find((a) => a.status === 'IN_PROGRESS')?.id ?? null,
    ...scormAction(e, attempts),
    underReview: attempts.some((a) => a.status === 'NEEDS_REVIEW'),
    last: last
      ? {
          completion: last.completion_status,
          success: last.success_status,
          scorePct: scaledToPercent(last.score_scaled == null ? null : Number(last.score_scaled)),
          totalSeconds: last.total_seconds,
        }
      : null,
  };
}
