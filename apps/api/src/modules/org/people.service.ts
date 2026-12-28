import { Inject, Injectable } from '@nestjs/common';
import {
  BASELINE_ROLE,
  grantableRoles,
  protectedReason,
  ROLE_CODES,
  ROLE_NAMES,
  roleScope,
  TEMPORARY_PASSWORD_HOURS,
  type CreatePersonInput,
  type ListPeopleQuery,
  type OffboardResult,
  type PeoplePage,
  type PersonDetail,
  type PersonListItem,
  type PersonStatus,
  type PersonWithPassword,
  type RoleCode,
  type SetPersonRolesInput,
  type UpdatePersonInput,
} from '@skillforge/shared';
import type { Kysely, Transaction } from 'kysely';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { clock } from '../../common/clock';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { Database } from '../../db/types';
import { WorkPatternService } from '../calendar/work-pattern.service';
import { generateTemporaryPassword, hashPassword } from '../iam/password-hash';
import { passwordStatusOf } from '../iam/password.service';
import { AccessRevocation } from '../iam/access-revocation';
import { RefreshStore } from '../iam/refresh-store';
import { ScopeService } from '../iam/scope.service';
import { loadRolesAndPermissions } from '../iam/role-permissions';
import { companyToday } from '../../common/company-time';
import { offboardInTransaction } from './offboarding';
import { AuthService } from '../iam/auth.service';
import { assertNotLastLocalSuperAdmin } from '../integrations/tracker/tracker-company';

/** Same people as the CSV import (ADR-020): Super Admins and L&D Admins for the whole company. */
const WRITER_ROLES = ['SUPER_ADMIN', 'LND_ADMIN'];
const SOURCE = 'people_screen';

