import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  addDays,
  mondayOf,
  TEMPORARY_PASSWORD_HOURS,
  type TrackerBrakeKind,
  type TrackerLocalAccountResult,
  type TrackerProblem,
  type TrackerRunSummary,
  type TrackerSyncOverview,
} from '@skillforge/shared';
import type Redis from 'ioredis';
import type { Actor, RequestMeta } from '../../../common/actor';
import { markNothingToAudit } from '../../../common/audit-context';
import { AppError } from '../../../common/errors';
import { REDIS } from '../../../common/redis';
import { toUowActor, UnitOfWork } from '../../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../../config/config';
import { DB } from '../../../db/database';
import { newId } from '../../../db/ids';
import { clock } from '../../../common/clock';
import { WorkPatternService } from '../../calendar/work-pattern.service';
import { generateTemporaryPassword, hashPassword } from '../../iam/password-hash';
import { RefreshStore } from '../../iam/refresh-store';
import { ScopeService } from '../../iam/scope.service';
import { TrackerClient } from './tracker-client';
import { assertNotLastLocalSuperAdmin, isTrackerCompany } from './tracker-company';
import { lockName, RedisRunLock, RUN_LOCK_TTL_MS, type RunLock } from './tracker-scheduler';
import { trackerSettings, trackerSettingsView, type TrackerSettings } from './tracker-settings';
import { BRAKE_OVERRIDE_MINUTES, TrackerSync } from './tracker-sync';

const SUPER_ADMIN = ['SUPER_ADMIN'];
const MAX_SHOWN_PROBLEMS = 500;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

/**
 * Admin side of the resource tracker sync (ADR-033, ADR-034): the status page, Sync now, Pause and Resume,
 * adopting the tracker's holidays, the one-off backfill, applying a braked run once, and local accounts.
 * Super Admins for the whole company only; every action is audited.
 */
