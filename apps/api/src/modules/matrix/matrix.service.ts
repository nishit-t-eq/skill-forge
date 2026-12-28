import { Inject, Injectable } from '@nestjs/common';
import {
  freeHoursForDay,
  isBlockDone,
  overbookedHoursForDay,
  mondayOf,
  summarizeWeek,
  weekDays,
  type MatrixBlock,
  type MatrixMarker,
  type MatrixQuery,
  type MatrixRow,
  type WeeklyMatrixResponse,
} from '@skillforge/shared';
import type { Actor } from '../../common/actor';
import { DB } from '../../db/database';
import { HolidayService } from '../calendar/holiday.service';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { ScopeService } from '../iam/scope.service';
import { companyToday } from '../../common/company-time';
import { clock } from '../../common/clock';
import { CONFIG, type AppConfig } from '../../config/config';
import { isTrackerCompany } from '../integrations/tracker/tracker-company';
import { trackerSettings } from '../integrations/tracker/tracker-settings';
import { listedOnMatrix } from './matrix-listing';
import { MatrixPeopleFilter } from './matrix-people-filter';
import { MatrixWorkData } from './matrix-work-data';

/** A matrix block plus whether its training is done (for reports). */
export type DayBlock = MatrixBlock & { completed: boolean };


/**
 * Weekly Matrix Grid (ADR-007, ADR-008, ADR-009). Rows are visible users who are resources in the days shown
 * (`listedOnMatrix`, ADR-035), excluding the viewer.
 */
