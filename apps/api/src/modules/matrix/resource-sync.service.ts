import { Injectable } from '@nestjs/common';
import { addDays, mondayOf, type ResourceSyncInput } from '@skillforge/shared';
import type { Actor, RequestMeta } from '../../common/actor';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { ScopeService } from '../iam/scope.service';
import { newId } from '../../db/ids';

export interface ResourceSyncResult {
  updated: number;
  skipped: { email: string; reason: string }[];
}

/**
 * Inbound bench/allocation sync (spec 13.2). Replaces RESOURCE_SYNC allocations for each
 * employee's week and updates their resource model. Manual allocations are left untouched.
 */
@Injectable()
export class ResourceSyncService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
  ) {}

  async sync(actor: Actor, input: ResourceSyncInput, meta: RequestMeta): Promise<ResourceSyncResult> {
    const visibility = await this.scope.visibility(actor);
    return this.uow.run(toUowActor(actor), meta, async (ctx) => {
      const result: ResourceSyncResult = { updated: 0, skipped: [] };
      for (const rec of input.records) {
        const email = rec.employee_email.toLowerCase();
        const user = await ctx.tx
          .selectFrom('users')
          .select(['id'])
          .where('tenant_id', '=', actor.tenantId)
          .where('email', '=', email)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (!user) {
          result.skipped.push({ email, reason: 'unknown employee' });
          continue;
        }
        if (!visibility.all && !visibility.userIds.includes(user.id)) {
          result.skipped.push({ email, reason: 'outside your scope' });
          continue;
        }
        const weekStart = mondayOf(rec.week_start);
        const weekEnd = addDays(weekStart, 6);
        const outside = rec.daily_allocations.find((d) => d.date < weekStart || d.date > weekEnd);
        if (outside) {
          result.skipped.push({ email, reason: `allocation date ${outside.date} is outside week ${weekStart}` });
          continue;
        }
        await ctx.tx.updateTable('users').set({ resource_model: rec.model }).where('id', '=', user.id).execute();
        await ctx.tx
          .deleteFrom('resource_allocations')
          .where('tenant_id', '=', actor.tenantId)
          .where('user_id', '=', user.id)
          .where('source', '=', 'RESOURCE_SYNC')
          .where('allocation_date', '>=', weekStart)
          .where('allocation_date', '<=', weekEnd)
          .execute();
        // Same project twice on one day is summed (unique key is per project per day).
        const merged = new Map<string, { date: string; project: string; hours: number }>();
        for (const d of rec.daily_allocations) {
          const key = `${d.date}|${d.project}`;
          const prev = merged.get(key);
          merged.set(key, { date: d.date, project: d.project, hours: (prev?.hours ?? 0) + d.hours });
        }
        if (merged.size > 0) {
          await ctx.tx
            .insertInto('resource_allocations')
            .values(
              [...merged.values()].map((d) => ({
                id: newId(),
                tenant_id: actor.tenantId,
                user_id: user.id,
                allocation_date: d.date,
                project_name: d.project,
                hours: Math.min(24, d.hours),
                source: 'RESOURCE_SYNC' as const,
              })),
            )
            .execute();
        }
        await ctx.emit({
          aggregateType: 'user',
          aggregateId: user.id,
          eventType: 'resource.allocation_synced',
          payload: { weekStart, model: rec.model, days: merged.size },
        });
        result.updated += 1;
      }
      await ctx.audit({
        action: 'integration.resource_sync',
        resourceType: 'integration',
        details: { records: input.records.length, updated: result.updated, skipped: result.skipped.length },
      });
      return result;
    });
  }
}
