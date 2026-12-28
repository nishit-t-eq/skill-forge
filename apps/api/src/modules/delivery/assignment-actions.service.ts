import { Inject, Injectable } from '@nestjs/common';
import {
  EFFORT_SEARCH_WEEKS,
  roundHours,
  type AssignmentActionResult,
  type AssignmentFilterOptions,
  type AssignmentListItem,
  type AssignmentListResponse,
  type AssignmentStatusCode,
  type CancelAssignmentInput,
  type ChangeAssignmentInput,
  type CompleteAssignmentInput,
  type ListAssignmentsQuery,
  type ReassignAssignmentInput,
} from '@skillforge/shared';
import { sql } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { companyToday } from '../../common/company-time';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { ModuleType } from '../../db/types';
import { ScopeService } from '../iam/scope.service';
import { LearningService } from '../learning/learning.service';
import { AssignmentService, blockTypeFor, fmt, type PlanCourse } from './assignment.service';

/** Mark complete is for L&D only (ADR-030): Super Admins and L&D Admins for the whole company. */
const LND_ROLES = ['SUPER_ADMIN', 'LND_ADMIN'];
/** Enrollments that are not finished; cancelling closes them (EXPIRED). */
const UNFINISHED = ['NOT_STARTED', 'IN_PROGRESS'] as const;

