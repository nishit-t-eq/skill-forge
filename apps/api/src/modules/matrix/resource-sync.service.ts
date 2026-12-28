import { Inject, Injectable } from '@nestjs/common';
import {
  addDays,
  resourceSyncRecordProblems,
  resourceSyncRecordSchema,
  resourceSyncRecordWarnings,
  type ResourceSyncRecordResult,
  type ResourceSyncResponse,
} from '@skillforge/shared';
import { sql, type Kysely } from 'kysely';
import type { RequestMeta } from '../../common/actor';
import { companyToday } from '../../common/company-time';
import { UnitOfWork, type UowActor } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import type { Database } from '../../db/types';
import type { Visibility } from '../iam/scope.service';
import { newId } from '../../db/ids';

/** Who is syncing: an API key (whole company) or a signed-in user with integration:resource-sync (their scope). */
export interface ResourceSyncCaller {
  actor: UowActor;
  visibility: Visibility;
  /** Recorded in the audit entry when the call came with an API key. */
  apiKey?: { id: string; name: string };
}

/** One synced day row for one project. The optional fields come from the resource tracker pull (ADR-033). */
export interface SyncedDayRow {
  date: string;
  project: string;
  hours: number;
  /** false: a marker (hold, or a project status that does not count) that leaves the time free. Default true. */
  countsAsWork?: boolean;
  note?: string | null;
  externalRef?: string | null;
  billable?: boolean | null;
}

/** A hand-typed row that a synced row replaced (same person, day and project). */
export interface ReplacedManualRow {
  date: string;
  project: string;
  hours: number;
}

const asText = (v: unknown) => (typeof v === 'string' ? v.slice(0, 190) : null);

/** Most replaced rows listed in one audit entry; the count is always complete. */
const MAX_LISTED_REPLACED = 50;

/**
 * Replaces one person's synced allocations for one week (Monday to Sunday) inside the caller's transaction.
 * The source system is the master for project time (ADR-033 item 8), so a hand-typed (MANUAL) row on the
 * same day and project as a synced row is deleted first and returned, instead of breaking the unique key
 * `uq_alloc_day_project` and undoing the whole call. Rows for the same project and day are added up.
 * Shared by the push endpoint and the resource tracker pull.
 */
