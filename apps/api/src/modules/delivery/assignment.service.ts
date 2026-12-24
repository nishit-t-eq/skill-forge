import { Inject, Injectable } from '@nestjs/common';
import {
  addDays,
  EFFORT_SEARCH_WEEKS,
  freeHoursForDay,
  planEffortSchedule,
  roundHours,
  workingDaysBetween,
  type AssignmentPreviewResponse,
  type AssignmentResult,
  type CreateAssignmentInput,
  type CreateAssignmentResponse,
  type EffortBlock,
  type EffortPreview,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { BlockType, Database, ModuleType } from '../../db/types';
import { HolidayService } from '../calendar/holiday.service';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { ScopeService } from '../iam/scope.service';

export function blockTypeFor(moduleType: ModuleType): BlockType {
  if (moduleType === 'DESCRIPTIVE_EXAM') return 'EXAM';
  if (moduleType === 'PRACTICE_TEST') return 'PRACTICE';
  return 'LEARNING';
}

/** Spreads working days across courses in bundle order: each course gets a contiguous run of days. Used by the demo seed. */
export function planCourseDays<T>(days: string[], courses: T[]): { date: string; course: T }[] {
  if (courses.length === 0) return [];
  return days.map((date, i) => ({ date, course: courses[Math.min(courses.length - 1, Math.floor((i * courses.length) / days.length))]! }));
}

export interface BundleCourse {
  courseId: string;
  title: string;
  versionId: string;
  moduleType: ModuleType;
  hours: number | null;
  isRequired: boolean;
  /** The version's attempt limit; each enrollment starts with it (null = unlimited). */
  maxAttempts: number | null;
}

/** What the scheduler needs of a course: its hours (null = not set) and whether it is required. */
export type PlanCourse = Pick<BundleCourse, 'courseId' | 'hours' | 'isRequired'>;

export const fmt = (h: number) => `${roundHours(h)}h`;

@Injectable()
export class AssignmentService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly holidays: HolidayService,
    private readonly patterns: WorkPatternService,
  ) {}

  /** Finish dates per employee for the assign drawer (spec 4.8). Nothing is saved. */
  async preview(actor: Actor, input: CreateAssignmentInput): Promise<AssignmentPreviewResponse> {
    const assigneeIds = [...new Set(input.assigneeIds)];
    for (const id of assigneeIds) await this.scope.assertCanActOnUser(actor, id);
    const { bundle, courses } = await this.loadBundle(actor, input.bundleId);
    const days = await this.searchDays(actor.tenantId, input.startDate);
    const users = await this.db
      .selectFrom('users')
      .select(['id', 'full_name'])
      .where('id', 'in', assigneeIds)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .execute();
    const results: EffortPreview[] = [];
    for (const u of users) results.push((await this.planFor(this.db, actor.tenantId, u.id, u.full_name, days, courses, input)).preview);
    return {
      bundleTitle: bundle.title,
      requiredHours: roundHours(courses.filter((c) => c.isRequired).reduce((n, c) => n + (c.hours ?? 0), 0)),
      optionalHours: roundHours(courses.filter((c) => !c.isRequired).reduce((n, c) => n + (c.hours ?? 0), 0)),
      results,
    };
  }

  /**
   * Effort-based scheduling (spec 4.8, ADR-012, building on ADR-009): each employee's required course
   * hours are booked into bench time only, from the start date, until covered. All or nothing: if any
   * employee's bench time cannot cover the hours within 26 weeks, nothing is created.
   */
  async create(actor: Actor, input: CreateAssignmentInput, meta: RequestMeta): Promise<CreateAssignmentResponse> {
    const assigneeIds = [...new Set(input.assigneeIds)];
    for (const id of assigneeIds) await this.scope.assertCanActOnUser(actor, id);
    const { bundle, courses } = await this.loadBundle(actor, input.bundleId);
    const days = await this.searchDays(actor.tenantId, input.startDate);

    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const ids: string[] = [];
      const results: AssignmentResult[] = [];
      for (const assigneeId of assigneeIds) {
        const result = await this.insertAssignment(ctx, actor, assigneeId, bundle, courses, days, input);
        ids.push(result.assignmentId);
        results.push(result);
      }
      return { assignmentIds: ids, results };
    });
  }

  /**
   * Creates one assignment inside the caller's unit of work: locks the person, plans the required hours
   * into bench time (refusing when they do not fit), writes the assignment, enrollments and blocks, and
   * records the event and audit entry. Also used by reassign (ADR-030).
   */
  async insertAssignment(
    ctx: UowContext,
    actor: Actor,
    assigneeId: string,
    bundle: { id: string; title: string },
    courses: BundleCourse[],
    days: string[],
    input: Pick<CreateAssignmentInput, 'reason' | 'priority' | 'startDate' | 'dueDate' | 'hoursPerDay'>,
    extraAudit: Record<string, unknown> = {},
  ): Promise<AssignmentResult> {
    const hours = roundHours(input.hoursPerDay);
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

    const { preview, blocks } = await this.planFor(ctx.tx, actor.tenantId, user.id, user.full_name, days, courses, input);
    if (preview.shortfallHours > 0) {
      throw AppError.unprocessable(
        'NOT_ENOUGH_BENCH_TIME',
        preview.scheduledHours === 0
          ? `${user.full_name} has no bench time in the ${EFFORT_SEARCH_WEEKS} weeks from ${input.startDate}. Choose another start date or fewer hours.`
          : `Only ${fmt(preview.scheduledHours)} of ${fmt(preview.requiredHours)} fit into ${user.full_name}'s bench time by ${preview.searchedUntil}. Nobody was assigned.`,
        { userId: assigneeId, scheduledHours: preview.scheduledHours, requiredHours: preview.requiredHours },
      );
    }

    const assignmentId = newId();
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
        due_date: input.dueDate ?? null,
        end_date: preview.finishDate,
        scheduled_hours_per_day: hours,
      })
      .execute();
    await ctx.tx
      .insertInto('enrollments')
      .values(
        courses.map((c) => ({
          id: newId(),
          assignment_id: assignmentId,
          course_id: c.courseId,
          course_version_id: c.versionId,
          allowed_attempts: c.maxAttempts,
        })),
      )
      .execute();
    if (blocks.length > 0) {
      const typeOf = new Map(courses.map((c) => [c.courseId, blockTypeFor(c.moduleType)]));
      await ctx.tx
        .insertInto('learning_schedule_blocks')
        .values(
          blocks.map((b) => ({
            id: newId(),
            tenant_id: actor.tenantId,
            user_id: assigneeId,
            assignment_id: assignmentId,
            course_id: b.courseId,
            schedule_date: b.date,
            planned_hours: b.hours,
            block_type: typeOf.get(b.courseId)!,
            created_by: actor.userId,
          })),
        )
        .execute();
    }
    await ctx.emit({
      aggregateType: 'assignment',
      aggregateId: assignmentId,
      eventType: 'assignment.created',
      payload: {
        assigneeId,
        bundleId: bundle.id,
        reason: input.reason,
        startDate: input.startDate,
        dueDate: input.dueDate ?? null,
        finishDate: preview.finishDate,
        hoursPerDay: hours,
        requiredHours: preview.requiredHours,
      },
    });
    await ctx.audit({
      action: 'assignment.create',
      resourceType: 'assignment',
      resourceId: assignmentId,
      details: {
        assigneeId,
        bundle: bundle.title,
        hoursPerDay: hours,
        requiredHours: preview.requiredHours,
        bookedDays: preview.bookedDays,
        startDate: input.startDate,
        finishDate: preview.finishDate,
        dueDate: input.dueDate ?? null,
        lateForDue: preview.lateForDue,
        ...extraAudit,
      },
    });
    return { ...preview, assignmentId };
  }

  async loadBundle(actor: Actor, bundleId: string): Promise<{ bundle: { id: string; title: string }; courses: BundleCourse[] }> {
    const bundle = await this.db
      .selectFrom('bundles')
      .select(['id', 'title'])
      .where('id', '=', bundleId)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!bundle) throw AppError.notFound('Bundle');

    const rows = await this.db
      .selectFrom('bundle_items as bi')
      .innerJoin('courses as c', 'c.id', 'bi.course_id')
      .leftJoin('course_versions as v', 'v.id', 'c.current_version_id')
      .select(['c.id as courseId', 'c.title', 'v.id as versionId', 'v.module_type', 'v.published_at', 'v.estimated_hours', 'v.max_attempts', 'bi.is_required'])
      .where('bi.bundle_id', '=', bundle.id)
      .where('c.deleted_at', 'is', null)
      .orderBy('bi.sequence_order')
      .execute();
    if (rows.length === 0) throw AppError.unprocessable('BUNDLE_EMPTY', 'This bundle has no courses yet.');
    const unpublished = rows.find((c) => !c.versionId || !c.published_at || !c.module_type);
    if (unpublished) throw AppError.unprocessable('COURSE_NOT_PUBLISHED', `"${unpublished.title}" has no published version yet.`);
    const courses: BundleCourse[] = rows.map((r) => ({
      courseId: r.courseId,
      title: r.title,
      versionId: r.versionId!,
      moduleType: r.module_type!,
      // Versions published before Content Studio may carry 0 hours: treat that as "not set".
      hours: r.estimated_hours ? Number(r.estimated_hours) : null,
      isRequired: !!r.is_required,
      maxAttempts: r.max_attempts,
    }));
    const missing = courses.filter((c) => c.isRequired && c.hours == null);
    if (missing.length > 0) {
      throw AppError.unprocessable(
        'COURSES_MISSING_HOURS',
        `Set estimated hours for ${missing.map((c) => `"${c.title}"`).join(', ')} and publish ${missing.length === 1 ? 'it' : 'them'} before assigning this bundle.`,
        { courseIds: missing.map((c) => c.courseId) },
      );
    }
    return { bundle, courses };
  }

  /** Working days (Monday to Friday, not public holidays) in the 26-week search window. */
  async searchDays(tenantId: string, startDate: string): Promise<string[]> {
    const last = addDays(startDate, EFFORT_SEARCH_WEEKS * 7 - 1);
    return workingDaysBetween(startDate, last, await this.holidays.dateSet(tenantId, startDate, last));
  }

  /** Plans the required courses' hours into the person's free bench time on the given days. */
  async planFor(
    db: Kysely<Database>,
    tenantId: string,
    userId: string,
    fullName: string,
    days: string[],
    courses: PlanCourse[],
    input: { hoursPerDay: number; dueDate?: string | null },
  ): Promise<{ preview: EffortPreview; blocks: EffortBlock[] }> {
    const [capacity, allocs, existing] = await Promise.all([
      this.patterns.capacityMap(tenantId, [userId], days, db),
      db
        .selectFrom('resource_allocations')
        .select(['allocation_date as date', 'hours'])
        .where('user_id', '=', userId)
        .where('counts_as_work', '=', 1)
        .where('allocation_date', '>=', days[0]!)
        .where('allocation_date', '<=', days[days.length - 1]!)
        .execute(),
      db
        .selectFrom('learning_schedule_blocks')
        .select(['schedule_date as date', 'planned_hours as hours'])
        .where('user_id', '=', userId)
        .where('schedule_date', '>=', days[0]!)
        .where('schedule_date', '<=', days[days.length - 1]!)
        .where('status', '<>', 'SKIPPED')
        .execute(),
    ]);
    const used = new Map<string, { kind: 'PROJECT' | 'LEARNING'; hours: number }[]>();
    for (const a of allocs) used.set(a.date, [...(used.get(a.date) ?? []), { kind: 'PROJECT', hours: Number(a.hours) }]);
    for (const b of existing) used.set(b.date, [...(used.get(b.date) ?? []), { kind: 'LEARNING', hours: Number(b.hours) }]);
    const freeByDay = days.map((date) => ({ date, freeHours: freeHoursForDay(capacity.get(userId)?.get(date) ?? 0, used.get(date) ?? []) }));

    const plan = planEffortSchedule({
      courses: courses.filter((c) => c.isRequired).map((c) => ({ courseId: c.courseId, hours: c.hours! })),
      days: freeByDay,
      hoursPerDay: roundHours(input.hoursPerDay),
    });
    return {
      blocks: plan.blocks,
      preview: {
        userId,
        fullName,
        requiredHours: plan.requiredHours,
        scheduledHours: plan.scheduledHours,
        shortfallHours: plan.shortfallHours,
        finishDate: plan.finishDate,
        searchedUntil: plan.searchedUntil,
        bookedDays: new Set(plan.blocks.map((b) => b.date)).size,
        lateForDue: !!input.dueDate && !!plan.finishDate && plan.finishDate > input.dueDate,
      },
    };
  }
}