export interface LockedAssignment {
  id: string;
  tenant_id: string;
  assignee_id: string;
  bundle_id: string;
  reason: 'BENCH' | 'SKILL_GAP' | 'MANDATORY' | 'ONBOARDING' | 'CUSTOM';
  priority: 'LOW' | 'NORMAL' | 'HIGH';
  status: AssignmentStatusCode;
  start_date: string | null;
  due_date: string | null;
  end_date: string | null;
  scheduled_hours_per_day: number | null;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const iso = (d: Date | string | null) => (d == null ? null : new Date(d).toISOString());
const maxDate = (a: string, b: string | null) => (b && b > a ? b : a);

/**
 * The Assignments page (ADR-030 item 3): a paged list in the viewer's scope, and the actions that fix a
 * wrong assignment. Every action runs in one unit of work with its audit entry (before and after) and an
 * outbox event. Bench blocks are re-planned with the same scheduler as a new assignment (ADR-009/012).
 */
@Injectable()
export class AssignmentActionsService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly assignments: AssignmentService,
    private readonly learning: LearningService,
  ) {}

  // ---- Reading ----

  async list(actor: Actor, q: ListAssignmentsQuery): Promise<AssignmentListResponse> {
    const empty = { items: [], total: 0, page: q.page, pageSize: q.pageSize, pageCount: 1 };
    const vis = await this.scope.visibility(actor);
    if (!vis.all && vis.userIds.length === 0) return empty;
    const today = await companyToday(this.db, actor.tenantId);

    let qb = this.db
      .selectFrom('assignments as a')
      .innerJoin('users as u', 'u.id', 'a.assignee_id')
      .where('a.tenant_id', '=', actor.tenantId)
      .where('a.deleted_at', 'is', null);
    if (!vis.all) qb = qb.where('a.assignee_id', 'in', vis.userIds);
    if (q.q) {
      const like = `%${escapeLike(q.q)}%`;
      qb = qb.where((eb) => eb.or([eb('u.full_name', 'like', like), eb('u.email', 'like', like), eb('u.employee_code', 'like', like)]));
    }
    if (q.personId) qb = qb.where('a.assignee_id', '=', q.personId);
    if (q.bundleId) qb = qb.where('a.bundle_id', '=', q.bundleId);
    if (q.courseId) {
      const courseId = q.courseId;
      qb = qb.where((eb) =>
        eb.exists(eb.selectFrom('enrollments as fe').select('fe.id').whereRef('fe.assignment_id', '=', 'a.id').where('fe.course_id', '=', courseId)),
      );
    }
    if (q.enrollmentId) {
      const enrollmentId = q.enrollmentId;
      qb = qb.where((eb) => eb.exists(eb.selectFrom('enrollments as ie').select('ie.id').whereRef('ie.assignment_id', '=', 'a.id').where('ie.id', '=', enrollmentId)));
    }
    if (q.status === 'OVERDUE') qb = qb.where('a.status', '=', 'ACTIVE').where('a.due_date', '<', today);
    else if (q.status) qb = qb.where('a.status', '=', q.status);
    if (q.dueFrom) qb = qb.where('a.due_date', '>=', q.dueFrom);
    if (q.dueTo) qb = qb.where('a.due_date', '<=', q.dueTo);
    if (q.managerId) qb = qb.where('u.manager_id', '=', q.managerId);
    if (q.departmentId) qb = qb.where('u.department_id', '=', q.departmentId);

    const { n } = await qb.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    const total = Number(n);
    const pageCount = Math.max(1, Math.ceil(total / q.pageSize));
    const ids = await qb
      .select('a.id')
      // Soonest due first, no due date last, then newest.
      .orderBy(sql`a.due_date IS NULL`)
      .orderBy('a.due_date')
      .orderBy('a.created_at', 'desc')
      .orderBy('a.id')
      .limit(q.pageSize)
      .offset((q.page - 1) * q.pageSize)
      .execute();
    const items = await this.items(actor, ids.map((r) => r.id));
    return { items, total, page: q.page, pageSize: q.pageSize, pageCount };
  }

  async filterOptions(actor: Actor): Promise<AssignmentFilterOptions> {
    const vis = await this.scope.visibility(actor);
    let people = this.db
      .selectFrom('users')
      .select(['id', 'full_name as fullName', 'email', 'manager_id'])
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'ACTIVE')
      .orderBy('full_name')
      .limit(2000);
    // visibility always holds the actor, so the list is never empty.
    if (!vis.all) people = people.where('id', 'in', vis.userIds);
    const rows = await people.execute();
    const managerIds = [...new Set(rows.map((r) => r.manager_id).filter((m): m is string => !!m))];
    const [managers, departments, bundles, courses] = await Promise.all([
      managerIds.length
        ? this.db.selectFrom('users').select(['id', 'full_name as fullName']).where('id', 'in', managerIds).orderBy('full_name').execute()
        : Promise.resolve([]),
      this.db.selectFrom('departments').select(['id', 'name']).where('tenant_id', '=', actor.tenantId).where('deleted_at', 'is', null).orderBy('name').execute(),
      this.db.selectFrom('bundles').select(['id', 'title']).where('tenant_id', '=', actor.tenantId).where('deleted_at', 'is', null).orderBy('title').execute(),
      this.db
        .selectFrom('courses')
        .select(['id', 'title'])
        .where('tenant_id', '=', actor.tenantId)
        .where('deleted_at', 'is', null)
        .where('current_version_id', 'is not', null)
        .orderBy('title')
        .execute(),
    ]);
    return { people: rows.map(({ manager_id: _m, ...p }) => p), managers, departments, bundles, courses };
  }

  /** The rows for these ids, in the same order, with progress, links and what the viewer may do. */
  private async items(actor: Actor, ids: string[]): Promise<AssignmentListItem[]> {
    if (ids.length === 0) return [];
    const today = await companyToday(this.db, actor.tenantId);
    const [rows, progress, replaces] = await Promise.all([
      this.db
        .selectFrom('assignments as a')
        .innerJoin('users as u', 'u.id', 'a.assignee_id')
        .innerJoin('bundles as b', 'b.id', 'a.bundle_id')
        .leftJoin('users as m', 'm.id', 'u.manager_id')
        .leftJoin('departments as d', 'd.id', 'u.department_id')
        .leftJoin('users as ab', 'ab.id', 'a.assigned_by_id')
        .leftJoin('users as cb', 'cb.id', 'a.cancelled_by')
        .leftJoin('users as mb', 'mb.id', 'a.completed_manually_by')
        .leftJoin('assignments as ra', 'ra.id', 'a.replaced_by_id')
        .leftJoin('users as ru', 'ru.id', 'ra.assignee_id')
        .select([
          'a.id',
          'a.assignee_id',
          'u.full_name',
          'u.email',
          'u.employee_code',
          'u.status as person_status',
          'm.id as manager_id',
          'm.full_name as manager_name',
          'd.name as department',
          'b.id as bundle_id',
          'b.title as bundle_title',
          'a.reason',
          'a.priority',
          'a.status',
          'a.start_date',
          'a.due_date',
          'a.end_date',
          'a.scheduled_hours_per_day',
          'ab.id as assigned_by_id',
          'ab.full_name as assigned_by_name',
          'a.created_at',
          'a.cancel_reason',
          'a.cancelled_at',
          'cb.id as cancelled_by_id',
          'cb.full_name as cancelled_by_name',
          'ra.id as replaced_by_id',
          'ru.id as replaced_by_person_id',
          'ru.full_name as replaced_by_person_name',
          'a.completion_note',
          'a.completed_manually_at',
          'mb.id as completed_by_id',
          'mb.full_name as completed_by_name',
        ])
        .where('a.id', 'in', ids)
        .where('a.tenant_id', '=', actor.tenantId)
        .execute(),
      this.db
        .selectFrom('enrollments')
        .select((eb) => [
          'assignment_id',
          eb.fn.countAll<number>().as('courses'),
          sql<number>`SUM(status = 'PASSED')`.as('passed'),
          eb.fn.avg<number>('progress_pct').as('pct'),
        ])
        .where('assignment_id', 'in', ids)
        .groupBy('assignment_id')
        .execute(),
      this.db
        .selectFrom('assignments as o')
        .innerJoin('users as ou', 'ou.id', 'o.assignee_id')
        .select(['o.id', 'o.replaced_by_id', 'ou.id as person_id', 'ou.full_name'])
        .where('o.replaced_by_id', 'in', ids)
        .where('o.tenant_id', '=', actor.tenantId)
        .execute(),
    ]);
    const prog = new Map(progress.map((p) => [p.assignment_id, p]));
    const prev = new Map(replaces.map((r) => [r.replaced_by_id!, r]));
    // The other side of a reassignment is named only when that person is in the viewer's scope; otherwise
    // the screen says "another person" (security review I1).
    const vis = await this.scope.visibility(actor);
    const visible = (personId: string, fullName: string) => (vis.all || vis.userIds.includes(personId) ? { id: personId, fullName } : null);
    const mayManage = actor.permissions.includes('assignment:create');
    const mayComplete = mayManage && this.scope.hasTenantScope(actor, LND_ROLES);
    const byId = new Map(
      rows.map((r): [string, AssignmentListItem] => {
        const p = prog.get(r.id);
        const o = prev.get(r.id);
        const open = r.status === 'ACTIVE' && r.assignee_id !== actor.userId;
        return [
          r.id,
          {
            id: r.id,
            person: { id: r.assignee_id, fullName: r.full_name, email: r.email, employeeCode: r.employee_code, status: r.person_status },
            manager: r.manager_id ? { id: r.manager_id, fullName: r.manager_name! } : null,
            department: r.department,
            bundle: { id: r.bundle_id, title: r.bundle_title },
            reason: r.reason,
            priority: r.priority,
            status: r.status,
            startDate: r.start_date,
            dueDate: r.due_date,
            plannedFinish: r.end_date,
            hoursPerDay: r.scheduled_hours_per_day == null ? null : Number(r.scheduled_hours_per_day),
            overdue: r.status === 'ACTIVE' && !!r.due_date && r.due_date < today,
            assignedBy: r.assigned_by_id ? { id: r.assigned_by_id, fullName: r.assigned_by_name! } : null,
            createdAt: iso(r.created_at)!,
            progress: { courses: Number(p?.courses ?? 0), passed: Number(p?.passed ?? 0), pct: Math.round(Number(p?.pct ?? 0)) },
            cancelled:
              r.status === 'CANCELLED' && r.cancelled_at
                ? { reason: r.cancel_reason ?? '', by: r.cancelled_by_id ? { id: r.cancelled_by_id, fullName: r.cancelled_by_name! } : null, at: iso(r.cancelled_at)! }
                : null,
            replacedBy: r.replaced_by_id ? { id: r.replaced_by_id, person: visible(r.replaced_by_person_id!, r.replaced_by_person_name!) } : null,
            replaces: o ? { id: o.id, person: visible(o.person_id, o.full_name) } : null,
            completedManually: r.completed_manually_at
              ? { note: r.completion_note ?? '', by: r.completed_by_id ? { id: r.completed_by_id, fullName: r.completed_by_name! } : null, at: iso(r.completed_manually_at)! }
              : null,
            can: { cancel: open && mayManage, change: open && mayManage, reassign: open && mayManage, complete: open && mayComplete },
          },
        ];
      }),
    );
    return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  }

  private async one(actor: Actor, id: string): Promise<AssignmentListItem> {
    const [item] = await this.items(actor, [id]);
    if (!item) throw AppError.notFound('Assignment');
    return item;
  }

  // ---- Actions ----

  /** Cancel: reason required; future planned blocks removed; unfinished courses closed. */
  async cancel(actor: Actor, id: string, input: CancelAssignmentInput, meta: RequestMeta): Promise<AssignmentActionResult> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockForAction(ctx, actor, id);
      await this.cancelInTx(ctx, actor.userId, a, input.reason, null);
    });
    return { assignment: await this.one(actor, id) };
  }

  /**
   * Cancels an active assignment inside the caller's unit of work. Also the building block for reassign;
   * offboarding (ADR-030 item 2) can call it with reason "Person left".
   */
  async cancelInTx(ctx: UowContext, actorUserId: string | null, a: LockedAssignment, reason: string, replacedById: string | null): Promise<void> {
    await cancelAssignmentInTx(ctx, actorUserId, a, reason, replacedById);
  }

  /** Change the due date and/or hours per day (and the start, before it starts); re-plans the remaining hours. */
  async change(actor: Actor, id: string, input: ChangeAssignmentInput, meta: RequestMeta): Promise<AssignmentActionResult> {
    const today = await companyToday(this.db, actor.tenantId);
    const plan = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockForAction(ctx, actor, id);
      const user = await this.lockPerson(ctx, actor.tenantId, a.assignee_id);
      const startMoves = input.startDate !== undefined && input.startDate !== a.start_date;
      if (startMoves) {
        if (input.startDate! < today) throw AppError.unprocessable('START_IN_PAST', 'The new start date is in the past. Choose today or a later day.');
        const started = await ctx.tx
          .selectFrom('enrollments')
          .select('id')
          .where('assignment_id', '=', a.id)
          .where((eb) => eb.or([eb('status', '!=', 'NOT_STARTED'), eb('progress_pct', '>', 0)]))
          .executeTakeFirst();
        if (started) {
          throw AppError.unprocessable('ALREADY_STARTED', `${user.full_name} has already started this training, so its start date cannot move. Change the hours per day instead.`);
        }
      }
      const startDate = input.startDate ?? a.start_date ?? today;
      const dueDate = input.dueDate !== undefined ? input.dueDate : a.due_date;
      if (input.dueDate) {
        if (input.dueDate < today) throw AppError.unprocessable('DUE_DATE_IN_PAST', 'The new due date is in the past. Choose today or a later day.');
        if (input.dueDate < startDate) throw AppError.unprocessable('DUE_BEFORE_START', `The due date must be on or after the start date (${startDate}).`);
      }
      const replan = startMoves || (input.hoursPerDay !== undefined && roundHours(input.hoursPerDay) !== Number(a.scheduled_hours_per_day));
      const hoursPerDay = input.hoursPerDay ?? (a.scheduled_hours_per_day == null ? null : Number(a.scheduled_hours_per_day));
      if (replan && hoursPerDay == null) throw AppError.unprocessable('HOURS_REQUIRED', 'Enter the hours per day to plan this assignment with.');

      let result: { finishDate: string | null; bookedDays: number; scheduledHours: number } = { finishDate: a.end_date, bookedDays: 0, scheduledHours: 0 };
      if (replan) result = await this.replan(ctx, actor, a, user.full_name, maxDate(today, startDate), hoursPerDay!, dueDate);
      const lateForDue = !!dueDate && !!result.finishDate && result.finishDate > dueDate;

      const before = { startDate: a.start_date, dueDate: a.due_date, hoursPerDay: a.scheduled_hours_per_day == null ? null : Number(a.scheduled_hours_per_day), plannedFinish: a.end_date };
      const after = { startDate, dueDate, hoursPerDay, plannedFinish: result.finishDate };
      await ctx.tx
        .updateTable('assignments')
        .set({ start_date: startDate, due_date: dueDate, scheduled_hours_per_day: hoursPerDay, end_date: result.finishDate })
        .where('id', '=', a.id)
        .execute();
      await ctx.audit({
        action: 'assignment.change',
        resourceType: 'assignment',
        resourceId: a.id,
        details: { assigneeId: a.assignee_id, before, after, replanned: replan, bookedDays: result.bookedDays, lateForDue },
      });
      await ctx.emit({ aggregateType: 'assignment', aggregateId: a.id, eventType: 'assignment.updated', payload: { assignmentId: a.id, userId: a.assignee_id, before, after } });
      return { ...result, lateForDue };
    });
    return { assignment: await this.one(actor, id), plan };
  }

  /**
   * Removes this assignment's planned blocks from today on and books the hours still to do (required
   * courses not passed, less the hours already behind them) into bench time from `from`. Refuses, and
   * so rolls everything back, when they do not fit in the search window.
   */
  private async replan(ctx: UowContext, actor: Actor, a: LockedAssignment, fullName: string, from: string, hoursPerDay: number, dueDate: string | null) {
    const today = await companyToday(this.db, actor.tenantId);
    await ctx.tx
      .deleteFrom('learning_schedule_blocks')
      .where('assignment_id', '=', a.id)
      .where('status', '=', 'PLANNED')
      .where('schedule_date', '>=', today)
      .execute();
    const [courses, kept] = await Promise.all([
      ctx.tx
        .selectFrom('enrollments as e')
        .innerJoin('course_versions as v', 'v.id', 'e.course_version_id')
        .leftJoin('bundle_items as bi', (j) => j.onRef('bi.course_id', '=', 'e.course_id').on('bi.bundle_id', '=', a.bundle_id))
        .select(['e.course_id', 'e.status', 'v.estimated_hours', 'v.module_type', 'bi.is_required', 'bi.sequence_order'])
        .where('e.assignment_id', '=', a.id)
        .orderBy('bi.sequence_order')
        .execute(),
      ctx.tx
        .selectFrom('learning_schedule_blocks')
        .select(['course_id', 'schedule_date', 'planned_hours'])
        .where('assignment_id', '=', a.id)
        .where('status', '!=', 'SKIPPED')
        .execute(),
    ]);
    const done = new Map<string, number>();
    for (const b of kept) done.set(b.course_id, roundHours((done.get(b.course_id) ?? 0) + Number(b.planned_hours)));
    const todo: PlanCourse[] = courses
      // A course no longer in the bundle still counts as required: the person is enrolled on it.
      .filter((c) => c.status !== 'PASSED' && (c.is_required == null || !!c.is_required) && Number(c.estimated_hours) > 0)
      .map((c) => ({ courseId: c.course_id, isRequired: true, hours: roundHours(Math.max(0, Number(c.estimated_hours) - (done.get(c.course_id) ?? 0))) }))
      .filter((c) => (c.hours ?? 0) > 0);
    const lastKept = kept.reduce<string | null>((m, b) => (m && m > b.schedule_date ? m : b.schedule_date), null);
    if (todo.length === 0) return { finishDate: lastKept, bookedDays: 0, scheduledHours: 0 };

    const days = await this.assignments.searchDays(actor.tenantId, from);
    const { preview, blocks } = await this.assignments.planFor(ctx.tx, actor.tenantId, a.assignee_id, fullName, days, todo, { hoursPerDay, dueDate });
    if (preview.shortfallHours > 0) {
      throw AppError.unprocessable(
        'NOT_ENOUGH_BENCH_TIME',
        preview.scheduledHours === 0
          ? `${fullName} has no bench time in the ${EFFORT_SEARCH_WEEKS} weeks from ${from}. Nothing was changed: choose another start date or more hours per day.`
          : `Only ${fmt(preview.scheduledHours)} of the ${fmt(preview.requiredHours)} still to do fit into ${fullName}'s bench time by ${preview.searchedUntil}. Nothing was changed.`,
        { userId: a.assignee_id, scheduledHours: preview.scheduledHours, requiredHours: preview.requiredHours },
      );
    }
    const typeOf = new Map(courses.map((c) => [c.course_id, blockTypeFor(c.module_type as ModuleType)]));
    if (blocks.length > 0) {
      await ctx.tx
        .insertInto('learning_schedule_blocks')
        .values(
          blocks.map((b) => ({
            id: newId(),
            tenant_id: actor.tenantId,
            user_id: a.assignee_id,
            assignment_id: a.id,
            course_id: b.courseId,
            schedule_date: b.date,
            planned_hours: b.hours,
            block_type: typeOf.get(b.courseId)!,
            created_by: actor.userId,
          })),
        )
        .execute();
    }
    return { finishDate: maxDate(preview.finishDate ?? from, lastKept), bookedDays: preview.bookedDays, scheduledHours: preview.scheduledHours };
  }

  /** Reassign: a new assignment for another person in scope, planned afresh; the old one is cancelled with a link. */
  async reassign(actor: Actor, id: string, input: ReassignAssignmentInput, meta: RequestMeta): Promise<AssignmentActionResult> {
    const today = await companyToday(this.db, actor.tenantId);
    if (input.assigneeId === actor.userId) throw AppError.forbidden('You cannot assign training to yourself here. Ask your manager or L&D.');
    await this.scope.assertCanActOnUser(actor, input.assigneeId);
    const head = await this.db.selectFrom('assignments').select(['bundle_id', 'start_date']).where('id', '=', id).where('tenant_id', '=', actor.tenantId).executeTakeFirst();
    if (!head) throw AppError.notFound('Assignment');
    const startDate = input.startDate ?? maxDate(today, head.start_date);
    if (startDate < today) throw AppError.unprocessable('START_IN_PAST', 'The start date is in the past. Choose today or a later day.');
    const days = await this.assignments.searchDays(actor.tenantId, startDate);

    const result = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockForAction(ctx, actor, id);
      if (a.assignee_id === input.assigneeId) throw AppError.unprocessable('SAME_PERSON', 'Choose a different person: this assignment is already theirs.');
      const dueDate = input.dueDate !== undefined ? input.dueDate : a.due_date;
      if (dueDate && dueDate < startDate) {
        throw AppError.unprocessable('DUE_BEFORE_START', `The due date (${dueDate}) is before the start date (${startDate}). Choose a new due date.`);
      }
      const hoursPerDay = input.hoursPerDay ?? (a.scheduled_hours_per_day == null ? null : Number(a.scheduled_hours_per_day));
      if (hoursPerDay == null) throw AppError.unprocessable('HOURS_REQUIRED', 'Enter the hours per day to plan the new assignment with.');
      const { bundle, courses } = await this.assignments.loadBundle(actor, a.bundle_id);
      const created = await this.assignments.insertAssignment(
        ctx,
        actor,
        input.assigneeId,
        bundle,
        courses,
        days,
        { reason: a.reason, priority: a.priority, startDate, dueDate, hoursPerDay },
        { reassignedFrom: a.id, previousAssigneeId: a.assignee_id },
      );
      await this.cancelInTx(ctx, actor.userId, a, input.reason, created.assignmentId);
      await ctx.audit({
        action: 'assignment.reassign',
        resourceType: 'assignment',
        resourceId: a.id,
        details: {
          reason: input.reason,
          before: { assigneeId: a.assignee_id, assignmentId: a.id, status: a.status },
          after: { assigneeId: input.assigneeId, assignmentId: created.assignmentId, startDate, dueDate, hoursPerDay, plannedFinish: created.finishDate },
        },
      });
      return created;
    });
    return {
      assignment: await this.one(actor, id),
      newAssignmentId: result.assignmentId,
      plan: { finishDate: result.finishDate, bookedDays: result.bookedDays, scheduledHours: result.scheduledHours, lateForDue: result.lateForDue },
    };
  }

  /**
   * Mark complete by hand (L&D only, note required): every course not yet passed is set PASSED with
   * source MANUAL through the normal completion path, which issues a certificate only when the course
   * issues one on completion, and completes the assignment. Future planned blocks are removed.
   */
  async complete(actor: Actor, id: string, input: CompleteAssignmentInput, meta: RequestMeta): Promise<AssignmentActionResult> {
    if (!this.scope.hasTenantScope(actor, LND_ROLES)) {
      throw AppError.forbidden('Only an L&D Admin for the whole company can mark an assignment complete.');
    }
    const counts = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const a = await this.lockForAction(ctx, actor, id);
      const open = await ctx.tx
        .selectFrom('enrollments')
        .select(['id', 'course_id', 'status'])
        .where('assignment_id', '=', a.id)
        .where('status', '!=', 'PASSED')
        .forUpdate()
        .execute();
      const ids = open.map((e) => e.id);
      const certsBefore = ids.length ? await this.activeCertificates(ctx, ids) : 0;
      const now = clock.now();
      for (const row of open) {
        const e = await this.learning.enrollment(null, row.id, ctx.tx);
        await ctx.tx
          .updateTable('enrollments')
          .set({ status: 'PASSED', progress_pct: 100, completed_at: now, completion_source: 'MANUAL', ...(e.startedAt ? {} : { started_at: now }) })
          .where('id', '=', row.id)
          .execute();
        await this.learning.completed(ctx, e, null);
      }
      const certificatesIssued = ids.length ? (await this.activeCertificates(ctx, ids)) - certsBefore : 0;
      const removed = await ctx.tx
        .deleteFrom('learning_schedule_blocks')
        .where('assignment_id', '=', a.id)
        .where('status', '=', 'PLANNED')
        .where('schedule_date', '>=', await companyToday(ctx.tx, actor.tenantId))
        .executeTakeFirst();
      await ctx.tx
        .updateTable('assignments')
        .set({ status: 'COMPLETED', completion_note: input.note, completed_manually_by: actor.userId, completed_manually_at: now })
        .where('id', '=', a.id)
        .execute();
      await ctx.audit({
        action: 'assignment.complete_manual',
        resourceType: 'assignment',
        resourceId: a.id,
        details: {
          assigneeId: a.assignee_id,
          note: input.note,
          before: { status: a.status, courses: open.map((e) => ({ courseId: e.course_id, status: e.status })) },
          after: { status: 'COMPLETED', courses: open.map((e) => ({ courseId: e.course_id, status: 'PASSED', source: 'MANUAL' })) },
          certificatesIssued,
          blocksRemoved: Number(removed.numDeletedRows),
        },
      });
      if (open.length === 0) {
        // Every course was already passed: the normal path did not run, so record the completion here.
        await ctx.emit({ aggregateType: 'assignment', aggregateId: a.id, eventType: 'assignment.completed', payload: { assignmentId: a.id, userId: a.assignee_id } });
      }
      return { completedCourses: open.length, certificatesIssued };
    });
    return { assignment: await this.one(actor, id), ...counts };
  }

  private async activeCertificates(ctx: UowContext, enrollmentIds: string[]): Promise<number> {
    const r = await ctx.tx
      .selectFrom('certificates')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('enrollment_id', 'in', enrollmentIds)
      .where('revoked_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * Locks an assignment for an action: in this company, visible to the actor (else not found), not the
   * actor's own, and still active.
   */
  private async lockForAction(ctx: UowContext, actor: Actor, id: string): Promise<LockedAssignment> {
    const row = await ctx.tx
      .selectFrom('assignments')
      .select(['id', 'tenant_id', 'assignee_id', 'bundle_id', 'reason', 'priority', 'status', 'start_date', 'due_date', 'end_date', 'scheduled_hours_per_day'])
      .where('id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!row || !(await this.scope.canActOnUser(actor, row.assignee_id))) throw AppError.notFound('Assignment');
    if (row.assignee_id === actor.userId) throw AppError.forbidden('You cannot change your own assignments. Ask your manager or L&D.');
    if (row.status !== 'ACTIVE') {
      throw AppError.conflict('ASSIGNMENT_CLOSED', `This assignment is ${row.status.toLowerCase()}; only active assignments can be changed.`, { status: row.status });
    }
    return row as LockedAssignment;
  }

  private async lockPerson(ctx: UowContext, tenantId: string, userId: string) {
    return ctx.tx.selectFrom('users').select(['id', 'full_name']).where('id', '=', userId).where('tenant_id', '=', tenantId).forUpdate().executeTakeFirstOrThrow();
  }
}

/**
 * The cancel step of cancelInTx as a plain function, so code outside the Nest container (the worker's
 * directory sync, through offboarding) cancels an assignment exactly the same way.
 */
export async function cancelAssignmentInTx(ctx: UowContext, actorUserId: string | null, a: LockedAssignment, reason: string, replacedById: string | null): Promise<void> {
  const today = await companyToday(ctx.tx, a.tenant_id);
  const removed = await ctx.tx
    .deleteFrom('learning_schedule_blocks')
    .where('assignment_id', '=', a.id)
    .where('status', '=', 'PLANNED')
    .where('schedule_date', '>=', today)
    .executeTakeFirst();
  const closed = await ctx.tx
    .updateTable('enrollments')
    .set({ status: 'EXPIRED' })
    .where('assignment_id', '=', a.id)
    .where('status', 'in', [...UNFINISHED])
    .executeTakeFirst();
  const now = clock.now();
  await ctx.tx
    .updateTable('assignments')
    .set({ status: 'CANCELLED', cancel_reason: reason, cancelled_by: actorUserId, cancelled_at: now, replaced_by_id: replacedById })
    .where('id', '=', a.id)
    .execute();
  const blocksRemoved = Number(removed.numDeletedRows);
  const coursesClosed = Number(closed.numUpdatedRows);
  await ctx.audit({
    action: 'assignment.cancel',
    resourceType: 'assignment',
    resourceId: a.id,
    details: {
      assigneeId: a.assignee_id,
      reason,
      replacedBy: replacedById,
      before: { status: a.status },
      after: { status: 'CANCELLED' },
      blocksRemoved,
      coursesClosed,
    },
  });
  await ctx.emit({
    aggregateType: 'assignment',
    aggregateId: a.id,
    eventType: 'assignment.cancelled',
    payload: { assignmentId: a.id, userId: a.assignee_id, reason, replacedBy: replacedById },
  });
}