export async function replaceSyncedWeek(
  tx: Kysely<Database>,
  tenantId: string,
  userId: string,
  weekStart: string,
  rows: readonly SyncedDayRow[],
): Promise<{ written: number; replaced: ReplacedManualRow[] }> {
  const weekEnd = addDays(weekStart, 6);
  await tx
    .deleteFrom('resource_allocations')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source', '=', 'RESOURCE_SYNC')
    .where('allocation_date', '>=', weekStart)
    .where('allocation_date', '<=', weekEnd)
    .execute();
  // MySQL compares project names without case, accents or trailing spaces (utf8mb4_0900_ai_ci), like the
  // unique key, so rows are merged the same way (the first spelling is kept).
  const norm = (date: string, project: string) =>
    `${date}|${project.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase()}`;
  // A row that counts as work wins over a marker (a hold) on the same day and project; rows of the same kind add
  // up (security review L11: a hold must never swallow counted hours).
  const merged = new Map<string, SyncedDayRow>();
  const counts = (r: SyncedDayRow) => r.countsAsWork !== false;
  for (const d of rows) {
    const key = norm(d.date, d.project);
    const prev = merged.get(key);
    if (!prev) merged.set(key, d);
    else if (counts(d) && !counts(prev)) merged.set(key, { ...d, project: prev.project });
    else if (counts(d) === counts(prev)) merged.set(key, { ...prev, hours: Math.round((prev.hours + d.hours) * 100) / 100 });
  }
  if (merged.size === 0) return { written: 0, replaced: [] };
  const manual = await tx
    .selectFrom('resource_allocations')
    .select(['id', 'allocation_date', 'project_name', 'hours'])
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source', '=', 'MANUAL')
    .where('allocation_date', '>=', weekStart)
    .where('allocation_date', '<=', weekEnd)
    .forUpdate()
    .execute();
  const wanted = new Set(merged.keys());
  const clashing = manual.filter((m) => wanted.has(norm(m.allocation_date, m.project_name)));
  if (clashing.length > 0) {
    await tx.deleteFrom('resource_allocations').where('id', 'in', clashing.map((m) => m.id)).execute();
  }
  await tx
    .insertInto('resource_allocations')
    .values(
      [...merged.values()].map((d) => ({
        id: newId(),
        tenant_id: tenantId,
        user_id: userId,
        allocation_date: d.date,
        project_name: d.project,
        hours: d.hours,
        counts_as_work: d.countsAsWork === false ? 0 : 1,
        note: d.note ?? null,
        external_ref: d.externalRef ?? null,
        billable: d.billable === undefined || d.billable === null ? null : d.billable ? 1 : 0,
        source: 'RESOURCE_SYNC' as const,
      })),
    )
    .execute();
  return {
    written: merged.size,
    replaced: clashing
      .map((m) => ({ date: m.allocation_date, project: m.project_name, hours: Number(m.hours) }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.project.localeCompare(b.project)),
  };
}

/**
 * Runs `fn` inside a savepoint of the caller's transaction: if it throws, only its own writes are undone
 * and the error is returned, so the other records of the call still count (ADR-033 item 8).
 */
export async function inSavepoint<T>(tx: Kysely<Database>, name: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  await sql`SAVEPOINT ${sql.raw(name)}`.execute(tx);
  try {
    const value = await fn();
    await sql`RELEASE SAVEPOINT ${sql.raw(name)}`.execute(tx);
    return { ok: true, value };
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT ${sql.raw(name)}`.execute(tx);
    await sql`RELEASE SAVEPOINT ${sql.raw(name)}`.execute(tx);
    return { ok: false, error };
  }
}

/** A short reason for a failed record, without SQL or values. */
export function failureReason(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  return code ? `Could not be saved (database error ${code}); the other records were saved.` : 'Could not be saved; the other records were saved.';
}

/**
 * Inbound bench/allocation sync (master spec 13.2, ADR-023, fixed by ADR-033 item 8). For each record:
 * matches the person by email in the company, sets their resource model when the record's week is the
 * current week, and replaces their RESOURCE_SYNC allocations for that week (sending the same week again
 * replaces, never adds). A hand-typed row on the same day and project is replaced and reported. Each record
 * runs in its own savepoint and gets its own status; one bad record does not stop the others.
 */
@Injectable()
export class ResourceSyncService {
  constructor(
    private readonly uow: UnitOfWork,
    @Inject(DB) private readonly db: DB,
  ) {}

  async sync(caller: ResourceSyncCaller, records: unknown[], meta: RequestMeta): Promise<ResourceSyncResponse> {
    const tenantId = caller.actor.tenantId;
    const today = await companyToday(this.db, tenantId);
    return this.uow.run(caller.actor, meta, async (ctx) => {
      const results: ResourceSyncRecordResult[] = [];
      const replacedAll: (ReplacedManualRow & { employee_email: string })[] = [];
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
        const outcome = await inSavepoint(ctx.tx, 'sf_rec', async () => {
          // Only the current week sets the model, so a call with several weeks does not let the last one win.
          if (today >= weekStart && today <= addDays(weekStart, 6)) {
            await ctx.tx.updateTable('users').set({ resource_model: rec.model }).where('id', '=', user.id).execute();
          }
          const written = await replaceSyncedWeek(ctx.tx, tenantId, user.id, weekStart, rec.daily_allocations);
          // The tracker pull's fingerprint no longer describes this week: its next run rewrites it (review L11).
          await ctx.tx.deleteFrom('tracker_sync_fingerprints').where('tenant_id', '=', tenantId).where('user_id', '=', user.id).where('week_start', '=', weekStart).execute();
          await ctx.emit({
            aggregateType: 'user',
            aggregateId: user.id,
            eventType: 'resource.allocation_synced',
            payload: { weekStart, model: rec.model, days: written.written, replacedManualRows: written.replaced.length },
          });
          return written;
        });
        if (!outcome.ok) {
          results.push({ ...base, employee_email: email, status: 'failed', reasons: [failureReason(outcome.error)] });
          continue;
        }
        const reasons = resourceSyncRecordWarnings(rec);
        for (const m of outcome.value.replaced) {
          reasons.push(`replaced the hand-typed row on ${m.date} for ${m.project} (${m.hours} h)`);
          replacedAll.push({ ...m, employee_email: email });
        }
        results.push({ ...base, employee_email: email, status: 'updated', reasons });
      }
      const summary = { updated: 0, unknown_employee: 0, invalid: 0, failed: 0 };
      for (const r of results) summary[r.status] += 1;
      await ctx.audit({
        action: 'integration.resource_sync',
        resourceType: 'integration',
        details: {
          records: records.length,
          ...summary,
          ...(replacedAll.length ? { replacedManualRows: replacedAll.length, replaced: replacedAll.slice(0, MAX_LISTED_REPLACED) } : {}),
          ...(caller.apiKey ? { apiKey: caller.apiKey } : {}),
        },
      });
      return { results, summary };
    });
  }
}
