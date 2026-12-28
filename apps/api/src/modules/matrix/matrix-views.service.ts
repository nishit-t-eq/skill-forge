import { Inject, Injectable } from '@nestjs/common';
import {
  addDays,
  mondayOf,
  monthOf,
  monthWeeks,
  overviewItems,
  roundHours,
  summarizeWeek,
  weekCells,
  weekDays,
  type MatrixMonthQuery,
  type MatrixRow,
  type MonthlyMatrixResponse,
  type OverviewTraining,
  type PersonOverview,
} from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { companyToday } from '../../common/company-time';
import { AppError } from '../../common/errors';
import { DB } from '../../db/database';
import { MatrixWorkData } from './matrix-work-data';
import { MatrixService } from './matrix.service';

/**
 * The Month view and the per-person overview (ADR-035): the same days as the Week view (`MatrixService.range`),
 * grouped by week. A fixed number of queries, whatever the number of people or weeks.
 */
@Injectable()
export class MatrixViewsService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly matrix: MatrixService,
    private readonly work: MatrixWorkData,
  ) {}

  async monthly(actor: Actor, query: MatrixMonthQuery): Promise<MonthlyMatrixResponse> {
    const today = await companyToday(this.db, actor.tenantId);
    const month = query.month ?? monthOf(today);
    const weeks = monthWeeks(month);
    const view = await this.matrix.range(actor, query, weeks.flatMap(weekDays), today);
    const missing = await this.work.missing(actor.tenantId, view.rows.map((r) => r.user.id), weeks);
    return {
      month,
      weeks,
      holidays: view.holidays,
      rows: view.rows.map((r) => ({
        user: r.user,
        manager: r.manager,
        hasOverdue: r.hasOverdue,
        weeks: weekCells(weeks, r.days, r.hasOverdue, today).map((w) => ({ ...w, ...missing(r.user.id, w.weekStart) })),
      })),
      filters: view.filters,
      trackerSyncOn: await this.work.syncOn(actor.tenantId),
      ...(view.trackerData ? { trackerData: view.trackerData } : {}),
    };
  }

  /** One person's work and training from this week on. Anyone the viewer does not see on the matrix is not found. */
  async overview(actor: Actor, userId: string, weekCount: number): Promise<PersonOverview> {
    const today = await companyToday(this.db, actor.tenantId);
    const weeks = Array.from({ length: weekCount }, (_, i) => addDays(mondayOf(today), 7 * i));
    const days = weeks.flatMap(weekDays);
    const view = await this.matrix.range(actor, { status: 'ALL' }, days, today, userId);
    const row = view.rows[0];
    if (!row) throw AppError.notFound('Person');
    const [missing, training] = await Promise.all([this.work.missing(actor.tenantId, [userId], weeks), this.training(actor.tenantId, row, today)]);
    return {
      user: row.user,
      manager: row.manager,
      from: days[0]!,
      to: days[days.length - 1]!,
      weeks: weekCells(weeks, row.days, row.hasOverdue, today).map((w) => ({ ...w, ...missing(userId, w.weekStart) })),
      holidays: view.holidays,
      ...overviewItems(row.days),
      training,
      totals: summarizeWeek(row.days),
      trackerSyncOn: await this.work.syncOn(actor.tenantId),
      ...(view.trackerData ? { trackerData: view.trackerData } : {}),
    };
  }

  /** Courses of the person's active assignments, plus any other course with time planned in the period. */
  private async training(tenantId: string, row: MatrixRow, today: string): Promise<OverviewTraining[]> {
    const planned = new Map<string, number>();
    for (const d of row.days) for (const b of d.blocks) if (b.enrollmentId) planned.set(b.enrollmentId, roundHours((planned.get(b.enrollmentId) ?? 0) + b.hours));
    const rows = await this.db
      .selectFrom('assignments as a')
      .innerJoin('enrollments as e', 'e.assignment_id', 'a.id')
      .innerJoin('courses as c', 'c.id', 'e.course_id')
      .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
      .select(['e.id', 'e.status', 'e.progress_pct', 'a.status as assignment_status', 'a.due_date', 'c.title as course', 'b.title as bundle'])
      .where('a.tenant_id', '=', tenantId)
      .where('a.assignee_id', '=', row.user.id)
      .where('a.deleted_at', 'is', null)
      .where((eb) => eb.or([eb('a.status', '=', 'ACTIVE'), ...(planned.size ? [eb('e.id', 'in', [...planned.keys()])] : [])]))
      .orderBy('a.due_date')
      .orderBy('c.title')
      .execute();
    return rows.map((r) => ({
      enrollmentId: r.id,
      course: r.course,
      bundle: r.bundle,
      status: r.status,
      progressPct: Math.round(Number(r.progress_pct)),
      dueDate: r.due_date,
      overdue: r.assignment_status === 'ACTIVE' && r.status !== 'PASSED' && !!r.due_date && r.due_date < today,
      plannedHours: planned.get(r.id) ?? 0,
    }));
  }
}
