import { Inject, Injectable, Logger } from '@nestjs/common';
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
import type { Redis } from 'ioredis';
import { REDIS } from '../../common/redis';
import type { Actor, RequestMeta } from '../../common/actor';
import { markNothingToAudit } from '../../common/audit-context';
import { AppError } from '../../common/errors';
import { toUowActor, UnitOfWork } from '../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../config/config';
import { DB } from '../../db/database';
import type { User } from '../../db/types';
import { TRACKER_CLIENT, TrackerError, type TrackerApi } from '../integrations/tracker/tracker-client';
import type { TrackerPasswordAnswer } from '../integrations/tracker/tracker-schemas';
import { trackerSettings, type TrackerSettings } from '../integrations/tracker/tracker-settings';
import { AuthService } from './auth.service';
import { generateTemporaryPassword, hashPassword, spendVerifyTime, verifyPassword } from './password-hash';
import { RefreshStore } from './refresh-store';
import { loadRolesAndPermissions } from './role-permissions';
import { ScopeService } from './scope.service';
import { TokenService } from './token.service';
import { clock } from '../../common/clock';

const WRONG = 'The email or password is wrong.';
const INACTIVE = 'This account is not active. Contact your administrator.';
const PERSON_CHANGED = 'Your resource tracker account does not match this SkillForge account. Ask your administrator.';
export const TRACKER_UNAVAILABLE = 'Sign-in is not available right now because the resource tracker cannot be reached. Try again in a few minutes.';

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
    @Inject(CONFIG) config: AppConfig,
    @Inject(TRACKER_CLIENT) private readonly tracker: TrackerApi | null,
    @Inject(REDIS) private readonly redis: Redis,
  ) {
    this.trackerSettings = trackerSettings(config);
  }

  private readonly trackerSettings: TrackerSettings;
  private readonly logger = new Logger('PasswordService');

  async signIn(email: string, password: string, meta: RequestMeta): Promise<PasswordSignIn> {
    const address = email.toLowerCase();
    const trackerTenant = await this.trackerTenantFor(address);
    if (trackerTenant) return this.trackerSignIn(trackerTenant, address, password, meta);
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
    return this.localSignIn(user, password, meta, 'auth.login.password');
  }

  /**
   * The SkillForge password check (ADR-015), after the lock check. `details` are added to every audit entry it
   * writes (for example `breakGlass: true`). `verified` is a check the caller already made.
   */
  private async localSignIn(
    user: User,
    password: string,
    meta: RequestMeta,
    action: string,
    details?: Record<string, unknown>,
    verified?: { ok: boolean; needsRehash: boolean },
  ): Promise<PasswordSignIn> {
    const now = clock.now();
    if (!user.password_hash) {
      await spendVerifyTime(password);
      await this.recordFailure(user.tenant_id, user.email, user.id, 'no_password', meta, 'password', details);
      throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
    }

    const check = verified ?? (await verifyPassword(password, user.password_hash));
    if (!check.ok) {
      const lockedUntil = await this.countFailure(user, meta);
      if (lockedUntil) throw this.lockedError(lockedUntil, now);
      throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
    }

    // The password is right: from here on, telling the person why they cannot continue is safe.
    if (user.status !== 'ACTIVE') {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'account_inactive', meta, 'password', details);
      throw AppError.unauthorized(INACTIVE, 'ACCOUNT_INACTIVE');
    }
    if (user.password_temporary && user.password_expires_at && new Date(user.password_expires_at) <= now) {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'temporary_expired', meta, 'password', details);
      throw AppError.unauthorized('This temporary password has expired. Ask an admin for a new one.', 'TEMPORARY_EXPIRED');
    }

    const rehash = check.needsRehash && !user.password_temporary ? await hashPassword(password) : null;
    if (user.password_temporary) {
      await this.uow.run({ tenantId: user.tenant_id, userId: user.id, email: user.email }, meta, async (ctx) => {
        await ctx.tx.updateTable('users').set({ failed_sign_ins: 0, locked_until: null }).where('id', '=', user.id).execute();
        await ctx.audit({ action: 'auth.password.temporary_used', resourceType: 'user', resourceId: user.id, ...(details ? { details } : {}) });
      });
      const changeToken = await this.tokens.signPasswordChange(user.id, user.tenant_id, fingerprint(user.password_hash));
      return { kind: 'change', user, changeToken };
    }
    await this.db
      .updateTable('users')
      .set({ failed_sign_ins: 0, locked_until: null, ...(rehash ? { password_hash: rehash } : {}) })
      .where('id', '=', user.id)
      .execute();
    await this.auth.recordLogin(user, action, meta, details);
    return { kind: 'session', user };
  }

  /**
   * Sign-in with the resource tracker password (ADR-034), for the company on the tracker's email domain while
   * TRACKER_SIGN_IN=on. The password goes to the tracker once, server to server, and is never stored, logged,
   * cached or retried. SkillForge's own lockout is checked first and counts the tracker's "wrong" answers.
   * - Local accounts (marked by a Super Admin) use their SkillForge password; the tracker is never asked.
   * - Unknown emails are sent to the tracker too, so the answer and timing do not reveal who has an account.
   * - When the tracker cannot be reached, only a Super Admin with a SkillForge password may sign in with it
   *   (break-glass, audited). A "wrong" answer from the tracker never falls back to the local password.
   */
  private async trackerSignIn(tenantId: string, address: string, password: string, meta: RequestMeta): Promise<PasswordSignIn> {
    const user = await this.auth.findByEmail(address);
    const now = clock.now();
    if (user?.locked_until && new Date(user.locked_until) > now) {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'locked', meta);
      throw this.lockedError(new Date(user.locked_until), now);
    }
    // Unknown addresses have a lockout too (in Redis), so they cannot use up the tracker's limits (review M6).
    if (!user) {
      const lockedFor = await this.unknownAddressLock(address);
      if (lockedFor) {
        await this.recordFailure(tenantId, address, null, 'locked', meta, 'tracker');
        throw this.lockedError(new Date(now.getTime() + lockedFor), now);
      }
    }
    // Local accounts are outside the tracker: their SkillForge password, whatever the tracker says (ADR-034).
    if (user?.local_sign_in) return this.localSignIn(user, password, meta, 'auth.login.password', { localAccount: true });
    // Deactivated in the tracker, or a different tracker person now has this email (reviews H1, M2): no
    // SkillForge password opens a session, not even during an outage.
    const denial = user ? await this.auth.trackerAccessEnded(user) : null;
    const superAdmin = user ? await this.isSuperAdmin(user) : false;
    // A Super Admin given a temporary password by another Super Admin (to set a break-glass password).
    if (user && superAdmin && !denial && user.password_temporary && user.password_hash) {
      const check = await verifyPassword(password, user.password_hash);
      if (check.ok) return this.localSignIn(user, password, meta, 'auth.login.password', { breakGlass: true, reason: 'temporary_password' }, check);
    }

    let answer: TrackerPasswordAnswer;
    try {
      // Incomplete settings fail closed: as if the tracker could not be reached (review M1).
      if (!this.tracker || this.trackerSettings.signIn !== 'on') throw new TrackerError('unavailable', 'Tracker sign-in is not fully set up');
      answer = await this.tracker.checkPassword(address, password);
    } catch (err) {
      const e = err instanceof TrackerError ? err : new TrackerError('unavailable', 'Unexpected error');
      if (e.kind === 'rate_limited' && e.scope === 'email') {
        // The tracker's own per-email limit: someone is guessing this person's password. No fallback.
        await this.recordFailure(tenantId, address, user?.id ?? null, 'tracker_rate_limited', meta, 'tracker');
        const minutes = Math.max(1, Math.ceil((e.retryAfterMs ?? 60_000) / 60_000));
        throw new AppError(429, 'TOO_MANY_ATTEMPTS', `Too many sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
      }
      if (e.kind === 'bad_request') {
        // The contract says 400 means the request was malformed: a SkillForge bug, never an outage (review L2).
        this.logger.error('The tracker refused a password check as malformed (400); this is a bug, not an outage');
        await this.recordFailure(tenantId, address, user?.id ?? null, 'tracker_bad_request', meta, 'tracker');
        throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
      }
      // Unreachable, key refused, the per-key limit, an invalid answer, or incomplete settings.
      if (user && superAdmin && !denial && user.password_hash) return this.breakGlass(user, password, meta, e.kind);
      // Same answer and timing for everyone else, so an outage does not show who is a Super Admin (review L1).
      await spendVerifyTime(password);
      await this.recordFailure(tenantId, address, user?.id ?? null, `tracker_${e.kind}`, meta, 'tracker');
      throw new AppError(503, 'TRACKER_UNAVAILABLE', TRACKER_UNAVAILABLE);
    }

    if (answer.result === 'WRONG') {
      if (!user) {
        await this.countUnknownAddressFailure(address);
        await this.recordFailure(tenantId, address, null, 'no_account', meta, 'tracker');
        throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
      }
      const lockedUntil = await this.countFailure(user, meta, 'tracker');
      if (lockedUntil) throw this.lockedError(lockedUntil, now);
      throw AppError.unauthorized(WRONG, 'WRONG_CREDENTIALS');
    }
    // The password is right from here on, so saying why the person cannot continue is safe.
    if (answer.result === 'INACTIVE') {
      await this.recordFailure(tenantId, address, user?.id ?? null, 'tracker_inactive', meta, 'tracker');
      throw AppError.unauthorized(INACTIVE, 'ACCOUNT_INACTIVE');
    }
    if (answer.result === 'MUST_CHANGE') {
      await this.recordFailure(tenantId, address, user?.id ?? null, 'tracker_must_change', meta, 'tracker');
      throw AppError.unauthorized('Choose a new password in the resource tracker first, then sign in here.', 'TRACKER_MUST_CHANGE');
    }
    if (!user) {
      await this.recordFailure(tenantId, address, null, 'no_skillforge_account', meta, 'tracker');
      throw AppError.unauthorized('Your resource tracker password is right, but you do not have a SkillForge account yet. Ask your administrator.', 'NO_SKILLFORGE_ACCOUNT');
    }
    if (user.status !== 'ACTIVE') {
      await this.recordFailure(user.tenant_id, user.email, user.id, 'account_inactive', meta, 'tracker');
      throw AppError.unauthorized(INACTIVE, 'ACCOUNT_INACTIVE');
    }
    if (answer.result !== 'OK') throw new AppError(503, 'TRACKER_UNAVAILABLE', TRACKER_UNAVAILABLE);
    // A different tracker person than the one linked to this account (a reused address; review M2).
    const linked = user.tracker_person_pending_id ?? user.tracker_person_id;
    if (user.tracker_person_pending_id !== null || (linked !== null && linked !== answer.personId)) {
      await this.holdForLinkChange(user, answer.personId, meta);
      throw AppError.unauthorized(PERSON_CHANGED, 'TRACKER_PERSON_CHANGED');
    }
    // The tracker says, now, that this person is active: a mark from an older sync no longer applies.
    const link = { tracker_person_id: answer.personId, tracker_match_by: 'EMAIL' as const, tracker_inactive_since: null, failed_sign_ins: 0 };
    if (user.tracker_person_id === null || user.tracker_inactive_since || user.failed_sign_ins > 0 || user.tracker_match_by !== 'EMAIL') {
      await this.db.updateTable('users').set(link).where('id', '=', user.id).execute();
    }
    await this.auth.recordLogin(user, 'auth.login.tracker', meta);
    return { kind: 'session', user };
  }

  /**
   * Break-glass (ADR-034): the tracker cannot be reached and this is a Super Admin who is not marked inactive.
   * Logged as a warning and flagged in every audit entry. A wrong password still counts toward the lockout but
   * gets the same 503 as everyone else (review L1, L3).
   */
  private async breakGlass(user: User, password: string, meta: RequestMeta, trackerError: string): Promise<PasswordSignIn> {
    const details = { breakGlass: true, trackerError };
    const check = await verifyPassword(password, user.password_hash!);
    if (!check.ok) {
      await this.countFailure(user, meta, 'password', details);
      throw new AppError(503, 'TRACKER_UNAVAILABLE', TRACKER_UNAVAILABLE);
    }
    this.logger.warn(`Break-glass sign-in by Super Admin ${user.id}: the tracker could not be used (${trackerError})`);
    const signIn = await this.localSignIn(user, password, meta, 'auth.login.break_glass', details, check);
    // The worker emails every Super Admin.
    await this.uow.run({ tenantId: user.tenant_id, userId: user.id, email: user.email }, meta, (ctx) =>
      ctx.emit({ aggregateType: 'user', aggregateId: user.id, eventType: 'auth.break_glass_used', payload: { trackerError } }),
    );
    return signIn;
  }

  /** Refuses sign-in until a Super Admin confirms the new tracker person; ends the account's sessions. */
  private async holdForLinkChange(user: User, personId: number, meta: RequestMeta) {
    await this.uow.run({ tenantId: user.tenant_id, userId: null, email: user.email }, meta, async (ctx) => {
      if (user.tracker_person_pending_id === null) {
        await ctx.tx.updateTable('users').set({ tracker_person_pending_id: personId }).where('id', '=', user.id).execute();
      }
      await ctx.audit({
        action: 'auth.sign_in_failed',
        resourceType: 'user',
        resourceId: user.id,
        details: { reason: 'tracker_person_changed', method: 'tracker', trackerPersonId: user.tracker_person_id, newTrackerPersonId: personId },
      });
      await this.refresh.revokeAllForUser(user.id);
    });
    await this.refresh.revokeAllForUserAfterCommit(user.id);
  }

  /** Milliseconds left on an unknown address's lockout, or 0. */
  private async unknownAddressLock(address: string): Promise<number> {
    const key = unknownAddressKey(address);
    const n = Number(await this.redis.get(key));
    if (n < MAX_FAILED_SIGN_INS) return 0;
    return Math.max(1000, await this.redis.pttl(key));
  }

  private async countUnknownAddressFailure(address: string) {
    const key = unknownAddressKey(address);
    const n = await this.redis.incr(key);
    if (n === 1 || n === MAX_FAILED_SIGN_INS) await this.redis.pexpire(key, LOCK_MINUTES * 60_000);
  }

  /**
   * The tenant whose people sign in with the tracker password, when this email belongs to it; else null. Also
   * while the settings are incomplete: then it fails closed instead of bringing back old passwords (review M1).
   */
  private async trackerTenantFor(address: string): Promise<string | null> {
    if (this.trackerSettings.signIn === 'off') return null;
    const domain = address.split('@')[1];
    if (domain !== this.trackerSettings.emailDomain) return null;
    return this.tenantFor(address);
  }

  /** Whether this person signs in with the tracker password (not a local account). */
  private async usesTrackerPassword(user: User): Promise<boolean> {
    return !user.local_sign_in && (await this.trackerTenantFor(user.email.toLowerCase())) === user.tenant_id;
  }

  private async isSuperAdmin(user: User): Promise<boolean> {
    const { roles } = await loadRolesAndPermissions(this.db, user.id, user.tenant_id);
    return roles.some((r) => r.code === 'SUPER_ADMIN' && r.scopeType === 'TENANT');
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
    if (await this.auth.trackerAccessEnded(user)) throw AppError.unauthorized(INACTIVE, 'ACCOUNT_INACTIVE');
    await this.assertAcceptable(newPassword, user, 'Choose a password different from the temporary one.');
    await this.store(user, newPassword, 'first_sign_in', meta);
    await this.auth.recordLogin(user, 'auth.login.password', meta);
    return user;
  }

  /** Changes the signed-in person's own password; their other sessions end. */
  async changeOwn(actor: Actor, currentPassword: string, newPassword: string, meta: RequestMeta): Promise<User> {
    const user = await this.auth.activeUserById(actor.userId, actor.tenantId);
    // Super Admins keep a SkillForge password for when the tracker cannot be reached (ADR-034).
    if ((await this.usesTrackerPassword(user)) && !(await this.isSuperAdmin(user))) {
      throw AppError.unprocessable('TRACKER_PASSWORD', 'You sign in with your resource tracker password. Change it in the resource tracker.');
    }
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
    // While tracker sign-in governs the company, everyone but local accounts and Super Admins signs in with the
    // tracker password, so a SkillForge password would never be used (ADR-034). A Super Admin makes the account
    // local and issues the temporary password in one step on the Integrations page (security review M7).
    if ((await this.usesTrackerPassword(target)) && !(await this.isSuperAdmin(target))) {
      throw AppError.unprocessable(
        'TRACKER_PASSWORD',
        'This person signs in with their resource tracker password. Reset it in the tracker, or ask a Super Admin to make the account local and give a temporary password on the Integrations page.',
      );
    }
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
  private async countFailure(user: User, meta: RequestMeta, method: 'password' | 'tracker' = 'password', extra?: Record<string, unknown>): Promise<Date | null> {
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
        details: { reason: 'wrong_password', method, failedInARow: lockedUntil ? MAX_FAILED_SIGN_INS : row.failed_sign_ins, ...extra },
      });
    });
    return lockedUntil;
  }

  private async recordFailure(
    tenantId: string,
    email: string,
    userId: string | null,
    reason: string,
    meta: RequestMeta,
    method: 'password' | 'tracker' = 'password',
    extra?: Record<string, unknown>,
  ) {
    await this.uow.run({ tenantId, userId: null, email }, meta, (ctx) =>
      ctx.audit({ action: 'auth.sign_in_failed', resourceType: 'user', resourceId: userId ?? undefined, details: { reason, method, ...extra } }),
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

/** Redis key counting wrong tracker passwords for an address with no SkillForge account (never the address itself). */
function unknownAddressKey(address: string): string {
  return `signin-unknown:${createHash('sha256').update(address).digest('hex').slice(0, 40)}`;
}
