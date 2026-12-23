import { createHash } from 'node:crypto';
import {
  autoApplyAllowed,
  countDirectorySync,
  normalizeOrgUnitPath,
  planDirectorySync,
  type DirectoryDepartment,
  type DirectoryOrgUnitLinkInput,
  type DirectoryPerson,
  type DirectorySyncApplyResult,
  type DirectorySyncContext,
  type DirectorySyncCounts,
  type DirectorySyncOverview,
  type DirectorySyncPlan,
  type DirectorySyncPreview,
  type DirectorySyncRunSummary,
  type DirectorySyncTrigger,
} from '@skillforge/shared';
import { sql, type Kysely } from 'kysely';
import type { RequestMeta } from '../../common/actor';
import { clock } from '../../common/clock';
import { AppError } from '../../common/errors';
import type { UnitOfWork, UowActor } from '../../common/unit-of-work';
import type { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import { offboardInTransaction } from '../org/offboarding';
import { settingsView, type DirectorySettings } from './directory-settings';
import { DirectoryError, type DirectorySource } from './google-directory.client';

/** A preview older than this must be run again before it can be applied. */
export const PREVIEW_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHUNK = 500;
const SOURCE = 'google_directory';

/** Mutable holder for the directory source: production fills it from the settings, tests put a fake in. */
export interface DirectorySourceRef {
  current: DirectorySource | null;
}

interface LoadedContext {
  ctx: DirectorySyncContext;
  /** Department id per name, preferring the department linked to an org unit (same rule as the plan). */
  deptIdByName: Map<string, string>;
}

/**
 * Google Directory sync (ADR-027). Every run is a preview first; applying it is a separate step that
 * re-plans in one locked transaction and refuses when anything changed. Used by the API (Sync now) and
 * by the worker (nightly). Reuses the people import rules (ADR-020): never changes roles, passwords or
 * sign-in state; offboarding people missing from the directory is a separate setting, off by default.
 */
export class DirectorySync {
  constructor(
    private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly settings: DirectorySettings,
    private readonly source: DirectorySourceRef,
    /** Signs a person out everywhere, after an offboarding commits (RefreshStore.revokeAllForUser). */
    private readonly signOut: (userId: string) => Promise<void> = async () => {},
  ) {}

  /** The state for this company: `on` only when the settings are complete and name this company's domain. */
  async stateFor(tenantId: string): Promise<{ state: DirectorySettings['state']; problems: string[] }> {
    if (this.settings.state !== 'on') return { state: this.settings.state, problems: this.settings.problems };
    const tenant = await this.db.selectFrom('tenants').select('primary_domain').where('id', '=', tenantId).executeTakeFirstOrThrow();
    if (tenant.primary_domain.toLowerCase() !== this.settings.domain) {
      return { state: 'incomplete', problems: [`GOOGLE_HOSTED_DOMAIN (${this.settings.domain}) is not this company's domain (${tenant.primary_domain}).`] };
    }
    if (!this.source.current) return { state: 'incomplete', problems: ['The directory reader is not set up.'] };
    return { state: 'on', problems: [] };
  }

  async overview(tenantId: string): Promise<DirectorySyncOverview> {
    const { state, problems } = await this.stateFor(tenantId);
    const runs = await this.db
      .selectFrom('directory_sync_runs as r')
      .leftJoin('users as s', 's.id', 'r.started_by')
      .leftJoin('users as a', 'a.id', 'r.applied_by')
      .select(['r.id', 'r.trigger_type', 'r.status', 'r.started_at', 'r.applied_at', 'r.counts', 'r.error_message', 's.full_name as started_name', 'a.full_name as applied_name'])
      .where('r.tenant_id', '=', tenantId)
      .orderBy('r.started_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(10)
      .execute();
    const summaries: DirectorySyncRunSummary[] = runs.map((r) => ({
      id: r.id,
      trigger: r.trigger_type,
      status: r.status,
      startedAt: r.started_at.toISOString(),
      startedBy: r.started_name ?? (r.trigger_type === 'NIGHTLY' ? 'Nightly sync' : null),
      appliedAt: r.applied_at?.toISOString() ?? null,
      appliedBy: r.applied_at ? (r.applied_name ?? 'Nightly sync') : null,
      counts: (r.counts as DirectorySyncCounts | null) ?? null,
      error: r.error_message,
    }));
    const latest = runs[0];
    let pending: DirectorySyncPreview | null = null;
    if (state === 'on' && latest && latest.status === 'PREVIEWED' && fresh(latest.started_at)) {
      pending = await this.previewOf(tenantId, latest.id);
    }
    const departments = await this.departments(this.db, tenantId);
    return { state, problems, settings: settingsView(this.settings), runs: summaries, pending, departments };
  }

  /** Reads the directory and stores a preview. Nothing about people changes. */
  async startRun(actor: UowActor, trigger: DirectorySyncTrigger, meta: RequestMeta | null): Promise<DirectorySyncPreview> {
    await this.assertOn(actor.tenantId);
    const runId = newId();
    const startedAt = clock.now();
    let people: DirectoryPerson[];
    try {
      people = await this.source.current!.listPeople(this.settings.domain!);
      if (!people.some((p) => !p.suspended)) throw new DirectoryError('The directory answered with no active people, so nothing was planned. Check GOOGLE_HOSTED_DOMAIN and the admin email.');
    } catch (err) {
      const message = err instanceof DirectoryError ? err.message : 'Unexpected error while reading the directory. See the server log.';
      await this.uow.run(actor, meta, async (ctx) => {
        await ctx.tx
          .insertInto('directory_sync_runs')
          .values({ id: runId, tenant_id: actor.tenantId, trigger_type: trigger, status: 'FAILED', started_by: actor.userId, started_at: startedAt, error_message: message.slice(0, 500) })
          .execute();
        await ctx.audit({ action: 'directory_sync.preview', resourceType: 'directory_sync_run', resourceId: runId, details: { trigger, failed: true, error: message.slice(0, 500) } });
      });
      if (err instanceof DirectoryError) throw AppError.unprocessable('DIRECTORY_SYNC_FAILED', message);
      throw err;
    }
    await this.uow.run(actor, meta, async (ctx) => {
      const loaded = await this.loadContext(ctx.tx, actor.tenantId, false);
      const c = countDirectorySync(planDirectorySync(people, loaded.ctx));
      // Only the newest preview can be applied; older ones lose their copy of the directory.
      await ctx.tx
        .updateTable('directory_sync_runs')
        .set({ status: 'REPLACED', snapshot: null })
        .where('tenant_id', '=', actor.tenantId)
        .where('status', '=', 'PREVIEWED')
        .execute();
      await ctx.tx
        .insertInto('directory_sync_runs')
        .values({
          id: runId,
          tenant_id: actor.tenantId,
          trigger_type: trigger,
          status: 'PREVIEWED',
          started_by: actor.userId,
          started_at: startedAt,
          counts: JSON.stringify(c),
          snapshot: JSON.stringify(people),
        })
        .execute();
      await ctx.audit({ action: 'directory_sync.preview', resourceType: 'directory_sync_run', resourceId: runId, details: { trigger, counts: c } });
    });
    return (await this.previewOf(actor.tenantId, runId))!;
  }

  /** Applies a preview. Re-plans in a locked transaction and refuses when the outcome changed. */
  async apply(actor: UowActor, runId: string, token: string, meta: RequestMeta | null): Promise<DirectorySyncApplyResult> {
    await this.assertOn(actor.tenantId);
    const leaverIds: string[] = [];
    const result = await this.uow.run(actor, meta, async (ctx) => {
      const run = await ctx.tx
        .selectFrom('directory_sync_runs')
        .select(['id', 'status', 'started_at', 'snapshot'])
        .where('id', '=', runId)
        .where('tenant_id', '=', actor.tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!run) throw AppError.notFound('Sync run');
      if (run.status !== 'PREVIEWED' || !run.snapshot) {
        throw AppError.conflict('DIRECTORY_SYNC_CHANGED', 'This preview can no longer be applied. Run Sync now again, check it, then apply.');
      }
      if (!fresh(run.started_at)) {
        throw AppError.conflict('DIRECTORY_SYNC_CHANGED', 'This preview is more than a day old. Run Sync now again, check it, then apply.');
      }
      const loaded = await this.loadContext(ctx.tx, actor.tenantId, true);
      const plan = planDirectorySync(run.snapshot as DirectoryPerson[], loaded.ctx);
      if (planToken(runId, plan) !== token) {
        throw AppError.conflict('DIRECTORY_SYNC_CHANGED', 'Something changed since the preview. It has been worked out again: check it, then apply.');
      }
      const counts = countDirectorySync(plan);
      const deptId = (name: string) => loaded.deptIdByName.get(name.toLowerCase())!;
      const now = clock.now();

      // 1. New people: employees with no password; Google sign-in works for them at once.
      const writes = plan.rows.flatMap((r) => (r.write ? [r.write] : []));
      const idByEmail = new Map(loaded.ctx.users.filter((u) => !u.deleted).map((u) => [u.email.toLowerCase(), u.id]));
      const created = writes.filter((w) => w.userId === null).map((w) => ({ ...w, userId: newId() }));
      for (const w of created) idByEmail.set(w.email, w.userId);
      if (created.length > 0) {
        const employeeRole = await ctx.tx.selectFrom('roles').select('id').where('tenant_id', '=', actor.tenantId).where('code', '=', 'EMPLOYEE').executeTakeFirstOrThrow();
        for (let i = 0; i < created.length; i += CHUNK) {
          const batch = created.slice(i, i + CHUNK);
          await ctx.tx
            .insertInto('users')
            .values(
              batch.map((w) => ({
                id: w.userId,
                tenant_id: actor.tenantId,
                email: w.email,
                full_name: w.fullName!,
                job_title: w.jobTitle ?? null,
                department_id: w.department ? deptId(w.department) : null,
                google_sub: w.googleSub ?? null,
              })),
            )
            .execute();
          await ctx.tx
            .insertInto('user_roles')
            .values(batch.map((w) => ({ id: newId(), user_id: w.userId, role_id: employeeRole.id, scope_type: 'SELF' as const, assigned_by: actor.userId })))
            .execute();
        }
      }

      // 2. Changed details. Never status, roles, passwords or lock state.
      const updated = writes.filter((w) => w.userId !== null);
      for (const w of updated) {
        const set = {
          ...(w.fullName !== undefined ? { full_name: w.fullName } : {}),
          ...(w.jobTitle !== undefined ? { job_title: w.jobTitle } : {}),
          ...(w.department !== undefined ? { department_id: deptId(w.department) } : {}),
          ...(w.googleSub !== undefined ? { google_sub: w.googleSub } : {}),
        };
        if (Object.keys(set).length > 0) await ctx.tx.updateTable('users').set(set).where('id', '=', w.userId!).execute();
      }

      // 3. Managers, once everyone exists.
      for (const w of [...created, ...updated]) {
        if (w.managerEmail) await ctx.tx.updateTable('users').set({ manager_id: idByEmail.get(w.managerEmail)! }).where('id', '=', w.userId!).execute();
      }

      // 4. Offboarding, only when GOOGLE_DIRECTORY_OFFBOARD_MISSING is on: the same steps as Deactivate on
      //    the People screen (ADR-030): open assignments cancelled, reports moved up, one user.offboard audit
      //    entry each. Sessions end after the commit; history is kept.
      const leaving = plan.leavers.filter((l) => l.action === 'OFFBOARD');
      for (const l of leaving) {
        await offboardInTransaction(ctx, {
          tenantId: actor.tenantId,
          userId: l.userId,
          actorUserId: actor.userId,
          auditDetails: { syncRunId: runId, source: SOURCE, reason: l.reason },
        });
        leaverIds.push(l.userId);
      }

      // 5. One audit entry per person, linked to this run.
      for (const w of created) {
        await ctx.audit({
          action: 'user.create',
          resourceType: 'user',
          resourceId: w.userId,
          details: {
            syncRunId: runId,
            source: SOURCE,
            fields: { email: w.email, fullName: w.fullName ?? null, jobTitle: w.jobTitle ?? null, department: w.department ?? null, manager: w.managerEmail ?? null, googleAccountLinked: Boolean(w.googleSub) },
          },
        });
      }
      const before = new Map(loaded.ctx.users.map((u) => [u.id, u]));
      for (const w of updated) {
        const old = before.get(w.userId!)!;
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        const track = (field: string, from: unknown, to: unknown) => {
          if (to !== undefined) changes[field] = { from, to };
        };
        track('fullName', old.fullName, w.fullName);
        track('jobTitle', old.jobTitle, w.jobTitle);
        track('department', old.department, w.department);
        track('manager', old.managerEmail, w.managerEmail);
        if (w.googleSub !== undefined) changes.googleAccount = { from: null, to: 'linked' };
        await ctx.audit({ action: 'user.update', resourceType: 'user', resourceId: w.userId!, details: { syncRunId: runId, source: SOURCE, changes } });
      }

      const result: DirectorySyncApplyResult = { runId, created: created.length, updated: updated.length, offboarded: leaving.length, skipped: counts.error };
      await ctx.audit({
        action: 'user.directory_sync',
        resourceType: 'directory_sync_run',
        resourceId: runId,
        details: { syncRunId: runId, ...counts, created: result.created, updated: result.updated, offboarded: result.offboarded },
      });
      await ctx.tx
        .updateTable('directory_sync_runs')
        .set({ status: 'APPLIED', applied_by: actor.userId, applied_at: now, counts: JSON.stringify(counts), snapshot: null })
        .where('id', '=', runId)
        .execute();
      return result;
    });
    for (const id of leaverIds) await this.signOut(id);
    return result;
  }

  /** Links an org unit to a department (or removes the link). One department per org unit. */
  async linkOrgUnit(actor: UowActor, input: DirectoryOrgUnitLinkInput, meta: RequestMeta | null): Promise<DirectoryDepartment[]> {
    const path = normalizeOrgUnitPath(input.orgUnitPath);
    await this.uow.run(actor, meta, async (ctx) => {
      if (input.departmentId) {
        const dept = await ctx.tx
          .selectFrom('departments')
          .select('id')
          .where('id', '=', input.departmentId)
          .where('tenant_id', '=', actor.tenantId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst();
        if (!dept) throw AppError.notFound('Department');
      }
      const previous = await ctx.tx
        .selectFrom('departments')
        .select(['id', 'google_org_unit_path'])
        .where('tenant_id', '=', actor.tenantId)
        .where((eb) => eb.or([eb('google_org_unit_path', '=', path), ...(input.departmentId ? [eb('id', '=', input.departmentId)] : [])]))
        .execute();
      await ctx.tx.updateTable('departments').set({ google_org_unit_path: null }).where('tenant_id', '=', actor.tenantId).where('google_org_unit_path', '=', path).execute();
      if (input.departmentId) await ctx.tx.updateTable('departments').set({ google_org_unit_path: path }).where('id', '=', input.departmentId).execute();
      await ctx.audit({
        action: 'department.link_org_unit',
        resourceType: 'department',
        resourceId: input.departmentId ?? previous.find((d) => d.google_org_unit_path === path)?.id ?? undefined,
        details: { orgUnitPath: path, departmentId: input.departmentId, previous: previous.map((d) => ({ departmentId: d.id, orgUnitPath: d.google_org_unit_path })) },
      });
    });
    return this.departments(this.db, actor.tenantId);
  }

  /**
   * The nightly run (worker). Once a day after GOOGLE_DIRECTORY_SYNC_HOUR_UTC: a preview for each company
   * on the configured domain; applied at once only when GOOGLE_DIRECTORY_AUTO_APPLY is on and it would
   * offboard at most a quarter of the active people.
   */
  async nightly(): Promise<{ tenantId: string; runId: string | null; applied: boolean; error: string | null }[]> {
    if (this.settings.state !== 'on' || !this.source.current) return [];
    const now = clock.now();
    if (now.getUTCHours() < this.settings.nightlyHourUtc) return [];
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), this.settings.nightlyHourUtc));
    const tenants = await this.db.selectFrom('tenants').select('id').where('primary_domain', '=', this.settings.domain!).execute();
    const out: { tenantId: string; runId: string | null; applied: boolean; error: string | null }[] = [];
    for (const t of tenants) {
      const done = await this.db
        .selectFrom('directory_sync_runs')
        .select('id')
        .where('tenant_id', '=', t.id)
        .where('trigger_type', '=', 'NIGHTLY')
        .where('started_at', '>=', since)
        .executeTakeFirst();
      if (done) continue;
      const system: UowActor = { tenantId: t.id, userId: null, email: null };
      try {
        const preview = await this.startRun(system, 'NIGHTLY', null);
        let applied = false;
        const c = preview.counts;
        if (this.settings.autoApply && c.new + c.update + c.offboard > 0 && autoApplyAllowed(c, await this.activePeople(t.id))) {
          await this.apply(system, preview.runId, preview.previewToken, null);
          applied = true;
        }
        out.push({ tenantId: t.id, runId: preview.runId, applied, error: null });
      } catch (err) {
        out.push({ tenantId: t.id, runId: null, applied: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  private async assertOn(tenantId: string): Promise<void> {
    const { state, problems } = await this.stateFor(tenantId);
    if (state === 'off') throw AppError.conflict('DIRECTORY_SYNC_OFF', 'Google Directory sync is off. A server admin can turn it on in the settings file.');
    if (state !== 'on') throw AppError.conflict('DIRECTORY_SYNC_OFF', `Google Directory sync is not set up completely: ${problems.join(' ')}`);
  }

  private async previewOf(tenantId: string, runId: string): Promise<DirectorySyncPreview | null> {
    const run = await this.db
      .selectFrom('directory_sync_runs')
      .select(['id', 'trigger_type', 'started_at', 'snapshot'])
      .where('id', '=', runId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!run?.snapshot) return null;
    const loaded = await this.loadContext(this.db, tenantId, false);
    const plan = planDirectorySync(run.snapshot as DirectoryPerson[], loaded.ctx);
    return {
      runId: run.id,
      trigger: run.trigger_type,
      startedAt: run.started_at.toISOString(),
      previewToken: planToken(run.id, plan),
      counts: countDirectorySync(plan),
      rows: plan.rows.map(({ write: _write, ...row }) => row),
      leavers: plan.leavers,
      unlinkedOrgUnits: plan.unlinkedOrgUnits,
    };
  }

  private async activePeople(tenantId: string): Promise<number> {
    const r = await this.db
      .selectFrom('users')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'ACTIVE')
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  private departments(db: Kysely<Database>, tenantId: string): Promise<DirectoryDepartment[]> {
    return db
      .selectFrom('departments')
      .select(['id', 'name', 'google_org_unit_path as orgUnitPath'])
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .orderBy('name')
      .execute();
  }

  private async loadContext(db: Kysely<Database>, tenantId: string, lock: boolean): Promise<LoadedContext> {
    const tenant = await db.selectFrom('tenants').select('primary_domain').where('id', '=', tenantId).executeTakeFirstOrThrow();
    let q = db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .select([
        'u.id',
        'u.email',
        'u.full_name',
        'u.employee_code',
        'u.job_title',
        'u.tech_stack',
        'u.status',
        'u.deleted_at',
        'u.google_sub',
        'd.name as department',
        'm.email as manager_email',
        (eb) =>
          eb
            .exists(
              eb
                .selectFrom('user_roles as ur')
                .innerJoin('roles as r', 'r.id', 'ur.role_id')
                .select(sql`1`.as('one'))
                .whereRef('ur.user_id', '=', 'u.id')
                .where('r.code', '=', 'SUPER_ADMIN'),
            )
            .as('super_admin'),
      ])
      .where('u.tenant_id', '=', tenantId);
    if (lock) q = q.forUpdate('u');
    const users = await q.execute();
    const departments = await this.departments(db, tenantId);
    const deptIdByName = new Map<string, string>();
    const linked = new Set<string>();
    for (const d of departments) {
      const key = d.name.toLowerCase();
      if (!deptIdByName.has(key) || (!linked.has(key) && d.orgUnitPath)) {
        deptIdByName.set(key, d.id);
        if (d.orgUnitPath) linked.add(key);
      }
    }
    return {
      ctx: {
        primaryDomain: tenant.primary_domain,
        orgUnits: this.settings.orgUnits,
        offboardMissing: this.settings.offboardMissing,
        users: users.map((u) => ({
          id: u.id,
          email: u.email,
          fullName: u.full_name,
          employeeCode: u.employee_code,
          jobTitle: u.job_title,
          techStack: u.tech_stack,
          department: u.department,
          managerEmail: u.manager_email,
          status: u.status,
          deleted: u.deleted_at !== null,
          googleSub: u.google_sub,
          superAdmin: Boolean(Number(u.super_admin)),
        })),
        departments,
      },
      deptIdByName,
    };
  }
}

function fresh(startedAt: Date): boolean {
  return clock.ms() - startedAt.getTime() <= PREVIEW_MAX_AGE_MS;
}

/** Fingerprint of everything applying would do; apply recomputes it under lock. Not a secret. */
export function planToken(runId: string, plan: DirectorySyncPlan): string {
  return createHash('sha256').update(JSON.stringify({ v: 1, runId, plan })).digest('hex');
}
