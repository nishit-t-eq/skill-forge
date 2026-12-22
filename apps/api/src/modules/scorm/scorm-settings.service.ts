import { Inject, Injectable } from '@nestjs/common';
import { SCORM_MIN_PASS_MINUTES_DEFAULT, type ScormSettingsInput, type ScormSettingsView } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';

export const SCORM_SETTINGS_AUDIT_ACTION = 'scorm_settings.update';

/**
 * Settings → SCORM minimum time (TD-SC8, ADR-029): a SCORM pass reported faster than this waits in the
 * review queue. One value per company, audited with the old and new value.
 */
@Injectable()
export class ScormSettingsService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  async view(actor: Actor): Promise<ScormSettingsView> {
    const t = await this.db.selectFrom('tenants').select('scorm_min_pass_minutes').where('id', '=', actor.tenantId).executeTakeFirstOrThrow();
    return { minPassMinutes: Number(t.scorm_min_pass_minutes), defaultMinPassMinutes: SCORM_MIN_PASS_MINUTES_DEFAULT };
  }

  async update(actor: Actor, meta: RequestMeta, input: ScormSettingsInput): Promise<ScormSettingsView> {
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const t = await ctx.tx.selectFrom('tenants').select('scorm_min_pass_minutes').where('id', '=', actor.tenantId).forUpdate().executeTakeFirstOrThrow();
      const before = Number(t.scorm_min_pass_minutes);
      if (before === input.minPassMinutes) {
        markNothingToAudit(); // saving the same value changes nothing
        return;
      }
      await ctx.tx.updateTable('tenants').set({ scorm_min_pass_minutes: input.minPassMinutes }).where('id', '=', actor.tenantId).execute();
      await ctx.audit({
        action: SCORM_SETTINGS_AUDIT_ACTION,
        resourceType: 'tenant',
        resourceId: actor.tenantId,
        details: { oldMinPassMinutes: before, newMinPassMinutes: input.minPassMinutes },
      });
    });
    return this.view(actor);
  }
}
