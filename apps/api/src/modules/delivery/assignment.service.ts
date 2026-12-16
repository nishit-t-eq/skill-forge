import { Inject, Injectable } from '@nestjs/common';
import {
  freeHoursForDay,
  planBenchBookings,
  roundHours,
  workingDaysBetween,
  type AssignmentResult,
  type CreateAssignmentInput,
  type CreateAssignmentResponse,
} from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { BlockType, ModuleType } from '../../db/types';
import { HolidayService } from '../calendar/holiday.service';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { ScopeService } from '../iam/scope.service';

const MAX_RANGE_DAYS = 92;

export function blockTypeFor(moduleType: ModuleType): BlockType {
  if (moduleType === 'DESCRIPTIVE_EXAM') return 'EXAM';
  if (moduleType === 'PRACTICE_TEST') return 'PRACTICE';
  return 'LEARNING';
}

/** Spreads working days across courses in bundle order: each course gets a contiguous run of days. */
export function planCourseDays<T>(days: string[], courses: T[]): { date: string; course: T }[] {
  if (courses.length === 0) return [];
  return days.map((date, i) => ({ date, course: courses[Math.min(courses.length - 1, Math.floor((i * courses.length) / days.length))]! }));
}

@Injectable()
export class AssignmentService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly holidays: HolidayService,
    private readonly patterns: WorkPatternService,
  ) {}

  /**
   * Schedules a bundle into each employee's bench time only (ADR-009): every working day gets
   * min(hours per day, bench hours left); days fully taken by projects are skipped. The request is
   * all-or-nothing: if any employee has no bench time in the range, nothing is created.
   */
  async create(actor: Actor, input: CreateAssignmentInput, meta: RequestMeta): Promise<CreateAssignmentResponse> {
    const assigneeIds = [...new Set(input.assigneeIds)];
    for (const id of assigneeIds) await this.scope.assertCanActOnUser(actor, id);

    // Training is booked only on working days (Monday to Friday, not a public holiday), and only into bench time.
    const holidays = await this.holidays.dateSet(actor.tenantId, input.startDate, input.dueDate);
    const days = workingDaysBetween(input.startDate, input.dueDate, holidays);
    if (days.length === 0) {
      throw AppError.unprocessable('NO_WORKING_DAYS', 'The date range has no working days (weekends and public holidays are skipped).');
    }
    if (days.length > MAX_RANGE_DAYS) {
      throw AppError.unprocessable('RANGE_TOO_LONG', `Schedule at most ${MAX_RANGE_DAYS} working days at a time.`);
    }

    const bundle = await this.db
      .selectFrom('bundles')
      .select(['id', 'title'])
      .where('id', '=', input.bundleId)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!bundle) throw AppError.notFound('Bundle');

    const courses = await this.db
      .selectFrom('bundle_items as bi')
      .innerJoin('courses as c', 'c.id', 'bi.course_id')
      .leftJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select(['c.id as courseId', 'c.title', 'v.id as versionId', 'v.module_type', 'v.published_at'])
      .where('bi.bundle_id', '=', bundle.id)
      .where('c.deleted_at', 'is', null)
      .orderBy('bi.sequence_order')
      .execute();
    if (courses.length === 0) throw AppError.unprocessable('BUNDLE_EMPTY', 'This bundle has no courses yet.');
    const unpublished = courses.find((c) => !c.versionId || !c.published_at || !c.module_type);
    if (unpublished) {
      throw AppError.unprocessable('COURSE_NOT_PUBLISHED', `"${unpublished.title}" has no published version yet.`);
    }
    const hours = roundHours(input.hoursPerDay);

    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const ids: string[] = [];
      const results: AssignmentResult[] = [];
      for (const assigneeId of assigneeIds) {
        // Lock the employee row so two managers cannot overbook the same day concurrently.
        const user = await ctx.tx
          .selectFrom('users')
          .select(['id', 'full_name', 'status'])
          .where('id', '=', assigneeId)
          .where('tenant_id', '=', actor.tenantId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst();
        if (!user || user.status !== 'ACTIVE') throw AppError.unprocessable('ASSIGNEE_INACTIVE', 'This employee is not active.');

        const [capacity, allocs, blocks] = await Promise.all([
          this.patterns.capacityMap(actor.tenantId, [assigneeId], days, ctx.tx),
          ctx.tx
            .selectFrom('resource_allocations')
            .select(['allocation_date as date', 'hours'])
            .where('user_id', '=', assigneeId)
            .where('allocation_date', 'in', days)
            .execute(),
          ctx.tx
            .selectFrom('learning_schedule_blocks')
            .select(['schedule_date as date', 'planned_hours as hours'])
            .where('user_id', '=', assigneeId)
            .where('schedule_date', 'in', days)
            .where('status', '<>', 'SKIPPED')
            .execute(),
        ]);
        const freeByDay = days.map((date) => {
          const used = [
            ...allocs.filter((a) => a.date === date).map((a) => ({ kind: 'PROJECT' as const, hours: Number(a.hours) })),
            ...blocks.filter((b) => b.date === date).map((b) => ({ kind: 'LEARNING' as const, hours: Number(b.hours) })),
          ];
          return { date, freeHours: freeHoursForDay(capacity.get(assigneeId)?.get(date) ?? 0, used) };
        });
        const { booked, skipped } = planBenchBookings(freeByDay, hours);
        if (booked.length === 0) {
          throw AppError.unprocessable(
            'NO_BENCH_TIME',
            `${user.full_name} has no bench time between ${input.startDate} and ${input.dueDate}. Choose other dates.`,
            { userId: assigneeId },
          );
        }
        const plan = planCourseDays(
          booked.map((b) => b.date),
          courses,
        );
        const hoursOn = new Map(booked.map((b) => [b.date, b.hours]));

        const bookedHours = roundHours(booked.reduce((sum, b) => sum + b.hours, 0));
        const assignmentId = newId();
        ids.push(assignmentId);
        await ctx.tx
          .insertInto('assignments')
          .values({
            id: assignmentId,
            tenant_id: actor.tenantId,
            assignee_id: assigneeId,
            assigned_by_id: actor.userId,
            bundle_id: bundle.id,
            reason: input.reason,
            priority: input.priority,
            start_date: input.startDate,
            due_date: input.dueDate,
            scheduled_hours_per_day: hours,
          })
          .execute();
        await ctx.tx
          .insertInto('enrollments')
          .values(courses.map((c) => ({ id: newId(), assignment_id: assignmentId, course_id: c.courseId, course_version_id: c.versionId! })))
          .execute();
        await ctx.tx
          .insertInto('learning_schedule_blocks')
          .values(
            plan.map((p) => ({
              id: newId(),
              tenant_id: actor.tenantId,
              user_id: assigneeId,
              assignment_id: assignmentId,
              course_id: p.course.courseId,
              schedule_date: p.date,
              planned_hours: hoursOn.get(p.date)!,
              block_type: blockTypeFor(p.course.module_type!),
              created_by: actor.userId,
            })),
          )
          .execute();
        await ctx.emit({
          aggregateType: 'assignment',
          aggregateId: assignmentId,
          eventType: 'assignment.created',
          payload: { assigneeId, bundleId: bundle.id, reason: input.reason, startDate: input.startDate, dueDate: input.dueDate, hoursPerDay: hours, bookedHours },
        });
        await ctx.audit({
          action: 'assignment.create',
          resourceType: 'assignment',
          resourceId: assignmentId,
          details: { assigneeId, bundle: bundle.title, bookedDays: booked.length, bookedHours, hoursPerDay: hours, skippedDays: skipped.length },
        });
        results.push({ userId: assigneeId, fullName: user.full_name, assignmentId, bookedDays: booked.length, bookedHours, skipped });
      }
      return { assignmentIds: ids, results };
    });
  }
}