@Injectable()
export class TrackerSyncService {
  readonly settings: TrackerSettings;
  readonly sync: TrackerSync;
  private readonly lock: RunLock;
  private readonly logger = new Logger('TrackerSync');

  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    @Inject(CONFIG) config: AppConfig,
    @Inject(REDIS) redis: Redis,
    patterns: WorkPatternService,
    private readonly scope: ScopeService,
    private readonly refresh: RefreshStore,
  ) {
    this.settings = trackerSettings(config);
    // Sync now has its own client and circuit breaker, so a failing export never blocks sign-in (review I5).
    this.sync = new TrackerSync(db, uow, this.settings, TrackerClient.fromSettings(this.settings), patterns, (userId) => this.refresh.revokeAllForUser(userId));
    this.sync.onUnexpected = (err) => this.logger.error(`Tracker sync run stopped unexpectedly: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    this.lock = new RedisRunLock(redis, (err) => this.logger.error(`Tracker sync run crashed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * Every action is for the tracker's company only (security review H3): any other company gets "not found",
   * as if the integration did not exist for it.
   */
  private async assertTrackerCompany(actor: Actor): Promise<void> {
    this.assertSuperAdmin(actor);
    if (!(await isTrackerCompany(this.db, this.settings.emailDomain, actor.tenantId))) throw AppError.notFound('Resource tracker sync');
  }

  async overview(actor: Actor): Promise<TrackerSyncOverview> {
    await this.assertTrackerCompany(actor);
    const tenantId = actor.tenantId;
    const state = await this.sync.state(tenantId);
    const runs = await this.db
      .selectFrom('tracker_sync_runs as r')
      .leftJoin('users as u', 'u.id', 'r.started_by')
      .select(['r.id', 'r.kind', 'r.window_from', 'r.window_to', 'r.status', 'r.started_at', 'r.finished_at', 'r.counts', 'r.problems', 'r.error_message', 'r.brake_kind', 'u.full_name'])
      .where('r.tenant_id', '=', tenantId)
      .orderBy('r.started_at', 'desc')
      .limit(10)
      .execute();
    const finished = (state.last_run_id && runs.find((r) => r.id === state.last_run_id)) || runs.find((r) => r.status !== 'RUNNING');
    const compared = await this.db
      .selectFrom('tracker_sync_runs')
      .select('holiday_comparison')
      .where('tenant_id', '=', tenantId)
      .where('holiday_comparison', 'is not', null)
      .orderBy('started_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    const local = await this.db
      .selectFrom('users')
      .select(['id', 'full_name', 'email'])
      .where('tenant_id', '=', tenantId)
      .where('local_sign_in', '=', 1)
      .where('deleted_at', 'is', null)
      .orderBy('full_name')
      .execute();
    const linkChanges = await this.db
      .selectFrom('users')
      .select(['id', 'full_name', 'email', 'tracker_person_id', 'tracker_person_pending_id'])
      .where('tenant_id', '=', tenantId)
      .where('tracker_person_pending_id', 'is not', null)
      .where('deleted_at', 'is', null)
      .orderBy('full_name')
      .execute();
    const problems = ((finished?.problems ?? []) as TrackerProblem[]).slice(0, MAX_SHOWN_PROBLEMS);
    const overrideLive = state.brake_override_run_id && state.brake_override_kind && state.brake_override_until && new Date(state.brake_override_until) > clock.now();
    return {
      settings: trackerSettingsView(this.settings),
      state: {
        paused: state.paused === 1,
        pausedAt: iso(state.paused_at),
        holidaysAdoptedAt: iso(state.holidays_adopted_at),
        keyRefusedAt: iso(state.key_refused_at),
        retryAfter: iso(state.retry_after),
        backfill: state.backfill_next && state.backfill_until ? { next: state.backfill_next, until: state.backfill_until } : null,
        lastSuccessAt: iso(state.last_success_at),
        consecutiveFailures: state.consecutive_failures,
        failing: state.consecutive_failures >= 3 || state.key_refused_at !== null,
        heldBack: finished?.status === 'BRAKED',
        brakeOverride: overrideLive
          ? { runId: state.brake_override_run_id!, kind: state.brake_override_kind as TrackerBrakeKind, until: iso(state.brake_override_until)! }
          : null,
        backfillStopped: state.backfill_next === null && state.backfill_failures >= 3,
      },
      runs: runs.map(
        (r): TrackerRunSummary => ({
          id: r.id,
          kind: r.kind,
          windowFrom: r.window_from,
          windowTo: r.window_to,
          status: r.status,
          startedAt: iso(r.started_at)!,
          finishedAt: iso(r.finished_at),
          startedBy: r.full_name ?? null,
          counts: (r.counts ?? {}) as Record<string, number>,
          problemCount: Number((r.counts as Record<string, number> | null)?.problems ?? 0),
          error: r.error_message,
          brakeKind: (r.brake_kind ?? null) as TrackerBrakeKind | null,
        }),
      ),
      problems,
      holidayComparison: (compared?.holiday_comparison ?? null) as TrackerSyncOverview['holidayComparison'],
      localAccounts: local.map((u) => ({ id: u.id, fullName: u.full_name, email: u.email })),
      linkChanges: linkChanges.map((u) => ({
        userId: u.id,
        fullName: u.full_name,
        email: u.email,
        trackerPersonId: u.tracker_person_id,
        pendingTrackerPersonId: u.tracker_person_pending_id!,
      })),
    };
  }

  /**
   * Sync now: the full window, every week rewritten. Starts the run in the background under the Redis lock
   * (renewed while it runs) and returns its id at once; the status page shows it as running until it ends.
   * 409 while another run holds the lock.
   */
  async syncNow(actor: Actor, meta: RequestMeta): Promise<{ runId: string; status: 'RUNNING' }> {
    await this.assertTrackerCompany(actor);
    this.assertOn();
    const windows = await this.sync.windows(actor.tenantId);
    const runId = newId();
    const started = await this.lock.start(lockName(actor.tenantId), RUN_LOCK_TTL_MS, (lockLost) =>
      this.sync.run({ tenantId: actor.tenantId, kind: 'MANUAL', ...windows.full, startedBy: toUowActor(actor), meta, force: true, runId, lockLost }),
    );
    if (!started) throw AppError.conflict('SYNC_RUNNING', 'A sync is running right now. Wait a minute and look again.');
    await this.uow.run(toUowActor(actor), meta, (ctx) => ctx.audit({ action: 'tracker_sync.sync_now', resourceType: 'integration', resourceId: runId, details: windows.full }));
    return { runId, status: 'RUNNING' };
  }

  async setPaused(actor: Actor, paused: boolean, meta: RequestMeta): Promise<void> {
    await this.assertTrackerCompany(actor);
    await this.sync.state(actor.tenantId);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .updateTable('tracker_sync_state')
        .set(paused ? { paused: 1, paused_at: new Date() } : { paused: 0, paused_at: null, key_refused_at: null, retry_after: null })
        .where('tenant_id', '=', actor.tenantId)
        .execute();
      await ctx.audit({ action: paused ? 'tracker_sync.paused' : 'tracker_sync.resumed', resourceType: 'integration', resourceId: actor.tenantId });
    });
  }

  /**
   * From now on the tracker's holiday list is written into SkillForge for every synced window (added, renamed,
   * removed). Until then holidays are only compared. Takes effect at the next run.
   */
  async adoptHolidays(actor: Actor, meta: RequestMeta): Promise<void> {
    await this.assertTrackerCompany(actor);
    this.assertOn();
    await this.sync.state(actor.tenantId);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx.updateTable('tracker_sync_state').set({ holidays_adopted_at: new Date() }).where('tenant_id', '=', actor.tenantId).execute();
      await ctx.audit({ action: 'tracker_sync.holidays_adopted', resourceType: 'integration', resourceId: actor.tenantId });
    });
  }

  /**
   * One-off backfill from TRACKER_BACKFILL_FROM to the start of the regular window, four weeks a minute. Weeks
   * synced before are left alone unless `overwrite` (then their fingerprints are cleared so they are rewritten).
   */
  async startBackfill(actor: Actor, overwrite: boolean, meta: RequestMeta): Promise<{ from: string; until: string }> {
    await this.assertTrackerCompany(actor);
    this.assertOn();
    const windows = await this.sync.windows(actor.tenantId);
    const from = mondayOf(this.settings.backfillFrom);
    const until = addDays(windows.full.from, -1);
    if (from > until) throw AppError.unprocessable('NOTHING_TO_BACKFILL', `TRACKER_BACKFILL_FROM (${this.settings.backfillFrom}) is inside the regular sync window; there is nothing to backfill.`);
    await this.sync.state(actor.tenantId);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      if (overwrite) {
        await ctx.tx.deleteFrom('tracker_sync_fingerprints').where('tenant_id', '=', actor.tenantId).where('week_start', '>=', from).where('week_start', '<=', until).execute();
      }
      await ctx.tx.updateTable('tracker_sync_state').set({ backfill_next: from, backfill_until: until, backfill_failures: 0 }).where('tenant_id', '=', actor.tenantId).execute();
      await ctx.audit({ action: 'tracker_sync.backfill_started', resourceType: 'integration', resourceId: actor.tenantId, details: { from, until, overwrite } });
    });
    return { from, until };
  }

  /**
   * "Apply anyway" (security review L4): only while the newest finished run was held back by the brake. The next
   * Sync now may pass a brake of the same kind, within 30 minutes; any manual run clears it.
   */
  async applyBrakedOnce(actor: Actor, meta: RequestMeta): Promise<void> {
    await this.assertTrackerCompany(actor);
    this.assertOn();
    const state = await this.sync.state(actor.tenantId);
    const newest = state.last_run_id
      ? await this.db.selectFrom('tracker_sync_runs').select(['id', 'status', 'brake_kind']).where('id', '=', state.last_run_id).executeTakeFirst()
      : undefined;
    if (!newest || newest.status !== 'BRAKED' || !newest.brake_kind) {
      throw AppError.conflict('NOTHING_HELD_BACK', 'The newest run was not held back by the safety brake, so there is nothing to apply.');
    }
    const until = new Date(clock.ms() + BRAKE_OVERRIDE_MINUTES * 60_000);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .updateTable('tracker_sync_state')
        .set({ brake_override_run_id: newest.id, brake_override_kind: newest.brake_kind, brake_override_until: until })
        .where('tenant_id', '=', actor.tenantId)
        .execute();
      await ctx.audit({ action: 'tracker_sync.brake_override', resourceType: 'integration', resourceId: newest.id, details: { brakeKind: newest.brake_kind, until: until.toISOString() } });
    });
  }

  /**
   * A Super Admin confirms that an account now belongs with a different tracker person (security review M2),
   * for example when the tracker re-created someone's record. Until then sign-in is refused. To keep them apart
   * instead, offboard the old account or change its email on the People screen.
   */
  async confirmLink(actor: Actor, userId: string, trackerPersonId: number, meta: RequestMeta): Promise<void> {
    await this.assertTrackerCompany(actor);
    const user = await this.db
      .selectFrom('users')
      .select(['id', 'full_name', 'tracker_person_id', 'tracker_person_pending_id'])
      .where('tenant_id', '=', actor.tenantId)
      .where('id', '=', userId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!user) throw AppError.notFound('Person');
    if (user.tracker_person_pending_id !== trackerPersonId) {
      throw AppError.conflict('LINK_CHANGED', 'This link change is no longer waiting (another admin or a newer sync changed it). Reload the page.');
    }
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx
        .updateTable('users')
        .set({ tracker_person_id: trackerPersonId, tracker_person_pending_id: null, tracker_inactive_since: null })
        .where('id', '=', user.id)
        .where('tracker_person_pending_id', '=', trackerPersonId)
        .execute();
      await ctx.audit({
        action: 'tracker_sign_in.link_confirmed',
        resourceType: 'user',
        resourceId: user.id,
        details: { employeeName: user.full_name, trackerPersonId: user.tracker_person_id, newTrackerPersonId: trackerPersonId },
      });
    });
  }

  /**
   * Marks a person as a local account (ADR-034): they sign in with their SkillForge password and the tracker is
   * never asked, whatever it says about them. For SkillForge admins with no tracker account. Super Admin only;
   * audited; the person's sessions end either way.
   * - Marking needs a SkillForge password, or `issueTemporaryPassword`: then a temporary password is made in the
   *   same transaction and shown once (security review M7).
   * - Clearing needs a tracker account the last sync matched by this email and found active (only an email match
   *   can sign in with the tracker password), and never removes the last local Super Admin (I4).
   */
  async setLocalAccount(actor: Actor, email: string, local: boolean, issueTemporaryPassword: boolean, meta: RequestMeta): Promise<TrackerLocalAccountResult> {
    await this.assertTrackerCompany(actor);
    const user = await this.db
      .selectFrom('users')
      .select(['id', 'full_name', 'local_sign_in', 'password_hash', 'tracker_person_id', 'tracker_match_by', 'tracker_inactive_since', 'tracker_person_pending_id', 'status'])
      .where('tenant_id', '=', actor.tenantId)
      .where('email', '=', email)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!user) throw AppError.notFound('Person');
    if (issueTemporaryPassword && !local) throw AppError.unprocessable('LOCAL_ONLY', 'A temporary password can only be given while making the account local.');
    if (issueTemporaryPassword && user.id === actor.userId) throw AppError.forbidden('Use "Change password" for your own account.');
    if ((user.local_sign_in === 1) === local && !issueTemporaryPassword) {
      markNothingToAudit();
      return { local, temporaryPassword: null, expiresAt: null };
    }
    if (local && !user.password_hash && !issueTemporaryPassword) {
      throw AppError.unprocessable('NO_LOCAL_PASSWORD', 'This person has no SkillForge password yet. Tick "Give a temporary password" to make the account local and issue one in the same step.');
    }
    if (!local && (user.tracker_match_by !== 'EMAIL' || user.tracker_person_id === null || user.tracker_inactive_since !== null || user.tracker_person_pending_id !== null)) {
      throw AppError.unprocessable(
        'NOT_IN_TRACKER',
        'The last sync did not find an active resource tracker account with this email, so this person could not sign in with the tracker password. Correct the email in the tracker or here and wait for the next sync, or keep the account local.',
      );
    }
    const temporaryPassword = issueTemporaryPassword ? generateTemporaryPassword() : null;
    const hash = temporaryPassword ? await hashPassword(temporaryPassword) : null;
    const expiresAt = new Date(clock.ms() + TEMPORARY_PASSWORD_HOURS * 3600 * 1000);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      // The company lock makes the "last local Super Admin" check safe against two admins at once (I4).
      await ctx.tx.selectFrom('tenants').select('id').where('id', '=', actor.tenantId).forUpdate().executeTakeFirstOrThrow();
      if (!local) await assertNotLastLocalSuperAdmin(ctx.tx, actor.tenantId, user.id);
      await ctx.tx
        .updateTable('users')
        .set({
          local_sign_in: local ? 1 : 0,
          ...(hash ? { password_hash: hash, password_temporary: 1, password_expires_at: expiresAt, failed_sign_ins: 0, locked_until: null } : {}),
        })
        .where('id', '=', user.id)
        .execute();
      if ((user.local_sign_in === 1) !== local) {
        await ctx.audit({
          action: local ? 'tracker_sign_in.local_account_set' : 'tracker_sign_in.local_account_cleared',
          resourceType: 'user',
          resourceId: user.id,
          details: { employeeName: user.full_name, trackerInactive: user.tracker_inactive_since !== null },
        });
      }
      // Never the password itself.
      if (hash) await ctx.audit({ action: 'user.password.temporary_set', resourceType: 'user', resourceId: user.id, details: { employeeName: user.full_name, expiresAt: expiresAt.toISOString(), reason: 'local_account' } });
    });
    // The way this person signs in changed: end their sessions (they sign in again the new way). An admin
    // changing their own account keeps the session they are using.
    if (user.id !== actor.userId) await this.refresh.revokeAllForUserAfterCommit(user.id);
    return { local, temporaryPassword, expiresAt: temporaryPassword ? expiresAt.toISOString() : null };
  }

  private assertOn(): void {
    if (this.settings.sync !== 'on') {
      throw AppError.conflict(
        'TRACKER_SYNC_OFF',
        this.settings.sync === 'off' ? 'The resource tracker sync is turned off on this server (TRACKER_SYNC).' : `The resource tracker sync is not set up completely: ${this.settings.problems.join(' ')}`,
      );
    }
  }

  private assertSuperAdmin(actor: Actor): void {
    if (!this.scope.hasTenantScope(actor, SUPER_ADMIN)) throw AppError.forbidden('Only a Super Admin for the whole company can manage the resource tracker sync.');
  }
}
