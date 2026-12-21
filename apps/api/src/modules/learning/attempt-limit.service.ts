import { Inject, Injectable } from '@nestjs/common';
import type { AttemptHistory, AttemptHistoryEntry, SetAttemptLimitInput } from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import type { Database, EnrollmentStatus } from '../../db/types';
import { ScopeService } from '../iam/scope.service';
import { attemptsUsed, usedOf } from './attempt-count';
import { LearningService } from './learning.service';

export const LIMIT_AUDIT_ACTION = 'enrollment.attempt_limit.set';

interface LimitAuditDetails {
  oldLimit: number | null;
  newLimit: number | null;
  attemptsUsed: number;
  reason: string;
}

/**
 * Attempt history and per-employee attempt limits (spec 5.6, decision U6). Managers act only on
 * their own team; anyone outside their scope is reported as not found. Every change is audited with
 * the old and new limit, the attempts used and the reason.
 */
@Injectable()
export class AttemptLimitService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly learning: LearningService,
  ) {}

  async history(actor: Actor, enrollmentId: string): Promise<AttemptHistory> {
    const e = await this.load(actor, enrollmentId, this.db, false);
    const [attempts, changes] = await Promise.all([
      this.learning.attemptSummaries(e.id, this.db),
      this.db
        .selectFrom('audit_logs as l')
        .leftJoin('users as u', 'u.id', 'l.actor_id')
        .select(['l.created_at', 'l.details', 'u.full_name'])
        .where('l.tenant_id', '=', actor.tenantId)
        .where('l.action', '=', LIMIT_AUDIT_ACTION)
        .where('l.resource_type', '=', 'enrollment')
        .where('l.resource_id', '=', e.id)
        .orderBy('l.id')
        .execute(),
    ]);
    const entries: AttemptHistoryEntry[] = [
      ...attempts.map((a): AttemptHistoryEntry => ({ kind: 'ATTEMPT', at: a.startedAt, attempt: a })),
      ...changes.map((c): AttemptHistoryEntry => {
        const d = c.details as unknown as LimitAuditDetails;
        return {
          kind: 'LIMIT_CHANGE',
          at: new Date(c.created_at).toISOString(),
          limitChange: { oldLimit: d.oldLimit, newLimit: d.newLimit, attemptsUsed: d.attemptsUsed, reason: d.reason, changedBy: c.full_name ?? 'Unknown' },
        };
      }),
    ].sort((a, b) => a.at.localeCompare(b.at));
    return {
      enrollmentId: e.id,
      employee: { id: e.userId, fullName: e.fullName },
      course: { id: e.courseId, title: e.courseTitle },
      status: e.status,
      attemptsUsed: usedOf(attempts),
      allowedAttempts: e.allowedAttempts,
      entries,
    };
  }

  async setLimit(actor: Actor, meta: RequestMeta, enrollmentId: string, input: SetAttemptLimitInput): Promise<AttemptHistory> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const e = await this.load(actor, enrollmentId, ctx.tx, true);
      if (e.userId === actor.userId) throw AppError.forbidden('You cannot change your own attempt limit.');
      const used = await attemptsUsed(ctx.tx, e.id);
      // An open attempt, or one waiting for a review decision, can still change the outcome.
      const pending = await ctx.tx
        .selectFrom('attempts')
        .select('id')
        .where('enrollment_id', '=', e.id)
        .where('status', 'in', ['IN_PROGRESS', 'NEEDS_REVIEW'])
        .executeTakeFirst();
      const open = !!pending;
      const next = input.allowedAttempts;
      if (next === e.allowedAttempts) throw AppError.conflict('LIMIT_UNCHANGED', 'The attempt limit is already set to that.');
      if (next != null && next < used) {
        throw AppError.unprocessable('ATTEMPT_LIMIT_BELOW_USED', `The limit cannot be below the ${used} attempt${used === 1 ? '' : 's'} already used.`, {
          attemptsUsed: used,
        });
      }

      let status: EnrollmentStatus = e.status;
      if (e.status !== 'PASSED') {
        const exhausted = next != null && used >= next && !open;
        if (exhausted && used > 0) status = 'FAILED';
        else if (e.status === 'FAILED') status = 'IN_PROGRESS';
      }
      await ctx.tx.updateTable('enrollments').set({ allowed_attempts: next, status }).where('id', '=', e.id).execute();
      await ctx.audit({
        action: LIMIT_AUDIT_ACTION,
        resourceType: 'enrollment',
        resourceId: e.id,
        details: {
          oldLimit: e.allowedAttempts,
          newLimit: next,
          attemptsUsed: used,
          reason: input.reason,
          employeeId: e.userId,
          employeeName: e.fullName,
          courseId: e.courseId,
          courseTitle: e.courseTitle,
          statusBefore: e.status,
          statusAfter: status,
        } satisfies LimitAuditDetails & Record<string, unknown>,
      });
    });
    return this.history(actor, enrollmentId);
  }

  private async load(actor: Actor, enrollmentId: string, db: Kysely<Database>, lock: boolean) {
    let qb = db
      .selectFrom('enrollments as e')
      .innerJoin('assignments as a', 'a.id', 'e.assignment_id')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .select(['e.id', 'e.status', 'e.allowed_attempts', 'a.assignee_id', 'u.full_name', 'c.id as course_id', 'c.title'])
      .where('e.id', '=', enrollmentId)
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null);
    if (lock) qb = qb.forUpdate('e');
    const r = await qb.executeTakeFirst();
    // Out of scope looks the same as missing, so nobody learns who has which course.
    if (!r || !(await this.scope.canActOnUser(actor, r.assignee_id))) throw AppError.notFound('Enrollment');
    return {
      id: r.id,
      status: r.status,
      allowedAttempts: r.allowed_attempts,
      userId: r.assignee_id,
      fullName: r.full_name,
      courseId: r.course_id,
      courseTitle: r.title,
    };
  }
}
