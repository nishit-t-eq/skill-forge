import { createHash } from 'node:crypto';
import {
  addDays,
  mondayOf,
  type TrackerHolidayComparison,
  type TrackerProblem,
  type TrackerRunKind,
  type TrackerRunStatus,
} from '@skillforge/shared';
import type { RequestMeta } from '../../../common/actor';
import { clock } from '../../../common/clock';
import { companyTimeZone, todayInZone } from '../../../common/company-time';
import { UnitOfWork, type UowActor } from '../../../common/unit-of-work';
import type { DB } from '../../../db/database';
import { newId } from '../../../db/ids';
import { WorkPatternService } from '../../calendar/work-pattern.service';
import { replaceSyncedWeek, type ReplacedManualRow } from '../../matrix/resource-sync.service';
import { TrackerError, type TrackerApi } from './tracker-client';
import { MAX_PROBLEMS, normalisePlan, type NormaliseResult, type PersonWeek, type SfPerson } from './tracker-normalise';
import type { TrackerSettings } from './tracker-settings';

/** The worker and admins; the worker's audit entries carry this instead of a person. */
export const SYSTEM_ACTOR_EMAIL = 'system:tracker-sync';
/** Backfill pieces (design section 6). */
export const BACKFILL_PIECE_WEEKS = 4;
/** Most replaced hand-typed rows listed in one run's audit entry; the count is always complete. */
const MAX_LISTED_REPLACED = 50;

export interface RunRequest {
  tenantId: string;
  kind: TrackerRunKind;
  from: string;
  to: string;
  /** The admin who asked; null for the worker. */
  startedBy: UowActor | null;
  meta?: RequestMeta | null;
  /** Rewrite every week, even those whose fingerprint did not change (Sync now). */
  force?: boolean;
  /** Backfill without overwrite: leave weeks that were synced before alone. */
  skipSyncedWeeks?: boolean;
  /** Id for the run row, when the caller must know it before the run ends (Sync now). */
  runId?: string;
}

export interface RunOutcome {
  runId: string;
  status: TrackerRunStatus;
  counts: Record<string, number>;
  error: string | null;
  /** The tracker error kind when the call failed. */
  errorKind?: TrackerError['kind'];
}

export interface Windows {
  near: { from: string; to: string };
  full: { from: string; to: string };
}

/** Near: this week and next. Full: `weeksBack` weeks back to `weeksAhead` weeks ahead. Monday to Sunday. */
export function syncWindows(today: string, s: Pick<TrackerSettings, 'weeksBack' | 'weeksAhead'>): Windows {
  const monday = mondayOf(today);
  return {
    near: { from: monday, to: addDays(monday, 13) },
    full: { from: addDays(monday, -7 * s.weeksBack), to: addDays(monday, 7 * (s.weeksAhead + 1) - 1) },
  };
}

/** SHA-256 of what one person-week stores; unchanged weeks are skipped. */
export function weekFingerprint(w: Pick<PersonWeek, 'rows' | 'absences'>): string {
  return createHash('sha256').update(JSON.stringify({ r: w.rows, a: w.absences })).digest('hex');
}

/** Why the safety brake stops a run, or null (design section 11). */
export function brakeReason(
  result: NormaliseResult,
  sfCandidates: number,
  previousBookings: number | null,
  kind: TrackerRunKind,
): string | null {
  if (result.counts.trackerActive === 0) return 'The tracker answered with no active people.';
  const matchedActive = result.matches.filter((m) => m.trackerActive).length;
  if (sfCandidates >= 5 && matchedActive / sfCandidates < 0.5) {
    return `Fewer than half of SkillForge's people were found in the tracker (${matchedActive} of ${sfCandidates}). Check TRACKER_EMAIL_DOMAIN and the tracker address.`;
  }
  if (kind !== 'BACKFILL' && previousBookings !== null && previousBookings >= 20 && result.counts.bookings < previousBookings / 2) {
    return `Bookings dropped from ${previousBookings} to ${result.counts.bookings} since the last run.`;
  }
  return null;
}

/**
 * The resource tracker pull (ADR-033): reads the plan for a window, maps it, checks the safety brake and
 * applies it: holidays (once adopted), leave, bookings (through the same code as the push endpoint), the
 * current week's model, and leavers. One transaction per person-week; fingerprints skip unchanged weeks.
 * Each run is one `tracker_sync_runs` row and one audit entry with the counts (never each row).
 */
export class TrackerSync {
  constructor(
    private readonly db: DB,
    private readonly uow: UnitOfWork,
    readonly settings: TrackerSettings,
    private readonly client: TrackerApi | null,
    private readonly patterns: WorkPatternService,
    /** Ends every session of a person (refresh tokens and issued access tokens). */
    private readonly endSessions: (userId: string) => Promise<void>,
  ) {}

