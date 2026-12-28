import { Inject, Injectable } from '@nestjs/common';
import { mondayOf, monthWeeks, weekDays, type MatrixFilterOptions, type MatrixOptionsQuery, type MatrixQuery } from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { companyToday } from '../../common/company-time';
import { DB } from '../../db/database';
import { ScopeService } from '../iam/scope.service';
import { ReviewService } from '../review/review.service';
import { listedOnMatrix } from './matrix-listing';

/** The matrix filters that pick people by their training: Flagged, and Course / Bundle (ADR-035). */
@Injectable()
export class MatrixPeopleFilter {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly scope: ScopeService,
    private readonly reviews: ReviewService,
  ) {}

  /**
   * Ids of the people matching these filters, or null when none is set. Not limited to the viewer's scope for
   * courses and bundles: the matrix applies these on top of its own scope.
   */
  async matching(actor: Actor, q: Pick<MatrixQuery, 'status' | 'courseId' | 'bundleId'>): Promise<string[] | null> {
    const [flagged, assigned] = await Promise.all([
      q.status === 'FLAGGED' ? this.reviews.peopleWithOpenItems(actor) : null,
      q.courseId || q.bundleId ? this.assignedTo(actor.tenantId, q.courseId, q.bundleId) : null,
    ]);
    if (flagged && assigned) {
      const both = new Set(assigned);
      return flagged.filter((id) => both.has(id));
    }
    return flagged ?? assigned;
  }

  /** Courses and bundles assigned to people this viewer sees on the matrix in the week or month shown; titles of other teams' training stay out. */
  async options(actor: Actor, period: MatrixOptionsQuery = {}): Promise<MatrixFilterOptions> {
    const weeks = period.month ? monthWeeks(period.month) : [mondayOf(period.weekStart ?? (await companyToday(this.db, actor.tenantId)))];
    const days = weeks.flatMap(weekDays);
    const v = await this.scope.visibility(actor);
    if (!v.all && v.userIds.length === 0) return { bundles: [], courses: [] };
    let base = this.db
      .selectFrom('assignments as a')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null)
      .where('a.status', '<>', 'CANCELLED')
      .where('u.deleted_at', 'is', null)
      .where('u.status', '=', 'ACTIVE')
      .where(listedOnMatrix(actor.tenantId, days))
      .where('u.id', '<>', actor.userId);
    if (!v.all) base = base.where('u.id', 'in', v.userIds);
    const [bundles, courses] = await Promise.all([
      base.innerJoin('bundles as b', 'b.id', 'a.bundle_id').select(['b.id', 'b.title']).distinct().orderBy('b.title').execute(),
      base.innerJoin('enrollments as e', 'e.assignment_id', 'a.id').innerJoin('courses as c', 'c.id', 'e.course_id').select(['c.id', 'c.title']).distinct().orderBy('c.title').execute(),
    ]);
    return { bundles, courses };
  }

  private async assignedTo(tenantId: string, courseId?: string, bundleId?: string): Promise<string[]> {
    const of = (column: 'course' | 'bundle', id: string) => {
      const base = this.db.selectFrom('assignments as a').select('a.assignee_id').distinct().where('a.tenant_id', '=', tenantId).where('a.deleted_at', 'is', null).where('a.status', '<>', 'CANCELLED');
      return (column === 'bundle' ? base.where('a.bundle_id', '=', id) : base.innerJoin('enrollments as e', 'e.assignment_id', 'a.id').where('e.course_id', '=', id)).execute();
    };
    const [byCourse, byBundle] = await Promise.all([courseId ? of('course', courseId) : null, bundleId ? of('bundle', bundleId) : null]);
    const ids = (rows: { assignee_id: string }[]) => rows.map((r) => r.assignee_id);
    if (byCourse && byBundle) {
      const inBundle = new Set(ids(byBundle));
      return ids(byCourse).filter((id) => inBundle.has(id));
    }
    return ids(byCourse ?? byBundle ?? []);
  }
}
