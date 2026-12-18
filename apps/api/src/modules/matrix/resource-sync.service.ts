import { Injectable } from '@nestjs/common';
import {
  addDays,
  resourceSyncRecordProblems,
  resourceSyncRecordSchema,
  resourceSyncRecordWarnings,
  type ResourceSyncRecordResult,
  type ResourceSyncResponse,
} from '@skillforge/shared';
import type { RequestMeta } from '../../common/actor';
import { UnitOfWork, type UowActor } from '../../common/unit-of-work';
import type { Visibility } from '../iam/scope.service';
import { newId } from '../../db/ids';

/** Who is syncing: an API key (whole company) or a signed-in user with integration:resource-sync (their scope). */
export interface ResourceSyncCaller {
  actor: UowActor;
  visibility: Visibility;
  /** Recorded in the audit entry when the call came with an API key. */
  apiKey?: { id: string; name: string };
}

const asText = (v: unknown) => (typeof v === 'string' ? v.slice(0, 190) : null);

/**
 * Inbound bench/allocation sync (master spec 13.2, ADR-023). For each record: matches the person by email
 * in the company, sets their resource model, and replaces their RESOURCE_SYNC allocations for that week
 * (sending the same week again replaces, never adds). Manual allocations are left untouched. The Weekly
 * Matrix reads the same tables, so bench hours follow from working hours minus allocations.
 * Each record gets its own status; one bad record does not stop the others.
 */
@Injectable()
export class ResourceSyncService {
  constructor(private readonly uow: UnitOfWork) {}

  async sync(caller: ResourceSyncCaller, records: unknown[], meta: RequestMeta): Promise<ResourceSyncResponse> {
    const tenantId = caller.actor.tenantId;
    return this.uow.run(caller.actor, meta, async (ctx) => {
      const results: ResourceSyncRecordResult[] = [];
      for (const [index, raw] of records.entries()) {
        const r = raw as Record<string, unknown> | null;
        const base = { index, employee_email: asText(r?.employee_email)?.toLowerCase() ?? null, week_start: asText(r?.week_start) };
        const parsed = resourceSyncRecordSchema.safeParse(raw);
        if (!parsed.success) {
          const reasons = parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message));
          results.push({ ...base, status: 'invalid', reasons });
          continue;
        }
        const rec = parsed.data;
        const problems = resourceSyncRecordProblems(rec);
        if (problems.length > 0) {
          results.push({ ...base, status: 'invalid', reasons: problems });
          continue;
        }
        const email = rec.employee_email.toLowerCase();
        const user = await ctx.tx
          .selectFrom('users')
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where('email', '=', email)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        // Someone outside a signed-in caller's scope is reported like an unknown person (no hint they exist).
        if (!user || (!caller.visibility.all && !caller.visibility.userIds.includes(user.id))) {
          results.push({ ...base, status: 'unknown_employee', reasons: [`No person with the email ${email} in this company`] });
          continue;
        }
        const weekStart = rec.week_start;
        const weekEnd = addDays(weekStart, 6);
        await ctx.tx.updateTable('users').set({ resource_model: rec.model }).where('id', '=', user.id).execute();
        await ctx.tx
          .deleteFrom('resource_allocations')
          .where('tenant_id', '=', tenantId)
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
                tenant_id: tenantId,
                user_id: user.id,
                allocation_date: d.date,
                project_name: d.project,
                hours: d.hours,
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
        results.push({ ...base, employee_email: email, status: 'updated', reasons: resourceSyncRecordWarnings(rec) });
      }
      const summary = { updated: 0, unknown_employee: 0, invalid: 0 };
      for (const r of results) summary[r.status] += 1;
      await ctx.audit({
        action: 'integration.resource_sync',
        resourceType: 'integration',
        details: { records: records.length, ...summary, ...(caller.apiKey ? { apiKey: caller.apiKey } : {}) },
      });
      return { results, summary };
    });
  }
}
