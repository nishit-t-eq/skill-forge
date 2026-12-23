import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  countPeopleImport,
  DEFAULT_WORK_WEEK,
  grantableRoles,
  planPeopleImport,
  PeopleImportFileError,
  readPeopleImportFile,
  ROLE_CODES,
  roleScope,
  roundHours,
  type PeopleImportApplyResult,
  type PeopleImportContext,
  type PeopleImportExistingUser,
  type PeopleImportFile,
  type PeopleImportPlan,
  type PeopleImportPreview,
  type RoleCode,
} from '@skillforge/shared';
import type { Kysely } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { ScopeService } from '../iam/scope.service';
import { companyToday } from '../../common/company-time';
import { AccessRevocation } from '../iam/access-revocation';

export interface PeopleImportUpload {
  fileName: string;
  text: string;
  createMissing: boolean;
}

const IMPORT_ROLES = ['SUPER_ADMIN', 'LND_ADMIN'];
const CHUNK = 500;

/**
 * People import from a CSV file (ADR-020): preview first (nothing saved), then apply the same file in
 * one transaction. Apply re-validates everything and refuses if the outcome differs from the preview.
 */
@Injectable()
export class PeopleImportService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly patterns: WorkPatternService,
    private readonly revocation: AccessRevocation,
  ) {}

  async preview(actor: Actor, upload: PeopleImportUpload): Promise<PeopleImportPreview> {
    this.assertMayImport(actor);
    const file = readFile(upload.text);
    const today = await companyToday(this.db, actor.tenantId);
    const context = await this.loadContext(this.db, actor, upload.createMissing, today, false);
    const plan = planPeopleImport(file, context);
    return {
      fileName: upload.fileName,
      createMissing: upload.createMissing,
      previewToken: previewToken(upload, plan, today),
      counts: countPeopleImport(plan.rows),
      fileWarnings: file.unknownColumns.map((c) => `The column "${c}" is not used and was ignored.`),
      newDepartments: plan.newDepartments,
      newStacks: plan.newStacks,
      rows: plan.rows.map(({ write: _write, ...row }) => row),
    };
  }

  async apply(actor: Actor, upload: PeopleImportUpload, token: string, meta: RequestMeta): Promise<PeopleImportApplyResult> {
    this.assertMayImport(actor);
    const file = readFile(upload.text);
    const today = await companyToday(this.db, actor.tenantId);
    let rolesChanged: string[] = [];
    const applied = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      // Locks the company's people until the import commits, so nothing changes under it.
      const context = await this.loadContext(ctx.tx, actor, upload.createMissing, today, true);
      const plan = planPeopleImport(file, context);
      if (previewToken(upload, plan, today) !== token) {
        throw AppError.conflict('IMPORT_CHANGED', 'Something changed since the preview. Preview the file again, check it, then apply.');
      }
      const counts = countPeopleImport(plan.rows);
      if (counts.error > 0) {
        throw AppError.unprocessable('IMPORT_HAS_ERRORS', `The file has ${counts.error} row(s) with errors. Fix them and upload the file again.`);
      }

      // Links each person's audit entry to the summary entry of this import.
      const importId = newId();

      // 1. Departments the importer allowed us to create.
      const deptIds = new Map(context.departments.map((d) => [d.name.toLowerCase(), d.id]));
      for (const name of plan.newDepartments) {
        const id = newId();
        await ctx.tx.insertInto('departments').values({ id, tenant_id: actor.tenantId, name }).execute();
        deptIds.set(name.toLowerCase(), id);
      }
      const deptId = (name: string) => deptIds.get(name.toLowerCase())!;

      // 2. New people, as employees with no password and no Google account yet.
      const idByEmail = new Map(context.users.filter((u) => !u.deleted).map((u) => [u.email.toLowerCase(), u.id]));
      const writes = plan.rows.flatMap((r) => (r.write ? [r.write] : []));
      const created = writes.filter((w) => w.userId === null).map((w) => ({ ...w, userId: newId() }));
      for (const w of created) idByEmail.set(w.email, w.userId);
      const employeeRole = await ctx.tx
        .selectFrom('roles')
        .select('id')
        .where('tenant_id', '=', actor.tenantId)
        .where('code', '=', 'EMPLOYEE')
        .executeTakeFirstOrThrow();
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
              employee_code: w.employeeCode ?? null,
              job_title: w.jobTitle ?? null,
              tech_stack: w.techStack ?? null,
              department_id: w.department ? deptId(w.department) : null,
              ...(w.week ? { weekly_capacity_hours: total(w.week) } : {}),
            })),
          )
          .execute();
        await ctx.tx
          .insertInto('user_roles')
          .values(batch.map((w) => ({ id: newId(), user_id: w.userId, role_id: employeeRole.id, scope_type: 'SELF' as const, assigned_by: actor.userId })))
          .execute();
      }

      // 3. Changed details of people already here. Never status, roles, passwords or Google ids.
      const updated = writes.filter((w) => w.userId !== null);
      for (const w of updated) {
        const set = {
          ...(w.fullName !== undefined ? { full_name: w.fullName } : {}),
          ...(w.employeeCode !== undefined ? { employee_code: w.employeeCode } : {}),
          ...(w.jobTitle !== undefined ? { job_title: w.jobTitle } : {}),
          ...(w.techStack !== undefined ? { tech_stack: w.techStack } : {}),
          ...(w.department !== undefined ? { department_id: deptId(w.department) } : {}),
          ...(w.week ? { weekly_capacity_hours: total(w.week) } : {}),
        };
        if (Object.keys(set).length > 0) await ctx.tx.updateTable('users').set(set).where('id', '=', w.userId!).execute();
      }

      // 4. Managers, once everyone exists.
      for (const w of [...created, ...updated]) {
        if (w.managerEmail) {
          await ctx.tx.updateTable('users').set({ manager_id: idByEmail.get(w.managerEmail)! }).where('id', '=', w.userId!).execute();
        }
      }

      // 5. Working hours, through the work-pattern rules (ADR-009), from today.
      for (const w of [...created, ...updated]) {
        if (w.week) await this.patterns.setInTransaction(ctx, actor, w.userId!, { hours: w.week, effectiveFrom: today });
      }

      // 6. Roles from the optional role column (ADR-030): added, never removed; the plan checked the rights.
      const granted = [...created, ...updated].filter((w) => w.role);
      rolesChanged = updated.filter((w) => w.role).map((w) => w.userId!);
      if (granted.length > 0) {
        const roleRows = await ctx.tx.selectFrom('roles').select(['id', 'code']).where('tenant_id', '=', actor.tenantId).execute();
        const roleId = new Map(roleRows.map((r) => [r.code, r.id]));
        await ctx.tx
          .insertInto('user_roles')
          .values(granted.map((w) => ({ id: newId(), user_id: w.userId!, role_id: roleId.get(w.role!)!, scope_type: roleScope(w.role!), assigned_by: actor.userId })))
          .execute();
      }

      // 7. One audit entry per person, in this transaction (every change is audited).
      for (const w of created) {
        await ctx.audit({
          action: 'user.create',
          resourceType: 'user',
          resourceId: w.userId,
          details: {
            importId,
            source: 'csv_import',
            fields: {
              email: w.email,
              fullName: w.fullName ?? null,
              employeeCode: w.employeeCode ?? null,
              jobTitle: w.jobTitle ?? null,
              techStack: w.techStack ?? null,
              department: w.department ?? null,
              manager: w.managerEmail ?? null,
              weeklyHours: w.week ? total(w.week) : total([...DEFAULT_WORK_WEEK]),
              roles: w.role ? ['EMPLOYEE', w.role] : ['EMPLOYEE'],
            },
          },
        });
      }
      const before = new Map(context.users.map((u) => [u.id, u]));
      for (const w of updated) {
        const old = before.get(w.userId!)!;
        const changes: Record<string, { from: unknown; to: unknown }> = {};
        const track = (field: string, from: unknown, to: unknown) => {
          if (to !== undefined) changes[field] = { from, to };
        };
        track('fullName', old.fullName, w.fullName);
        track('employeeCode', old.employeeCode, w.employeeCode);
        track('jobTitle', old.jobTitle, w.jobTitle);
        track('techStack', old.techStack, w.techStack);
        track('department', old.department, w.department);
        track('manager', old.managerEmail, w.managerEmail);
        track('workHours', old.week, w.week);
        const otherChanges = Object.keys(changes).length > 0;
        if (otherChanges) await ctx.audit({ action: 'user.update', resourceType: 'user', resourceId: w.userId!, details: { importId, source: 'csv_import', changes } });
      }
      const rolesBefore = new Map(context.users.map((u) => [u.id, u.roles ?? []]));
      for (const w of granted) {
        const before = rolesBefore.get(w.userId!) ?? [];
        const after = ROLE_CODES.filter((r) => r === w.role || before.includes(r) || r === 'EMPLOYEE');
        await ctx.audit({
          action: 'user.role_grant',
          resourceType: 'user',
          resourceId: w.userId!,
          details: { importId, source: 'csv_import', role: w.role, scope: roleScope(w.role!), before, after },
        });
      }

      const result: PeopleImportApplyResult = {
        fileName: upload.fileName,
        created: created.length,
        updated: updated.length,
        unchanged: counts.unchanged,
        departmentsCreated: plan.newDepartments,
        stacksCreated: plan.newStacks,
      };
      await ctx.audit({
        action: 'user.import',
        resourceType: 'user_import',
        resourceId: importId,
        details: {
          importId,
          fileName: upload.fileName,
          rows: counts.total,
          created: result.created,
          updated: result.updated,
          unchanged: result.unchanged,
          departmentsCreated: plan.newDepartments.length,
          stacksCreated: plan.newStacks.length,
        },
      });
      // People already signed in get the new role at once: their current access tokens end and the browser
      // renews the session (AccessRevocation). Before the commit, so the import is not saved when the
      // tokens cannot be ended (503; security review L1).
      for (const id of rolesChanged) await this.revocation.revoke(id);
      return result;
    });
    // Second pass after the commit, for tokens renewed while the import ran.
    for (const id of rolesChanged) await this.revocation.revokeAfterCommit(id);
    return applied;
  }

  /** Only Super Admins and L&D Admins for the whole company: an import can touch anyone. */
  private assertMayImport(actor: Actor): void {
    if (!this.scope.hasTenantScope(actor, IMPORT_ROLES)) {
      throw AppError.forbidden('Only a Super Admin or an L&D Admin for the whole company can import people.');
    }
  }

  private async loadContext(db: Kysely<Database>, actor: Actor, createMissing: boolean, today: string, lock: boolean): Promise<PeopleImportContext> {
    const tenantId = actor.tenantId;
    const tenant = await db.selectFrom('tenants').select('primary_domain').where('id', '=', tenantId).executeTakeFirstOrThrow();
    let usersQuery = db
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
        'd.name as department',
        'm.email as manager_email',
      ])
      .where('u.tenant_id', '=', tenantId);
    if (lock) usersQuery = usersQuery.forUpdate('u');
    const users = await usersQuery.execute();
    const [departments, userStacks, bundleStacks] = await Promise.all([
      db.selectFrom('departments').select(['id', 'name']).where('tenant_id', '=', tenantId).where('deleted_at', 'is', null).orderBy('created_at').execute(),
      db.selectFrom('users').select('tech_stack').distinct().where('tenant_id', '=', tenantId).where('deleted_at', 'is', null).where('tech_stack', 'is not', null).execute(),
      db.selectFrom('bundles').select('target_stack').distinct().where('tenant_id', '=', tenantId).where('target_stack', 'is not', null).execute(),
    ]);
    const live = users.filter((u) => u.deleted_at === null).map((u) => u.id);
    const weeks = await this.patterns.weeksOn(tenantId, live, today, db);
    const roleRows = live.length
      ? await db
          .selectFrom('user_roles as ur')
          .innerJoin('roles as r', 'r.id', 'ur.role_id')
          .select(['ur.user_id', 'r.code'])
          .where('r.tenant_id', '=', tenantId)
          .execute()
      : [];
    const rolesByUser = new Map<string, RoleCode[]>();
    for (const r of roleRows) {
      if (!(ROLE_CODES as readonly string[]).includes(r.code)) continue;
      const list = rolesByUser.get(r.user_id) ?? [];
      if (!list.includes(r.code as RoleCode)) list.push(r.code as RoleCode);
      rolesByUser.set(r.user_id, list);
    }
    return {
      primaryDomain: tenant.primary_domain,
      createMissing,
      users: users.map(
        (u): PeopleImportExistingUser => ({
          id: u.id,
          email: u.email,
          fullName: u.full_name,
          employeeCode: u.employee_code,
          jobTitle: u.job_title,
          techStack: u.tech_stack,
          department: u.department,
          managerEmail: u.manager_email,
          status: u.status,
          week: weeks.get(u.id) ?? [...DEFAULT_WORK_WEEK],
          deleted: u.deleted_at !== null,
          roles: ROLE_CODES.filter((c) => (rolesByUser.get(u.id) ?? []).includes(c)),
        }),
      ),
      departments,
      stacks: [...userStacks.map((s) => s.tech_stack!), ...bundleStacks.map((s) => s.target_stack!)],
      grantableRoles: grantableRoles(actor.permissions),
      actorEmail: actor.email,
    };
  }
}

function readFile(text: string): PeopleImportFile {
  try {
    return readPeopleImportFile(text);
  } catch (err) {
    if (err instanceof PeopleImportFileError) throw AppError.unprocessable('IMPORT_FILE_INVALID', err.message);
    throw err;
  }
}

/**
 * Fingerprint of the file, the option and everything the import would do. Apply recomputes it in its
 * transaction: any difference (someone changed a person, a department, the date) refuses the apply.
 */
function previewToken(upload: PeopleImportUpload, plan: PeopleImportPlan, today: string): string {
  const fileHash = createHash('sha256').update(upload.text).digest('hex');
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, fileHash, createMissing: upload.createMissing, today, plan }))
    .digest('hex');
}

const total = (week: number[]) => roundHours(week.reduce((a, b) => a + b, 0));
