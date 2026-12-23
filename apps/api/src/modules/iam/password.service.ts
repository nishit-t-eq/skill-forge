import { Inject, Injectable } from '@nestjs/common';
import {
  LOCK_MINUTES,
  MAX_FAILED_SIGN_INS,
  passwordProblems,
  protectedReason,
  TEMPORARY_PASSWORD_HOURS,
  type PasswordStatus,
  type TemporaryPasswordResult,
} from '@skillforge/shared';
import { createHash } from 'node:crypto';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { DB } from '../../db/database';
import type { User } from '../../db/types';
import { AuthService } from './auth.service';
import { generateTemporaryPassword, hashPassword, spendVerifyTime, verifyPassword } from './password-hash';
import { RefreshStore } from './refresh-store';
import { loadRolesAndPermissions } from './role-permissions';
import { ScopeService } from './scope.service';
import { TokenService } from './token.service';
import { clock } from '../../common/clock';

const WRONG = 'The email or password is wrong.';

/** For server-side tools (the first-admin setup command), which may import only service files. */
export { generateTemporaryPassword, hashPassword } from './password-hash';

export type PasswordSignIn = { kind: 'session'; user: User } | { kind: 'change'; user: User; changeToken: string };

/** Ties a password-change token to one password hash (ADR-015). */
const fingerprint = (hash: string) => createHash('sha256').update(hash).digest('hex').slice(0, 32);

/** The state shown to admins on the Users page. */
export function passwordStatusOf(
  u: { password_hash: string | null; password_temporary: number; password_expires_at: Date | null; locked_until: Date | null },
  now = clock.now(),
): PasswordStatus {
  if (u.locked_until && new Date(u.locked_until) > now) return 'LOCKED';
  if (!u.password_hash) return 'NONE';
  if (u.password_temporary) return u.password_expires_at && new Date(u.password_expires_at) <= now ? 'EXPIRED' : 'TEMPORARY';
  return 'SET';
}

