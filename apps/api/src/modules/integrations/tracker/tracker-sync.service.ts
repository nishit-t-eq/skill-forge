import { Inject, Injectable } from '@nestjs/common';
import { addDays, mondayOf, type TrackerProblem, type TrackerRunSummary, type TrackerSyncOverview } from '@skillforge/shared';
import type Redis from 'ioredis';
import type { Actor, RequestMeta } from '../../../common/actor';
import { markNothingToAudit } from '../../../common/audit-context';
import { AppError } from '../../../common/errors';
import { REDIS } from '../../../common/redis';
import { toUowActor, UnitOfWork } from '../../../common/unit-of-work';
import { CONFIG, type AppConfig } from '../../../config/config';
import { DB } from '../../../db/database';
import { newId } from '../../../db/ids';
import { WorkPatternService } from '../../calendar/work-pattern.service';
import { RefreshStore } from '../../iam/refresh-store';
import { ScopeService } from '../../iam/scope.service';
import { TRACKER_CLIENT, type TrackerApi } from './tracker-client';
import { lockName, RedisRunLock, RUN_LOCK_TTL_MS, type RunLock } from './tracker-scheduler';
import { trackerSettings, trackerSettingsView, type TrackerSettings } from './tracker-settings';
import { TrackerSync } from './tracker-sync';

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

  constructor(
    @Inject(DB) private readonly db: DB,
    private readonly uow: UnitOfWork,
    @Inject(CONFIG) config: AppConfig,
    @Inject(TRACKER_CLIENT) client: TrackerApi | null,
    @Inject(REDIS) redis: Redis,
    patterns: WorkPatternService,
    private readonly scope: ScopeService,
    private readonly refresh: RefreshStore,
  ) {
    this.settings = trackerSettings(config);
    this.sync = new TrackerSync(db, uow, this.settings, client, patterns, (userId) => this.refresh.revokeAllForUser(userId));
    this.lock = new RedisRunLock(redis);
  }

  async overview(actor: Actor): Promise<TrackerSyncOverview> {
    this.assertSuperAdmin(actor);
    const tenantId = actor.tenantId;
    const state = await this.sync.state(tenantId);
    const runs = await this.db
      .selectFrom('tracker_sync_runs as r')
      .leftJoin('users as u', 'u.id', 'r.started_by')
      .select(['r.id', 'r.kind', 'r.window_from', 'r.window_to', 'r.status', 'r.started_at', 'r.finished_at', 'r.counts', 'r.problems', 'r.error_message', 'u.full_name'])
      .where('r.tenant_id', '=', tenantId)
      .orderBy('r.started_at', 'desc')
      .limit(10)
      .execute();
    const finished = runs.find((r) => r.status !== 'RUNNING');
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
    const problems = ((finished?.problems ?? []) as TrackerProblem[]).slice(0, MAX_SHOWN_PROBLEMS);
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
        brakeOverride: state.brake_override === 1,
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
        }),
      ),
      problems,
      holidayComparison: (compared?.holiday_comparison ?? null) as TrackerSyncOverview['holidayComparison'],
      localAccounts: local.map((u) => ({ id: u.id, fullName: u.full_name, email: u.email })),
    };
  }

  /**
   * Sync now: the full window, every week rewritten. Starts the run in the background under the Redis lock
   * (renewed while it runs) and returns its id at once; the status page shows it as running until it ends.
   * 409 while another run holds the lock.
   */
  async syncNow(actor: Actor, meta: RequestMeta): Promise<{ runId: string; status: 'RUNNING' }> {
    this.assertSuperAdmin(actor);
    this.assertOn();
    const windows = await this.sync.windows(actor.tenantId);
    const runId = newId();
    const started = await this.lock.start(lockName(actor.tenantId), RUN_LOCK_TTL_MS, () =>
      this.sync.run({ tenantId: actor.tenantId, kind: 'MANUAL', ...windows.full, startedBy: toUowActor(actor), meta, force: true, runId }),
    );
    if (!started) throw AppError.conflict('SYNC_RUNNING', 'A sync is running right now. Wait a minute and look again.');
    await this.uow.run(toUowActor(actor), meta, (ctx) => ctx.audit({ action: 'tracker_sync.sync_now', resourceType: 'integration', resourceId: runId, details: windows.full }));
    return { runId, status: 'RUNNING' };
  }

  async setPaused(actor: Actor, paused: boolean, meta: RequestMeta): Promise<void> {
    this.assertSuperAdmin(actor);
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
    this.assertSuperAdmin(actor);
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
    this.assertSuperAdmin(actor);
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
      await ctx.tx.updateTable('tracker_sync_state').set({ backfill_next: from, backfill_until: until }).where('tenant_id', '=', actor.tenantId).execute();
      await ctx.audit({ action: 'tracker_sync.backfill_started', resourceType: 'integration', resourceId: actor.tenantId, details: { from, until, overwrite } });
    });
    return { from, until };
  }

  /** The next Sync now applies even if the safety brake would stop it (used once, then cleared). */
  async applyBrakedOnce(actor: Actor, meta: RequestMeta): Promise<void> {
    this.assertSuperAdmin(actor);
    await this.sync.state(actor.tenantId);
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx.updateTable('tracker_sync_state').set({ brake_override: 1 }).where('tenant_id', '=', actor.tenantId).execute();
      await ctx.audit({ action: 'tracker_sync.brake_override', resourceType: 'integration', resourceId: actor.tenantId });
    });
  }

  /**
   * Marks a person as a local account (ADR-034): they sign in with their SkillForge password and the tracker
   * is never asked. For SkillForge admins with no tracker account. Super Admin only; audited; the person's
   * sessions end either way. Refused when it would leave the person with no way to sign in: marking needs a
   * SkillForge password (give a temporary password first); clearing needs an active tracker account seen by
   * the last sync, and never removes the last local Super Admin.
   */
  async setLocalAccount(actor: Actor, email: string, local: boolean, meta: RequestMeta): Promise<TrackerSyncOverview['localAccounts']> {
    this.assertSuperAdmin(actor);
    const user = await this.db
      .selectFrom('users')
      .select(['id', 'local_sign_in', 'password_hash', 'tracker_person_id', 'tracker_inactive_since', 'status'])
      .where('tenant_id', '=', actor.tenantId)
      .where('email', '=', email)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!user) throw AppError.notFound('Person');
    if ((user.local_sign_in === 1) === local) {
      markNothingToAudit();
      return (await this.overview(actor)).localAccounts;
    }
    if (local && !user.password_hash) {
      throw AppError.unprocessable('NO_LOCAL_PASSWORD', 'This person has no SkillForge password yet. Give them a temporary password first, then mark the account as local.');
    }
    if (!local) {
      if (user.tracker_person_id === null || user.tracker_inactive_since !== null) {
        throw AppError.unprocessable(
          'NOT_IN_TRACKER',
          'The last sync did not find an active resource tracker account with this email, so this person could not sign in. Add them in the tracker and wait for the next sync, or keep the account local.',
        );
      }
      const localSuperAdmins = await this.db
        .selectFrom('users as u')
        .innerJoin('user_roles as ur', 'ur.user_id', 'u.id')
        .innerJoin('roles as r', 'r.id', 'ur.role_id')
        .select('u.id')
        .distinct()
        .where('u.tenant_id', '=', actor.tenantId)
        .where('u.local_sign_in', '=', 1)
        .where('u.status', '=', 'ACTIVE')
        .where('u.deleted_at', 'is', null)
        .where('r.code', '=', 'SUPER_ADMIN')
        .where('ur.scope_type', '=', 'TENANT')
        .execute();
      if (localSuperAdmins.length === 1 && localSuperAdmins[0]!.id === user.id) {
        throw AppError.unprocessable('LAST_LOCAL_SUPER_ADMIN', 'This is the only Super Admin with a local account. Mark another Super Admin as local first.');
      }
    }
    await this.uow.run(toUowActor(actor), meta, async (ctx) => {
      await ctx.tx.updateTable('users').set({ local_sign_in: local ? 1 : 0 }).where('id', '=', user.id).execute();
      await ctx.audit({ action: local ? 'tracker_sign_in.local_account_set' : 'tracker_sign_in.local_account_cleared', resourceType: 'user', resourceId: user.id });
    });
    // The way this person signs in changed: end their sessions (they sign in again the new way). An admin
    // changing their own account keeps the session they are using.
    if (user.id !== actor.userId) await this.refresh.revokeAllForUserAfterCommit(user.id);
    return (await this.overview(actor)).localAccounts;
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