interface TargetRow {
  id: string;
  email: string;
  full_name: string;
  job_title: string | null;
  department_id: string | null;
  manager_id: string | null;
  status: PersonStatus;
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const sortRoles = (roles: Iterable<RoleCode>) => {
  const set = new Set(roles);
  return ROLE_CODES.filter((r) => set.has(r));
};

/**
 * The People screen (ADR-030): list and look up people in the viewer's scope; add, edit, change roles,
 * deactivate (leavers) and reactivate. Writes are for Super Admins and L&D Admins for the whole company.
 * Role rules: holders of role:manage change any role; others with user:manage only Manager and Employee,
 * and cannot change people who hold a role they cannot grant. Nobody changes their own roles or deactivates
 * themselves; the last active Super Admin keeps that role and stays active. Employee is never taken away.
 */
@Injectable()
export class PeopleService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly scope: ScopeService,
    private readonly patterns: WorkPatternService,
    private readonly refresh: RefreshStore,
    private readonly revocation: AccessRevocation,
    private readonly auth: AuthService,
  ) {}

  /**
   * Whether a new or reactivated person needs a SkillForge temporary password. Not while tracker sign-in
   * governs the company: they sign in with their tracker password and a SkillForge one would be refused
   * (security review L12). Super Admins and local accounts still get one (break-glass, local sign-in).
   */
  private async needsSkillForgePassword(tenantId: string, superAdmin: boolean, local: boolean): Promise<boolean> {
    return superAdmin || local || !(await this.auth.trackerGoverns({ tenant_id: tenantId }));
  }

  async list(actor: Actor, query: ListPeopleQuery): Promise<PeoplePage> {
    const visibility = await this.scope.visibility(actor);
    const empty: PeoplePage = { items: [], total: 0, page: query.page, pageSize: query.pageSize };
    if (!visibility.all && visibility.userIds.length === 0) return empty;

    let base = this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .where('u.tenant_id', '=', actor.tenantId)
      .where('u.deleted_at', 'is', null);
    if (!visibility.all) base = base.where('u.id', 'in', visibility.userIds);
    if (query.q) {
      const like = `%${likeEscape(query.q)}%`;
      base = base.where((eb) => eb.or([eb('u.full_name', 'like', like), eb('u.email', 'like', like), eb('u.employee_code', 'like', like)]));
    }
    if (query.departmentId) base = base.where('u.department_id', '=', query.departmentId);
    if (query.managerId) base = base.where('u.manager_id', '=', query.managerId);
    if (query.status === 'ACTIVE') base = base.where('u.status', '=', 'ACTIVE');
    else if (query.status === 'OFFBOARDED') base = base.where('u.status', '<>', 'ACTIVE');
    if (query.role) {
      const role = query.role;
      base = base.where((eb) =>
        eb.exists(
          eb
            .selectFrom('user_roles as ur')
            .innerJoin('roles as r', 'r.id', 'ur.role_id')
            .select('ur.id')
            .whereRef('ur.user_id', '=', 'u.id')
            .where('r.tenant_id', '=', actor.tenantId)
            .where('r.code', '=', role),
        ),
      );
    }

    const { n } = await base.select((eb) => eb.fn.countAll<number>().as('n')).executeTakeFirstOrThrow();
    const total = Number(n);
    const rows = await base
      .select([
        'u.id',
        'u.email',
        'u.full_name',
        'u.job_title',
        'u.status',
        'u.last_login_at',
        'u.password_hash',
        'u.password_temporary',
        'u.password_expires_at',
        'u.locked_until',
        'd.id as dept_id',
        'd.name as dept_name',
        'm.id as mgr_id',
        'm.full_name as mgr_name',
      ])
      .orderBy('u.full_name')
      .orderBy('u.id')
      .limit(query.pageSize)
      .offset((query.page - 1) * query.pageSize)
      .execute();
    const ids = rows.map((r) => r.id);
    const [roles, weeks] = await Promise.all([this.rolesOf(ids, actor.tenantId), this.patterns.weeksOn(actor.tenantId, ids, await companyToday(this.db, actor.tenantId))]);
    return {
      items: rows.map(
        (r): PersonListItem => ({
          id: r.id,
          email: r.email,
          fullName: r.full_name,
          jobTitle: r.job_title,
          department: r.dept_id ? { id: r.dept_id, name: r.dept_name! } : null,
          manager: r.mgr_id ? { id: r.mgr_id, fullName: r.mgr_name! } : null,
          roles: roles.get(r.id) ?? [],
          status: r.status,
          passwordStatus: passwordStatusOf(r),
          lastLoginAt: iso(r.last_login_at),
          workHours: weeks.get(r.id)!,
        }),
      ),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async get(actor: Actor, id: string): Promise<PersonDetail> {
    await this.loadTarget(actor, id);
    return this.detail(actor, id);
  }

  async create(actor: Actor, input: CreatePersonInput, meta: RequestMeta): Promise<PersonWithPassword> {
    this.assertMayWrite(actor);
    const roles = sortRoles([BASELINE_ROLE, ...input.roles]);
    const assertMayGrant = (permissions: readonly string[]) => {
      const allowed = grantableRoles(permissions);
      for (const r of roles) {
        if (!allowed.includes(r)) throw AppError.forbidden(`Only a Super Admin can give the ${ROLE_NAMES[r]} role.`);
      }
    };
    assertMayGrant(actor.permissions);
    const withPassword = await this.needsSkillForgePassword(actor.tenantId, roles.includes('SUPER_ADMIN'), false);
    const temporaryPassword = withPassword ? generateTemporaryPassword() : null;
    const hash = temporaryPassword ? await hashPassword(temporaryPassword) : null;
    const expiresAt = new Date(clock.ms() + TEMPORARY_PASSWORD_HOURS * 3600 * 1000);
    const id = newId();

    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await this.lockCompany(ctx.tx, actor.tenantId);
      assertMayGrant((await this.currentActor(ctx.tx, actor)).permissions);
      await this.assertEmailFree(ctx.tx, actor.tenantId, input.email, null);
      const department = input.departmentId ? await this.department(ctx.tx, actor.tenantId, input.departmentId) : null;
      const manager = input.managerId ? await this.manager(ctx.tx, actor.tenantId, input.managerId) : null;
      await ctx.tx
        .insertInto('users')
        .values({
          id,
          tenant_id: actor.tenantId,
          email: input.email,
          full_name: input.fullName,
          job_title: input.jobTitle || null,
          department_id: department?.id ?? null,
          manager_id: manager?.id ?? null,
          password_hash: hash,
          password_temporary: hash ? 1 : 0,
          password_expires_at: hash ? expiresAt : null,
        })
        .execute();
      const roleIds = await this.roleIds(ctx.tx, actor.tenantId);
      await ctx.tx
        .insertInto('user_roles')
        .values(roles.map((r) => ({ id: newId(), user_id: id, role_id: roleIds.get(r)!, scope_type: roleScope(r), assigned_by: actor.userId })))
        .execute();
      // Never the password itself.
      await ctx.audit({
        action: 'user.create',
        resourceType: 'user',
        resourceId: id,
        details: {
          source: SOURCE,
          fields: {
            email: input.email,
            fullName: input.fullName,
            jobTitle: input.jobTitle || null,
            department: department?.name ?? null,
            manager: manager?.email ?? null,
            roles,
          },
          ...(hash ? { temporaryPasswordExpiresAt: expiresAt.toISOString() } : { signsInWithTracker: true }),
        },
      });
      for (const r of roles.filter((x) => x !== BASELINE_ROLE)) {
        await ctx.audit({
          action: 'user.role_grant',
          resourceType: 'user',
          resourceId: id,
          details: { source: SOURCE, role: r, scope: roleScope(r), before: [], after: roles },
        });
      }
    });
    return { person: await this.detail(actor, id), temporaryPassword, expiresAt: temporaryPassword ? expiresAt.toISOString() : null };
  }

  async update(actor: Actor, id: string, input: UpdatePersonInput, meta: RequestMeta): Promise<PersonDetail> {
    this.assertMayWrite(actor);
    await this.loadTarget(actor, id);
    let emailChanged = false;
    const changed = await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await this.lockCompany(ctx.tx, actor.tenantId);
      const current = await this.currentActor(ctx.tx, actor);
      const target = await this.lockTarget(ctx.tx, actor.tenantId, id);
      await this.assertNotProtected(ctx.tx, current, id);
      const set: Partial<{ email: string; full_name: string; job_title: string | null; department_id: string | null; manager_id: string | null; google_sub: null }> = {};
      const changes: Record<string, { from: unknown; to: unknown }> = {};

      if (input.email !== undefined && input.email !== target.email.toLowerCase()) {
        await this.assertEmailFree(ctx.tx, actor.tenantId, input.email, id);
        set.email = input.email;
        changes.email = { from: target.email, to: input.email };
        // Google sign-in finds the account by its Google link or by its email (AuthService). The account
        // now belongs to the new address, so the link to the old address's Google account is cleared;
        // the new address's Google account links at its first sign-in (review I2).
        set.google_sub = null;
        emailChanged = true;
      }
      if (input.fullName !== undefined && input.fullName !== target.full_name) {
        set.full_name = input.fullName;
        changes.fullName = { from: target.full_name, to: input.fullName };
      }
      if (input.jobTitle !== undefined && (input.jobTitle || null) !== target.job_title) {
        set.job_title = input.jobTitle || null;
        changes.jobTitle = { from: target.job_title, to: input.jobTitle || null };
      }
      if (input.departmentId !== undefined && input.departmentId !== target.department_id) {
        const before = target.department_id ? await this.department(ctx.tx, actor.tenantId, target.department_id, true) : null;
        const after = input.departmentId ? await this.department(ctx.tx, actor.tenantId, input.departmentId) : null;
        set.department_id = after?.id ?? null;
        changes.department = { from: before?.name ?? null, to: after?.name ?? null };
      }
      if (input.managerId !== undefined && input.managerId !== target.manager_id) {
        let after: { id: string; email: string } | null = null;
        if (input.managerId) {
          if (input.managerId === id) throw AppError.unprocessable('MANAGER_INVALID', 'A person cannot be their own manager.');
          after = await this.manager(ctx.tx, actor.tenantId, input.managerId);
          await this.assertNoManagerLoop(ctx.tx, actor.tenantId, id, after.id);
        }
        const before = target.manager_id
          ? await ctx.tx.selectFrom('users').select('email').where('id', '=', target.manager_id).executeTakeFirst()
          : null;
        set.manager_id = after?.id ?? null;
        changes.manager = { from: before?.email ?? null, to: after?.email ?? null };
      }

      if (Object.keys(set).length === 0) return false;
      await ctx.tx.updateTable('users').set(set).where('id', '=', id).execute();
      await ctx.audit({
        action: 'user.update',
        resourceType: 'user',
        resourceId: id,
        details: { source: SOURCE, employeeName: target.full_name, changes, ...(emailChanged ? { sessionsEnded: true, googleLinkCleared: true } : {}) },
      });
      // A new email ends the person's sessions (their tokens carry the old address), before the commit.
      if (emailChanged) await this.refresh.revokeAllForUser(id);
      return true;
    });
    if (!changed) markNothingToAudit();
    else if (emailChanged) await this.refresh.revokeAllForUserAfterCommit(id);
    return this.detail(actor, id);
  }

  async setRoles(actor: Actor, id: string, input: SetPersonRolesInput, meta: RequestMeta): Promise<PersonDetail> {
    this.assertMayWrite(actor);
    if (id === actor.userId) throw AppError.forbidden('You cannot change your own roles. Ask another Super Admin.');
    await this.loadTarget(actor, id);
    const changed = await this.uow.run(
      toUowActor(actor),
      meta,
      async (ctx) => {
        // One role or deactivation change at a time per company, so two Super Admins cannot remove each other.
        await this.lockCompany(ctx.tx, actor.tenantId);
        // Decided with the actor's roles as they are now, not as their token says (security review L2).
        const me = await this.currentActor(ctx.tx, actor);
        const target = await this.lockTarget(ctx.tx, actor.tenantId, id);
        if (target.status !== 'ACTIVE') {
          throw AppError.conflict('PERSON_NOT_ACTIVE', 'This person is not active. Reactivate them before changing their roles.');
        }
        const current = (await this.rolesOf([id], actor.tenantId, ctx.tx)).get(id) ?? [];
        const reason = protectedReason(current, me.permissions);
        if (reason) throw AppError.forbidden(reason);
        const desired = sortRoles([BASELINE_ROLE, ...input.roles]);
        const grant = desired.filter((r) => !current.includes(r));
        const revoke = current.filter((r) => !desired.includes(r));
        const allowed = grantableRoles(me.permissions);
        for (const r of grant) if (!allowed.includes(r)) throw AppError.forbidden(`Only a Super Admin can give the ${ROLE_NAMES[r]} role.`);
        for (const r of revoke) if (!allowed.includes(r)) throw AppError.forbidden(`Only a Super Admin can take away the ${ROLE_NAMES[r]} role.`);
        if (revoke.includes('SUPER_ADMIN')) {
          await this.assertAnotherSuperAdmin(ctx.tx, actor.tenantId, id);
          await assertNotLastLocalSuperAdmin(ctx.tx, actor.tenantId, id);
        }
        if (grant.length === 0 && revoke.length === 0) return false;

        const roleIds = await this.roleIds(ctx.tx, actor.tenantId);
        if (revoke.length > 0) {
          await ctx.tx
            .deleteFrom('user_roles')
            .where('user_id', '=', id)
            .where('role_id', 'in', revoke.map((r) => roleIds.get(r)!))
            .execute();
        }
        if (grant.length > 0) {
          await ctx.tx
            .insertInto('user_roles')
            .values(grant.map((r) => ({ id: newId(), user_id: id, role_id: roleIds.get(r)!, scope_type: roleScope(r), assigned_by: actor.userId })))
            .execute();
        }
        const after = desired;
        for (const r of grant) {
          await ctx.audit({ action: 'user.role_grant', resourceType: 'user', resourceId: id, details: { source: SOURCE, employeeName: target.full_name, role: r, scope: roleScope(r), before: current, after } });
        }
        for (const r of revoke) {
          await ctx.audit({ action: 'user.role_revoke', resourceType: 'user', resourceId: id, details: { source: SOURCE, employeeName: target.full_name, role: r, before: current, after } });
        }
        // Tokens already issued carry the old permissions: end them, before the commit, so the change is
        // not saved if they cannot be ended (503; security review L1). The session (refresh token) stays,
        // so the person's browser renews at once and gets the new roles.
        await this.revocation.revoke(id);
        return true;
      },
      { readCommitted: true },
    );
    if (!changed) markNothingToAudit();
    // Second pass: tokens renewed while the transaction ran still carried the old roles.
    else await this.revocation.revokeAfterCommit(id);
    return this.detail(actor, id);
  }

  async offboard(actor: Actor, id: string, meta: RequestMeta): Promise<OffboardResult> {
    this.assertMayWrite(actor);
    if (id === actor.userId) throw AppError.forbidden('You cannot deactivate yourself. Ask another admin.');
    await this.loadTarget(actor, id);
    const outcome = await this.uow.run(
      toUowActor(actor),
      meta,
      async (ctx) => {
        await this.lockCompany(ctx.tx, actor.tenantId);
        const me = await this.currentActor(ctx.tx, actor);
        const target = await this.lockTarget(ctx.tx, actor.tenantId, id);
        if (target.status === 'OFFBOARDED') throw AppError.conflict('ALREADY_OFFBOARDED', 'This person is already deactivated.');
        const current = (await this.rolesOf([id], actor.tenantId, ctx.tx)).get(id) ?? [];
        const reason = protectedReason(current, me.permissions);
        if (reason) throw AppError.forbidden(reason);
        if (current.includes('SUPER_ADMIN')) {
          await this.assertAnotherSuperAdmin(ctx.tx, actor.tenantId, id);
          await assertNotLastLocalSuperAdmin(ctx.tx, actor.tenantId, id);
        }
        const result = await offboardInTransaction(ctx, { tenantId: actor.tenantId, userId: id, actorUserId: actor.userId, auditDetails: { source: SOURCE } });
        // Signed out everywhere, access tokens included, before the commit (security review L1).
        await this.refresh.revokeAllForUser(id);
        return result;
      },
      { readCommitted: true },
    );
    // Second pass for anything issued while the transaction ran; renewing a session also refuses anyone
    // who is not active.
    await this.refresh.revokeAllForUserAfterCommit(id);
    return {
      person: await this.detail(actor, id),
      cancelledAssignments: outcome.cancelledAssignmentIds.length,
      movedReports: outcome.movedReportIds.length,
      newManager: outcome.newManager,
    };
  }

  async reactivate(actor: Actor, id: string, meta: RequestMeta): Promise<PersonWithPassword> {
    this.assertMayWrite(actor);
    await this.loadTarget(actor, id);
    const before = await this.db.selectFrom('users').select('local_sign_in').where('id', '=', id).executeTakeFirstOrThrow();
    const superAdmin = ((await this.rolesOf([id], actor.tenantId)).get(id) ?? []).includes('SUPER_ADMIN');
    const temporaryPassword = (await this.needsSkillForgePassword(actor.tenantId, superAdmin, before.local_sign_in === 1)) ? generateTemporaryPassword() : null;
    const hash = temporaryPassword ? await hashPassword(temporaryPassword) : null;
    const expiresAt = new Date(clock.ms() + TEMPORARY_PASSWORD_HOURS * 3600 * 1000);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await this.lockCompany(ctx.tx, actor.tenantId);
      const me = await this.currentActor(ctx.tx, actor);
      const target = await this.lockTarget(ctx.tx, actor.tenantId, id);
      if (target.status === 'ACTIVE') throw AppError.conflict('ALREADY_ACTIVE', 'This person is already active.');
      await this.assertNotProtected(ctx.tx, me, id);
      await ctx.tx
        .updateTable('users')
        .set({
          status: 'ACTIVE',
          offboarded_at: null,
          password_hash: hash,
          password_temporary: hash ? 1 : 0,
          password_expires_at: hash ? expiresAt : null,
          failed_sign_ins: 0,
          locked_until: null,
        })
        .where('id', '=', id)
        .execute();
      await ctx.audit({
        action: 'user.reactivate',
        resourceType: 'user',
        resourceId: id,
        details: {
          source: SOURCE,
          employeeName: target.full_name,
          statusBefore: target.status,
          statusAfter: 'ACTIVE',
          ...(hash ? { temporaryPasswordExpiresAt: expiresAt.toISOString() } : { signsInWithTracker: true }),
        },
      });
    });
    return { person: await this.detail(actor, id), temporaryPassword, expiresAt: temporaryPassword ? expiresAt.toISOString() : null };
  }

  // ---------------------------------------------------------------------------------------------

  private assertMayWrite(actor: Actor): void {
    if (!this.scope.hasTenantScope(actor, WRITER_ROLES)) {
      throw AppError.forbidden('Only a Super Admin or an L&D Admin for the whole company can change people.');
    }
  }

  /** The person, in this company and in the viewer's scope; otherwise "not found" (no hint that the id exists). */
  private async loadTarget(actor: Actor, id: string): Promise<void> {
    const row = await this.db
      .selectFrom('users')
      .select('id')
      .where('id', '=', id)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!row || !(await this.scope.canActOnUser(actor, id))) throw AppError.notFound('Person');
  }

  private async lockTarget(tx: Transaction<Database>, tenantId: string, id: string): Promise<TargetRow> {
    const row = await tx
      .selectFrom('users')
      .select(['id', 'email', 'full_name', 'job_title', 'department_id', 'manager_id', 'status'])
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw AppError.notFound('Person');
    return row;
  }

  private async lockCompany(tx: Transaction<Database>, tenantId: string): Promise<void> {
    await tx.selectFrom('tenants').select('id').where('id', '=', tenantId).forUpdate().executeTakeFirstOrThrow();
  }

  /**
   * The actor as the database says now, read after the company lock (security review L2): a request that
   * passed the guard just before its sender was demoted or deactivated is decided with the new roles.
   */
  private async currentActor(tx: Transaction<Database>, actor: Actor): Promise<Actor> {
    const me = await tx
      .selectFrom('users')
      .select('status')
      .where('id', '=', actor.userId)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!me || me.status !== 'ACTIVE') throw AppError.forbidden('Your account is no longer active.');
    const { roles, permissions } = await loadRolesAndPermissions(tx, actor.userId, actor.tenantId);
    const current: Actor = { ...actor, roles, permissions };
    if (!permissions.includes('user:manage') || !this.scope.hasTenantScope(current, WRITER_ROLES)) {
      throw AppError.forbidden('Your roles have changed and no longer allow this. Reload the page.');
    }
    return current;
  }

  private async assertNotProtected(tx: Transaction<Database>, actor: Actor, id: string): Promise<void> {
    const roles = (await this.rolesOf([id], actor.tenantId, tx)).get(id) ?? [];
    const reason = protectedReason(roles, actor.permissions);
    if (reason) throw AppError.forbidden(reason);
  }

  /** The last active Super Admin keeps that role and stays active, so the company is never locked out. */
  private async assertAnotherSuperAdmin(tx: Transaction<Database>, tenantId: string, exceptUserId: string): Promise<void> {
    const other = await tx
      .selectFrom('user_roles as ur')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .innerJoin('users as u', 'u.id', 'ur.user_id')
      .select('u.id')
      .where('r.tenant_id', '=', tenantId)
      .where('r.code', '=', 'SUPER_ADMIN')
      .where('u.status', '=', 'ACTIVE')
      .where('u.deleted_at', 'is', null)
      .where('u.id', '<>', exceptUserId)
      .executeTakeFirst();
    if (!other) {
      throw AppError.conflict('LAST_SUPER_ADMIN', 'This is the last active Super Admin. Make someone else a Super Admin first.');
    }
  }

  private async assertEmailFree(tx: Kysely<Database>, tenantId: string, email: string, exceptId: string | null): Promise<void> {
    const tenant = await tx.selectFrom('tenants').select('primary_domain').where('id', '=', tenantId).executeTakeFirstOrThrow();
    if (email.split('@')[1] !== tenant.primary_domain.toLowerCase()) {
      throw AppError.unprocessable('EMAIL_DOMAIN', `The email must end in @${tenant.primary_domain}, the company's own domain.`);
    }
    let q = tx.selectFrom('users').select(['id', 'deleted_at']).where('tenant_id', '=', tenantId).where('email', '=', email);
    if (exceptId) q = q.where('id', '<>', exceptId);
    const clash = await q.executeTakeFirst();
    if (clash) {
      throw AppError.conflict(
        'EMAIL_TAKEN',
        clash.deleted_at ? 'This email belongs to a deleted account, so it cannot be used.' : 'Someone in the company already has this email.',
      );
    }
  }

  private async department(tx: Kysely<Database>, tenantId: string, id: string, includeDeleted = false): Promise<{ id: string; name: string }> {
    let q = tx.selectFrom('departments').select(['id', 'name']).where('id', '=', id).where('tenant_id', '=', tenantId);
    if (!includeDeleted) q = q.where('deleted_at', 'is', null);
    const d = await q.executeTakeFirst();
    if (!d) throw AppError.unprocessable('DEPARTMENT_NOT_FOUND', 'That department does not exist. Choose another one.');
    return d;
  }

  private async manager(tx: Kysely<Database>, tenantId: string, id: string): Promise<{ id: string; email: string }> {
    const m = await tx
      .selectFrom('users')
      .select(['id', 'email', 'status'])
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!m) throw AppError.unprocessable('MANAGER_INVALID', 'That manager does not exist. Choose another person.');
    if (m.status !== 'ACTIVE') throw AppError.unprocessable('MANAGER_INVALID', 'That manager is not active. Choose another person.');
    return m;
  }

  /** Walks up from the new manager; reaching the person means the chain would loop. */
  private async assertNoManagerLoop(tx: Kysely<Database>, tenantId: string, personId: string, managerId: string): Promise<void> {
    const seen = new Set<string>();
    let cur: string | null = managerId;
    while (cur && !seen.has(cur)) {
      if (cur === personId) {
        throw AppError.unprocessable('MANAGER_LOOP', 'That would make a loop: this person is already above the new manager in the reporting line.');
      }
      seen.add(cur);
      const row: { manager_id: string | null } | undefined = await tx
        .selectFrom('users')
        .select('manager_id')
        .where('id', '=', cur)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      cur = row?.manager_id ?? null;
    }
  }

  private async roleIds(tx: Kysely<Database>, tenantId: string): Promise<Map<RoleCode, string>> {
    const rows = await tx.selectFrom('roles').select(['id', 'code']).where('tenant_id', '=', tenantId).where('code', 'in', [...ROLE_CODES]).execute();
    return new Map(rows.map((r) => [r.code as RoleCode, r.id]));
  }

  private async rolesOf(userIds: string[], tenantId: string, db: Kysely<Database> = this.db): Promise<Map<string, RoleCode[]>> {
    const out = new Map<string, RoleCode[]>();
    if (userIds.length === 0) return out;
    const rows = await db
      .selectFrom('user_roles as ur')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .select(['ur.user_id', 'r.code'])
      .where('ur.user_id', 'in', userIds)
      .where('r.tenant_id', '=', tenantId)
      .execute();
    const sets = new Map<string, Set<RoleCode>>();
    for (const r of rows) {
      if (!(ROLE_CODES as readonly string[]).includes(r.code)) continue;
      const set = sets.get(r.user_id) ?? new Set<RoleCode>();
      set.add(r.code as RoleCode);
      sets.set(r.user_id, set);
    }
    for (const [id, set] of sets) out.set(id, sortRoles(set));
    return out;
  }

  private async detail(actor: Actor, id: string): Promise<PersonDetail> {
    const u = await this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .leftJoin('departments as d', 'd.id', 'u.department_id')
      .select([
        'u.id',
        'u.email',
        'u.full_name',
        'u.job_title',
        'u.employee_code',
        'u.tech_stack',
        'u.google_sub',
        'u.status',
        'u.offboarded_at',
        'u.created_at',
        'u.last_login_at',
        'u.password_hash',
        'u.password_temporary',
        'u.password_expires_at',
        'u.locked_until',
        'd.id as dept_id',
        'd.name as dept_name',
        'm.id as mgr_id',
        'm.full_name as mgr_name',
      ])
      .where('u.id', '=', id)
      .where('u.tenant_id', '=', actor.tenantId)
      .executeTakeFirstOrThrow();
    const [roleMap, reports, open, weeks] = await Promise.all([
      this.rolesOf([id], actor.tenantId),
      this.db
        .selectFrom('users')
        .select(['id', 'full_name'])
        .where('tenant_id', '=', actor.tenantId)
        .where('manager_id', '=', id)
        .where('status', '=', 'ACTIVE')
        .where('deleted_at', 'is', null)
        .orderBy('full_name')
        .execute(),
      this.db
        .selectFrom('assignments')
        .select((eb) => eb.fn.countAll<number>().as('n'))
        .where('tenant_id', '=', actor.tenantId)
        .where('assignee_id', '=', id)
        .where('status', '=', 'ACTIVE')
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow(),
      this.patterns.weeksOn(actor.tenantId, [id], await companyToday(this.db, actor.tenantId)),
    ]);
    const roles = roleMap.get(id) ?? [];
    const writer = this.scope.hasTenantScope(actor, WRITER_ROLES);
    const locked = protectedReason(roles, actor.permissions);
    const canEdit = writer && !locked;
    let rolesNote: string | null = null;
    let grantable: RoleCode[] = [];
    if (!writer) rolesNote = 'Only a Super Admin or an L&D Admin can change roles.';
    else if (locked) rolesNote = locked;
    else if (id === actor.userId) rolesNote = 'You cannot change your own roles. Ask another Super Admin.';
    else if (u.status !== 'ACTIVE') rolesNote = 'Reactivate this person before changing their roles.';
    else {
      grantable = grantableRoles(actor.permissions);
      if (grantable.length < ROLE_CODES.length) {
        rolesNote = 'You can give or take away the Manager role. Only a Super Admin can change Super Admin, L&D Admin and Auditor roles.';
      }
    }
    return {
      id: u.id,
      email: u.email,
      fullName: u.full_name,
      jobTitle: u.job_title,
      employeeCode: u.employee_code,
      techStack: u.tech_stack,
      googleLinked: Boolean(u.google_sub),
      department: u.dept_id ? { id: u.dept_id, name: u.dept_name! } : null,
      manager: u.mgr_id ? { id: u.mgr_id, fullName: u.mgr_name! } : null,
      roles,
      status: u.status,
      passwordStatus: passwordStatusOf(u),
      lastLoginAt: iso(u.last_login_at),
      offboardedAt: iso(u.offboarded_at),
      createdAt: iso(u.created_at)!,
      directReports: reports.map((r) => ({ id: r.id, fullName: r.full_name })),
      openAssignments: Number(open.n),
      workHours: weeks.get(id)!,
      canEdit,
      notEditableReason: writer ? locked : 'Only a Super Admin or an L&D Admin for the whole company can change people.',
      grantableRoles: grantable,
      rolesNote,
    };
  }
}

