import { Inject, Injectable } from '@nestjs/common';
import type { CreateHolidayInput, HolidaySourceResponse, PublicHoliday } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { isTrackerCompany } from '../integrations/tracker/tracker-company';
import { trackerSettings } from '../integrations/tracker/tracker-settings';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';

/**
 * Company public-holiday calendar (ADR-008). A holiday has no working capacity in the
 * Weekly Matrix and is skipped when learning is scheduled.
 */
@Injectable()
export class HolidayService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * While the resource tracker sync is on (TRACKER_SYNC=on), the company on the tracker's email domain takes
   * its holidays from the tracker and the holiday screen is read-only (ADR-033).
   */
  async source(tenantId: string): Promise<HolidaySourceResponse> {
    // Only while the sync really runs (an incomplete setup does not lock the screen; review L12), and only for
    // the tracker's company (H3).
    const tracker = trackerSettings(this.config);
    if (tracker.sync !== 'on' || !(await isTrackerCompany(this.db, tracker.emailDomain, tenantId))) return { managedByTracker: false, adoptedAt: null };
    const state = await this.db.selectFrom('tracker_sync_state').select('holidays_adopted_at').where('tenant_id', '=', tenantId).executeTakeFirst();
    return { managedByTracker: true, adoptedAt: state?.holidays_adopted_at ? new Date(state.holidays_adopted_at).toISOString() : null };
  }

  private async assertNotManagedByTracker(tenantId: string): Promise<void> {
    if ((await this.source(tenantId)).managedByTracker) {
      throw AppError.conflict('HOLIDAYS_MANAGED_IN_TRACKER', 'Holidays are managed in the resource tracker while the sync is on. Change them there; SkillForge follows at the next sync.');
    }
  }

  async between(tenantId: string, from: string, to: string): Promise<PublicHoliday[]> {
    const rows = await this.db
      .selectFrom('public_holidays')
      .select(['id', 'holiday_date as date', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('holiday_date', '>=', from)
      .where('holiday_date', '<=', to)
      .orderBy('holiday_date')
      .execute();
    return rows;
  }

  /** Holiday dates in a range, for scheduling. */
  async dateSet(tenantId: string, from: string, to: string): Promise<Set<string>> {
    return new Set((await this.between(tenantId, from, to)).map((h) => h.date));
  }

  async create(actor: Actor, input: CreateHolidayInput, meta: RequestMeta): Promise<PublicHoliday & { affectedTrainingBlocks: number }> {
    const dow = new Date(`${input.date}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) throw AppError.unprocessable('WEEKEND_DATE', 'That date is a weekend, which is already a day off.');
    await this.assertNotManagedByTracker(actor.tenantId);

    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const existing = await ctx.tx
        .selectFrom('public_holidays')
        .select('name')
        .where('tenant_id', '=', actor.tenantId)
        .where('holiday_date', '=', input.date)
        .executeTakeFirst();
      if (existing) throw AppError.conflict('HOLIDAY_EXISTS', `${input.date} is already a holiday (${existing.name}).`);

      const id = newId();
      await ctx.tx
        .insertInto('public_holidays')
        .values({ id, tenant_id: actor.tenantId, holiday_date: input.date, name: input.name, created_by: actor.userId })
        .execute();

      // Training already planned on this day now sits on a day with no capacity; the matrix flags it for re-planning.
      const affected = await ctx.tx
        .selectFrom('learning_schedule_blocks')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('tenant_id', '=', actor.tenantId)
        .where('schedule_date', '=', input.date)
        .where('status', 'in', ['PLANNED', 'IN_PROGRESS'])
        .executeTakeFirstOrThrow();
      const affectedTrainingBlocks = Number(affected.n);

      await ctx.audit({
        action: 'holiday.create',
        resourceType: 'public_holiday',
        resourceId: id,
        details: { date: input.date, name: input.name, affectedTrainingBlocks },
      });
      return { id, date: input.date, name: input.name, affectedTrainingBlocks };
    });
  }

  async remove(actor: Actor, id: string, meta: RequestMeta): Promise<void> {
    await this.assertNotManagedByTracker(actor.tenantId);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const row = await ctx.tx
        .selectFrom('public_holidays')
        .select(['id', 'holiday_date', 'name'])
        .where('id', '=', id)
        .where('tenant_id', '=', actor.tenantId)
        .executeTakeFirst();
      if (!row) throw AppError.notFound('Holiday');
      await ctx.tx.deleteFrom('public_holidays').where('id', '=', row.id).execute();
      await ctx.audit({
        action: 'holiday.delete',
        resourceType: 'public_holiday',
        resourceId: row.id,
        details: { date: row.holiday_date, name: row.name },
      });
    });
  }
}