  async today(tenantId: string): Promise<string> {
    return todayInZone(await companyTimeZone(this.db, tenantId));
  }

  async windows(tenantId: string): Promise<Windows> {
    return syncWindows(await this.today(tenantId), this.settings);
  }

  /** The admin and scheduler state row, created on first use. */
  async state(tenantId: string) {
    await this.db.insertInto('tracker_sync_state').ignore().values({ tenant_id: tenantId }).execute();
    return this.db.selectFrom('tracker_sync_state').selectAll().where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
  }

  async run(req: RunRequest): Promise<RunOutcome> {
    const runId = req.runId ?? newId();
    const started = clock.now();
    // Runs only happen under the lock, so any run still marked RUNNING was cut off (process restarted).
    await this.db
      .updateTable('tracker_sync_runs')
      .set({ status: 'FAILED', finished_at: started, error_message: 'Stopped before it finished (the server restarted or the run was cut off). The next run covers it.' })
      .where('tenant_id', '=', req.tenantId)
      .where('status', '=', 'RUNNING')
      .execute();
    await this.db
      .insertInto('tracker_sync_runs')
      .values({ id: runId, tenant_id: req.tenantId, kind: req.kind, window_from: req.from, window_to: req.to, status: 'RUNNING', started_by: req.startedBy?.userId ?? null, started_at: started })
      .execute();
    const state = await this.state(req.tenantId);
    try {
      if (!this.client || this.settings.sync !== 'on') throw new RunFailure('The resource tracker sync is not turned on.');
      let plan;
      try {
        plan = await this.client.getPlan(req.from, req.to);
      } catch (err) {
        if (err instanceof TrackerError) throw new RunFailure(err.message, err.kind, err.retryAfterMs);
        throw err;
      }
      const zone = await companyTimeZone(this.db, req.tenantId);
      if (plan.timezone !== zone) {
        throw new RunFailure(`The tracker works in ${plan.timezone} but SkillForge's company time zone is ${zone}; dates would shift. Set the same zone in both.`, 'invalid_response');
      }
      const today = todayInZone(zone);
      const people = await this.people(req.tenantId);
      const dates: string[] = [];
      for (let d = req.from; d <= req.to; d = addDays(d, 1)) dates.push(d);
      const pattern = await this.patterns.patternMap(req.tenantId, people.map((p) => p.id), dates);
      const result = normalisePlan({
        plan,
        from: req.from,
        to: req.to,
        today,
        emailDomain: this.settings.emailDomain,
        countedStatuses: this.settings.countedStatuses,
        people,
        patternHours: (userId, date) => pattern.get(userId)?.get(date) ?? 0,
        clearMissingFrom: req.kind === 'BACKFILL' ? undefined : mondayOf(today),
      });
      const comparison = await this.compareHolidays(req.tenantId, req.from, req.to, result.holidays);

      const override = req.kind === 'MANUAL' && state.brake_override === 1;
      if (!override) {
        const sfCandidates = people.filter((p) => p.isActiveResource && p.email.endsWith(`@${this.settings.emailDomain}`)).length;
        const reason = brakeReason(result, sfCandidates, await this.previousBookings(req.tenantId, req.kind), req.kind);
        if (reason) {
          return await this.finish(req, runId, 'BRAKED', { ...result.counts }, result.problems, comparison, `Safety brake: ${reason} Nothing was applied. A Super Admin can apply it once with "Apply next run anyway".`);
        }
      }

      const counts: Record<string, number> = {
        ...result.counts,
        weeksWritten: 0,
        weeksUnchanged: 0,
        weeksFailed: 0,
        rowsWritten: 0,
        markersWritten: 0,
        absencesWritten: 0,
        replacedManualRows: 0,
        holidaysAdded: 0,
        holidaysRenamed: 0,
        holidaysRemoved: 0,
        modelsChanged: 0,
        sessionsEnded: 0,
      };
      const problems = [...result.problems];
      const addProblem = (p: TrackerProblem) => {
        counts.problems = (counts.problems ?? 0) + 1;
        if (problems.length < MAX_PROBLEMS) problems.push(p);
      };
      if (state.holidays_adopted_at) await this.applyHolidays(req.tenantId, comparison, counts, addProblem);
      const replaced = await this.applyWeeks(req, result.weeks, people, counts, addProblem);
      await this.applyModels(result, people, counts);
      await this.applyLeavers(req.tenantId, result, people, counts);
      return await this.finish(req, runId, 'SUCCEEDED', counts, problems, comparison, null, replaced, override);
    } catch (err) {
      const failure = err instanceof RunFailure ? err : new RunFailure('The sync stopped because of an unexpected error; nothing more was applied. See the worker log.');
      if (!(err instanceof RunFailure)) this.onUnexpected?.(err);
      return this.finish(req, runId, 'FAILED', {}, [], null, failure.message, [], false, failure);
    }
  }