@Injectable()
export class MatrixService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly scope: ScopeService,
    private readonly holidays: HolidayService,
    private readonly patterns: WorkPatternService,
    @Inject(CONFIG) private readonly config: AppConfig,
    private readonly people: MatrixPeopleFilter,
    private readonly work: MatrixWorkData,
  ) {}

  /** `today` defaults to today's date in the company time zone (ADR-030). */
  async weekly(actor: Actor, query: MatrixQuery, today?: string): Promise<WeeklyMatrixResponse> {
    today ??= await companyToday(this.db, actor.tenantId);
    const weekStart = mondayOf(query.weekStart ?? today);
    const view = await this.range(actor, query, weekDays(weekStart), today);
    const missing = await this.work.missing(actor.tenantId, view.rows.map((r) => r.user.id), [weekStart]);
    const rows = view.rows.map((r) => ({ ...r, ...missing(r.user.id, weekStart) }));
    return { weekStart, ...view, rows, trackerSyncOn: await this.work.syncOn(actor.tenantId) };
  }

  /** The people and days behind every matrix view (Week, Month and the person overview, ADR-035). */
  async range(
    actor: Actor,
    query: Omit<MatrixQuery, 'weekStart'>,
    days: string[],
    today: string,
    userId?: string,
  ): Promise<Omit<WeeklyMatrixResponse, 'weekStart' | 'trackerSyncOn'>> {
    const only = await this.people.matching(actor, query);
    const firstDay = days[0]!;
    const lastDay = days[days.length - 1]!;
    const [visibility, holidays] = await Promise.all([
      this.scope.visibility(actor),
      this.holidays.between(actor.tenantId, firstDay, lastDay),
    ]);
    const holidayName = new Map(holidays.map((h) => [h.date, h.name]));

    let base = this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .where('u.tenant_id', '=', actor.tenantId)
      .where('u.deleted_at', 'is', null)
      .where('u.status', '=', 'ACTIVE')
      .where(listedOnMatrix(actor.tenantId, days))
      .where('u.id', '<>', actor.userId);
    if (!visibility.all) {
      if (visibility.userIds.length === 0) return { days, holidays, rows: [], filters: { stacks: [], managers: [] } };
      base = base.where('u.id', 'in', visibility.userIds);
    }

    // Filter options come from everything the viewer may see, before filters are applied.
    const options = await base
      .select(['u.tech_stack as stack', 'm.id as managerId', 'm.full_name as managerName'])
      .execute();
    const stacks = [...new Set(options.map((o) => o.stack).filter((s): s is string => !!s))].sort();
    const managerMap = new Map<string, string>();
    options.forEach((o) => o.managerId && o.managerName && managerMap.set(o.managerId, o.managerName));
    const managers = [...managerMap].map(([id, fullName]) => ({ id, fullName })).sort((a, b) => a.fullName.localeCompare(b.fullName));

    let usersQ = base.select([
      'u.id',
      'u.full_name',
      'u.email',
      'u.tech_stack',
      'u.resource_model',
      'm.id as manager_id',
      'm.full_name as manager_name',
    ]);
    if (query.stack) usersQ = usersQ.where('u.tech_stack', '=', query.stack);
    if (query.managerId) usersQ = usersQ.where('u.manager_id', '=', query.managerId);
    if (query.q) {
      const q = `%${query.q}%`;
      usersQ = usersQ.where((eb) => eb.or([eb('u.full_name', 'like', q), eb('u.email', 'like', q)]));
    }
    if (userId) usersQ = usersQ.where('u.id', '=', userId);
    if (only) usersQ = usersQ.where('u.id', 'in', only.length ? only : ['']);
    const users = await usersQ.orderBy('u.full_name').execute();
    const userIds = users.map((u) => u.id);
    if (userIds.length === 0) return { days, holidays, rows: [], filters: { stacks, managers } };

    const [capacity, byUserDay, extras, trackerData, overdue] = await Promise.all([
      this.patterns.capacityMap(actor.tenantId, userIds, days),
      this.dayBlocks(actor.tenantId, userIds, firstDay, lastDay),
      this.dayExtras(actor.tenantId, userIds, firstDay, lastDay),
      this.trackerDataAge(actor.tenantId),
      this.db
        .selectFrom('assignments as a')
        .innerJoin('enrollments as e', 'e.assignment_id', 'a.id')
        .select('a.assignee_id')
        .distinct()
        .where('a.tenant_id', '=', actor.tenantId)
        .where('a.assignee_id', 'in', userIds)
        .where('a.status', '=', 'ACTIVE')
        .where('a.deleted_at', 'is', null)
        .where('a.due_date', '<', today)
        .where('e.status', 'not in', ['PASSED'])
        .execute(),
    ]);
    const overdueSet = new Set(overdue.map((o) => o.assignee_id));

    let rows: MatrixRow[] = users.map((u) => {
      const rowDays = days.map((date) => {
        const dayBlocks = (byUserDay.get(`${u.id}|${date}`) ?? []).map(({ completed, ...b }) => (completed ? { ...b, completed } : b));
        const holiday = holidayName.get(date) ?? null;
        const capacityHours = capacity.get(u.id)?.get(date) ?? 0;
        const extra = extras.get(`${u.id}|${date}`);
        return {
          date,
          blocks: dayBlocks,
          capacityHours,
          holiday,
          freeHours: freeHoursForDay(capacityHours, dayBlocks),
          overbookedHours: overbookedHoursForDay(capacityHours, dayBlocks),
          ...(extra?.markers.length ? { markers: extra.markers } : {}),
          ...(extra?.leave ? { leave: { portion: extra.leave } } : {}),
        };
      });
      return {
        user: { id: u.id, fullName: u.full_name, email: u.email, techStack: u.tech_stack, resourceModel: u.resource_model },
        manager: u.manager_id && u.manager_name ? { id: u.manager_id, fullName: u.manager_name } : null,
        days: rowDays,
        summary: summarizeWeek(rowDays),
        hasOverdue: overdueSet.has(u.id),
      };
    });

    const hasLearning = (r: MatrixRow) => r.days.some((d) => d.blocks.some((b) => b.kind === 'LEARNING'));
    if (query.status === 'BENCH_ONLY') rows = rows.filter((r) => r.summary.benchHours > 0 && !hasLearning(r));
    if (query.status === 'IN_PROGRESS') {
      rows = rows.filter((r) => r.days.some((d) => d.blocks.some((b) => b.kind === 'LEARNING' && !isBlockDone(b))));
    }
    if (query.status === 'OVERDUE') rows = rows.filter((r) => r.hasOverdue);

    return { days, holidays, rows, filters: { stacks, managers }, ...(trackerData ? { trackerData } : {}) };
  }

  /**
   * Markers and leave per `userId|date` (ADR-033): synced bookings that do not count as work (holds, project
   * statuses outside the counted list), requested leave, and approved leave that lowered the day.
   */
  async dayExtras(
    tenantId: string,
    userIds: readonly string[],
    firstDay: string,
    lastDay: string,
  ): Promise<Map<string, { markers: MatrixMarker[]; leave: 'FULL' | 'HALF' | null }>> {
    const out = new Map<string, { markers: MatrixMarker[]; leave: 'FULL' | 'HALF' | null }>();
    if (userIds.length === 0) return out;
    const [markers, absences] = await Promise.all([
      this.db
        .selectFrom('resource_allocations')
        .select(['user_id', 'allocation_date', 'project_name', 'hours', 'note'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', 'in', [...userIds])
        .where('allocation_date', '>=', firstDay)
        .where('allocation_date', '<=', lastDay)
        .where('counts_as_work', '=', 0)
        .orderBy('project_name')
        .execute(),
      this.db
        .selectFrom('user_absences')
        .select(['user_id', 'absence_date', 'portion', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', 'in', [...userIds])
        .where('absence_date', '>=', firstDay)
        .where('absence_date', '<=', lastDay)
        .execute(),
    ]);
    const entry = (key: string) => {
      let e = out.get(key);
      if (!e) out.set(key, (e = { markers: [], leave: null }));
      return e;
    };
    for (const m of markers) {
      const held = (m.note ?? '').startsWith('Held');
      entry(`${m.user_id}|${m.allocation_date}`).markers.push({ kind: held ? 'HELD' : 'NOT_COUNTED', title: m.project_name, hours: Number(m.hours), note: m.note });
    }
    for (const a of absences) {
      const e = entry(`${a.user_id}|${a.absence_date}`);
      if (a.status === 'APPROVED') {
        if (e.leave !== 'FULL') e.leave = a.portion;
      } else {
        e.markers.push({ kind: 'LEAVE_REQUESTED', title: a.portion === 'HALF' ? 'Half-day leave requested' : 'Leave requested', hours: 0, note: 'Not approved yet; time not taken off' });
      }
    }
    return out;
  }

  /** How old the tracker data is, while the sync is on; null otherwise. */
  private async trackerDataAge(tenantId: string): Promise<{ asOf: string | null; stale: boolean } | null> {
    const settings = trackerSettings(this.config);
    // Only the tracker's company sees the "old data" banner (security review H3).
    if (settings.sync !== 'on' || !(await isTrackerCompany(this.db, settings.emailDomain, tenantId))) return null;
    const state = await this.db.selectFrom('tracker_sync_state').select('last_success_at').where('tenant_id', '=', tenantId).executeTakeFirst();
    const asOf = state?.last_success_at ? new Date(state.last_success_at) : null;
    const staleAfterMs = 3 * settings.nearMinutes * 60_000;
    return { asOf: asOf?.toISOString() ?? null, stale: !asOf || clock.ms() - asOf.getTime() > staleAfterMs };
  }

  /**
   * Project and learning blocks per `userId|date` between two dates, as the matrix shows them. A learning
   * block is `completed` when it is marked done or its course has been passed. Shared with the Bench
   * utilization report (ADR-019), so both use the same hours.
   */
  async dayBlocks(tenantId: string, userIds: readonly string[], firstDay: string, lastDay: string): Promise<Map<string, DayBlock[]>> {
    const byUserDay = new Map<string, DayBlock[]>();
    if (userIds.length === 0) return byUserDay;
    const [allocations, blocks] = await Promise.all([
      this.db
        .selectFrom('resource_allocations')
        .select(['user_id', 'allocation_date', 'project_name', 'hours'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', 'in', [...userIds])
        .where('allocation_date', '>=', firstDay)
        .where('allocation_date', '<=', lastDay)
        // Holds and bookings on statuses that do not count leave the time free (ADR-033); shown as markers.
        .where('counts_as_work', '=', 1)
        .orderBy('project_name')
        .execute(),
      this.db
        .selectFrom('learning_schedule_blocks as b')
        .innerJoin('courses as c', 'c.id', 'b.course_id')
        .leftJoin('enrollments as e', (j) =>
          j.onRef('e.assignment_id', '=', 'b.assignment_id').onRef('e.course_id', '=', 'b.course_id'),
        )
        .select(['b.user_id', 'b.schedule_date', 'b.planned_hours', 'b.block_type', 'b.status', 'c.title', 'e.progress_pct', 'e.id as enrollment_id', 'e.status as enrollment_status'])
        .where('b.tenant_id', '=', tenantId)
        .where('b.user_id', 'in', [...userIds])
        .where('b.schedule_date', '>=', firstDay)
        .where('b.schedule_date', '<=', lastDay)
        .where('b.status', '<>', 'SKIPPED')
        .orderBy('c.title')
        .execute(),
    ]);
    const push = (userId: string, date: string, block: DayBlock) => {
      const key = `${userId}|${date}`;
      const list = byUserDay.get(key) ?? [];
      list.push(block);
      byUserDay.set(key, list);
    };
    for (const a of allocations) push(a.user_id, a.allocation_date, { kind: 'PROJECT', title: a.project_name, hours: Number(a.hours), completed: false });
    for (const b of blocks) {
      push(b.user_id, b.schedule_date, {
        kind: 'LEARNING',
        title: b.title,
        hours: Number(b.planned_hours),
        status: b.status,
        blockType: b.block_type,
        progressPct: b.progress_pct === null ? undefined : Number(b.progress_pct),
        ...(b.enrollment_id ? { enrollmentId: b.enrollment_id } : {}),
        completed: b.status === 'COMPLETED' || b.enrollment_status === 'PASSED',
      });
    }
    return byUserDay;
  }
}
