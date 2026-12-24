import { Inject, Injectable } from '@nestjs/common';
import {
  capacityForDay,
  DEFAULT_WORK_WEEK,
  roundHours,
  type WorkPattern,
  type WorkPatternInput,
  type WorkPatternsResponse,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork, type UowContext } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import { ScopeService } from '../iam/scope.service';
import { HolidayService } from './holiday.service';
import { clock } from '../../common/clock';
import { companyToday } from '../../common/company-time';

interface PatternRow {
  user_id: string;
  effective_from: string;
  hours: number[];
}

/** userId → date → working hours that day. */
export type CapacityMap = Map<string, Map<string, number>>;

/**
 * Per-employee working hours (ADR-009). Only exceptions are stored; everyone else works the
 * default 8 hours Monday to Friday. A pattern applies from `effective_from` until a later one.
 */
@Injectable()
export class WorkPatternService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly holidays: HolidayService,
  ) {}

  /**
   * Working hours for each user on each date: the pattern for that weekday (default 8), 0 on weekends and
   * public holidays, lowered by approved leave from the resource tracker (full day 0, half day half;
   * ADR-033). Pass a transaction to read inside it.
   */
  async capacityMap(tenantId: string, userIds: readonly string[], dates: readonly string[], db: Kysely<Database> = this.db): Promise<CapacityMap> {
    const out = await this.hoursMap(tenantId, userIds, dates, db, true);
    if (out.size === 0) return out;
    const sorted = [...dates].sort();
    const leave = await this.approvedLeave(tenantId, userIds, sorted[0]!, sorted[sorted.length - 1]!, db);
    for (const [key, portion] of leave) {
      const [userId, date] = key.split('|') as [string, string];
      const perDate = out.get(userId);
      const hours = perDate?.get(date);
      if (perDate && hours !== undefined) perDate.set(date, portion === 'FULL' ? 0 : roundHours(hours / 2));
    }
    return out;
  }

  /**
   * The work pattern's hours for each user on each date (0 on weekends), ignoring public holidays and leave:
   * the "SkillForge day" a tracker percentage is applied to (ADR-033).
   */
  patternMap(tenantId: string, userIds: readonly string[], dates: readonly string[], db: Kysely<Database> = this.db): Promise<CapacityMap> {
    return this.hoursMap(tenantId, userIds, dates, db, false);
  }

  /** Approved leave per `userId|date`: FULL or HALF (FULL wins when both exist). */
  async approvedLeave(tenantId: string, userIds: readonly string[], from: string, to: string, db: Kysely<Database> = this.db): Promise<Map<string, 'FULL' | 'HALF'>> {
    const out = new Map<string, 'FULL' | 'HALF'>();
    if (userIds.length === 0) return out;
    const rows = await db
      .selectFrom('user_absences')
      .select(['user_id', 'absence_date', 'portion'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', 'in', [...userIds])
      .where('absence_date', '>=', from)
      .where('absence_date', '<=', to)
      .where('status', '=', 'APPROVED')
      .execute();
    for (const r of rows) {
      const key = `${r.user_id}|${r.absence_date}`;
      if (out.get(key) !== 'FULL') out.set(key, r.portion);
    }
    return out;
  }

  private async hoursMap(tenantId: string, userIds: readonly string[], dates: readonly string[], db: Kysely<Database>, withHolidays: boolean): Promise<CapacityMap> {
    const out: CapacityMap = new Map();
    if (userIds.length === 0 || dates.length === 0) return out;
    const sorted = [...dates].sort();
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    const [holidaySet, rows] = await Promise.all([
      withHolidays ? this.holidays.dateSet(tenantId, first, last) : Promise.resolve(new Set<string>()),
      db
        .selectFrom('work_patterns')
        .select(['user_id', 'effective_from', 'mon_hours', 'tue_hours', 'wed_hours', 'thu_hours', 'fri_hours'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', 'in', [...userIds])
        .where('effective_from', '<=', last)
        .orderBy('user_id')
        .orderBy('effective_from')
        .execute(),
    ]);
    const byUser = new Map<string, PatternRow[]>();
    for (const r of rows) {
      const list = byUser.get(r.user_id) ?? [];
      list.push({ user_id: r.user_id, effective_from: r.effective_from, hours: toHours(r) });
      byUser.set(r.user_id, list);
    }
    for (const userId of userIds) {
      const patterns = byUser.get(userId) ?? [];
      const perDate = new Map<string, number>();
      for (const date of dates) {
        perDate.set(date, capacityForDay(date, { isHoliday: holidaySet.has(date), week: weekOn(patterns, date) }));
      }
      out.set(userId, perDate);
    }
    return out;
  }

  /** Hours in force on `date` for each user (default week when none). Pass a transaction to read inside it. */
  async weeksOn(tenantId: string, userIds: readonly string[], date: string, db: Kysely<Database> = this.db): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (userIds.length === 0) return out;
    const rows = await db
      .selectFrom('work_patterns')
      .select(['user_id', 'effective_from', 'mon_hours', 'tue_hours', 'wed_hours', 'thu_hours', 'fri_hours'])
      .where('tenant_id', '=', tenantId)
      .where('user_id', 'in', [...userIds])
      .where('effective_from', '<=', date)
      .orderBy('effective_from')
      .execute();
    for (const id of userIds) out.set(id, [...DEFAULT_WORK_WEEK]);
    for (const r of rows) out.set(r.user_id, toHours(r));
    return out;
  }

  /** `today` defaults to today in the company time zone (ADR-030). */
  async list(actor: Actor, userId: string, today?: string): Promise<WorkPatternsResponse> {
    today ??= await companyToday(this.db, actor.tenantId);
    await this.assertVisible(actor, userId);
    const rows = await this.db
      .selectFrom('work_patterns')
      .select(['id', 'effective_from', 'mon_hours', 'tue_hours', 'wed_hours', 'thu_hours', 'fri_hours', 'created_at'])
      .where('tenant_id', '=', actor.tenantId)
      .where('user_id', '=', userId)
      .orderBy('effective_from', 'desc')
      .execute();
    const patterns: WorkPattern[] = rows.map((r) => ({
      id: r.id,
      effectiveFrom: r.effective_from,
      hours: toHours(r),
      createdAt: new Date(r.created_at as unknown as string | Date).toISOString(),
    }));
    const current = patterns.find((p) => p.effectiveFrom <= today)?.hours ?? [...DEFAULT_WORK_WEEK];
    return { current, patterns };
  }

  /** Sets an employee's hours from `effectiveFrom` on. The same date replaces that day's pattern. */
  async set(actor: Actor, userId: string, input: WorkPatternInput, meta: RequestMeta): Promise<WorkPattern> {
    await this.scope.assertCanActOnUser(actor, userId);
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const user = await ctx.tx
        .selectFrom('users')
        .select(['id', 'full_name'])
        .where('id', '=', userId)
        .where('tenant_id', '=', actor.tenantId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (!user) throw AppError.notFound('Employee');
      return this.setInTransaction(ctx, actor, userId, input);
    });
  }

  /**
   * Saves a pattern inside the caller's transaction, with its audit entry. The caller has checked
   * the employee exists and that the actor may act on them (used by the people import, ADR-020).
   */
  async setInTransaction(ctx: UowContext, actor: Pick<Actor, 'tenantId' | 'userId'>, userId: string, input: WorkPatternInput): Promise<WorkPattern> {
    const hours = input.hours.map(roundHours);
    const previous = await ctx.tx
      .selectFrom('work_patterns')
      .select(['mon_hours', 'tue_hours', 'wed_hours', 'thu_hours', 'fri_hours'])
      .where('user_id', '=', userId)
      .where('effective_from', '<=', input.effectiveFrom)
      .orderBy('effective_from', 'desc')
      .executeTakeFirst();
    await ctx.tx.deleteFrom('work_patterns').where('user_id', '=', userId).where('effective_from', '=', input.effectiveFrom).execute();

    const id = newId();
    const [mon, tue, wed, thu, fri] = hours as [number, number, number, number, number];
    await ctx.tx
      .insertInto('work_patterns')
      .values({
        id,
        tenant_id: actor.tenantId,
        user_id: userId,
        effective_from: input.effectiveFrom,
        mon_hours: mon,
        tue_hours: tue,
        wed_hours: wed,
        thu_hours: thu,
        fri_hours: fri,
        created_by: actor.userId,
      })
      .execute();
    await ctx.audit({
      action: 'work_pattern.set',
      resourceType: 'user',
      resourceId: userId,
      details: { effectiveFrom: input.effectiveFrom, hours, previousHours: previous ? toHours(previous) : [...DEFAULT_WORK_WEEK] },
    });
    return { id, effectiveFrom: input.effectiveFrom, hours, createdAt: clock.now().toISOString() };
  }

  private async assertVisible(actor: Actor, userId: string): Promise<void> {
    const v = await this.scope.visibility(actor);
    const exists = await this.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', userId)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!exists || (!v.all && !v.userIds.includes(userId))) throw AppError.notFound('Employee');
  }
}

function toHours(r: { mon_hours: number; tue_hours: number; wed_hours: number; thu_hours: number; fri_hours: number }): number[] {
  return [r.mon_hours, r.tue_hours, r.wed_hours, r.thu_hours, r.fri_hours].map((h) => roundHours(Number(h)));
}

/** The pattern in force on `date`, or null for the default week. `patterns` is sorted by effective_from. */
function weekOn(patterns: readonly PatternRow[], date: string): number[] | null {
  let found: number[] | null = null;
  for (const p of patterns) {
    if (p.effective_from <= date) found = p.hours;
    else break;
  }
  return found;
}