  /** Set by the worker to log unexpected errors (never with tracker data). */
  onUnexpected?: (err: unknown) => void;

  private async people(tenantId: string): Promise<SfPerson[]> {
    const rows = await this.db
      .selectFrom('users as u')
      .leftJoin('users as m', 'm.id', 'u.manager_id')
      .select(['u.id', 'u.email', 'u.employee_code', 'u.full_name', 'u.resource_model', 'u.status', 'm.email as manager_email'])
      .where('u.tenant_id', '=', tenantId)
      .where('u.deleted_at', 'is', null)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      email: r.email.toLowerCase(),
      employeeCode: r.employee_code,
      fullName: r.full_name,
      managerEmail: r.manager_email?.toLowerCase() ?? null,
      resourceModel: r.resource_model,
      isActiveResource: r.status === 'ACTIVE' && r.resource_model !== 'UNASSIGNED',
    }));
  }

  private async previousBookings(tenantId: string, kind: TrackerRunKind): Promise<number | null> {
    const kinds: TrackerRunKind[] = kind === 'NEAR' ? ['NEAR'] : ['FULL', 'MANUAL'];
    const prev = await this.db
      .selectFrom('tracker_sync_runs')
      .select('counts')
      .where('tenant_id', '=', tenantId)
      .where('kind', 'in', kinds)
      .where('status', '=', 'SUCCEEDED')
      .orderBy('started_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    const n = prev?.counts?.bookings;
    return typeof n === 'number' ? n : null;
  }

  private async compareHolidays(tenantId: string, from: string, to: string, tracker: { date: string; name: string }[]): Promise<TrackerHolidayComparison> {
    const ours = await this.db
      .selectFrom('public_holidays')
      .select(['holiday_date as date', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('holiday_date', '>=', from)
      .where('holiday_date', '<=', to)
      .orderBy('holiday_date')
      .execute();
    const oursByDate = new Map(ours.map((h) => [h.date, h.name]));
    const trackerWeekdays = tracker.filter((h) => !isWeekend(h.date));
    const theirs = new Map(trackerWeekdays.map((h) => [h.date, h.name]));
    return {
      trackerOnly: trackerWeekdays.filter((h) => !oursByDate.has(h.date)),
      skillforgeOnly: ours.filter((h) => !theirs.has(h.date)),
      differentName: trackerWeekdays.filter((h) => oursByDate.has(h.date) && oursByDate.get(h.date) !== h.name).map((h) => ({ date: h.date, tracker: h.name, skillforge: oursByDate.get(h.date)! })),
    };
  }

  /** After adoption, the tracker's list is written for the window: added, renamed, removed (weekends skipped). */
  private async applyHolidays(tenantId: string, c: TrackerHolidayComparison, counts: Record<string, number>, addProblem: (p: TrackerProblem) => void) {
    if (!c.trackerOnly.length && !c.skillforgeOnly.length && !c.differentName.length) return;
    await this.db.transaction().execute(async (tx) => {
      for (const h of c.skillforgeOnly) {
        await tx.deleteFrom('public_holidays').where('tenant_id', '=', tenantId).where('holiday_date', '=', h.date).execute();
        counts.holidaysRemoved! += 1;
      }
      for (const h of c.differentName) {
        await tx.updateTable('public_holidays').set({ name: h.tracker, source: 'RESOURCE_SYNC' }).where('tenant_id', '=', tenantId).where('holiday_date', '=', h.date).execute();
        counts.holidaysRenamed! += 1;
      }
      for (const h of c.trackerOnly) {
        await tx.insertInto('public_holidays').values({ id: newId(), tenant_id: tenantId, holiday_date: h.date, name: h.name, source: 'RESOURCE_SYNC', created_by: null }).execute();
        counts.holidaysAdded! += 1;
        // Training already planned that day is flagged in the matrix ("Over by"), never moved (ADR-008).
        const planned = await tx
          .selectFrom('learning_schedule_blocks')
          .select((eb) => eb.fn.countAll<number>().as('n'))
          .where('tenant_id', '=', tenantId)
          .where('schedule_date', '=', h.date)
          .where('status', 'in', ['PLANNED', 'IN_PROGRESS'])
          .executeTakeFirstOrThrow();
        if (Number(planned.n) > 0) addProblem({ kind: 'TRAINING_ON_NEW_HOLIDAY', email: null, name: null, date: h.date, detail: `${planned.n} training block(s) planned on the new holiday ${h.name}; shown as over-booked, not moved` });
      }
    });
  }

  private async applyWeeks(req: RunRequest, weeks: PersonWeek[], people: SfPerson[], counts: Record<string, number>, addProblem: (p: TrackerProblem) => void) {
    const replaced: (ReplacedManualRow & { email: string })[] = [];
    if (weeks.length === 0) return replaced;
    const byId = new Map(people.map((p) => [p.id, p]));
    const existing = await this.db
      .selectFrom('tracker_sync_fingerprints')
      .select(['user_id', 'week_start', 'hash'])
      .where('tenant_id', '=', req.tenantId)
      .where('week_start', '>=', mondayOf(req.from))
      .where('week_start', '<=', req.to)
      .execute();
    const known = new Map(existing.map((f) => [`${f.user_id}|${f.week_start}`, f.hash]));
    for (const w of weeks) {
      const key = `${w.userId}|${w.weekStart}`;
      const hash = weekFingerprint(w);
      const previous = known.get(key);
      if (req.skipSyncedWeeks && previous !== undefined) {
        counts.weeksUnchanged! += 1;
        continue;
      }
      // A person missing from the tracker who never had synced data: nothing to clear.
      if (previous === undefined && w.rows.length === 0 && w.absences.length === 0 && !(await this.hasSyncedData(req.tenantId, w))) {
        continue;
      }
      if (!req.force && previous === hash) {
        counts.weeksUnchanged! += 1;
        continue;
      }
      try {
        const written = await this.db.transaction().execute(async (tx) => {
          const r = await replaceSyncedWeek(tx, req.tenantId, w.userId, w.weekStart, w.rows);
          await tx
            .deleteFrom('user_absences')
            .where('tenant_id', '=', req.tenantId)
            .where('user_id', '=', w.userId)
            .where('source', '=', 'RESOURCE_SYNC')
            .where('absence_date', '>=', w.weekStart)
            .where('absence_date', '<=', addDays(w.weekStart, 6))
            .execute();
          if (w.absences.length) {
            await tx
              .insertInto('user_absences')
              .values(w.absences.map((a) => ({ id: newId(), tenant_id: req.tenantId, user_id: w.userId, absence_date: a.date, portion: a.portion, status: a.status, source: 'RESOURCE_SYNC' as const })))
              .execute();
          }
          await tx
            .insertInto('tracker_sync_fingerprints')
            .values({ tenant_id: req.tenantId, user_id: w.userId, week_start: w.weekStart, hash, synced_at: clock.now() })
            .onDuplicateKeyUpdate({ hash, synced_at: clock.now() })
            .execute();
          return r;
        });
        counts.weeksWritten! += 1;
        counts.rowsWritten! += w.rows.filter((r) => r.countsAsWork).length;
        counts.markersWritten! += w.rows.filter((r) => !r.countsAsWork).length;
        counts.absencesWritten! += w.absences.length;
        counts.replacedManualRows! += written.replaced.length;
        for (const m of written.replaced) replaced.push({ ...m, email: byId.get(w.userId)?.email ?? '' });
      } catch {
        counts.weeksFailed! += 1;
        const p = byId.get(w.userId);
        addProblem({ kind: 'WEEK_FAILED', email: p?.email ?? null, name: p?.fullName ?? null, date: w.weekStart, detail: 'This week could not be saved; it keeps its earlier data and is tried again at the next run' });
      }
    }
    return replaced;
  }

  private async hasSyncedData(tenantId: string, w: PersonWeek): Promise<boolean> {
    const end = addDays(w.weekStart, 6);
    const row = await this.db
      .selectFrom('resource_allocations')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', w.userId)
      .where('source', '=', 'RESOURCE_SYNC')
      .where('allocation_date', '>=', w.weekStart)
      .where('allocation_date', '<=', end)
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  private async applyModels(result: NormaliseResult, people: SfPerson[], counts: Record<string, number>) {
    const current = new Map(people.map((p) => [p.id, p.resourceModel]));
    for (const [userId, model] of result.models) {
      if (current.get(userId) === model) continue;
      await this.db.updateTable('users').set({ resource_model: model }).where('id', '=', userId).execute();
      counts.modelsChanged! += 1;
    }
  }

  /**
   * People inactive in the tracker: noted once; while tracker sign-in is on, their SkillForge sessions end at
   * that moment (they can no longer sign in with the tracker password). Never offboarded here (ADR-034 item 5).
   */
  private async applyLeavers(tenantId: string, result: NormaliseResult, people: SfPerson[], counts: Record<string, number>) {
    if (result.matches.length === 0) return;
    const ids = result.matches.map((m) => m.userId);
    // People no longer matched lose their link (the plan always lists every tracker person).
    await this.db.updateTable('users').set({ tracker_person_id: null }).where('tenant_id', '=', tenantId).where('tracker_person_id', 'is not', null).where('id', 'not in', ids).execute();
    const rows = await this.db
      .selectFrom('users')
      .select(['id', 'tracker_inactive_since', 'local_sign_in', 'tracker_person_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', ids)
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const nameOf = new Map(people.map((p) => [p.id, p]));
    for (const m of result.matches) {
      const row = byId.get(m.userId);
      if (!row) continue;
      if (row.tracker_person_id !== m.trackerId) {
        await this.db.updateTable('users').set({ tracker_person_id: m.trackerId }).where('id', '=', m.userId).execute();
      }
      if (m.trackerActive && row.tracker_inactive_since) {
        await this.db.updateTable('users').set({ tracker_inactive_since: null }).where('id', '=', m.userId).execute();
      }
      if (!m.trackerActive && !row.tracker_inactive_since) {
        await this.db.updateTable('users').set({ tracker_inactive_since: clock.now() }).where('id', '=', m.userId).execute();
        if (this.settings.signIn === 'on' && !row.local_sign_in) {
          await this.endSessions(m.userId);
          counts.sessionsEnded! += 1;
          await this.uow.run({ tenantId, userId: null, email: SYSTEM_ACTOR_EMAIL }, null, (ctx) =>
            ctx.audit({ action: 'tracker_sync.leaver_sessions_ended', resourceType: 'user', resourceId: m.userId, details: { employeeName: nameOf.get(m.userId)?.fullName ?? null } }),
          );
        }
      }
    }
  }

  private async finish(
    req: RunRequest,
    runId: string,
    status: TrackerRunStatus,
    counts: Record<string, number>,
    problems: TrackerProblem[],
    comparison: TrackerHolidayComparison | null,
    error: string | null,
    replaced: (ReplacedManualRow & { email: string })[] = [],
    usedOverride = false,
    failure?: RunFailure,
  ): Promise<RunOutcome> {
    const now = clock.now();
    const actor: UowActor = req.startedBy ?? { tenantId: req.tenantId, userId: null, email: SYSTEM_ACTOR_EMAIL };
    await this.uow.run(actor, req.meta ?? null, async (ctx) => {
      await ctx.tx
        .updateTable('tracker_sync_runs')
        .set({
          status,
          finished_at: now,
          counts: JSON.stringify(counts),
          problems: JSON.stringify(problems),
          holiday_comparison: comparison ? JSON.stringify(comparison) : null,
          error_message: error ? error.slice(0, 500) : null,
        })
        .where('id', '=', runId)
        .execute();
      if (status === 'SUCCEEDED') {
        await ctx.tx
          .updateTable('tracker_sync_state')
          .set({ last_success_at: now, consecutive_failures: 0, retry_after: null, ...(usedOverride ? { brake_override: 0 } : {}) })
          .where('tenant_id', '=', req.tenantId)
          .execute();
      } else if (status === 'FAILED') {
        await ctx.tx
          .updateTable('tracker_sync_state')
          .set((eb) => ({
            consecutive_failures: eb('consecutive_failures', '+', 1),
            ...(failure?.kind === 'key_refused' ? { key_refused_at: now } : {}),
            ...(failure?.kind === 'rate_limited' ? { retry_after: new Date(now.getTime() + (failure.retryAfterMs ?? 60_000)) } : {}),
          }))
          .where('tenant_id', '=', req.tenantId)
          .execute();
      }
      await ctx.audit({
        action: 'tracker_sync.run',
        resourceType: 'integration',
        resourceId: runId,
        details: {
          kind: req.kind,
          from: req.from,
          to: req.to,
          status,
          counts,
          ...(error ? { error: error.slice(0, 300) } : {}),
          ...(usedOverride ? { brakeOverride: true } : {}),
          ...(replaced.length ? { replaced: replaced.slice(0, MAX_LISTED_REPLACED) } : {}),
        },
      });
    });
    return { runId, status, counts, error, ...(failure?.kind ? { errorKind: failure.kind } : {}) };
  }
}

/** A run that stopped for a reason that is shown to admins as it is. */
class RunFailure extends Error {
  constructor(
    message: string,
    readonly kind?: TrackerError['kind'],
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function isWeekend(date: string): boolean {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}
