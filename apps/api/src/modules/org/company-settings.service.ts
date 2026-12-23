import { Inject, Injectable } from '@nestjs/common';
import { COMPANY_TIME_ZONE_DEFAULT, type CompanySettingsView, type CompanyTimeZoneInput } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { companyTimeZone, forgetCompanyTimeZone, todayInZone } from '../../common/company-time';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';

export const COMPANY_SETTINGS_AUDIT_ACTION = 'company_settings.update';

/**
 * Settings → Company (ADR-030 item 4): the company time zone. One value per company, audited with the
 * old and new value. Everyone signed in reads the zone (the web shows business dates with it).
 */
@Injectable()
export class CompanySettingsService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  async view(actor: Pick<Actor, 'tenantId'>): Promise<CompanySettingsView> {
    const timeZone = await companyTimeZone(this.db, actor.tenantId);
    return { timeZone, defaultTimeZone: COMPANY_TIME_ZONE_DEFAULT, today: todayInZone(timeZone) };
  }

  async update(actor: Actor, meta: RequestMeta, input: CompanyTimeZoneInput): Promise<CompanySettingsView> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const t = await ctx.tx.selectFrom('tenants').select('time_zone').where('id', '=', actor.tenantId).forUpdate().executeTakeFirstOrThrow();
      if (t.time_zone === input.timeZone) {
        markNothingToAudit(); // saving the same value changes nothing
        return;
      }
      await ctx.tx.updateTable('tenants').set({ time_zone: input.timeZone }).where('id', '=', actor.tenantId).execute();
      await ctx.audit({
        action: COMPANY_SETTINGS_AUDIT_ACTION,
        resourceType: 'tenant',
        resourceId: actor.tenantId,
        details: { setting: 'time_zone', oldTimeZone: t.time_zone, newTimeZone: input.timeZone },
      });
    });
    forgetCompanyTimeZone(actor.tenantId);
    return this.view(actor);
  }
}