/** Password sign-in, the fallback to Google, with lockout and admin-issued temporary passwords (ADR-015). */
@Injectable()
export class PasswordService {
  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly refresh: RefreshStore,
    private readonly scope: ScopeService,
  ) {}

  async signIn(email: string, password: string, meta: RequestMeta): Promise<PasswordSignIn> {
    const address = email.toLowerCase();
    const user = await this.auth.findByEmail(address);
    if (!user) {
      await spendVerifyTime(password);
      const tenant = await this.tenantFor(address);
      if (tenant) await this.recordFailure(tenant, address, null, 'no_account', meta);
      else markNothingToAudit(); // not one of our companies: nothing to record against
      throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
    }
    const now = clock.now();
    if (user.locked_until && new Date(user.locked_until) > now) {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'locked', meta);
      throw this.lockedError(new Date(user.locked_until), now);
    }
    if (!user.password_hash) {
      await spendVerifyTime(password);
      await this.recordFailure(user.tenant_id, user.email, user.id, 'no_password', meta);
      throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
    }

    const check = await verifyPassword(password, user.password_hash);
    if (!check.ok) {
      const lockedUntil = await this.countFailure(user, meta);
      if (lockedUntil) throw this.lockedError(lockedUntil, now);
      throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
    }

    // The password is right: from here on, telling the person why they cannot continue is safe.
    if (user.status !== 'ACTIVE') {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'account_inactive', meta);
      throw AppError.unauthorized('This account is not active. Contact your administrator.', 'ACCOUNT_INACTIVE');
    }
    if (user.password_temporary && user.password_expires_at && new Date(user.password_expires_at) <= now) {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'temporary_expired', meta);
      throw AppError.unauthorized('This temporary password has expired. Ask an admin for a new one.', 'TEMPORARY_EXPIRED');
    }

    const rehash = check.needsRehash && !user.password_temporary ? await hashPassword(password) : null;
    if (user.password_temporary) {
      await this.uow.run({ tenantId: user.tenant_id, userId: user.id, email: user.email }, meta, async (ctx) => {
        await ctx.tx.updateTable('users').set({ failed_sign_ins: 0, locked_until: null }).where('id', '=', user.id).execute();
        await ctx.audit({ action: 'auth.password.temporary_used', resourceType: 'user', resourceId: user.id });
      });
      const changeToken = await this.tokens.signPasswordChange(user.id, user.tenant_id, fingerprint(user.password_hash));
      return { kind: 'change', user, changeToken };
    }
    await this.db
      .updateTable('users')
      .set({ failed_sign_ins: 0, locked_until: null, ...(rehash ? { password_hash: rehash } : {}) })
      .where('id', '=', user.id)
      .execute();
    await this.auth.recordLogin(user, 'auth.login.password', meta);
    return { kind: 'session', user };
  }

  /** After a temporary password: choose a real one, then a session starts. */
  async chooseFirstPassword(changeToken: string, newPassword: string, meta: RequestMeta): Promise<User> {
    const claim = await this.tokens.verifyPasswordChange(changeToken);
    const user = await this.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', claim.userId)
      .where('tenant_id', '=', claim.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!user?.password_hash || !user.password_temporary || fingerprint(user.password_hash) !== claim.fingerprint) {
      throw AppError.unauthorized('This step has expired. Sign in with the temporary password again.', 'CHANGE_TOKEN_INVALID');
    }
    this.auth.assertActive(user);
    await this.assertAcceptable(newPassword, user, 'Choose a password different from the temporary one.');
    await this.store(user, newPassword, 'first_sign_in', meta);
    await this.auth.recordLogin(user, 'auth.login.password', meta);
    return user;
  }

  /** Changes the signed-in person's own password; their other sessions end. */
  async changeOwn(actor: Actor, currentPassword: string, newPassword: string, meta: RequestMeta): Promise<User> {
    const user = await this.auth.activeUserById(actor.userId, actor.tenantId);
    if (!user.password_hash) {
      throw AppError.unprocessable('NO_PASSWORD', 'You do not have a password yet. Ask an admin for a temporary one.');
    }
    const now = clock.now();
    if (user.locked_until && new Date(user.locked_until) > now) throw this.lockedError(new Date(user.locked_until), now);
    if (!(await verifyPassword(currentPassword, user.password_hash)).ok) {
      const lockedUntil = await this.countFailure(user, meta);
      if (lockedUntil) throw this.lockedError(lockedUntil, now);
      throw AppError.unprocessable('WRONG_PASSWORD', 'Your current password is wrong.');
    }
    await this.assertAcceptable(newPassword, user, 'Choose a password different from your current one.');
    await this.store(user, newPassword, 'changed_by_user', meta);
    return user;
  }

  /**
   * Asks again for the signed-in person's own password before a final action, such as a retention
   * purge (ADR-022). A wrong password counts toward the normal lockout. Temporary passwords do not count.
   */
  async confirmOwn(actor: Actor, password: string, meta: RequestMeta): Promise<void> {
    const user = await this.auth.activeUserById(actor.userId, actor.tenantId);
    if (!user.password_hash || user.password_temporary) {
      throw AppError.unprocessable(
        'NO_PASSWORD',
        'You need your own password to confirm this. Ask another Super Admin for a temporary password, sign in with it once and choose your own, or use Change password.',
      );
    }
    const now = clock.now();
    if (user.locked_until && new Date(user.locked_until) > now) throw this.lockedError(new Date(user.locked_until), now);
    if (!(await verifyPassword(password, user.password_hash)).ok) {
      const lockedUntil = await this.countFailure(user, meta);
      if (lockedUntil) throw this.lockedError(lockedUntil, now);
      throw AppError.unprocessable('WRONG_PASSWORD', 'Your password is wrong.');
    }
    if (user.failed_sign_ins > 0) await this.db.updateTable('users').set({ failed_sign_ins: 0 }).where('id', '=', user.id).execute();
  }

  /** An admin issues a temporary password, shown once (ADR-015). */
  async setTemporary(actor: Actor, userId: string, meta: RequestMeta): Promise<TemporaryPasswordResult> {
    const target = await this.manageable(actor, userId);
    const temporaryPassword = generateTemporaryPassword();
    const hash = await hashPassword(temporaryPassword);
    const expiresAt = new Date(clock.ms() + TEMPORARY_PASSWORD_HOURS * 3600 * 1000);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .updateTable('users')
        .set({ password_hash: hash, password_temporary: 1, password_expires_at: expiresAt, failed_sign_ins: 0, locked_until: null })
        .where('id', '=', target.id)
        .execute();
      // Never the password itself.
      await ctx.audit({
        action: 'user.password.temporary_set',
        resourceType: 'user',
        resourceId: target.id,
        details: { employeeName: target.full_name, expiresAt: expiresAt.toISOString(), statusBefore: passwordStatusOf(target) },
      });
      // Before the commit: if sessions cannot be ended, the reset is not saved (503; security review L1).
      await this.refresh.revokeAllForUser(target.id);
    });
    await this.refresh.revokeAllForUserAfterCommit(target.id);
    return { temporaryPassword, expiresAt: expiresAt.toISOString() };
  }

  async unlock(actor: Actor, userId: string, meta: RequestMeta): Promise<{ status: PasswordStatus }> {
    const target = await this.manageable(actor, userId);
    if (passwordStatusOf(target) !== 'LOCKED') throw AppError.conflict('NOT_LOCKED', 'This account is not locked.');
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx.updateTable('users').set({ failed_sign_ins: 0, locked_until: null }).where('id', '=', target.id).execute();
      await ctx.audit({ action: 'user.password.unlocked', resourceType: 'user', resourceId: target.id, details: { employeeName: target.full_name } });
    });
    return { status: passwordStatusOf({ ...target, locked_until: null }) };
  }

  private async manageable(actor: Actor, userId: string): Promise<User> {
    if (userId === actor.userId) {
      throw AppError.forbidden('Use "Change password" for your own account.');
    }
    const target = await this.db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', userId)
      .where('tenant_id', '=', actor.tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!target || !(await this.scope.canActOnUser(actor, target.id))) throw AppError.notFound('User');
    // The same "protected person" rule as the People screen (ADR-030): an L&D Admin cannot set a password
    // for, or unlock, a Super Admin, another L&D Admin or an Auditor (account takeover; security review M2).
    const { roles } = await loadRolesAndPermissions(this.db, target.id, actor.tenantId);
    const reason = protectedReason([...new Set(roles.map((r) => r.code))], actor.permissions);
    if (reason) throw AppError.forbidden(reason);
    return target;
  }

  private async assertAcceptable(newPassword: string, user: User, sameMessage: string) {
    const problems = passwordProblems(newPassword, user.email);
    if (problems.length) throw AppError.unprocessable('WEAK_PASSWORD', problems.join(' '), { problems });
    if (user.password_hash && (await verifyPassword(newPassword, user.password_hash)).ok) {
      throw AppError.unprocessable('WEAK_PASSWORD', sameMessage, { problems: [sameMessage] });
    }
  }

  private async store(user: User, newPassword: string, reason: 'first_sign_in' | 'changed_by_user', meta: RequestMeta) {
    const hash = await hashPassword(newPassword);
    await this.uow.run({ tenantId: user.tenant_id, userId: user.id, email: user.email }, meta, async (ctx) => {
      await ctx.tx
        .updateTable('users')
        .set({ password_hash: hash, password_temporary: 0, password_expires_at: null, password_changed_at: clock.now(), failed_sign_ins: 0, locked_until: null })
        .where('id', '=', user.id)
        .execute();
      await ctx.audit({ action: 'user.password.changed', resourceType: 'user', resourceId: user.id, details: { reason } });
      // Sessions opened with the old password end, before the commit (security review L1); the caller
      // starts a new one for this browser.
      await this.refresh.revokeAllForUser(user.id);
    });
    await this.refresh.revokeAllForUserAfterCommit(user.id);
  }

  /** Counts a wrong password; locks the account on the fifth in a row. Returns the lock end when it locked. */
  private async countFailure(user: User, meta: RequestMeta): Promise<Date | null> {
    let lockedUntil: Date | null = null;
    await this.uow.run({ tenantId: user.tenant_id, userId: null, email: user.email }, meta, async (ctx) => {
      await ctx.tx.updateTable('users').set((eb) => ({ failed_sign_ins: eb('failed_sign_ins', '+', 1) })).where('id', '=', user.id).execute();
      const row = await ctx.tx.selectFrom('users').select('failed_sign_ins').where('id', '=', user.id).forUpdate().executeTakeFirstOrThrow();
      if (row.failed_sign_ins >= MAX_FAILED_SIGN_INS) {
        lockedUntil = new Date(clock.ms() + LOCK_MINUTES * 60 * 1000);
        await ctx.tx.updateTable('users').set({ failed_sign_ins: 0, locked_until: lockedUntil }).where('id', '=', user.id).execute();
        await ctx.audit({ action: 'auth.account_locked', resourceType: 'user', resourceId: user.id, details: { minutes: LOCK_MINUTES } });
      }
      await ctx.audit({
        action: 'auth.sign_in_failed',
        resourceType: 'user',
        resourceId: user.id,
        details: { reason: 'wrong_password', method: 'password', failedInARow: lockedUntil ? MAX_FAILED_SIGN_INS : row.failed_sign_ins },
      });
    });
    return lockedUntil;
  }

  private async recordFailure(tenantId: string, email: string, userId: string | null, reason: string, meta: RequestMeta) {
    await this.uow.run({ tenantId, userId: null, email }, meta, (ctx) =>
      ctx.audit({ action: 'auth.sign_in_failed', resourceType: 'user', resourceId: userId ?? undefined, details: { reason, method: 'password' } }),
    );
  }

  private async tenantFor(email: string): Promise<string | null> {
    const domain = email.split('@')[1];
    if (!domain) return null;
    const t = await this.db.selectFrom('tenants').select('id').where('primary_domain', '=', domain).executeTakeFirst();
    return t?.id ?? null;
  }

  private lockedError(until: Date, now: Date) {
    const minutes = Math.max(1, Math.round((until.getTime() - now.getTime()) / 60000));
    return new AppError(
      423,
      'ACCOUNT_LOCKED',
      `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or ask an admin to unlock your account.`,
    );
  }
}
