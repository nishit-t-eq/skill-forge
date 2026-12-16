import { Inject, Injectable } from '@nestjs/common';
import { DEFAULT_ROLE_PERMISSIONS, type RoleCode, type SessionUser } from '@skillforge/shared';
import type { Actor, ActorRole, RequestMeta } from '../../common/actor';
import { AppError } from '../../common/errors';
import { UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import { newId } from '../../db/ids';
import type { User } from '../../db/types';

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  hostedDomain: string | undefined;
  name: string | undefined;
}

export type LoginFailure = 'domain_not_allowed' | 'account_inactive' | 'no_account';

export class LoginError extends AppError {
  constructor(readonly reason: LoginFailure, message: string) {
    super(reason === 'domain_not_allowed' ? 403 : 401, reason.toUpperCase(), message);
  }
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
  ) {}

  /** Builds the actor (roles + permissions) for a user. Permissions come from the roles table. */
  async buildActor(user: Pick<User, 'id' | 'tenant_id' | 'email'>): Promise<Actor> {
    const rows = await this.db
      .selectFrom('user_roles as ur')
      .innerJoin('roles as r', 'r.id', 'ur.role_id')
      .select(['r.code', 'r.permissions', 'ur.scope_type', 'ur.scope_id'])
      .where('ur.user_id', '=', user.id)
      .where('r.tenant_id', '=', user.tenant_id)
      .execute();
    const roles: ActorRole[] = rows.map((r) => ({
      code: r.code as RoleCode,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
    }));
    const perms = new Set<string>();
    for (const r of rows) {
      const list = Array.isArray(r.permissions)
        ? r.permissions
        : (DEFAULT_ROLE_PERMISSIONS[r.code as RoleCode] ?? []);
      list.forEach((p) => perms.add(p));
    }
    return { userId: user.id, tenantId: user.tenant_id, email: user.email, roles, permissions: [...perms].sort() };
  }

  async sessionUser(actor: Actor): Promise<SessionUser> {
    const user = await this.db
      .selectFrom('users')
      .select(['full_name'])
      .where('id', '=', actor.userId)
      .where('tenant_id', '=', actor.tenantId)
      .executeTakeFirst();
    if (!user) throw AppError.unauthorized();
    return {
      id: actor.userId,
      tenantId: actor.tenantId,
      email: actor.email,
      fullName: user.full_name,
      roles: [...new Set(actor.roles.map((r) => r.code))],
      permissions: actor.permissions,
    };
  }

  /** Loads an active user by id for token refresh. */
  async activeUserById(userId: string, tenantId: string): Promise<User> {
    const user = await this.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!user || user.status !== 'ACTIVE') {
      throw new LoginError('account_inactive', 'This account is not active. Contact your administrator.');
    }
    return user;
  }

  /** Development login: email must belong to an active user of a known tenant domain. */
  async devLogin(email: string, meta: RequestMeta): Promise<User> {
    const user = await this.findByEmail(email.toLowerCase());
    if (!user) throw new LoginError('no_account', 'No SkillForge account exists for this email.');
    await this.auditFailure(user.tenant_id, user.email, user.id, meta, () => this.assertActive(user));
    await this.recordLogin(user, 'auth.login.dev', meta);
    return user;
  }

  /** Google login after the ID token was verified (spec 9.1 steps 2–4). */
  async googleLogin(identity: GoogleIdentity, meta: RequestMeta): Promise<User> {
    if (!identity.emailVerified) throw new LoginError('no_account', 'Your Google email is not verified.');
    const email = identity.email.toLowerCase();
    const tenant = identity.hostedDomain
      ? await this.db
          .selectFrom('tenants')
          .selectAll()
          .where('primary_domain', '=', identity.hostedDomain.toLowerCase())
          .executeTakeFirst()
      : undefined;
    if (!tenant || !email.endsWith(`@${tenant.primary_domain}`)) {
      throw new LoginError('domain_not_allowed', 'Only company Google accounts can sign in.');
    }

    // From here the company is known, so failed sign-ins are recorded in its audit trail (ADR-014).
    return this.auditFailure(tenant.id, email, null, meta, () => this.googleLoginForTenant(tenant, identity, email, meta));
  }

  private async googleLoginForTenant(
    tenant: { id: string; settings: unknown },
    identity: GoogleIdentity,
    email: string,
    meta: RequestMeta,
  ): Promise<User> {
    let user = await this.db
      .selectFrom('users')
      .selectAll()
      .where('tenant_id', '=', tenant.id)
      .where('deleted_at', 'is', null)
      .where((eb) => eb.or([eb('google_sub', '=', identity.sub), eb('email', '=', email)]))
      .executeTakeFirst();

    if (!user) {
      const settings = (tenant.settings ?? {}) as { autoProvision?: boolean };
      if (!settings.autoProvision) {
        throw new LoginError('no_account', 'You do not have access yet. Contact your administrator.');
      }
      user = await this.provision(tenant.id, identity, email, meta);
    }
    this.assertActive(user);
    if (!user.google_sub) {
      await this.db.updateTable('users').set({ google_sub: identity.sub }).where('id', '=', user.id).execute();
    } else if (user.google_sub !== identity.sub) {
      throw new LoginError('no_account', 'This Google account does not match the SkillForge account.');
    }
    await this.recordLogin(user, 'auth.login.google', meta);
    return user;
  }

  /** Runs a sign-in step; a LoginError is written to the audit log as `auth.sign_in_failed`, then rethrown. */
  private async auditFailure<T>(tenantId: string, email: string, userId: string | null, meta: RequestMeta, step: () => T | Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (err) {
      if (err instanceof LoginError) {
        await this.uow.run({ tenantId, userId: null, email }, meta, (ctx) =>
          ctx.audit({ action: 'auth.sign_in_failed', resourceType: 'user', resourceId: userId ?? undefined, details: { reason: err.reason } }),
        );
      }
      throw err;
    }
  }

  async recordLogout(actor: { tenantId: string; userId: string; email: string | null }, meta: RequestMeta) {
    await this.uow.run(actor, meta, (ctx) => ctx.audit({ action: 'auth.logout', resourceType: 'user', resourceId: actor.userId }));
  }

  private async provision(tenantId: string, identity: GoogleIdentity, email: string, meta: RequestMeta): Promise<User> {
    const id = newId();
    await this.uow.run({ tenantId, userId: id, email }, meta, async (ctx) => {
      await ctx.tx
        .insertInto('users')
        .values({ id, tenant_id: tenantId, email, full_name: identity.name ?? email, google_sub: identity.sub })
        .execute();
      const role = await ctx.tx
        .selectFrom('roles')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('code', '=', 'EMPLOYEE')
        .executeTakeFirstOrThrow();
      await ctx.tx.insertInto('user_roles').values({ id: newId(), user_id: id, role_id: role.id, scope_type: 'SELF' }).execute();
      await ctx.emit({ aggregateType: 'user', aggregateId: id, eventType: 'user.provisioned', payload: { email } });
      await ctx.audit({ action: 'user.auto_provision', resourceType: 'user', resourceId: id });
    });
    return this.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  }

  private async findByEmail(email: string): Promise<User | undefined> {
    const domain = email.split('@')[1];
    if (!domain) return undefined;
    return this.db
      .selectFrom('users as u')
      .innerJoin('tenants as t', 't.id', 'u.tenant_id')
      .selectAll('u')
      .where('t.primary_domain', '=', domain)
      .where('u.email', '=', email)
      .where('u.deleted_at', 'is', null)
      .executeTakeFirst();
  }

  private assertActive(user: User) {
    if (user.status !== 'ACTIVE') {
      throw new LoginError('account_inactive', 'This account is not active. Contact your administrator.');
    }
  }

  private async recordLogin(user: User, action: string, meta: RequestMeta) {
    await this.uow.run({ tenantId: user.tenant_id, userId: user.id, email: user.email }, meta, async (ctx) => {
      await ctx.tx.updateTable('users').set({ last_login_at: new Date() }).where('id', '=', user.id).execute();
      await ctx.audit({ action, resourceType: 'user', resourceId: user.id });
    });
  }
}
